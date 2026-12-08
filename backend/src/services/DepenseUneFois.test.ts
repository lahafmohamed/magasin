import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';

/**
 * Lot 09-A : une dépense ne bouge l'argent qu'une fois — double envoi,
 * renvoi après coupure, suppression lancée de deux écrans.
 */
describe('Dépense : l’argent ne bouge qu’une fois (lot 09-A)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let magasinId: number;
  let sessionId: number;
  let categorieId: number;

  const sorties = async () =>
    (await pool.query(
      `SELECT COALESCE(sum(CASE WHEN type = 'decaissement' THEN montant ELSE -montant END), 0)::numeric AS net, count(*)::int AS n
         FROM mouvements_caisse WHERE session_caisse_id = $1`,
      [sessionId]
    )).rows[0];
  const depense = (cle: string, montant = 3000) =>
    request(app).post('/api/depenses').set(auth()).send({
      magasin_id: magasinId,
      categorie_id: categorieId,
      montant,
      methode_paiement: 'espece',
      description: `Transport ${suffix}`,
      cle_saisie: cle,
    });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`DP-${suffix}`.slice(0, 20), `Boutique dépenses ${suffix}`]
    );
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 100000 });
    expect(ouverture.status).toBe(201);
    sessionId = ouverture.body.data.id;
    categorieId = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('cinq envois simultanés de la même saisie : une dépense, une seule sortie de tiroir', async () => {
    const avant = await sorties();
    const cle = `dep-test-${suffix}-a`;
    const reponses = await Promise.all(Array.from({ length: 5 }, () => depense(cle)));
    for (const r of reponses) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(new Set(reponses.map((r) => r.body.data.id)).size).toBe(1);
    expect(reponses.filter((r) => r.status === 201)).toHaveLength(1);
    const apres = await sorties();
    expect(apres.n - avant.n).toBe(1);
    expect(Number(apres.net) - Number(avant.net)).toBe(3000);
  });

  it('même saisie, autre montant : 409, rien de sorti', async () => {
    const cle = `dep-test-${suffix}-b`;
    expect((await depense(cle, 1000)).status).toBe(201);
    const avant = await sorties();
    const autre = await depense(cle, 2000);
    expect(autre.status).toBe(409);
    expect(autre.body.error).toMatch(/déjà enregistrée/);
    expect((await sorties()).n).toBe(avant.n);
  });

  it('cinq suppressions simultanées : la sortie n’est rendue qu’une fois', async () => {
    const cree = await depense(`dep-test-${suffix}-c`, 4000);
    const id = cree.body.data.id;
    const avant = await sorties();
    const reponses = await Promise.all(Array.from({ length: 5 }, () => request(app).delete(`/api/depenses/${id}`).set(auth())));
    expect(reponses.filter((r) => r.status < 300)).toHaveLength(1);
    const apres = await sorties();
    expect(apres.n - avant.n).toBe(1);
    expect(Number(avant.net) - Number(apres.net)).toBe(4000);
  });
});
