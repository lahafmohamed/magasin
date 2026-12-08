import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 04-B (défaut D2 de la fiche 04) : un acompte ne se dépense que par le
 * geste qui le dit. Appliquer 10 000 d'un acompte de 50 000 dépensait aussi
 * les 40 000 restants sur les autres factures du client ; rembourser 10 000
 * en dépensait le reste.
 */
describe('Acompte : rien ne bouge sans un geste (lot 04-B)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let tiersId: number;
  let magasinId: number;
  let acompteId: number;
  let ancienne: number;
  let recente: number;

  const facture = async (numero: string, jours: number) =>
    (await pool.query(
      `INSERT INTO factures (numero_facture, tiers_id, date_facture, sous_total, total, montant_paye, remaining_due, statut)
       VALUES ($1, $2, CURRENT_DATE - $3::int, 30000, 30000, 0, 30000, 'en_attente') RETURNING id`,
      [numero, tiersId, jours]
    )).rows[0].id;
  const etat = async () => {
    const f = await pool.query('SELECT id, montant_paye::numeric AS paye FROM factures WHERE id = ANY($1::int[]) ORDER BY id', [[ancienne, recente]]);
    const a = await pool.query('SELECT montant_restant::numeric AS reste FROM acomptes_clients WHERE id = $1', [acompteId]);
    return { ancienne: Number(f.rows[0].paye), recente: Number(f.rows[1].paye), reste: Number(a.rows[0].reste) };
  };

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`AC-${suffix}`.slice(0, 20), `Boutique acomptes ${suffix}`]
    );
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 100000 });
    expect(ouverture.status).toBe(201);
    tiersId = await TestDB.createTestClient({ nom: `Client acompte ${suffix}` });
    ancienne = await facture(`FAC-AC-${suffix}-1`, 10);
    recente = await facture(`FAC-AC-${suffix}-2`, 1);
    acompteId = (await pool.query(
      `INSERT INTO acomptes_clients (tiers_id, montant, montant_restant, methode_paiement, magasin_id)
       VALUES ($1, 50000, 50000, 'espece', $2) RETURNING id`,
      [tiersId, magasinId]
    )).rows[0].id;
  });

  afterAll(async () => {
    // Pas de créance laissée derrière : ReportingService.test.ts compte les impayés de toute la base.
    await TestDB.deleteInvoicesByIds([ancienne, recente]);
    await pool.end();
  });

  it('appliquer 10 000 à la facture choisie prend 10 000, et rien d’autre', async () => {
    const res = await request(app).post(`/api/acomptes/${acompteId}/apply`).set(auth()).send({ facture_id: recente, montant: 10000 });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await etat()).toEqual({ ancienne: 0, recente: 10000, reste: 40000 });
  });

  it('rembourser 10 000 rend 10 000, et ne dépense pas le reste', async () => {
    const res = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 10000, methode_paiement: 'espece' });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await etat()).toEqual({ ancienne: 0, recente: 10000, reste: 30000 });
  });
});
