import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 12-B : une validation qui dit la vérité.
 *
 * D2 : « Les sortir du stock » affichait la valeur des seules lignes comptées
 * (−517 900) et sortait 25 366 684. L'aperçu rejoue la validation dans une
 * transaction annulée : il ne peut pas diverger du résultat.
 * D13 : un 409 nommait le premier produit à recompter seulement.
 */
describe('Aperçu de validation d’un inventaire (lot 12-B)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const locations: number[] = [];
  const produitIds: number[] = [];
  const factureIds: number[] = [];
  let tiersId: number;
  let fixtures: RoleFixture[] = [];

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    tiersId = await TestDB.createTestClient({ nom: `Client aperçu ${suffix}` });
    fixtures = await createRoleFixtures();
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
      await removeRoleFixtures(fixtures);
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
      [`AP${n}-${suffix}`.slice(0, 20), `Boutique aperçu ${n} ${suffix}`]
    );
    locations.push(rows[0].id);
    return rows[0].id;
  }

  async function produit(loc: number, qty: number, cout: number): Promise<number> {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-AP-${suffix}-${produitIds.length}`,
      nom: `Article aperçu ${produitIds.length}`,
      prix_vente: 9000,
      stock: 0,
    });
    produitIds.push(id);
    if (qty > 0) await costedStockIn(pool, { produitId: id, locationId: loc, quantite: qty, unitCost: cout });
    return id;
  }

  const ouvrir = async (loc: number) => {
    const res = await request(app).post('/api/inventaires').set(auth()).send({ location_id: loc });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id as number;
  };
  const compter = (inv: number, produitId: number, quantite: number) =>
    request(app).post(`/api/inventaires/${inv}/comptages`).set(auth()).send({ produit_id: produitId, quantite, mode: 'fixer' });
  const apercu = (inv: number, nonComptes: 'ignorer' | 'zero') =>
    request(app).get(`/api/inventaires/${inv}/apercu`).query({ non_comptes: nonComptes }).set(auth());
  const valider = (inv: number, nonComptes: 'ignorer' | 'zero') =>
    request(app).post(`/api/inventaires/${inv}/valider`).set(auth()).send({ non_comptes: nonComptes });

  /** Ce qu'une validation écrit : stocks, lignes, mouvements, statut. */
  async function empreinte(inv: number, loc: number) {
    const stocks = await pool.query('SELECT produit_id, quantite, valeur_stock FROM stock_par_location WHERE location_id = $1 ORDER BY produit_id', [loc]);
    const lignes = await pool.query(
      'SELECT produit_id, quantite_comptee, quantite_theorique, ecart_applique, mouvement_id, compte_le FROM inventaire_lignes WHERE inventaire_id = $1 ORDER BY produit_id',
      [inv]
    );
    const mvts = await pool.query('SELECT COUNT(*)::int AS n FROM mouvements_stock WHERE location_id = $1', [loc]);
    const statut = await pool.query('SELECT statut FROM inventaires WHERE id = $1', [inv]);
    return JSON.stringify([stocks.rows, lignes.rows, mvts.rows, statut.rows]);
  }

  const sansApercu = (a: any) => {
    const { non_comptes: _n, a_recompter: _r, ...reste } = a;
    return reste;
  };

  it.each(['ignorer', 'zero'] as const)('aperçu = résultat, au centime (non comptés : %s)', async (mode) => {
    const loc = await emplacement();
    const manque = await produit(loc, 10, 1000.33); // compté 8 : −2 × 1 000,33
    const surplus = await produit(loc, 5, 2499.99); // compté 7 : +2 × 2 499,99
    await produit(loc, 4, 2500); // jamais compté : 4 × 2 500 = 10 000 sortis en « zéro »
    await produit(loc, 3, 1234.56); // jamais compté : 3 × 1 234,56 = 3 703,68
    const inv = await ouvrir(loc);
    expect((await compter(inv, manque, 8)).status).toBe(200);
    expect((await compter(inv, surplus, 7)).status).toBe(200);

    const avant = await empreinte(inv, loc);
    const vu = await apercu(inv, mode);
    expect(vu.status, JSON.stringify(vu.body)).toBe(200);
    // Rien n'est écrit par l'aperçu.
    expect(await empreinte(inv, loc)).toBe(avant);

    expect(vu.body.data.sortie_non_comptes).toEqual({ lignes: 2, unites: 7, valeur: 13703.68 });
    expect(vu.body.data.valeur_surplus).toBe(4999.98);
    if (mode === 'ignorer') {
      expect(vu.body.data).toMatchObject({ lignes_ajustees: 2, unites_en_plus: 2, unites_en_moins: 2, valeur_manquants: -2000.66, valeur_ecart: 2999.32 });
    } else {
      expect(vu.body.data).toMatchObject({ lignes_ajustees: 4, unites_en_plus: 2, unites_en_moins: 9, valeur_manquants: -15704.34, valeur_ecart: -10704.36 });
    }
    expect(vu.body.data.a_recompter).toEqual([]);

    const fait = await valider(inv, mode);
    expect(fait.status, JSON.stringify(fait.body)).toBe(200);
    expect(fait.body.data).toEqual(sansApercu(vu.body.data));
  });

  it('trois produits à recompter : l’aperçu les liste, la validation les nomme tous et n’écrit rien', async () => {
    const loc = await emplacement();
    const ids = [await produit(loc, 5, 1000), await produit(loc, 5, 1000), await produit(loc, 5, 1000)];
    const juste = await produit(loc, 5, 1000);
    const inv = await ouvrir(loc);
    for (const id of ids) expect((await compter(inv, id, 2)).status).toBe(200); // −3 chacun
    expect((await compter(inv, juste, 4)).status).toBe(200);
    // Après le comptage, 4 de chaque partent en vente : il en reste 1, l'écart −3 ne tient plus.
    for (const id of ids) {
      const vente = await request(app)
        .post('/api/factures')
        .set(auth())
        .send({ tiers_id: tiersId, location_id: loc, lignes: [{ produit_id: id, quantite: 4, prix_unitaire: 9000 }] });
      expect(vente.status, JSON.stringify(vente.body)).toBe(201);
      factureIds.push(vente.body.data.id);
    }

    const vu = await apercu(inv, 'ignorer');
    expect(vu.status).toBe(200);
    expect(vu.body.data.a_recompter.map((p: any) => p.produit_id).sort()).toEqual([...ids].sort());
    expect(vu.body.data.a_recompter[0]).toHaveProperty('reference');

    const avant = await empreinte(inv, loc);
    const refus = await valider(inv, 'ignorer');
    expect(refus.status).toBe(409);
    expect(refus.body.code).toBe('RECOMPTAGE_REQUIS');
    expect(refus.body.error).toMatch(/3 produits/);
    expect(refus.body.a_recompter).toHaveLength(3);
    expect(await empreinte(inv, loc)).toBe(avant);
  });

  it('le plus ancien comptage est daté ; un compteur ne voit pas l’aperçu (403)', async () => {
    const loc = await emplacement();
    const a = await produit(loc, 5, 1000);
    const inv = await ouvrir(loc);
    expect((await compter(inv, a, 5)).status).toBe(200);
    await pool.query(`UPDATE inventaire_lignes SET compte_le = CURRENT_TIMESTAMP - INTERVAL '10 days' WHERE inventaire_id = $1`, [inv]);
    const vu = await apercu(inv, 'ignorer');
    const jours = (Date.now() - new Date(vu.body.data.plus_ancien_comptage).getTime()) / 86_400_000;
    expect(Math.round(jours)).toBe(10);

    const vendeur = fixtures.find((f) => f.role === 'magasin_staff')!;
    const login = await request(app).post('/api/auth/login').send({ username: vendeur.username, password: vendeur.password });
    const interdit = await request(app)
      .get(`/api/inventaires/${inv}/apercu`)
      .set({ Authorization: `Bearer ${login.body.data.token}` });
    expect(interdit.status).toBe(403);

    expect((await request(app).get(`/api/inventaires/${inv}/apercu`).query({ non_comptes: 'tout' }).set(auth())).status).toBe(400);
  });
});
