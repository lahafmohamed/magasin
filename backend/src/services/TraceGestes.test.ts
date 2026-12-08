import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { AuditService } from './AuditService';

/**
 * Lot 26-A1 (défauts D1, D2, D3 de la fiche 26) : la journée rejouée. Sortie
 * et apport de tiroir, acompte, son application, son remboursement, plafond
 * de crédit monté, contact supprimé : chaque geste laisse une ligne avec son
 * auteur, son numéro, son montant et, quand il compte, l'avant et l'après.
 */
describe('Chaque geste d’argent laisse sa ligne (lot 26-A1)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let adminId: number;
  let magasinId: number;
  let sessionId: number;
  let tiersId: number;
  let acompteId: number;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  const ligne = async (table: string, recordId: number, action: string) => {
    const { rows } = await pool.query(
      `SELECT * FROM audit_log WHERE table_name = $1 AND record_id = $2 AND action = $3 ORDER BY id`,
      [table, recordId, action]
    );
    return rows;
  };

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`TG-${suffix}`.slice(0, 20), `Boutique traces ${suffix}`]
    );
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 100000 });
    expect(ouverture.status, JSON.stringify(ouverture.body)).toBe(201);
    sessionId = ouverture.body.data.id;
    tiersId = await TestDB.createTestClient({ nom: `Client traces ${suffix}` });
  });

  afterAll(async () => {
    // Pas de créance laissée derrière : ReportingService.test.ts compte les impayés de toute la base.
    const { rows } = await pool.query('SELECT id FROM factures WHERE tiers_id = $1', [tiersId]);
    await TestDB.deleteInvoicesByIds(rows.map((r) => r.id));
    await pool.end();
  });

  it('D1 : sortie de 20 000 et apport de 10 000 dans le tiroir', async () => {
    const sortie = await request(app).post(`/api/caisse/${sessionId}/mouvement-divers`).set(auth()).send({
      type: 'decaissement', categorie: 'autre_sortie', montant: 20000, methode_paiement: 'espece', libelle: 'Achat de sacs',
    });
    expect(sortie.status, JSON.stringify(sortie.body)).toBe(201);
    const apport = await request(app).post(`/api/caisse/${sessionId}/mouvement-divers`).set(auth()).send({
      type: 'encaissement', categorie: 'apport', montant: 10000, methode_paiement: 'espece', libelle: 'Monnaie du patron',
    });
    expect(apport.status).toBe(201);

    const [s] = await ligne('mouvements_caisse', sortie.body.data.id, 'autre_sortie');
    expect(s).toMatchObject({ user_id: adminId, montant: '20000.00', motif: 'Achat de sacs', magasin_id: magasinId });
    expect(s.new_values).toMatchObject({ type: 'decaissement', methode_paiement: 'espece', session_caisse_id: sessionId });
    const [a] = await ligne('mouvements_caisse', apport.body.data.id, 'apport');
    expect(a).toMatchObject({ user_id: adminId, montant: '10000.00', motif: 'Monnaie du patron', magasin_id: magasinId });
  });

  it('D3 : acompte client de 15 000 en espèces', async () => {
    const res = await request(app).post(`/api/tiers/${tiersId}/acomptes-client`).set(auth()).send({
      montant: 15000, methode_paiement: 'espece', magasin_id: magasinId, notes: 'Avance sur commande',
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    acompteId = (await pool.query('SELECT id FROM acomptes_clients WHERE tiers_id = $1 ORDER BY id DESC LIMIT 1', [tiersId])).rows[0].id;
    const [l] = await ligne('acomptes_clients', acompteId, 'create');
    expect(l).toMatchObject({
      user_id: adminId, document_numero: `ACO-${acompteId}`, montant: '15000.00', motif: 'Avance sur commande', magasin_id: magasinId,
    });
    expect(l.new_values).toMatchObject({ tiers_id: tiersId, methode_paiement: 'espece' });
  });

  it('acompte appliqué à une facture, puis remboursé : avant → après', async () => {
    const { rows } = await pool.query(
      `INSERT INTO factures (numero_facture, tiers_id, date_facture, sous_total, total, montant_paye, remaining_due, statut)
       VALUES ($1, $2, CURRENT_DATE, 8000, 8000, 0, 8000, 'en_attente') RETURNING id`,
      [`FAC-TG-${suffix}`, tiersId]
    );
    const apply = await request(app).post(`/api/acomptes/${acompteId}/apply`).set(auth()).send({ facture_id: rows[0].id, montant: 5000 });
    expect(apply.status, JSON.stringify(apply.body)).toBeLessThan(300);
    const [ap] = await ligne('acomptes_clients', acompteId, 'appliquer');
    expect(ap).toMatchObject({ user_id: adminId, document_numero: `FAC-TG-${suffix}`, montant: '5000.00' });
    expect(ap.old_values).toMatchObject({ montant_restant: 15000 });

    const refund = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 4000, methode_paiement: 'espece' });
    expect(refund.status, JSON.stringify(refund.body)).toBeLessThan(300);
    const [rb] = await ligne('acomptes_clients', acompteId, 'rembourser');
    expect(rb).toMatchObject({ user_id: adminId, document_numero: `ACO-${acompteId}`, montant: '4000.00', magasin_id: magasinId });
    expect(rb.old_values.montant_restant).toBe(10000);
    expect(rb.new_values.montant_restant).toBe(6000);
  });

  it('D2 : plafond de crédit monté de 3 000 000 à 9 000 000', async () => {
    await pool.query('UPDATE tiers SET credit_max = 3000000 WHERE id = $1', [tiersId]);
    const res = await request(app).put(`/api/tiers/${tiersId}`).set(auth()).send({ credit_max: 9000000, telephone: '0700000000' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [l] = await ligne('tiers', tiersId, 'update');
    expect(l.user_id).toBe(adminId);
    expect(l.montant).toBe('9000000.00');
    expect(Number(l.old_values.credit_max)).toBe(3000000);
    expect(Number(l.new_values.credit_max)).toBe(9000000);
    expect(l.new_values.telephone).toBe('0700000000');
    // Seuls les champs changés : rien d'autre ne recopie la fiche.
    expect(Object.keys(l.new_values).sort()).toEqual(['credit_max', 'telephone']);
  });

  it('modifier sans rien changer ne laisse pas de ligne vide', async () => {
    const avant = (await ligne('tiers', tiersId, 'update')).length;
    const res = await request(app).put(`/api/tiers/${tiersId}`).set(auth()).send({ telephone: '0700000000' });
    expect(res.status).toBe(200);
    expect((await ligne('tiers', tiersId, 'update')).length).toBe(avant);
  });

  it('D2 : contact supprimé, avec ce qu’il était', async () => {
    const autre = await TestDB.createTestClient({ nom: `Contact supprimé ${suffix}` });
    const res = await request(app).delete(`/api/tiers/${autre}`).set(auth());
    expect(res.status).toBe(200);
    const [l] = await ligne('tiers', autre, 'delete');
    expect(l.user_id).toBe(adminId);
    expect(l.old_values.raison_sociale).toContain(`Contact supprimé ${suffix}`);
    expect(l.document_numero).toBeTruthy();
  });

  it('ROLLBACK : la trace part avec le geste', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await AuditService.trace(client, { userId: adminId, action: 'test-rollback-26a1', table: 'tiers', recordId: tiersId, montant: 1 });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect((await ligne('tiers', tiersId, 'test-rollback-26a1')).length).toBe(0);
  });

  it('une trace impossible fait échouer le geste (rien n’est avalé)', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(
        AuditService.trace(client, { userId: adminId, action: 'x', table: 'tiers', recordId: tiersId, source: 'inconnue' as never })
      ).rejects.toThrow();
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
