import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 08-A : trois postes encaissent en même temps sur la même caisse, chacun
 * pour son client et ses articles (contre-expertise : c'est ce mélange qui
 * déclenchait l'interblocage). Le verrou FOR UPDATE de la session entrait en
 * conflit avec le KEY SHARE posé par chaque paiement qui la référence.
 * Attendu : 0 erreur, total exact, pas d'interblocage visible.
 */
describe('Encaisser à plusieurs postes (lot 08-A)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let locationId: number;
  let sessionId: number;
  const produits: number[] = [];
  const clients: number[] = [];
  const factureIds: number[] = [];

  const interblocages = async () =>
    Number((await pool.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`PP-${suffix}`.slice(0, 20), `Boutique plusieurs postes ${suffix}`]
    );
    locationId = rows[0].id;
    const { rows: mag } = await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId]);
    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: mag[0].id, fond_initial: 0 });
    expect(ouverture.status).toBe(201);
    sessionId = ouverture.body.data.id;
    for (let n = 0; n < 3; n++) {
      const id = await TestDB.createTestProduct({ reference: `PP-${suffix}-${n}`, nom: `Article poste ${n}`, prix_vente: 1000, stock: 0 });
      await pool.query('INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 100, 400)', [id, locationId]);
      produits.push(id);
      clients.push(await TestDB.createTestClient({ nom: `Client poste ${n} ${suffix}` }));
    }
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // mouvements de caisse en ajout seul
    } finally {
      await pool.end();
    }
  });

  it('3 postes × 10 ventes en espèces en parallèle, clients et articles différents : 0 erreur, total exact', async () => {
    const avant = await interblocages();
    const vendre = (n: number, i: number) =>
      request(app)
        .post('/api/factures/comptoir')
        .set(auth())
        .send({
          tiers_id: clients[n],
          location_id: locationId,
          // Les postes mélangent les articles, dans un ordre différent.
          lignes: [
            { produit_id: produits[n], quantite: 1, prix_unitaire: 1000 },
            { produit_id: produits[(n + 1) % 3], quantite: 1, prix_unitaire: 1000 },
          ],
          paiements: [{ methode_paiement: 'espece' }],
          idempotency_key: `pp-${suffix}-${n}-${i}`,
        });
    const poste = async (n: number) => {
      const out = [];
      for (let i = 0; i < 10; i++) out.push(await vendre(n, i));
      return out;
    };
    const ventes = (await Promise.all([poste(0), poste(1), poste(2)])).flat();
    factureIds.push(...ventes.filter((v) => v.status === 201).map((v) => v.body.data.facture_id));
    expect(
      ventes.map((v) => v.status).filter((s) => s !== 201),
      JSON.stringify(ventes.find((v) => v.status !== 201)?.body)
    ).toEqual([]);
    const { rows } = await pool.query(
      `SELECT COALESCE(sum(montant), 0)::numeric AS total, count(*)::int AS n
         FROM mouvements_caisse WHERE session_caisse_id = $1 AND type = 'encaissement'`,
      [sessionId]
    );
    expect(rows[0].n).toBe(30);
    expect(Number(rows[0].total)).toBe(60000);
    const { rows: st } = await pool.query(
      'SELECT sum(quantite)::int AS q FROM stock_par_location WHERE produit_id = ANY($1::int[]) AND location_id = $2',
      [produits, locationId]
    );
    expect(st[0].q).toBe(300 - 60);
    expect(await interblocages()).toBe(avant);
  });

  it('clôture pendant que les postes vendent : chaque vente est dans la session clôturée, ou refusée sans trace', async () => {
    const debut = (await pool.query('SELECT COALESCE(max(id), 0) AS m FROM factures')).rows[0].m;
    const mouvements = async () =>
      (await pool.query(
        `SELECT count(*)::int AS n FROM mouvements_caisse WHERE session_caisse_id = $1 AND type = 'encaissement'`,
        [sessionId]
      )).rows[0].n;
    const mouvementsAvant = await mouvements();
    const vendre = (n: number, i: number) =>
      request(app)
        .post('/api/factures/comptoir')
        .set(auth())
        .send({
          tiers_id: clients[n],
          location_id: locationId,
          lignes: [{ produit_id: produits[n], quantite: 1, prix_unitaire: 1000 }],
          paiements: [{ methode_paiement: 'espece' }],
          idempotency_key: `pp-clot-${suffix}-${n}-${i}`,
        });
    const poste = async (n: number) => {
      const out = [];
      for (let i = 0; i < 10; i++) out.push(await vendre(n, i));
      return out;
    };
    const ventesEnCours = Promise.all([poste(0), poste(1), poste(2)]);
    await new Promise((r) => setTimeout(r, 300));
    const apercu = await request(app).get(`/api/caisse/cloture-preview/${sessionId}`).set(auth());
    const cloture = await request(app)
      .post(`/api/caisse/cloturer/${sessionId}`)
      .set(auth())
      .send({ fond_final_compte: Number(apercu.body.data?.expected_cash ?? 0), commentaire_cloture: 'Clôture pendant les ventes (test 08-A)' });
    const ventes = (await ventesEnCours).flat();
    expect(cloture.status, JSON.stringify(cloture.body)).toBe(200);

    const reussies = ventes.filter((v) => v.status === 201);
    factureIds.push(...reussies.map((v) => v.body.data.facture_id));
    // Aucune erreur serveur : une vente passe, ou elle est refusée proprement.
    expect(ventes.filter((v) => v.status >= 500)).toEqual([]);
    expect(ventes.every((v) => v.status === 201 || v.status === 409 || v.status === 422)).toBe(true);
    // Chaque vente réussie a son mouvement dans la session clôturée…
    expect((await mouvements()) - mouvementsAvant).toBe(reussies.length);
    // … et une vente refusée ne laisse ni facture ni sortie de stock.
    const { rows: fac } = await pool.query(
      `SELECT count(*)::int AS n FROM factures f WHERE f.id > $1 AND f.cle_vente LIKE $2`,
      [debut, `pp-clot-${suffix}-%`]
    );
    expect(fac[0].n).toBe(reussies.length);
    const { rows: st } = await pool.query(
      'SELECT sum(quantite)::int AS q FROM stock_par_location WHERE produit_id = ANY($1::int[]) AND location_id = $2',
      [produits, locationId]
    );
    expect(st[0].q).toBe(300 - 60 - reussies.length);
  });
});
