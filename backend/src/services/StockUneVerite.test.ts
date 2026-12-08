import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { commandeService } from './CommandeService';

/**
 * Lot 10-A — une seule vérité du stock : chaque pièce est à un emplacement,
 * `produits.stock` n'est que leur somme (migrations 121, 122).
 *
 * D1 : un ajustement sur un produit sans ligne d'emplacement allait dans
 *      `produits.stock` seul, et la réception suivante l'effaçait.
 * D2 : une vente dans un magasin sans ligne se servait dans `produits.stock`
 *      (le stock du dépôt), sans rien sortir nulle part.
 * D9 : un produit créé avec du stock n'avait pas de mouvement.
 */
describe('Lot 10-A : une seule vérité du stock', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let depotId: number;
  let magId: number;
  let principalId: number;
  let clientId: number;
  let fournisseurId: number;
  const produitIds: number[] = [];
  const factureIds: number[] = [];
  const receptionIds: number[] = [];
  const commandeIds: number[] = [];

  const ligne = async (produitId: number, locationId: number) => {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  };
  const total = async (produitId: number) =>
    Number((await pool.query('SELECT stock FROM produits WHERE id = $1', [produitId])).rows[0].stock);
  const nouveauProduit = async (nom: string, extra: Record<string, unknown> = {}) => {
    const res = await request(app).post('/api/produits').set(auth()).send({
      nom: `${nom} ${suffix}`, prix_achat: 1000, prix_vente: 2000, ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    produitIds.push(res.body.data.id);
    return res.body.data.id as number;
  };
  const vendre = (produitId: number, quantite: number, locationId: number) =>
    request(app).post('/api/factures').set(auth()).send({
      tiers_id: clientId, location_id: locationId,
      lignes: [{ produit_id: produitId, quantite, prix_unitaire: 2000 }],
    });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: [d] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'depot', true) RETURNING id`,
      [`S10D-${suffix}`.slice(0, 20), `Dépôt 10-A ${suffix}`]
    );
    depotId = d.id;
    const { rows: [m] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`S10M-${suffix}`.slice(0, 20), `Boutique 10-A ${suffix}`]
    );
    magId = m.id;
    principalId = (await pool.query(
      'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
    )).rows[0].id;
    clientId = await TestDB.createTestClient({ nom: `Client 10-A ${suffix}` });
    const { rows: [f] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur 10-A ${suffix}`]
    );
    fournisseurId = f.id;
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM reception_lignes WHERE reception_id = ANY($1::int[])', [receptionIds]);
      await pool.query('DELETE FROM receptions WHERE id = ANY($1::int[])', [receptionIds]);
      await pool.query('DELETE FROM factures_fournisseur WHERE commande_id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM commande_lignes WHERE commande_id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM commandes_fournisseur WHERE id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM compte_fournisseur_lignes WHERE tiers_id = $1', [fournisseurId]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM magasins WHERE location_id = $1', [magId]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[depotId, magId]]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('D1 pas à pas : rien ne se perd, la réception ne l’efface plus (32, pas 20)', async () => {
    const id = await nouveauProduit('Produit D1');
    expect(await total(id)).toBe(0);

    let res = await request(app).patch(`/api/produits/${id}/stock`).set(auth()).send({ motif_code: 'erreur', quantite: 10, location_id: depotId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await ligne(id, depotId)).toBe(10); // avant : 0, les 10 allaient dans produits.stock seul
    res = await request(app).patch(`/api/produits/${id}/stock`).set(auth()).send({ motif_code: 'erreur', quantite: 5, location_id: magId });
    expect(res.status).toBe(200);
    expect(await total(id)).toBe(15);

    res = await vendre(id, 3, magId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    factureIds.push(res.body.data.id);
    expect(await ligne(id, magId)).toBe(2);

    const commande = await commandeService.create({
      tiersId: fournisseurId,
      lignes: [{ produit_id: id, quantite: 20, prix_unitaire: 1000 }],
      userId: null,
    } as any);
    commandeIds.push(commande.id);
    await commandeService.updateStatut(commande.id, 'envoyee');
    res = await request(app).post('/api/receptions').set(auth()).send({
      commande_id: commande.id, location_id: depotId,
      lignes: [{ produit_id: id, quantite_commandee: 20, quantite_recue: 20, cout_unitaire: 1000 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    receptionIds.push(res.body.data.id);

    expect(await ligne(id, depotId)).toBe(30);
    expect(await ligne(id, magId)).toBe(2);
    expect(await total(id)).toBe(32);
    // Chaque emplacement = la somme de ses mouvements.
    const { rows } = await pool.query(
      `SELECT location_id, SUM(quantite)::int AS net FROM mouvements_stock WHERE produit_id = $1 GROUP BY location_id`,
      [id]
    );
    expect(Object.fromEntries(rows.map((r) => [r.location_id, r.net]))).toEqual({ [depotId]: 30, [magId]: 2 });

    // Lot 07-C : « Rupture ici, 30 au dépôt » — quantités par emplacement.
    const ou = await request(app).get(`/api/produits/${id}/stock-emplacements`).set(auth());
    expect(ou.status).toBe(200);
    expect(ou.body.data.map((r: any) => [r.location_id, r.quantite])).toEqual([[depotId, 30], [magId, 2]]);
    expect(ou.body.data[0]).not.toHaveProperty('cmp');
  });

  it('D2 : la boutique ne vend pas le stock du dépôt (422, rien n’est écrit)', async () => {
    const id = await nouveauProduit('Produit D2');
    await request(app).patch(`/api/produits/${id}/stock`).set(auth()).send({ motif_code: 'erreur', quantite: 10, location_id: depotId });
    const mvtAvant = Number((await pool.query('SELECT count(*) FROM mouvements_stock WHERE produit_id = $1', [id])).rows[0].count);

    const res = await vendre(id, 3, magId);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/Stock insuffisant .*0 disponible/);
    expect(await ligne(id, depotId)).toBe(10);
    expect(await total(id)).toBe(10);
    const mvtApres = Number((await pool.query('SELECT count(*) FROM mouvements_stock WHERE produit_id = $1', [id])).rows[0].count);
    expect(mvtApres).toBe(mvtAvant);
    const { rows: lignes } = await pool.query(
      `SELECT 1 FROM document_lignes WHERE document_type = 'facture' AND produit_id = $1`,
      [id]
    );
    expect(lignes).toHaveLength(0);
  });

  it('D9 : un produit créé avec du stock le range à un emplacement, avec son mouvement « Stock initial »', async () => {
    const auDepot = await nouveauProduit('Produit D9 dépôt', { initial_stock: 7, location_id: depotId, prix_achat: 1500 });
    expect(await ligne(auDepot, depotId)).toBe(7);
    expect(await total(auDepot)).toBe(7);
    const { rows: [spl] } = await pool.query(
      'SELECT cmp, valeur_stock FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [auDepot, depotId]
    );
    expect(Number(spl.cmp)).toBe(1500);
    expect(Number(spl.valeur_stock)).toBe(10500);
    const { rows: [m] } = await pool.query(
      'SELECT type_mouvement, quantite, stock_avant, stock_apres, raison, location_id FROM mouvements_stock WHERE produit_id = $1',
      [auDepot]
    );
    expect(m).toMatchObject({ type_mouvement: 'ajustement', quantite: 7, stock_avant: 0, stock_apres: 7, raison: 'Stock initial', location_id: depotId });

    const auPrincipal = await nouveauProduit('Produit D9 principal', { initial_stock: 4 });
    expect(await ligne(auPrincipal, principalId)).toBe(4);
  });

  it('verrou : produits.stock ne s’écrit plus en direct', async () => {
    const id = await nouveauProduit('Produit verrou');
    await expect(pool.query('UPDATE produits SET stock = 99 WHERE id = $1', [id])).rejects.toThrow(/jamais directement/);
    await expect(
      pool.query(`INSERT INTO produits (reference, nom, prix_vente, stock) VALUES ($1, 'Fantôme', 10, 5)`, [`S10F-${suffix}`])
    ).rejects.toThrow(/pas à la création/);
    expect(await total(id)).toBe(0);
  });

  it('concurrence : deux ventes de la dernière pièce, une seule passe', async () => {
    const id = await nouveauProduit('Produit dernière pièce');
    await request(app).patch(`/api/produits/${id}/stock`).set(auth()).send({ motif_code: 'erreur', quantite: 1, location_id: magId });
    const [a, b] = await Promise.all([vendre(id, 1, magId), vendre(id, 1, magId)]);
    for (const r of [a, b]) if (r.status === 201) factureIds.push(r.body.data.id);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    expect(await ligne(id, magId)).toBe(0);
    expect(await total(id)).toBe(0);
  });

  it('partout : la somme des emplacements actifs vendables = produits.stock', async () => {
    // Lot 05-C/2 : le « Défectueux » d'une boutique ne compte pas dans le stock
    // d'un produit (`stock_vendable()`, seule définition, tenue par les triggers).
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM produits p
       WHERE p.stock <> COALESCE((SELECT SUM(spl.quantite) FROM stock_par_location spl
                                   JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                                    AND sl.location_type <> 'defectueux'
                                   WHERE spl.produit_id = p.id), 0)
          OR p.stock <> stock_vendable(p.id)`
    );
    expect(rows[0].n).toBe(0);
  });
});
