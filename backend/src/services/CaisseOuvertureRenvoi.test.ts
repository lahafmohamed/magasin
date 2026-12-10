import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

/**
 * Lot 29-B : le navigateur renvoie seul une requête dont la connexion a coupé.
 * Ouvrir la caisse cinq fois en même temps ouvre une session, et les quatre
 * autres reçoivent le refus métier (409) — plus un 500 « Erreur serveur » venu
 * de l'index unique. L'écran relit alors la session et dit « Caisse bien
 * ouverte ».
 */
describe('Après une coupure : ouverture, clôture, paiement (lot 29-B)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let magasinId: number;

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`OR-${suffix}`.slice(0, 20), `Boutique renvoi ${suffix}`]
    );
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
  });

  const factureIds: number[] = [];
  const produitIds: number[] = [];

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('cinq ouvertures simultanées : une session, quatre refus 409 (aucun 500)', async () => {
    const ouvrir = () => request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 5000 });
    const reponses = await Promise.all([ouvrir(), ouvrir(), ouvrir(), ouvrir(), ouvrir()]);
    const statuts = reponses.map((r) => r.status).sort();
    expect(statuts).toEqual([201, 409, 409, 409, 409]);
    for (const r of reponses.filter((x) => x.status === 409)) {
      expect(r.body.error).toMatch(/déjà ouverte/);
    }
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`,
      [magasinId]
    );
    expect(rows[0].n).toBe(1);
  });

  it('clôture renvoyée après une première clôture réussie : 409, la session reste clôturée une fois', async () => {
    const session = await request(app).get('/api/caisse/session-active').query({ magasin_id: magasinId }).set(auth());
    const sessionId = session.body.data.id;
    const cloturer = () =>
      request(app).post(`/api/caisse/cloturer/${sessionId}`).set(auth()).send({ fond_final_compte: 5000 });
    expect((await cloturer()).status).toBe(200);
    const renvoi = await cloturer();
    expect(renvoi.status).toBe(409);
    const apres = await request(app).get('/api/caisse/session-active').query({ magasin_id: magasinId }).set(auth());
    expect(apres.body.data ?? null).toBeNull();
  });

  it('paiement : la relecture des paiements de la facture rend sa clé (l’écran reconnaît « bien enregistré »)', async () => {
    const produit = await TestDB.createTestProduct({ reference: `OR-P-${suffix}`, nom: `Article renvoi ${suffix}`, prix_vente: 4000, stock: 3 });
    produitIds.push(produit);
    const client = await TestDB.createTestClient({ nom: `Client renvoi ${suffix}` });
    const principal = (await pool.query('SELECT id FROM stock_locations WHERE est_principal AND actif ORDER BY id LIMIT 1')).rows[0].id;
    const facture = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: client, location_id: principal, lignes: [{ produit_id: produit, quantite: 1, prix_unitaire: 4000 }],
    });
    expect(facture.status, JSON.stringify(facture.body)).toBe(201);
    factureIds.push(facture.body.data.id);
    // Lot 08-D : un virement entre dans la caisse ouverte de la boutique principale.
    await assurerCaissesOuvertes();
    const cle = `paiement-${suffix}-relu`;
    const paiement = await request(app).post(`/api/factures/${facture.body.data.id}/paiements`).set(auth()).send({
      montant: 4000, methode_paiement: 'virement', reference: `VIR-${suffix}`, idempotency_key: cle,
    });
    expect(paiement.status, JSON.stringify(paiement.body)).toBe(201);
    const relus = await request(app).get(`/api/factures/${facture.body.data.id}/paiements`).set(auth());
    expect(relus.status).toBe(200);
    expect(relus.body.data.map((p: any) => p.idempotency_key)).toContain(cle);
  });
});
