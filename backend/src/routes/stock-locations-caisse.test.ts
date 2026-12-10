import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

/**
 * Lots 08-G et 13-B.
 * 08-G : un emplacement « magasin » a toujours sa caisse (trigger
 *        sync_magasin_caisse, migration 115) — créée sans aucune insertion
 *        manuelle, elle s'ouvre et encaisse des espèces.
 * 13-B : le type décide de la vente, plus le nom (« Entrepôt » de type dépôt
 *        ne vend pas, « Boutique près du dépôt » vend).
 */
describe('Emplacements : caisse de chaque boutique et type de site', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const factureIds: number[] = [];
  let produitId: number;
  let boutiqueId: number;
  let magasinId: number;

  const creer = (body: Record<string, unknown>) => request(app).post('/api/stock-locations').set(auth()).send(body);
  const caisseDe = async (locationId: number) =>
    (await pool.query('SELECT id, code, nom, actif FROM magasins WHERE location_id = $1', [locationId])).rows;
  const stocker = (locationId: number) =>
    pool.query(
      `INSERT INTO stock_par_location (produit_id, location_id, quantite) VALUES ($1, $2, 10)
       ON CONFLICT (produit_id, location_id) DO UPDATE SET quantite = 10`,
      [produitId, locationId]
    );
  const vendre = (locationId: number, methode: string) =>
    request(app)
      .post('/api/factures/comptoir')
      .set(auth())
      .send({
        location_id: locationId,
        lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 1500 }],
        paiements: [{ methode_paiement: methode }],
        ...(methode === 'espece' ? { especes_recues: 2000 } : {}),
      });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    produitId = await TestDB.createTestProduct({ reference: `LOC-${suffix}`, nom: 'Article emplacement', prix_vente: 1500, stock: 0 });
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // mouvements de caisse en ajout seul : le nettoyage ne fait pas échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('base neuve : chaque emplacement « magasin » actif a sa caisse', async () => {
    const { rows } = await pool.query(
      `SELECT sl.code FROM stock_locations sl
       WHERE sl.location_type = 'magasin' AND sl.actif
         AND NOT EXISTS (SELECT 1 FROM magasins m WHERE m.location_id = sl.id AND m.actif)`
    );
    expect(rows).toEqual([]);
  });

  it('le type est obligatoire à la création', async () => {
    const res = await creer({ code: `X-${suffix}`.slice(0, 20), nom: 'Sans type' });
    expect(res.status).toBe(400);
  });

  it('une boutique créée a sa caisse, qui s’ouvre et encaisse des espèces, sans insertion manuelle', async () => {
    const res = await creer({ code: `BQ-${suffix}`.slice(0, 20), nom: `Boutique ${suffix}`, location_type: 'magasin' });
    expect(res.status).toBe(201);
    boutiqueId = res.body.data.id;
    const caisses = await caisseDe(boutiqueId);
    expect(caisses).toHaveLength(1);
    expect(caisses[0].actif).toBe(true);
    magasinId = caisses[0].id;

    const liste = await request(app).get('/api/caisse/magasins').set(auth());
    expect(liste.status).toBe(200);
    expect(liste.body.data.map((m: { id: number }) => m.id)).toContain(magasinId);

    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 10000 });
    expect(ouverture.status).toBe(201);

    await stocker(boutiqueId);
    const vente = await vendre(boutiqueId, 'espece');
    expect(vente.status).toBe(201);
    factureIds.push(vente.body.data.facture_id);
  });

  it('renommer la boutique renomme sa caisse', async () => {
    const res = await request(app).put(`/api/stock-locations/${boutiqueId}`).set(auth()).send({ nom: `Boutique renommée ${suffix}` });
    expect(res.status).toBe(200);
    expect((await caisseDe(boutiqueId))[0].nom).toBe(`Boutique renommée ${suffix}`);
  });

  it('passer en dépôt une boutique dont la caisse est ouverte : 409, rien ne change', async () => {
    const res = await request(app).put(`/api/stock-locations/${boutiqueId}`).set(auth()).send({ location_type: 'depot' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/^La caisse de « .* » est ouverte/);
    const { rows } = await pool.query('SELECT location_type FROM stock_locations WHERE id = $1', [boutiqueId]);
    expect(rows[0].location_type).toBe('magasin');
    expect((await caisseDe(boutiqueId))[0].actif).toBe(true);
  });

  it('code déjà pris : 409 au lieu d’une erreur serveur', async () => {
    const res = await creer({ code: `BQ-${suffix}`.slice(0, 20), nom: 'Doublon', location_type: 'magasin' });
    expect(res.status).toBe(409);
  });

  it('13-B : « Entrepôt » de type dépôt ne vend pas et n’a pas de caisse', async () => {
    const res = await creer({ code: `EN-${suffix}`.slice(0, 20), nom: `Entrepôt ${suffix}`, location_type: 'depot' });
    expect(res.status).toBe(201);
    const depotId = res.body.data.id;
    expect(await caisseDe(depotId)).toEqual([]);
    await stocker(depotId);
    const vente = await vendre(depotId, 'wave');
    expect(vente.status).toBe(422);
    const lieux = await request(app).get('/api/produits/ventes/locations').set(auth());
    expect(lieux.body.data.map((l: { id: number }) => l.id)).not.toContain(depotId);
  });

  it('13-B : « Boutique près du dépôt » de type magasin vend', async () => {
    const res = await creer({ code: `PD-${suffix}`.slice(0, 20), nom: `Boutique près du dépôt ${suffix}`, location_type: 'magasin' });
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    await stocker(id);
    // Lot 07-F : une vente Wave passe par la caisse ouverte de la boutique.
    const fermee = await vendre(id, 'wave');
    expect(fermee.status).toBe(409);
    expect(fermee.body.code).toBe('CAISSE_FERMEE');
    await assurerCaissesOuvertes();
    const vente = await vendre(id, 'wave');
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.facture_id);
    const lieux = await request(app).get('/api/produits/ventes/locations').set(auth());
    expect(lieux.body.data.map((l: { id: number }) => l.id)).toContain(id);
  });

  it('une boutique sans session ouverte passée en dépôt : sa caisse est désactivée', async () => {
    const res = await creer({ code: `BD-${suffix}`.slice(0, 20), nom: `Boutique à convertir ${suffix}`, location_type: 'magasin' });
    const id = res.body.data.id;
    const maj = await request(app).put(`/api/stock-locations/${id}`).set(auth()).send({ location_type: 'depot' });
    expect(maj.status).toBe(200);
    expect((await caisseDe(id))[0].actif).toBe(false);
  });
});
