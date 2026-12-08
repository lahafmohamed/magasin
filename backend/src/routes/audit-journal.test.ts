import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/** Lot 26-C1 : la page Journal filtre par date sans planter. */
describe('GET /api/admin/audit (lot 26-C1)', () => {
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    await pool.query(
      `INSERT INTO audit_log (action, table_name, record_id, new_values, user_id, created_at)
       VALUES ('update', 'test_journal', 1, '{}'::jsonb, (SELECT id FROM utilisateurs WHERE username = 'admin'), '2026-03-15 23:30:00'),
              ('update', 'test_journal', 1, '{}'::jsonb, NULL, '2026-03-16 00:00:00')`
    );
  });

  it('filtre par dates : 200 (c’était une erreur 500, colonne ambiguë)', async () => {
    const res = await request(app).get('/api/admin/audit?date_from=2026-03-15&date_to=2026-03-15').set(auth());
    expect(res.status).toBe(200);
    // Le 15 entier, pas le 16 à minuit.
    expect(res.body.total).toBe(1);
    expect(res.body.data[0].user_nom_complet).toBeTruthy();
  });

  it('date mal formée : 400 en français', async () => {
    const res = await request(app).get('/api/admin/audit?date_from=15/03/2026').set(auth());
    expect(res.status).toBe(400);
  });
});

/**
 * Lot 26-C2 : le patron tape « 77203 » ou « câble » et retrouve le geste ;
 * filtres « Quoi » et boutique ; connexions cachées par défaut.
 */
describe('GET /api/admin/audit — recherche et filtres (lot 26-C2)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  const numero = `FAC-2026-7${suffix}`;
  let token: string;
  let adminId: number;
  let produitId: number;
  let tiersId: number;
  let factureLigneId: number;
  let magasinId: number;
  let fixtures: RoleFixture[] = [];
  const auth = (t = token) => ({ Authorization: `Bearer ${t}` });
  const get = (qs: string, t = token) => request(app).get(`/api/admin/audit?${qs}`).set(auth(t));

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    produitId = await TestDB.createTestProduct({ nom: `Câble HDMI ${suffix}`, stock: 0 });
    tiersId = await TestDB.createTestClient({ nom: `Quincaillerie Awa ${suffix}` });
    magasinId = (await pool.query('SELECT id FROM magasins ORDER BY id LIMIT 1')).rows[0].id;
    const { rows: [f] } = await pool.query(
      `INSERT INTO factures (numero_facture, tiers_id, sous_total, tva, total, montant_paye, remaining_due, statut)
       VALUES ($1, $2, 120000, 0, 120000, 0, 120000, 'annulee') RETURNING id`,
      [numero, tiersId]
    );
    factureLigneId = f.id;
    // Lignes écrites ici à la main : ce test lit le journal, il ne refait pas les gestes.
    await pool.query(
      `INSERT INTO audit_log (action, table_name, record_id, user_id, document_numero, montant, motif, magasin_id, new_values)
       VALUES ('cancel', 'factures', $1, $2, $3, 120000, 'Erreur de client', $4, '{"statut":"annulee"}'::jsonb),
              ('changer_prix', 'produits', $5, $2, $6, NULL, NULL, NULL, '{"prix_vente":3000}'::jsonb)`,
      [factureLigneId, adminId, numero, magasinId, produitId, `REF-${suffix}`]
    );
    fixtures = await createRoleFixtures();
  });

  // Le pool n'est fermé qu'ici, après le dernier bloc du fichier.
  afterAll(async () => {
    await TestDB.deleteInvoicesByIds([factureLigneId]);
    await removeRoleFixtures(fixtures);
    await pool.end();
  });

  it('un bout du numéro retrouve la pièce, avec son client, sa boutique et son montant', async () => {
    const res = await get(`q=7${suffix}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.data[0]).toMatchObject({
      action: 'cancel', document_numero: numero, libelle: `Quincaillerie Awa ${suffix}`, motif: 'Erreur de client',
    });
    expect(Number(res.body.data[0].montant)).toBe(120000);
    expect(res.body.data[0].magasin_nom).toBeTruthy();
  });

  it('le nom d’un produit ou d’un client retrouve ses gestes', async () => {
    const cable = await get(`q=${encodeURIComponent(`câble hdmi ${suffix}`)}`);
    expect(cable.body.data.map((l: any) => l.action)).toEqual(['changer_prix']);
    expect(cable.body.data[0].libelle).toBe(`Câble HDMI ${suffix}`);
    const client = await get(`q=${encodeURIComponent(`Awa ${suffix}`)}`);
    expect(client.body.data.map((l: any) => l.document_numero)).toEqual([numero]);
    // « % » se cherche tel quel.
    expect((await get('q=%25%25%25')).body.total).toBe(0);
  });

  it('« Quoi » : annulations, prix ; une catégorie inconnue est refusée', async () => {
    const annulations = await get(`categorie=annulation&q=${suffix}`);
    expect(annulations.body.data.map((l: any) => l.action)).toEqual(['cancel']);
    const prix = await get(`categorie=prix&q=${suffix}`);
    expect(prix.body.data.map((l: any) => l.action)).toEqual(['changer_prix']);
    expect((await get('categorie=tout')).status).toBe(400);
  });

  it('boutique : seulement ses gestes', async () => {
    const res = await get(`magasin_id=${magasinId}&q=${suffix}`);
    expect(res.body.data.map((l: any) => l.action)).toEqual(['cancel']);
  });

  it('les connexions sont cachées sauf demandées', async () => {
    const parDefaut = await get(`user_id=${adminId}&limit=200`);
    expect(parDefaut.body.data.some((l: any) => l.action === 'login')).toBe(false);
    const connexions = await get(`categorie=connexions&user_id=${adminId}`);
    expect(connexions.body.total).toBeGreaterThan(0);
    expect(connexions.body.data.every((l: any) => l.action === 'login')).toBe(true);
    const toutes = await get(`connexions=true&user_id=${adminId}&limit=200`);
    expect(toutes.body.data.some((l: any) => l.action === 'login')).toBe(true);
  });

  it('le gérant n’ouvre pas le Journal (question 1 de la fiche 26 : proposé « non »)', async () => {
    const gerant = fixtures.find((f) => f.role === 'manager')!;
    const login = await request(app).post('/api/auth/login').send({ username: gerant.username, password: gerant.password });
    expect((await get('q=FAC', login.body.data.token)).status).toBe(403);
  });
});
