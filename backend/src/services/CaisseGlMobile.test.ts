import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes, magasinPrincipal } from '../test/helpers';

/**
 * Lot 07-F : Moov Money est un paiement mobile partout. Au grand livre de la
 * caisse (CAISSE_GL_POSTING), un encaissement mobile va au compte 54, les
 * espèces au 53 — Moov Money tombait sur le compte des espèces.
 */
describe('Caisse → grand livre : Moov Money au compte des paiements mobiles (lot 07-F)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  const avant = process.env.CAISSE_GL_POSTING;
  let token: string;
  let clientId: number;
  const nom = `Client GL mobile ${suffix}`;

  beforeAll(async () => {
    process.env.CAISSE_GL_POSTING = 'true';
    token = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    await assurerCaissesOuvertes();
    clientId = await TestDB.createTestClient({ nom });
  });

  afterAll(async () => {
    if (avant === undefined) delete process.env.CAISSE_GL_POSTING;
    else process.env.CAISSE_GL_POSTING = avant;
    await pool.end();
  });

  it.each([
    ['moov_money', '54'],
    ['wave', '54'],
    ['espece', '53'],
  ])('un acompte en %s débite le compte %s', async (methode_paiement, compte) => {
    const res = await request(app)
      .post(`/api/tiers/${clientId}/acomptes-client`)
      .set('Authorization', `Bearer ${token}`)
      .send({ montant: 5000, methode_paiement, magasin_id: await magasinPrincipal(), reference_number: `GL-${methode_paiement}-${suffix}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { rows: gl } = await pool.query(
      `SELECT compte_numero, debit::float AS debit, credit::float AS credit FROM ecritures_comptables
        WHERE reference_type = 'caisse_mouvement' AND reference_id = $1 AND libelle LIKE $2
        ORDER BY compte_numero`,
      [res.body.data.id, `Acompte — ${nom}%`]
    );
    expect(gl.map((l) => [l.compte_numero, l.debit, l.credit])).toEqual([
      ['419', 0, 5000],
      [compte, 5000, 0],
    ]);
  });
});
