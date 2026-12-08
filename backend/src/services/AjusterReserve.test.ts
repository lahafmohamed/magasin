import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 12-D/1 : « Ajuster » réservé, motivé, chiffré.
 *
 * D5 (fiche 12) : le dépôt ajustait le stock de MAG-1 (+1, 200) et passait une
 * fausse « vente » (`POST /produits/7/mouvements`, 201). Désormais : correction
 * hors inventaire au gérant et à l'admin seulement, type `ajustement` ou
 * `perte` seulement, motif choisi dans une liste (casse, vol, périmé, erreur,
 * consommation, don, article retrouvé), coût figé par 15-C.
 */
describe('Ajuster : réservé, motivé, chiffré (lot 12-D/1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let mag1: number;
  let produitId: number;
  let fixtures: RoleFixture[] = [];
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`AJ1-${suffix}`.slice(0, 20), `MAG-1 ajuster ${suffix}`]
    );
    mag1 = rows[0].id;
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-AJ-${suffix}`, nom: `Huile ajuster ${suffix}`, prix_vente: 1500, stock: 0 });
    await costedStockIn(pool, { produitId, locationId: mag1, quantite: 20, unitCost: 1000 });
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const l = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens[f.role] = l.body.data.token;
    }
  });

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM inventaires WHERE location_id = $1', [mag1]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM produits WHERE id = $1', [produitId]);
      await pool.query('DELETE FROM magasins WHERE location_id = $1', [mag1]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [mag1]);
      await removeRoleFixtures(fixtures);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  const stock = async () =>
    Number((await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, mag1])).rows[0].quantite);
  const nbMouvements = async () =>
    Number((await pool.query('SELECT count(*) AS n FROM mouvements_stock WHERE produit_id = $1', [produitId])).rows[0].n);
  const mouvement = (body: Record<string, unknown>, jeton = token) =>
    request(app)
      .post(`/api/produits/${produitId}/mouvements`)
      .set({ Authorization: `Bearer ${jeton}` })
      .send({ location_id: mag1, ...body });
  const ajuster = (body: Record<string, unknown>, jeton = token) =>
    request(app)
      .patch(`/api/produits/${produitId}/stock`)
      .set({ Authorization: `Bearer ${jeton}` })
      .send({ location_id: mag1, ...body });

  it('D5 rejoué : le dépôt, le vendeur, le caissier et le lecteur ne corrigent plus le stock (403), rien n’est écrit', async () => {
    const avant = [await stock(), await nbMouvements()];
    for (const role of ['depot_staff', 'magasin_staff', 'caissier', 'viewer']) {
      expect(tokens[role], role).toBeTruthy();
      expect((await ajuster({ quantite: 1, motif_code: 'trouve' }, tokens[role])).status, role).toBe(403);
      expect((await mouvement({ type_mouvement: 'ajustement', quantite: 1, motif_code: 'trouve' }, tokens[role])).status, role).toBe(403);
      // L'ancienne fausse « vente » du dépôt.
      expect((await mouvement({ type_mouvement: 'vente', quantite: -1, motif_code: 'erreur' }, tokens[role])).status, role).toBe(403);
    }
    expect([await stock(), await nbMouvements()]).toEqual(avant);
  });

  it('plus de fausse vente ni d’entrée par ici ; motif obligatoire et dans la liste (400)', async () => {
    const avant = await nbMouvements();
    const vente = await mouvement({ type_mouvement: 'vente', quantite: -1, motif_code: 'erreur' });
    expect(vente.status).toBe(400);
    expect(JSON.stringify(vente.body)).toMatch(/une vente passe par une facture/);
    expect((await mouvement({ type_mouvement: 'commande', quantite: 5, motif_code: 'trouve' })).status).toBe(400);
    const sansMotif = await mouvement({ type_mouvement: 'ajustement', quantite: -1, raison: 'Cassé' });
    expect(sansMotif.status).toBe(400);
    expect(JSON.stringify(sansMotif.body)).toMatch(/Choisissez le motif/);
    expect((await ajuster({ quantite: -1 })).status).toBe(400);
    // « inventaire » est écrit par la validation d'un inventaire, jamais saisi.
    expect((await mouvement({ type_mouvement: 'ajustement', quantite: -1, motif_code: 'inventaire' })).status).toBe(400);
    expect(await nbMouvements()).toBe(avant);
  });

  it('le motif a un sens : une casse ne fait pas monter le stock, un article retrouvé ne le fait pas baisser', async () => {
    const avant = [await stock(), await nbMouvements()];
    expect((await mouvement({ type_mouvement: 'ajustement', quantite: 2, motif_code: 'casse' })).status).toBe(400);
    expect((await mouvement({ type_mouvement: 'ajustement', quantite: -2, motif_code: 'trouve' })).status).toBe(400);
    // Une perte retire, avec un motif de sortie.
    expect((await mouvement({ type_mouvement: 'perte', quantite: 2, motif_code: 'vol' })).status).toBe(400);
    expect((await mouvement({ type_mouvement: 'perte', quantite: -2, motif_code: 'erreur' })).status).toBe(400);
    // « Fixer à » : le sens n'est connu que du serveur.
    const fixe = await mouvement({ type_mouvement: 'ajustement', fixer_a: avant[0] + 3, stock_lu: avant[0], motif_code: 'casse' });
    expect(fixe.status).toBe(422);
    expect(fixe.body.code).toBe('MOTIF_INCOMPATIBLE');
    expect([await stock(), await nbMouvements()]).toEqual(avant);
  });

  it('une perte motivée garde son motif, sa valeur au coût du site et son auteur ; le gérant corrige aussi', async () => {
    const vol = await mouvement({ type_mouvement: 'perte', quantite: -2, motif_code: 'vol', raison: 'Constaté à l’ouverture' });
    expect(vol.status, JSON.stringify(vol.body)).toBe(201);
    const { rows: [m] } = await pool.query(
      'SELECT type_mouvement, quantite, motif_code, raison, valeur::float AS valeur, cout_unitaire::float AS cout, utilisateur_id FROM mouvements_stock WHERE id = $1',
      [vol.body.data.mouvement_id]
    );
    expect(m).toMatchObject({ type_mouvement: 'perte', quantite: -2, motif_code: 'vol', raison: 'Constaté à l’ouverture', valeur: -2000, cout: 1000, utilisateur_id: adminId });

    const gerant = await mouvement({ type_mouvement: 'ajustement', quantite: 1, motif_code: 'trouve' }, tokens.manager);
    expect(gerant.status, JSON.stringify(gerant.body)).toBe(201);
    const { rows: [g] } = await pool.query('SELECT motif_code, valeur::float AS valeur FROM mouvements_stock WHERE id = $1', [gerant.body.data.mouvement_id]);
    expect(g).toEqual({ motif_code: 'trouve', valeur: 1000 });

    const patch = await ajuster({ fixer_a: (await stock()) - 1, stock_lu: await stock(), motif_code: 'erreur' });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    const { rows: [p] } = await pool.query('SELECT motif_code, quantite FROM mouvements_stock WHERE id = $1', [patch.body.data.mouvement_id]);
    expect(p).toEqual({ motif_code: 'erreur', quantite: -1 });
  });

  it('un écart d’inventaire validé porte le motif « inventaire »', async () => {
    const inv = await request(app).post('/api/inventaires').set(auth()).send({ location_id: mag1 });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const compte = (await stock()) - 1;
    expect((await request(app).post(`/api/inventaires/${inv.body.data.id}/comptages`).set(auth()).send({ produit_id: produitId, quantite: compte, mode: 'fixer' })).status).toBe(200);
    expect((await request(app).post(`/api/inventaires/${inv.body.data.id}/valider`).set(auth()).send({ non_comptes: 'ignorer' })).status).toBe(200);
    const { rows: [m] } = await pool.query(
      `SELECT motif_code, quantite FROM mouvements_stock WHERE produit_id = $1 ORDER BY id DESC LIMIT 1`,
      [produitId]
    );
    expect(m).toEqual({ motif_code: 'inventaire', quantite: -1 });
  });
});
