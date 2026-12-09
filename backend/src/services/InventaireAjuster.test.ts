import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Lot 12-A : pas de double correction.
 *
 * D1 : huile 433, comptée 430 ; le gérant retire 3 « casse vue pendant
 * l'inventaire » → la validation donnait 427 (3 bouteilles retirées deux fois).
 * Désormais l'ajustement est refusé tant que l'inventaire est en cours, et la
 * validation donne 430.
 *
 * D6 : « Fixer à » envoie le stock voulu et le stock lu ; le serveur calcule
 * l'écart sur le stock verrouillé et refuse si une vente est passée entre-temps.
 */
describe('Pas de double correction pendant un inventaire (lot 12-A)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const locations: number[] = [];
  const produitIds: number[] = [];
  const factureIds: number[] = [];
  let clientId: number;

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    clientId = await TestDB.createTestClient({ nom: `Client ajuster ${suffix}` });
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM inventaires WHERE location_id = ANY($1::int[])', [locations]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [locations]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [locations]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  async function emplacement(): Promise<number> {
    const n = locations.length;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`AJ${n}-${suffix}`.slice(0, 20), `Boutique ajuster ${n} ${suffix}`]
    );
    locations.push(rows[0].id);
    return rows[0].id;
  }

  async function produit(locationId: number, qty: number, categorie: string | null = null): Promise<number> {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-AJ-${suffix}-${produitIds.length}`,
      nom: `Huile ${produitIds.length}`,
      prix_vente: 2000,
      stock: 0,
    });
    produitIds.push(id);
    if (categorie) await pool.query('UPDATE produits SET categorie = $1 WHERE id = $2', [categorie, id]);
    if (qty > 0) await costedStockIn(pool, { produitId: id, locationId, quantite: qty, unitCost: 1099.84 });
    return id;
  }

  const stockA = async (produitId: number, locationId: number) =>
    Number(
      (
        await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [
          produitId,
          locationId,
        ])
      ).rows[0]?.quantite ?? 0
    );

  const ouvrir = async (locationId: number, categorie?: string) => {
    const res = await request(app)
      .post('/api/inventaires')
      .set(auth())
      .send({ location_id: locationId, ...(categorie ? { categorie } : {}) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: number; numero: string };
  };

  const ajuster = (produitId: number, body: Record<string, unknown>) =>
    request(app).post(`/api/produits/${produitId}/mouvements`).set(auth()).send({ motif_code: body.type_mouvement === 'perte' ? 'casse' : 'erreur', raison: 'Casse vue en rayon', ...body });

  const vendre = async (produitId: number, locationId: number, quantite: number) => {
    const res = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: clientId, location_id: locationId, lignes: [{ produit_id: produitId, quantite, prix_unitaire: 2000 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    factureIds.push(res.body.data.id);
  };

  it('D1 : la casse se corrige dans l’inventaire, une seule fois — validation à 430', async () => {
    const loc = await emplacement();
    const huile = await produit(loc, 433);
    const inv = await ouvrir(loc);

    const compte = await request(app)
      .post(`/api/inventaires/${inv.id}/comptages`)
      .set(auth())
      .send({ produit_id: huile, quantite: 430, mode: 'fixer' });
    expect(compte.status, JSON.stringify(compte.body)).toBe(200);

    // Retirer 3 « casse vue pendant l'inventaire » : refusé, l'inventaire est nommé.
    const retrait = await ajuster(huile, { type_mouvement: 'ajustement', quantite: -3, location_id: loc });
    expect(retrait.status).toBe(409);
    expect(retrait.body.code).toBe('INVENTAIRE_EN_COURS');
    expect(retrait.body.inventaire_id).toBe(inv.id);
    expect(retrait.body.error).toContain(inv.numero);

    // Une perte aussi, et l'ancienne route PATCH /stock aussi.
    expect((await ajuster(huile, { type_mouvement: 'perte', quantite: -3, location_id: loc })).status).toBe(409);
    const patch = await request(app)
      .patch(`/api/produits/${huile}/stock`)
      .set(auth())
      .send({ motif_code: 'erreur', quantite: -3, location_id: loc, raison: 'Casse' });
    expect(patch.status).toBe(409);
    expect(await stockA(huile, loc)).toBe(433);

    const valide = await request(app).post(`/api/inventaires/${inv.id}/valider`).set(auth()).send({});
    expect(valide.status, JSON.stringify(valide.body)).toBe(200);
    expect(await stockA(huile, loc)).toBe(430);

    // Inventaire validé : l'ajustement redevient possible.
    expect((await ajuster(huile, { type_mouvement: 'ajustement', quantite: -1, location_id: loc })).status).toBe(201);
    expect(await stockA(huile, loc)).toBe(429);
  });

  it('inventaire tournant : hors catégorie accepté ; dans la catégorie ou ajouté à la feuille refusé', async () => {
    const loc = await emplacement();
    const cat = `Huiles ${suffix}`;
    const dansCat = await produit(loc, 20, cat);
    const horsCat = await produit(loc, 20, `Savons ${suffix}`);
    // De la catégorie, sans stock ici : absent de la feuille à l'ouverture.
    const ajouteALaFeuille = await produit(loc, 0, cat);
    await pool.query('UPDATE produits SET code_barre = $1 WHERE id = $2', [`AJ-${suffix}`, ajouteALaFeuille]);
    await pool.query('UPDATE produits SET code_barre = $1 WHERE id = $2', [`AJH-${suffix}`, horsCat]);
    const inv = await ouvrir(loc, cat);

    expect((await ajuster(dansCat, { type_mouvement: 'ajustement', quantite: -1, location_id: loc })).status).toBe(409);
    expect((await ajuster(horsCat, { type_mouvement: 'ajustement', quantite: -1, location_id: loc })).status).toBe(201);

    // Trouvé en rayon, scanné : il entre dans la feuille, donc dans l'inventaire.
    const scan = await request(app)
      .post(`/api/inventaires/${inv.id}/comptages`)
      .set(auth())
      .send({ code: `AJ-${suffix}`, quantite: 1, mode: 'ajouter' });
    expect(scan.status, JSON.stringify(scan.body)).toBe(200);
    expect((await ajuster(ajouteALaFeuille, { type_mouvement: 'ajustement', quantite: 2, location_id: loc })).status).toBe(409);

    // Lot 2 : d'une autre catégorie, il n'entre pas dans la feuille (422) et reste ajustable.
    const horsScan = await request(app)
      .post(`/api/inventaires/${inv.id}/comptages`)
      .set(auth())
      .send({ code: `AJH-${suffix}`, quantite: 1, mode: 'ajouter' });
    expect(horsScan.status, JSON.stringify(horsScan.body)).toBe(422);
    expect(horsScan.body.code).toBe('PRODUIT_HORS_CATEGORIE');
    expect((await ajuster(horsCat, { type_mouvement: 'ajustement', quantite: -1, location_id: loc })).status).toBe(201);

    // Un autre emplacement n'est pas concerné par l'inventaire de celui-ci.
    const ailleurs = await emplacement();
    await costedStockIn(pool, { produitId: dansCat, locationId: ailleurs, quantite: 5, unitCost: 1099.84 });
    expect((await ajuster(dansCat, { type_mouvement: 'ajustement', quantite: -1, location_id: ailleurs })).status).toBe(201);

    await request(app).post(`/api/inventaires/${inv.id}/annuler`).set(auth()).send({});
  });

  it('une vente pendant l’inventaire reste permise', async () => {
    const loc = await emplacement();
    const id = await produit(loc, 10);
    await ouvrir(loc);
    await vendre(id, loc, 2);
    expect(await stockA(id, loc)).toBe(8);
  });

  it('« Fixer à » : écart calculé sur le serveur, 409 si une vente est passée depuis l’ouverture', async () => {
    const loc = await emplacement();
    const id = await produit(loc, 10);

    // La fenêtre s'ouvre sur 10 ; une vente passe ; le gérant fixe à 7.
    await vendre(id, loc, 1);
    const perime = await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 7, stock_lu: 10, location_id: loc });
    expect(perime.status).toBe(409);
    expect(perime.body.code).toBe('STOCK_MODIFIE');
    expect(perime.body.stock_actuel).toBe(9);
    expect(perime.body.error).toMatch(/passé de 10 à 9/);
    expect(await stockA(id, loc)).toBe(9);

    // Relu à 9 : l'écart est −2, écrit comme tel dans l'historique.
    const fixe = await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 7, stock_lu: 9, location_id: loc });
    expect(fixe.status, JSON.stringify(fixe.body)).toBe(201);
    expect(fixe.body.data.stock).toBe(7);
    const mvt = await pool.query('SELECT quantite, stock_avant, stock_apres FROM mouvements_stock WHERE id = $1', [
      fixe.body.data.mouvement_id,
    ]);
    expect(mvt.rows[0]).toMatchObject({ quantite: -2, stock_avant: 9, stock_apres: 7 });

    // Déjà au bon chiffre : rien à écrire.
    const inchange = await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 7, stock_lu: 7, location_id: loc });
    expect(inchange.status).toBe(422);
    expect(inchange.body.code).toBe('STOCK_INCHANGE');

    // Produit jamais rangé ici : stock lu 0, fixé à 4.
    const autre = await emplacement();
    const neuf = await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 4, stock_lu: 0, location_id: autre });
    expect(neuf.status, JSON.stringify(neuf.body)).toBe(201);
    expect(await stockA(id, autre)).toBe(4);
  });

  it('« Fixer à » : forme du corps vérifiée', async () => {
    const loc = await emplacement();
    const id = await produit(loc, 5);
    // Sans stock lu, avec une quantité en plus, ou par une perte : 400.
    expect((await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 3, location_id: loc })).status).toBe(400);
    expect(
      (await ajuster(id, { type_mouvement: 'ajustement', fixer_a: 3, stock_lu: 5, quantite: -2, location_id: loc })).status
    ).toBe(400);
    expect((await ajuster(id, { type_mouvement: 'perte', fixer_a: 3, stock_lu: 5, location_id: loc })).status).toBe(400);
    expect((await ajuster(id, { type_mouvement: 'ajustement', fixer_a: -1, stock_lu: 5, location_id: loc })).status).toBe(400);
    expect((await ajuster(id, { type_mouvement: 'ajustement', location_id: loc })).status).toBe(400);
    // L'ancienne route accepte aussi « Fixer à ».
    const patch = await request(app)
      .patch(`/api/produits/${id}/stock`)
      .set(auth())
      .send({ motif_code: 'erreur', fixer_a: 2, stock_lu: 5, location_id: loc, raison: 'Recomptage' });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect(await stockA(id, loc)).toBe(2);
  });
});
