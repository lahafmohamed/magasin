import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';

/**
 * Lot 10-E : créer un produit sans blocage. Nom et prix suffisent ; une
 * catégorie vide (`null`) passe ; référence et catégorie sont rapprochées
 * sans tenir compte de la casse ni des espaces ; des valeurs démesurées
 * reçoivent un message français, jamais une erreur 500.
 */
describe('Création de produit (lot 10-E)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const ids: number[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const creer = (body: Record<string, unknown>) => request(app).post('/api/produits').set(auth()).send(body);
  const garder = (res: request.Response) => {
    if (res.body?.data?.id) ids.push(res.body.data.id);
    return res;
  };

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
  });

  afterAll(async () => {
    if (ids.length) await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [ids]);
    await pool.end();
  });

  it('nom et prix suffisent : sans référence ni catégorie, une référence P-##### est donnée', async () => {
    const a = garder(await creer({ nom: `Riz parfumé ${suffix}`, prix_achat: 4000, prix_vente: 5000, categorie: null }));
    expect(a.status).toBe(201);
    expect(a.body.data.reference).toMatch(/^P-\d{5}$/);
    expect(a.body.data.categorie).toBeNull();
    const b = garder(await creer({ nom: `Huile ${suffix}`, prix_achat: 900, prix_vente: 1400 }));
    expect(b.status).toBe(201);
    expect(b.body.data.reference).toMatch(/^P-\d{5}$/);
    expect(b.body.data.reference).not.toBe(a.body.data.reference);
  });

  it('une référence donnée saute une référence P-##### déjà prise à la main', async () => {
    const { rows } = await pool.query(`SELECT last_value, is_called FROM produit_reference_seq`);
    const prochaine = Number(rows[0].last_value) + (rows[0].is_called ? 1 : 0);
    const prise = `p-${String(prochaine).padStart(5, '0')}`;
    garder(await creer({ reference: prise, nom: `Pris à la main ${suffix}`, prix_achat: 0, prix_vente: 100 }));
    const auto = garder(await creer({ nom: `Après la prise ${suffix}`, prix_achat: 0, prix_vente: 100 }));
    expect(auto.status).toBe(201);
    expect(auto.body.data.reference.toLowerCase()).not.toBe(prise);
  });

  it('référence et nom nettoyés des espaces ; même référence à la casse près : 409 qui nomme le produit', async () => {
    const ref = `REF-${suffix}`;
    const a = garder(await creer({ reference: `  ${ref}  `, nom: `  Clavier ${suffix}  `, prix_achat: 5000, prix_vente: 9500 }));
    expect(a.status).toBe(201);
    expect(a.body.data.reference).toBe(ref);
    expect(a.body.data.nom).toBe(`Clavier ${suffix}`);
    const b = garder(await creer({ reference: ref.toLowerCase(), nom: 'Doublon', prix_achat: 1, prix_vente: 2 }));
    expect(b.status).toBe(409);
    expect(b.body.code).toBe('REFERENCE_EXISTE');
    expect(b.body.error).toContain(`Clavier ${suffix}`);
  });

  it('catégorie : « riz » et « RIZ  » reprennent la catégorie « Riz… » déjà là', async () => {
    const cat = `Céréales ${suffix}`;
    garder(await creer({ nom: `Maïs ${suffix}`, prix_achat: 1, prix_vente: 2, categorie: cat }));
    const b = garder(await creer({ nom: `Mil ${suffix}`, prix_achat: 1, prix_vente: 2, categorie: `  ${cat.toUpperCase()}  ` }));
    expect(b.status).toBe(201);
    expect(b.body.data.categorie).toBe(cat);
  });

  it('valeurs démesurées : message français, jamais 500', async () => {
    const prix = await creer({ nom: `Cher ${suffix}`, prix_achat: 1, prix_vente: 1e14 });
    expect(prix.status).toBe(400);
    expect(JSON.stringify(prix.body)).toContain('999 999 999 999 FCFA');
    const stock = await creer({ nom: `Gros stock ${suffix}`, prix_achat: 1, prix_vente: 2, stock: 3_000_000_000, initial_stock: 3_000_000_000 });
    expect(stock.status).toBe(400);
    expect(JSON.stringify(stock.body)).toContain('1 000 000 000');
  });

  it('nom fait d’espaces : refusé', async () => {
    const res = await creer({ nom: '    ', prix_achat: 1, prix_vente: 2 });
    expect(res.status).toBe(400);
  });

  it('modifier : corriger la casse d’une catégorie (« riz » → « Riz ») est appliqué', async () => {
    const cat = `riz ${suffix}`;
    const a = garder(await creer({ nom: `Riz local ${suffix}`, prix_achat: 1, prix_vente: 2, categorie: cat }));
    const b = garder(await creer({ nom: `Riz importé ${suffix}`, prix_achat: 1, prix_vente: 2, categorie: cat }));
    const voulu = `Riz ${suffix}`;
    for (const p of [a, b]) {
      const res = await request(app).put(`/api/produits/${p.body.data.id}`).set(auth()).send({ categorie: `  ${voulu}  ` });
      expect(res.status).toBe(200);
      expect(res.body.data.categorie).toBe(voulu);
    }
  });

  it('modifier : retirer la catégorie (null) passe', async () => {
    const a = garder(await creer({ nom: `Retrait ${suffix}`, prix_achat: 1, prix_vente: 2, categorie: `Divers ${suffix}` }));
    const res = await request(app).put(`/api/produits/${a.body.data.id}`).set(auth()).send({ categorie: null });
    expect(res.status).toBe(200);
    expect(res.body.data.categorie).toBeNull();
  });
});
