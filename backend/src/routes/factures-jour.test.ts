import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 23-B (défaut D2 de la fiche 23) : le tableau de bord du caissier lisait
 * les 100 dernières factures et additionnait dans le navigateur — « au moins
 * 100 factures » pour 140 000 au lieu de 390 400, et « toutes soldées » quand
 * 170 000 restaient dus. Le serveur compte maintenant la période et la boutique.
 */
describe('GET /api/factures — la journée comptée par le serveur (lot 23-B)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 1000)}`;
  let adminToken: string;
  let caissierToken: string;
  let fixtures: RoleFixture[] = [];
  let aujourdhui: string;
  const sites = { A: 0, B: 0 };
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  /** Factures écrites à la main : ce test lit la liste, il ne refait pas les ventes. */
  const factures = async (
    site: number,
    lignes: Array<{ quand: string; total: number; paye: number; statut: string; n?: number }>
  ) => {
    for (const l of lignes) {
      serie += 1;
      await pool.query(
        `INSERT INTO factures (numero_facture, tiers_id, date_facture, sous_total, tva, total, montant_paye, remaining_due, statut, location_id)
         SELECT 'FJ-${suffix}-' || $1::int || '-' || ${serie} || '-' || g, $2::int, ${l.quand}, $3::numeric, 0, $3::numeric, $4::numeric, $3::numeric - $4::numeric, $5::text, $1::int
           FROM generate_series(1, $6::int) g`,
        [site, tiersId, l.total, l.paye, l.statut, l.n ?? 1]
      );
    }
  };
  let tiersId: number;
  let serie = 0;

  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    for (const cle of ['A', 'B'] as const) {
      const { rows } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
        [`FJ${cle}-${suffix}`.slice(0, 20), `Boutique ${cle} du jour ${suffix}`]
      );
      sites[cle] = rows[0].id;
    }
    tiersId = await TestDB.createTestClient({ nom: `Client du jour ${suffix}` });
    aujourdhui = (await pool.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS j`)).rows[0].j;

    // Boutique A : 101 tickets payés (dont un à 23 h 59) = 220 400, deux factures à crédit = 170 000 dus.
    await factures(sites.A, [
      { quand: `CURRENT_DATE + time '10:00'`, total: 2200, paye: 2200, statut: 'payee', n: 100 },
      { quand: `CURRENT_DATE + time '23:59'`, total: 400, paye: 400, statut: 'payee' },
      { quand: `CURRENT_DATE + time '11:00'`, total: 100000, paye: 0, statut: 'en_attente' },
      { quand: `CURRENT_DATE + time '12:00'`, total: 70000, paye: 0, statut: 'en_attente' },
      // Ne comptent pas : une facture annulée, la veille à 23 h 59.
      { quand: `CURRENT_DATE + time '13:00'`, total: 50000, paye: 0, statut: 'annulee' },
      { quand: `CURRENT_DATE - 1 + time '23:59'`, total: 30000, paye: 30000, statut: 'payee' },
    ]);
    // Boutique B : d'autres ventes du jour.
    await factures(sites.B, [
      { quand: `CURRENT_DATE + time '09:00'`, total: 1000, paye: 1000, statut: 'payee', n: 5 },
      { quand: `CURRENT_DATE + time '09:30'`, total: 12000, paye: 0, statut: 'en_attente' },
    ]);

    fixtures = await createRoleFixtures();
    const caissier = fixtures.find((f) => f.role === 'caissier')!;
    await pool.query('INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)', [
      caissier.id,
      sites.A,
    ]);
    caissierToken = (await request(app).post('/api/auth/login').send({ username: caissier.username, password: caissier.password })).body
      .data.token;
  });

  afterAll(async () => {
    try {
      const { rows } = await pool.query('SELECT id FROM factures WHERE location_id = ANY($1::int[])', [[sites.A, sites.B]]);
      await TestDB.deleteInvoicesByIds(rows.map((r: { id: number }) => r.id));
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [[sites.A, sites.B]]);
      await removeRoleFixtures(fixtures);
    } finally {
      await pool.end();
    }
  });

  it('101 tickets + 2 factures à crédit : 390 400 vendus, 170 000 dus, les 2 non soldées en liste', async () => {
    const res = await request(app)
      .get(`/api/factures?du=${aujourdhui}&au=${aujourdhui}&location_id=${sites.A}&statut=en_attente,partielle&limit=6`)
      .set(auth(caissierToken));
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    expect(res.body.summary).toMatchObject({ nombre: 103, non_soldees: 2 });
    expect(Number(res.body.summary.total)).toBe(390400);
    expect(Number(res.body.summary.reste_du)).toBe(170000);
    expect(res.body.data.map((f: any) => Number(f.total)).sort((a: number, b: number) => a - b)).toEqual([70000, 100000]);
    expect(res.body.pagination.total).toBe(2);
    // Ce que l'écran charge : quelques kilo-octets, à 500 tickets comme à 5.
    expect(Buffer.byteLength(JSON.stringify(res.body))).toBeLessThan(5 * 1024);
  });

  it('le caissier de la boutique A ne lit pas la boutique B (403), l’admin lit les deux', async () => {
    const refus = await request(app)
      .get(`/api/factures?du=${aujourdhui}&au=${aujourdhui}&location_id=${sites.B}`)
      .set(auth(caissierToken));
    expect(refus.status).toBe(403);
    expect(refus.body.code).toBe('HORS_AFFECTATION');

    const deux = await request(app)
      .get(`/api/factures?du=${aujourdhui}&au=${aujourdhui}&location_id=${sites.A},${sites.B}&limit=1`)
      .set(auth(adminToken));
    expect(deux.status).toBe(200);
    expect(deux.body.summary.nombre).toBe(109);
    expect(Number(deux.body.summary.total)).toBe(390400 + 5000 + 12000);
    expect(Number(deux.body.summary.reste_du)).toBe(182000);
  });

  it('la veille ne compte que la veille ; la liste suit le statut, pas le résumé', async () => {
    const veille = (await pool.query(`SELECT to_char(CURRENT_DATE - 1, 'YYYY-MM-DD') AS j`)).rows[0].j;
    const res = await request(app)
      .get(`/api/factures?du=${veille}&au=${veille}&location_id=${sites.A}&statut=payee`)
      .set(auth(adminToken));
    expect(res.body.summary.nombre).toBe(1);
    expect(Number(res.body.summary.total)).toBe(30000);
    expect(res.body.data).toHaveLength(1);
  });

  it('paramètres mal formés : 400 en français', async () => {
    const mauvaiseDate = await request(app).get('/api/factures?du=05/12/2026').set(auth(adminToken));
    expect(mauvaiseDate.status).toBe(400);
    const aLEnvers = await request(app).get('/api/factures?du=2026-12-05&au=2026-12-01').set(auth(adminToken));
    expect(aLEnvers.status).toBe(400);
    const statut = await request(app).get('/api/factures?statut=perdue').set(auth(adminToken));
    expect(statut.status).toBe(400);
    const boutique = await request(app).get('/api/factures?location_id=abc').set(auth(adminToken));
    expect(boutique.status).toBe(400);
    // Les anciens appels restent valides : un seul statut, aucun filtre.
    expect((await request(app).get('/api/factures?statut=en_attente&limit=1').set(auth(adminToken))).status).toBe(200);
    expect((await request(app).get('/api/factures?statut=').set(auth(adminToken))).status).toBe(200);
  });
});
