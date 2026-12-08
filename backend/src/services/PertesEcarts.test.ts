import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lots 15-D et 12-F : la démarque chiffrée.
 *
 * D3 (fiche 15) : une perte de 3 et un inventaire à −1 sortaient 6 363,64 F de
 * marchandise, 2 articles retrouvés en rentraient 3 181,82 ; le compte de
 * résultat n'en disait rien (coût des ventes seul). D7 (fiche 12) : aucune
 * réponse à « combien j'ai perdu » — seule la valeur nette d'un inventaire
 * s'affichait, et un « Ajuster » n'avait de valeur nulle part.
 *
 * Une seule définition (`DEMARQUE_SQL`) : pertes, corrections motivées et
 * écarts d'inventaire, à la valeur figée du mouvement (15-C). Le stock initial
 * d'un produit n'en est pas.
 */
describe('Pertes et écarts (lots 15-D, 12-F)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let locA: number;
  let locB: number;
  let nomA: string;
  let p1: number; // coût moyen 1 590,91 (la suite de la fiche 15)
  let p2: number; // 1 000
  let p4: number; // 2 500
  let p1Nom: string;
  const produitsApi: number[] = [];
  let jour: string;
  let veille: string;
  let fixtures: RoleFixture[] = [];
  const tokens: Record<string, string> = {};

  const pertes = (query: Record<string, string | number>, jeton = token) =>
    request(app).get('/api/reports/pertes').query(query).set({ Authorization: `Bearer ${jeton}` });
  const pnl = async () => {
    const r = await request(app).get('/api/reports/pnl').query({ date_debut: jour, date_fin: jour }).set(auth());
    expect(r.status).toBe(200);
    return r.body.data;
  };
  const mouvement = (produitId: number, body: Record<string, unknown>) =>
    request(app).post(`/api/produits/${produitId}/mouvements`).set(auth()).send(body);
  const inventaire = async (locationId: number, comptes: Array<[number, number]>) => {
    const cree = await request(app).post('/api/inventaires').set(auth()).send({ location_id: locationId });
    expect(cree.status).toBe(201);
    const id = cree.body.data.id;
    for (const [produitId, quantite] of comptes) {
      const c = await request(app).post(`/api/inventaires/${id}/comptages`).set(auth()).send({ produit_id: produitId, quantite });
      expect(c.status).toBe(200);
    }
    const v = await request(app).post(`/api/inventaires/${id}/valider`).set(auth()).send({});
    expect(v.status).toBe(200);
    return { id, numero: v.body.data?.numero ?? cree.body.data.numero };
  };

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: dates } = await pool.query(`SELECT CURRENT_DATE::text AS jour, (CURRENT_DATE - 1)::text AS veille`);
    jour = dates[0].jour;
    veille = dates[0].veille;
    nomA = `MAG pertes A ${suffix}`;
    const a = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`PEA-${suffix}`.slice(0, 20), nomA]
    );
    locA = a.rows[0].id;
    const b = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'depot', true) RETURNING id`,
      [`PEB-${suffix}`.slice(0, 20), `Dépôt pertes B ${suffix}`]
    );
    locB = b.rows[0].id;
    p1Nom = `Disque pertes ${suffix}`;
    p1 = await TestDB.createTestProduct({ reference: `TEST-PE1-${suffix}`, nom: p1Nom, prix_vente: 2500, stock: 0 });
    p2 = await TestDB.createTestProduct({ reference: `TEST-PE2-${suffix}`, nom: `Câble pertes ${suffix}`, prix_vente: 1500, stock: 0 });
    p4 = await TestDB.createTestProduct({ reference: `TEST-PE4-${suffix}`, nom: `Souris pertes ${suffix}`, prix_vente: 4000, stock: 0 });
    await costedStockIn(pool, { produitId: p1, locationId: locA, quantite: 11, unitCost: 1590.91 });
    await costedStockIn(pool, { produitId: p2, locationId: locB, quantite: 5, unitCost: 1000 });
    await costedStockIn(pool, { produitId: p4, locationId: locB, quantite: 2, unitCost: 2500 });
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const l = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens[f.role] = l.body.data.token;
    }
  });

  afterAll(async () => {
    try {
      const ids = [p1, p2, p4, ...produitsApi];
      await pool.query('DELETE FROM inventaires WHERE location_id = ANY($1::int[])', [[locA, locB]]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [[locA, locB]]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[locA, locB]]);
      await removeRoleFixtures(fixtures);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('deux emplacements neufs : aucune perte, aucun écart', async () => {
    const r = await pertes({ date_debut: jour, date_fin: jour, location_id: locA });
    expect(r.status).toBe(200);
    expect(r.body.data.totaux).toMatchObject({ manquants: 0, surplus: 0, net: 0, mouvements: 0, sans_valeur: 0 });
    expect(r.body.data.lignes).toEqual([]);
    expect(r.body.data.plus_grosse_perte).toBeNull();
  });

  it('la suite de la fiche 15 : 6 363,64 sortis, 3 181,82 retrouvés, −3 181,82 net ; le compte de résultat les déduit', async () => {
    const avant = await pnl();

    // Perte −3 (casse), inventaire −1, deux articles retrouvés.
    expect((await mouvement(p1, { location_id: locA, type_mouvement: 'perte', quantite: -3, motif_code: 'casse' })).status).toBe(201);
    const inv = await inventaire(locA, [[p1, 7]]);
    expect((await mouvement(p1, { location_id: locA, type_mouvement: 'ajustement', quantite: 2, motif_code: 'trouve' })).status).toBe(201);
    // Le stock initial d'un produit n'est ni une perte ni un surplus.
    const cree = await request(app)
      .post('/api/produits')
      .set(auth())
      .send({ nom: `Stock initial pertes ${suffix}`, prix_achat: 3000, prix_vente: 4000, initial_stock: 6, location_id: locA });
    expect(cree.status).toBe(201);
    produitsApi.push(cree.body.data.id);

    const r = await pertes({ date_debut: jour, date_fin: jour, location_id: locA });
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.totaux).toEqual({
      manquants: -6363.64,
      surplus: 3181.82,
      net: -3181.82,
      quantite_manquante: 4,
      quantite_surplus: 2,
      mouvements: 3,
      sans_valeur: 0,
    });
    const parMotif = Object.fromEntries(d.par_motif.map((m: any) => [m.motif, m]));
    expect(Object.keys(parMotif).sort()).toEqual(['casse', 'inventaire', 'trouve']);
    expect(parMotif.casse).toMatchObject({ mouvements: 1, manquants: -4772.73, surplus: 0, net: -4772.73 });
    expect(parMotif.inventaire).toMatchObject({ mouvements: 1, manquants: -1590.91, surplus: 0, net: -1590.91 });
    expect(parMotif.trouve).toMatchObject({ mouvements: 1, manquants: 0, surplus: 3181.82, net: 3181.82 });
    expect(d.par_produit).toEqual([
      expect.objectContaining({ produit_id: p1, produit: p1Nom, quantite_manquante: 4, quantite_surplus: 2, net: -3181.82 }),
    ]);
    expect(d.par_emplacement).toEqual([expect.objectContaining({ location_id: locA, emplacement: nomA, net: -3181.82 })]);
    expect(d.par_mois).toEqual([{ mois: jour.slice(0, 7), manquants: -6363.64, surplus: 3181.82, net: -3181.82 }]);
    expect(d.par_auteur).toEqual([expect.objectContaining({ mouvements: 3, net: -3181.82 })]);
    expect(d.plus_grosse_perte).toEqual({ produit: p1Nom, emplacement: nomA, manquants: -6363.64 });
    // Chaque mouvement, avec sa pièce et qui l'a compté pour un inventaire.
    expect(d.lignes).toHaveLength(3);
    const ligneInv = d.lignes.find((l: any) => l.motif === 'inventaire');
    expect(ligneInv).toMatchObject({ piece: inv.numero, quantite: -1, valeur: -1590.91, cout_unitaire: 1590.91 });
    expect(ligneInv.compteurs).toBeTruthy();
    expect(d.lignes.find((l: any) => l.motif === 'casse')).toMatchObject({ quantite: -3, valeur: -4772.73, compteurs: null });

    // Compte de résultat du jour : la marge après pertes.
    const apres = await pnl();
    expect(Number(apres.pertes_ecarts) - Number(avant.pertes_ecarts)).toBeCloseTo(-3181.82, 2);
    expect(Number(apres.marge_apres_pertes)).toBeCloseTo(Number(apres.marge_brute) + Number(apres.pertes_ecarts), 2);
    // La marge brute ne bouge pas : une perte n'est pas une vente.
    expect(Number(apres.marge_brute)).toBeCloseTo(Number(avant.marge_brute), 2);
  });

  it('un « Ajuster » vol est compté ; l’inventaire validé montre manquants et surplus séparés, égaux au rapport', async () => {
    expect((await mouvement(p2, { location_id: locB, type_mouvement: 'perte', quantite: -1, motif_code: 'vol' })).status).toBe(201);
    const inv = await inventaire(locB, [
      [p2, 3],
      [p4, 3],
    ]);

    const entete = await request(app).get(`/api/inventaires/${inv.id}`).set(auth());
    expect(entete.status).toBe(200);
    expect(entete.body.data).toMatchObject({ valeur_manquants: -1000, valeur_surplus: 2500, valeur_ecart: 1500 });

    const r = await pertes({ date_debut: jour, date_fin: jour, location_id: locB });
    const d = r.body.data;
    expect(d.totaux).toMatchObject({ manquants: -2000, surplus: 2500, net: 500, mouvements: 3 });
    const parMotif = Object.fromEntries(d.par_motif.map((m: any) => [m.motif, m]));
    expect(parMotif.vol).toMatchObject({ mouvements: 1, manquants: -1000, net: -1000 });
    expect(parMotif.inventaire).toMatchObject({ mouvements: 2, manquants: -1000, surplus: 2500, net: 1500 });
    // L'en-tête de l'inventaire = ses lignes au rapport.
    const lignesInv = d.lignes.filter((l: any) => l.piece === inv.numero);
    const somme = (xs: any[]) => Math.round(xs.reduce((s, l) => s + l.valeur, 0) * 100) / 100;
    expect(somme(lignesInv.filter((l: any) => l.valeur < 0))).toBe(entete.body.data.valeur_manquants);
    expect(somme(lignesInv.filter((l: any) => l.valeur > 0))).toBe(entete.body.data.valeur_surplus);
  });

  it('la période compte toute la journée, et rien hors d’elle ; sans emplacement, tous les sites', async () => {
    const hier = await pertes({ date_debut: veille, date_fin: veille, location_id: locA });
    expect(hier.status).toBe(200);
    expect(hier.body.data.totaux).toMatchObject({ manquants: 0, surplus: 0, net: 0, mouvements: 0 });

    const tous = await pertes({ date_debut: jour, date_fin: jour });
    expect(tous.status).toBe(200);
    const sites = Object.fromEntries(tous.body.data.par_emplacement.map((e: any) => [e.location_id, e.net]));
    expect(sites[locA]).toBe(-3181.82);
    expect(sites[locB]).toBe(500);
  });

  it('réservé au gérant et à l’admin ; une période ou un emplacement mal écrits → 400', async () => {
    for (const f of fixtures) {
      const r = await pertes({ date_debut: jour, date_fin: jour }, tokens[f.role]);
      expect(r.status, f.role).toBe(['admin', 'manager'].includes(f.role) ? 200 : 403);
    }
    expect((await pertes({ date_debut: '2026-13-01', date_fin: jour })).status).toBe(400);
    expect((await pertes({ date_debut: jour, date_fin: veille })).status).toBe(400);
    expect((await pertes({ date_debut: jour, date_fin: jour, location_id: 'abc' })).status).toBe(400);
  });
});
