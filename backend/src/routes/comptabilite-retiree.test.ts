import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';

/**
 * Lot 22-A : la comptabilité est retirée au commerçant. Plus aucune route ne
 * montre un compte ni n'accepte une écriture libre ; la trésorerie
 * prévisionnelle reste (21-B).
 */
describe('Comptabilité retirée (lot 22-A)', () => {
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
  });

  afterAll(async () => {
    await pool.end();
  });

  it.each([
    ['get', '/api/general-ledger'],
    ['get', '/api/general-ledger/trial-balance'],
    ['get', '/api/general-ledger/chart-of-accounts'],
    ['get', '/api/general-ledger/export'],
    ['get', '/api/general-ledger/export-pdf'],
    ['get', '/api/general-ledger/balance-sheet/export-pdf?date_fin=2026-12-31'],
    ['get', '/api/general-ledger/income-statement/export-pdf?date_debut=2026-01-01&date_fin=2026-12-31'],
    ['get', '/api/comptabilite/grand-livre/411'],
    ['post', '/api/comptabilite/ecritures'],
  ] as const)('%s %s : 404 pour l’admin', async (methode, url) => {
    const res = await request(app)[methode](url).set(auth()).send({
      date_ecriture: '2026-12-05',
      libelle: 'Saisie libre',
      lignes: [
        { compte_numero: '571', debit: 1000, credit: 0 },
        { compte_numero: '701', debit: 0, credit: 1000 },
      ],
    });
    expect(res.status).toBe(404);
  });

  it('aucune écriture libre n’a été passée', async () => {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM ecritures_comptables WHERE libelle = 'Saisie libre'");
    expect(rows[0].n).toBe(0);
  });

  it('la trésorerie prévisionnelle reste servie', async () => {
    const res = await request(app).get('/api/comptabilite/tresorerie?jours=14').set(auth());
    expect(res.status).toBe(200);
  });
});
