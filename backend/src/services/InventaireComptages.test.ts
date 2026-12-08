import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';

/**
 * Lot 12-C (migration 123) et clé de scan du lot 29-B, par HTTP.
 *
 * D3 : le vendeur saisit 5 (rayon), le gérant 3 (réserve) → 8, plus 3.
 * D14 : le même scan renvoyé (coupure, renvoi du navigateur) → compté une fois.
 * 40 scans simultanés de clés différentes → 40.
 */
describe('Compter à plusieurs sans s’écraser (lots 12-C, 29-B)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let locationId: number;
  const produitIds: number[] = [];
  let fixtures: RoleFixture[] = [];
  const tokens = new Map<SupportedTestRole, string>();
  const ids = new Map<SupportedTestRole, number>();
  const as = (role: SupportedTestRole) => ({ Authorization: `Bearer ${tokens.get(role)}` });

  beforeAll(async () => {
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`ICPT-${suffix}`.slice(0, 20), `Boutique comptages ${suffix}`]
    );
    locationId = rows[0].id;
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens.set(f.role, login.body.data.token);
      ids.set(f.role, f.id);
    }
  });

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM inventaires WHERE location_id = $1', [locationId]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await removeRoleFixtures(fixtures);
      await pool.query('DELETE FROM magasins WHERE location_id = $1', [locationId]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
    } finally {
      await pool.end();
    }
  });

  async function produit(qty: number, code?: string): Promise<number> {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-ICPT-${suffix}-${produitIds.length}`,
      nom: `Produit comptage ${produitIds.length}`,
      stock: 0,
    });
    produitIds.push(id);
    if (code) await pool.query('UPDATE produits SET code_barre = $1 WHERE id = $2', [code, id]);
    if (qty > 0) await costedStockIn(pool, { produitId: id, locationId, quantite: qty, unitCost: 1000 });
    return id;
  }

  async function ouvrir(): Promise<number> {
    await pool.query(`UPDATE inventaires SET statut = 'annule' WHERE location_id = $1 AND statut = 'en_cours'`, [locationId]);
    const res = await request(app).post('/api/inventaires').set(as('manager')).send({ location_id: locationId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.id;
  }

  const compter = (inv: number, role: SupportedTestRole, body: Record<string, unknown>) =>
    request(app).post(`/api/inventaires/${inv}/comptages`).set(as(role)).send(body);

  const ligneDe = async (inv: number, produitId: number, role: SupportedTestRole = 'manager') => {
    const res = await request(app).get(`/api/inventaires/${inv}/lignes`).query({ limit: 100 }).set(as(role));
    expect(res.status).toBe(200);
    return res.body.data.find((l: any) => l.produit_id === produitId);
  };

  it('D3 : vendeur 5 au rayon, gérant 3 en réserve → 8 ; chacun garde sa saisie, le gérant voit qui', async () => {
    const id = await produit(10);
    const inv = await ouvrir();
    expect((await compter(inv, 'magasin_staff', { produit_id: id, quantite: 5, mode: 'fixer' })).status).toBe(200);
    const g = await compter(inv, 'manager', { produit_id: id, quantite: 3, mode: 'fixer' });
    expect(g.status).toBe(200);
    expect(g.body.data.quantite_comptee).toBe(8);
    expect(g.body.data.mon_comptage).toBe(3);

    // Le vendeur corrige SA saisie (5 → 6) : celle du gérant reste.
    const v = await compter(inv, 'magasin_staff', { produit_id: id, quantite: 6, mode: 'fixer' });
    expect(v.body.data.quantite_comptee).toBe(9);
    expect(v.body.data.mon_comptage).toBe(6);
    expect(v.body.data).not.toHaveProperty('compteurs');

    const ligne = await ligneDe(inv, id);
    expect(ligne.quantite_comptee).toBe(9);
    expect(ligne.compteurs.map((c: any) => [c.utilisateur_id, c.quantite]).sort()).toEqual(
      [[ids.get('magasin_staff'), 6], [ids.get('manager'), 3]].sort()
    );
    const vueVendeur = await ligneDe(inv, id, 'magasin_staff');
    expect(vueVendeur.mon_comptage).toBe(6);
    expect(vueVendeur).not.toHaveProperty('compteurs');

    // Effacer le comptage d'un seul compteur : il reste celui de l'autre.
    const eff = await request(app)
      .delete(`/api/inventaires/${inv}/lignes/${ligne.id}/comptage`)
      .set(as('magasin_staff'));
    expect(eff.status).toBe(200);
    expect((await ligneDe(inv, id)).quantite_comptee).toBe(3);
    // Le gérant efface celui qu'il désigne ; plus personne → « à compter ».
    await request(app)
      .delete(`/api/inventaires/${inv}/lignes/${ligne.id}/comptage`)
      .query({ utilisateur_id: ids.get('manager') })
      .set(as('admin'));
    expect((await ligneDe(inv, id)).quantite_comptee).toBeNull();
  });

  it('D14 : le même scan renvoyé est compté une fois, et le renvoi le dit', async () => {
    const code = `29B${suffix.replace(/\D/g, '')}`.slice(0, 13);
    const id = await produit(4, code);
    const inv = await ouvrir();
    const cle = `scan-${suffix}-unique`;
    const a = await compter(inv, 'depot_staff', { code, quantite: 1, mode: 'ajouter', cle_client: cle });
    expect(a.status).toBe(200);
    expect(a.body.data.deja_compte).toBe(false);
    const b = await compter(inv, 'depot_staff', { code, quantite: 1, mode: 'ajouter', cle_client: cle });
    expect(b.status).toBe(200);
    expect(b.body.data.deja_compte).toBe(true);
    expect(b.body.data.quantite_comptee).toBe(1);
    expect(b.body.message).toBe('Comptage déjà enregistré');

    // Cinq renvois simultanés d'une autre clé : un seul compté.
    const cle2 = `scan-${suffix}-simultane`;
    const envois = await Promise.all(
      Array.from({ length: 5 }, () => compter(inv, 'depot_staff', { code, quantite: 1, mode: 'ajouter', cle_client: cle2 }))
    );
    expect(envois.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(envois.filter((r) => r.body.data.deja_compte === false)).toHaveLength(1);
    expect((await ligneDe(inv, id)).quantite_comptee).toBe(2);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM inventaire_comptages c JOIN inventaire_lignes l ON l.id = c.ligne_id WHERE l.inventaire_id = $1',
      [inv]
    );
    expect(rows[0].n).toBe(2);
  });

  it('40 scans simultanés à deux compteurs, clés différentes → 40', async () => {
    const code = `40S${suffix.replace(/\D/g, '')}`.slice(0, 13);
    const id = await produit(50, code);
    const inv = await ouvrir();
    const scans = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        compter(inv, i % 2 ? 'magasin_staff' : 'depot_staff', {
          code, quantite: 1, mode: 'ajouter', cle_client: `scan-${suffix}-${i}`,
        })
      )
    );
    expect(scans.every((r) => r.status === 200)).toBe(true);
    const ligne = await ligneDe(inv, id);
    expect(ligne.quantite_comptee).toBe(40);
    expect(ligne.compteurs.map((c: any) => c.quantite).sort()).toEqual([20, 20]);
  });

  it('une clé d’un autre inventaire est refusée (409), rien n’est compté', async () => {
    const code = `CLE${suffix.replace(/\D/g, '')}`.slice(0, 13);
    await produit(3, code);
    const inv = await ouvrir();
    const cle = `scan-${suffix}-autre-inv`;
    expect((await compter(inv, 'manager', { code, quantite: 1, mode: 'ajouter', cle_client: cle })).status).toBe(200);
    const inv2 = await ouvrir();
    const r = await compter(inv2, 'manager', { code, quantite: 1, mode: 'ajouter', cle_client: cle });
    expect(r.status).toBe(409);
  });
});
