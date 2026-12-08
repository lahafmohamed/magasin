import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { costedStockIn } from './StockCostingService';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';

/**
 * Lot 10-B — coût d'achat juste et traçable.
 *
 * D3 : 20 pièces saisies à 10 000 au lieu de 1 000 ; corriger le prix d'achat
 *      ne corrigeait rien (valeur 200 000), et la réception suivante donnait
 *      un coût de 5 500.
 * D4 : 10 pièces à 0, prix complété à 1 000 → valeur 0 ; réception de 10 à
 *      1 000 → coût 500.
 * D5 : la fiche réécrivait le coût à chaque enregistrement (arrondi, coût lu
 *      avant une réception).
 * D6 : supprimer un produit en stock faisait disparaître sa valeur.
 * Et : le coût d'une vente est le CMP du site qui vend.
 */
describe('Lot 10-B : coût d’achat juste et traçable', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let magId: number;
  let mag2Id: number;
  let clientId: number;
  let fixtures: RoleFixture[] = [];
  const tokens = new Map<SupportedTestRole, string>();
  const as = (role: SupportedTestRole) => ({ Authorization: `Bearer ${tokens.get(role)}` });
  const produitIds: number[] = [];
  const factureIds: number[] = [];

  beforeAll(async () => {
    const { rows: [m] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`C10B-${suffix}`.slice(0, 20), `Boutique 10-B ${suffix}`]
    );
    magId = m.id;
    const { rows: [m2] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`C10B2-${suffix}`.slice(0, 20), `Boutique 10-B bis ${suffix}`]
    );
    mag2Id = m2.id;
    clientId = await TestDB.createTestClient({ nom: `Client 10-B ${suffix}` });
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens.set(f.role, login.body.data.token);
    }
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await removeRoleFixtures(fixtures);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [[magId, mag2Id]]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[magId, mag2Id]]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  const nouveauProduit = async (nom: string, prixAchat: number, stock = 0, locationId = magId) => {
    const res = await request(app).post('/api/produits').set(as('manager')).send({
      nom: `${nom} ${suffix}`, prix_achat: prixAchat, prix_vente: 200000,
      ...(stock > 0 ? { initial_stock: stock, location_id: locationId } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    produitIds.push(res.body.data.id);
    return res.body.data.id as number;
  };
  const site = async (produitId: number, locationId = magId) => {
    const { rows } = await pool.query(
      'SELECT quantite, cmp::float AS cmp, valeur_stock::float AS valeur FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows[0] as { quantite: number; cmp: number; valeur: number };
  };
  const fiche = async (produitId: number) =>
    (await request(app).get(`/api/produits/${produitId}`).set(as('manager'))).body.data;
  const corriger = (produitId: number, body: Record<string, unknown>, role: SupportedTestRole = 'manager') =>
    request(app).post(`/api/produits/${produitId}/corriger-cout`).set(as(role)).send(body);

  it('D3 : 20 pièces à 10 000 corrigées à 1 000, puis 20 reçues à 1 000 → coût 1 000, valeur 40 000', async () => {
    const id = await nouveauProduit('Produit D3', 10000, 20);
    expect(await site(id)).toMatchObject({ quantite: 20, cmp: 10000, valeur: 200000 });
    expect((await fiche(id)).cout_modifiable).toBe(false);

    // Le prix d'achat de la fiche ne se change plus : il ne corrigerait rien.
    const put = await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ prix_achat: 1000 });
    expect(put.status).toBe(409);
    expect(put.body.code).toBe('COUT_VALORISE');
    expect(put.body.error).toMatch(/Corriger le coût/);

    // Aperçu : rien n'est écrit.
    const apercu = await corriger(id, { cout: 1000, motif: 'Faute de saisie : 1 000, pas 10 000', apercu: true });
    expect(apercu.status, JSON.stringify(apercu.body)).toBe(200);
    expect(apercu.body.data).toMatchObject({ apercu: true, quantite: 20, cout_avant: 10000, cout_apres: 1000, valeur_avant: 200000, valeur_apres: 20000, ecart: -180000 });
    expect(await site(id)).toMatchObject({ cmp: 10000, valeur: 200000 });

    const ok = await corriger(id, { cout: 1000, motif: 'Faute de saisie : 1 000, pas 10 000' });
    expect(ok.status).toBe(200);
    expect(await site(id)).toMatchObject({ quantite: 20, cmp: 1000, valeur: 20000 });
    expect(Number((await pool.query('SELECT prix_achat FROM produits WHERE id = $1', [id])).rows[0].prix_achat)).toBe(1000);
    const { rows: [trace] } = await pool.query(
      `SELECT montant::float AS montant, motif, old_values, new_values FROM audit_log
        WHERE table_name = 'produits' AND record_id = $1 AND action = 'corriger_cout'`,
      [id]
    );
    expect(trace).toMatchObject({ montant: -180000, motif: 'Faute de saisie : 1 000, pas 10 000' });
    expect(trace.old_values.valeur_stock).toBe(200000);
    expect(trace.new_values.valeur_stock).toBe(20000);

    await costedStockIn(pool, { produitId: id, locationId: magId, quantite: 20, unitCost: 1000 });
    expect(await site(id)).toMatchObject({ quantite: 40, cmp: 1000, valeur: 40000 });
  });

  it('D4 : prix oublié à la création, complété ensuite → la valeur suit et la réception ne divise plus le coût', async () => {
    const id = await nouveauProduit('Produit D4', 0, 10);
    expect(await site(id)).toMatchObject({ quantite: 10, cmp: 0, valeur: 0 });
    const avant = await fiche(id);
    expect(avant).toMatchObject({ cout_modifiable: true, cout_a_renseigner: true });

    const put = await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ prix_achat: 1000 });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await site(id)).toMatchObject({ quantite: 10, cmp: 1000, valeur: 10000 });
    expect(await fiche(id)).toMatchObject({ cout_modifiable: false, cout_a_renseigner: false });

    await costedStockIn(pool, { produitId: id, locationId: magId, quantite: 10, unitCost: 1000 });
    expect(await site(id)).toMatchObject({ quantite: 20, cmp: 1000, valeur: 20000 });
  });

  it('D5 : enregistrer la fiche sans toucher au coût le laisse au centime ; le même coût renvoyé est ignoré', async () => {
    const id = await nouveauProduit('Produit D5', 1000, 9);
    await pool.query('UPDATE stock_par_location SET cmp = 127688.89 WHERE produit_id = $1 AND location_id = $2', [id, magId]);
    const coutAvant = Number((await pool.query('SELECT prix_achat FROM produits WHERE id = $1', [id])).rows[0].prix_achat);
    expect(coutAvant).toBe(127688.89);

    const description = await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ description: 'Nouvelle description' });
    expect(description.status).toBe(200);
    // Un ancien formulaire renvoie le même coût : ignoré, pas refusé.
    const memeCout = await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ prix_achat: 127688.89, nom: `Produit D5 renommé ${suffix}` });
    expect(memeCout.status, JSON.stringify(memeCout.body)).toBe(200);
    // L'arrondi de l'ancien formulaire (127 689) est un autre coût : refusé.
    const arrondi = await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ prix_achat: 127689 });
    expect(arrondi.status).toBe(409);
    expect(await site(id)).toMatchObject({ cmp: 127688.89 });
    expect(Number((await pool.query('SELECT prix_achat FROM produits WHERE id = $1', [id])).rows[0].prix_achat)).toBe(127688.89);
  });

  it('If-Match : une vente ou une réception ne périme pas la fiche ; une autre modification, si (409)', async () => {
    const id = await nouveauProduit('Produit version', 1000, 10);
    const ouverte = (await fiche(id)).updated_at as string;

    const vente = await request(app).post('/api/factures').set(as('admin')).send({
      tiers_id: clientId, location_id: magId, lignes: [{ produit_id: id, quantite: 2, prix_unitaire: 200000 }],
    });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.id);
    // Réception à un autre coût : le trigger recopie le CMP dans le prix d'achat.
    await costedStockIn(pool, { produitId: id, locationId: magId, quantite: 8, unitCost: 3000 });
    expect((await fiche(id)).updated_at).toBe(ouverte);

    const premier = await request(app).put(`/api/produits/${id}`).set(as('manager')).set('If-Match', `"${ouverte}"`).send({ nom: `Version A ${suffix}` });
    expect(premier.status, JSON.stringify(premier.body)).toBe(200);
    // Le second poste avait ouvert la fiche au même moment.
    const second = await request(app).put(`/api/produits/${id}`).set(as('admin')).set('If-Match', ouverte).send({ nom: `Version B ${suffix}` });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('PRODUIT_MODIFIE');
    expect((await fiche(id)).nom).toBe(`Version A ${suffix}`);

    const illisible = await request(app).put(`/api/produits/${id}`).set(as('manager')).set('If-Match', 'hier').send({ nom: 'x' });
    expect(illisible.status).toBe(400);
    // Sans en-tête (clients de l'API, scripts) : pas de contrôle.
    expect((await request(app).put(`/api/produits/${id}`).set(as('manager')).send({ stock_min: 3 })).status).toBe(200);
  });

  it('droits : seuls le gérant et l’admin corrigent un coût ; motif et coût obligatoires', async () => {
    const id = await nouveauProduit('Produit droits', 1000, 2);
    for (const role of ['magasin_staff', 'caissier', 'depot_staff', 'viewer'] as const) {
      expect((await corriger(id, { cout: 900, motif: 'Essai de droits' }, role)).status, role).toBe(403);
    }
    expect((await corriger(id, { cout: 900 })).status).toBe(400);
    // L'aperçu n'écrit rien : pas de motif exigé.
    expect((await corriger(id, { cout: 900, apercu: true })).status).toBe(200);
    expect((await corriger(id, { cout: 0, motif: 'Coût nul' })).status).toBe(400);
    expect((await corriger(id, { cout: 900, motif: 'Nouveau tarif fournisseur' }, 'admin')).status).toBe(200);
    expect(await site(id)).toMatchObject({ cmp: 900, valeur: 1800 });
  });

  it('concurrence : une correction et une réception simultanées donnent le même résultat dans les deux ordres', async () => {
    for (let essai = 0; essai < 4; essai++) {
      const id = await nouveauProduit(`Produit course ${essai}`, 10000, 20);
      const [correction] = await Promise.all([
        corriger(id, { cout: 1000, motif: 'Faute de saisie' }),
        costedStockIn(pool, { produitId: id, locationId: magId, quantite: 20, unitCost: 1000 }),
      ]);
      expect(correction.status, JSON.stringify(correction.body)).toBe(200);
      expect(await site(id)).toMatchObject({ quantite: 40, cmp: 1000, valeur: 40000 });
    }
  });

  it('le coût d’une vente est le CMP du site qui vend, pas celui du dernier site modifié', async () => {
    const id = await nouveauProduit('Produit deux sites', 1000, 5, magId);
    await costedStockIn(pool, { produitId: id, locationId: mag2Id, quantite: 5, unitCost: 3000 });
    await costedStockIn(pool, { produitId: id, locationId: mag2Id, quantite: 5, unitCost: 5000 });
    // Le dernier site modifié (CMP 4 000) a recopié son coût dans le prix d'achat.
    expect(Number((await pool.query('SELECT prix_achat FROM produits WHERE id = $1', [id])).rows[0].prix_achat)).toBe(4000);

    const vente = await request(app).post('/api/factures').set(as('admin')).send({
      tiers_id: clientId, location_id: magId, lignes: [{ produit_id: id, quantite: 1, prix_unitaire: 200000 }],
    });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.id);
    const { rows: [l] } = await pool.query(
      `SELECT prix_achat_unitaire::float AS cout FROM document_lignes WHERE document_type = 'facture' AND document_id = $1`,
      [vente.body.data.id]
    );
    expect(l.cout).toBe(1000);
  });

  it('D6 : un produit en stock ne se supprime pas ; à 0, si', async () => {
    const id = await nouveauProduit('Produit D6', 50000, 10);
    const refus = await request(app).delete(`/api/produits/${id}`).set(as('manager'));
    expect(refus.status).toBe(409);
    expect(refus.body.code).toBe('PRODUIT_EN_STOCK');
    expect(refus.body.error).toMatch(/encore 10 pièces en stock \(10 à Boutique 10-B/);
    expect((await pool.query('SELECT deleted_at FROM produits WHERE id = $1', [id])).rows[0].deleted_at).toBeNull();
    expect(await site(id)).toMatchObject({ quantite: 10, valeur: 500000 });

    const vide = await nouveauProduit('Produit D6 vide', 50000);
    expect((await request(app).delete(`/api/produits/${vide}`).set(as('manager'))).status).toBe(200);
  });
});
