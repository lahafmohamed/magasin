import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { returnService } from './ReturnService';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Lot 15-A : une seule valeur du stock (migration 125, `valeur_stock_au_cout`).
 *
 * Parcours de la fiche 15 (section 3), produit à 2 000 :
 *   réception 10 à 1 000, réception 10 à 1 500 (MAG-1 : 20 × 1 250),
 *   vente de 4, retour de 1 approuvé, transfert de 5 vers MAG-2,
 *   réception 10 à 2 000 à MAG-1 → MAG-1 22 × 1 590,91, MAG-2 5 × 1 250.
 * La page, les Rapports et l'accueil consolidé disent 41 250,02 ; les Rapports
 * disaient 42 954,57 (27 × 1 590,91, le prix d'achat du dernier site).
 */
describe('Une seule valeur du stock (lot 15-A)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let mag1: number;
  let mag2: number;
  let produitId: number;
  let supprime: number;
  let tiersId: number;
  const factureIds: number[] = [];
  const retourIds: number[] = [];
  const transferIds: number[] = [];

  /** Les trois lecteurs, plus la fonction par site. */
  async function lire() {
    const page = await request(app).get('/api/produits/stock-valuation').set(auth());
    const rapports = await request(app).get('/api/reports/dashboard').set(auth());
    const accueil = await request(app).get('/api/reports/consolidated').set(auth());
    expect(page.status).toBe(200);
    expect(rapports.status).toBe(200);
    expect(accueil.status).toBe(200);
    const fn = await pool.query('SELECT valeur_stock_au_cout() AS tout, valeur_stock_au_cout($1) AS m1, valeur_stock_au_cout($2) AS m2', [
      mag1,
      mag2,
    ]);
    return {
      page: Number(page.body.data.valeur_achat),
      rapports: Number(rapports.body.data.valeur_stock.valeur),
      accueil: Number(accueil.body.data.stock.valeur_stock),
      fonction: Number(fn.rows[0].tout),
      mag1: Number(fn.rows[0].m1),
      mag2: Number(fn.rows[0].m2),
      rotation: rapports.body.data.taux_rotation,
    };
  }

  const centimes = (n: number) => Math.round(n * 100);
  let avant: Awaited<ReturnType<typeof lire>>;

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES
         ($1, $3, 'magasin', true), ($2, $4, 'magasin', true) RETURNING id`,
      [`VS1-${suffix}`.slice(0, 20), `VS2-${suffix}`.slice(0, 20), `MAG-1 valeur ${suffix}`, `MAG-2 valeur ${suffix}`]
    );
    [mag1, mag2] = rows.map((r) => r.id);
    tiersId = await TestDB.createTestClient({ nom: `Client valeur ${suffix}` });
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-VS-${suffix}`, nom: `Produit 24 ${suffix}`, prix_vente: 2000, stock: 0 });
    supprime = await TestDB.createTestProduct({ reference: `TEST-REF-VSD-${suffix}`, nom: `Supprimé ${suffix}`, prix_vente: 2000, stock: 0 });
    avant = await lire();
  });

  afterAll(async () => {
    try {
      await pool.query('UPDATE stock_locations SET actif = true WHERE id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM stock_transfer_lignes WHERE transfer_id = ANY($1::int[])', [transferIds]);
      await pool.query('UPDATE mouvements_stock SET transfer_id = NULL WHERE transfer_id = ANY($1::int[])', [transferIds]);
      await pool.query('DELETE FROM stock_transfers WHERE id = ANY($1::int[])', [transferIds]);
      await pool.query('DELETE FROM retour_lignes WHERE retour_id = ANY($1::int[])', [retourIds]);
      await pool.query('DELETE FROM retours WHERE id = ANY($1::int[])', [retourIds]);
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [[produitId, supprime]]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [[produitId, supprime]]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [[produitId, supprime]]);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('le parcours de la fiche donne 41 250,02 sur la page, les Rapports et l’accueil', async () => {
    await costedStockIn(pool, { produitId, locationId: mag1, quantite: 10, unitCost: 1000 });
    await costedStockIn(pool, { produitId, locationId: mag1, quantite: 10, unitCost: 1500 });

    const vente = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: tiersId, location_id: mag1, lignes: [{ produit_id: produitId, quantite: 4, prix_unitaire: 2000 }] });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.id);

    const retour = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: vente.body.data.id, produit_id: produitId, quantite: 1, raison: 'defectueux' }],
    });
    retourIds.push(retour.id);
    await returnService.updateStatut(retour.id, 'traite');

    const transfert = await request(app)
      .post('/api/stock-transfers')
      .set(auth())
      .send({ location_source_id: mag1, location_destination_id: mag2, lignes: [{ produit_id: produitId, quantite_demandee: 5 }] });
    expect(transfert.status, JSON.stringify(transfert.body)).toBe(201);
    transferIds.push(transfert.body.data.id);
    expect((await request(app).post(`/api/stock-transfers/${transfert.body.data.id}/complete`).set(auth())).status).toBe(200);

    await costedStockIn(pool, { produitId, locationId: mag1, quantite: 10, unitCost: 2000 });

    const { rows } = await pool.query(
      'SELECT location_id, quantite, cmp::float AS cmp FROM stock_par_location WHERE produit_id = $1 ORDER BY location_id',
      [produitId]
    );
    expect(rows).toEqual([
      { location_id: mag1, quantite: 22, cmp: 1590.91 },
      { location_id: mag2, quantite: 5, cmp: 1250 },
    ]);

    const apres = await lire();
    const hausse = (k: 'page' | 'rapports' | 'accueil' | 'fonction') => (centimes(apres[k]) - centimes(avant[k])) / 100;
    expect(hausse('page')).toBe(41250.02);
    expect(hausse('rapports')).toBe(41250.02);
    expect(hausse('accueil')).toBe(41250.02);
    expect(hausse('fonction')).toBe(41250.02);
    // Par site.
    expect(apres.mag1).toBe(35000.02);
    expect(apres.mag2).toBe(6250);
    const accueilMag2 = await request(app).get('/api/reports/consolidated').query({ magasin_id: mag2 }).set(auth());
    expect(Number(accueilMag2.body.data.stock.valeur_stock)).toBe(6250);
    // Le taux de rotation, lu par aucun écran, n'est plus servi.
    expect(apres.rotation).toBeUndefined();
  });

  it('la liste et son export : valeur et coût moyen du site filtré, sinon de tous', async () => {
    const tous = await request(app).get('/api/produits').query({ search: `TEST-REF-VS-${suffix}` }).set(auth());
    const ligne = tous.body.data.find((p: any) => p.id === produitId);
    expect(ligne).toMatchObject({ stock: 27, valeur_stock: 41250.02, cout_moyen: 1527.78 });

    const auSite = await request(app)
      .get('/api/produits')
      .query({ search: `TEST-REF-VS-${suffix}`, location_id: mag1 })
      .set(auth());
    expect(auSite.body.data.find((p: any) => p.id === produitId)).toMatchObject({
      stock: 22,
      valeur_stock: 35000.02,
      cout_moyen: 1590.91,
    });
  });

  it('un emplacement désactivé et un produit supprimé ne comptent plus, nulle part', async () => {
    await costedStockIn(pool, { produitId: supprime, locationId: mag1, quantite: 3, unitCost: 1000 });
    const avecSupprime = await lire();
    await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [supprime]);
    const sansSupprime = await lire();
    for (const k of ['page', 'rapports', 'accueil', 'fonction'] as const) {
      expect((centimes(avecSupprime[k]) - centimes(sansSupprime[k])) / 100, k).toBe(3000);
    }

    // MAG-2 désactivé : ses 6 250 sortent des trois lecteurs et de la liste.
    await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [mag2]);
    const sansMag2 = await lire();
    for (const k of ['page', 'rapports', 'accueil', 'fonction'] as const) {
      expect((centimes(sansSupprime[k]) - centimes(sansMag2[k])) / 100, k).toBe(6250);
    }
    const liste = await request(app).get('/api/produits').query({ search: `TEST-REF-VS-${suffix}` }).set(auth());
    expect(liste.body.data.find((p: any) => p.id === produitId)).toMatchObject({ stock: 22, valeur_stock: 35000.02 });

    // Stock bas : la tuile du tableau de bord et les suggestions d'achat
    // additionnaient encore le stock de MAG-2 (22 + 5 = 27 > 25 : pas bas),
    // la liste filtrée non (22 ≤ 25 : bas) — deux chiffres pour une question.
    await pool.query('UPDATE produits SET stock_min = 25 WHERE id = $1', [produitId]);
    const bas = await request(app).get('/api/produits').query({ low_stock: 'true', limit: 1000 }).set(auth());
    const stats = await request(app).get('/api/factures/stats').set(auth());
    expect(bas.body.data.map((p: any) => p.id)).toContain(produitId);
    expect(bas.body.pagination.total).toBe(Number(stats.body.data.alertes_stock));
    const suggestions = await request(app).get('/api/produits/reorder-suggestions').set(auth());
    expect(suggestions.body.data.find((s: any) => s.produit_id === produitId)).toMatchObject({ stock: 22 });
    await pool.query('UPDATE produits SET stock_min = 0 WHERE id = $1', [produitId]);
    await pool.query('UPDATE stock_locations SET actif = true WHERE id = $1', [mag2]);
  });

  it('le dépôt ne reçoit ni valeur ni coût moyen dans la liste', async () => {
    const { createRoleFixtures, removeRoleFixtures } = await import('../test/roleFixtures');
    const fixtures = await createRoleFixtures();
    try {
      const depot = fixtures.find((f) => f.role === 'depot_staff')!;
      const login = await request(app).post('/api/auth/login').send({ username: depot.username, password: depot.password });
      const res = await request(app)
        .get('/api/produits')
        .query({ search: `TEST-REF-VS-${suffix}` })
        .set({ Authorization: `Bearer ${login.body.data.token}` });
      expect(res.status).toBe(200);
      const ligne = res.body.data.find((p: any) => p.id === produitId);
      expect(ligne).toBeDefined();
      expect(ligne).not.toHaveProperty('valeur_stock');
      expect(ligne).not.toHaveProperty('cout_moyen');
    } finally {
      await removeRoleFixtures(fixtures);
    }
  });
});
