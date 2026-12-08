import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 13-A : « Exécuter » un transfert ne déplace son stock qu'une fois, même
 * cliqué quatre fois en même temps ; site inconnu, inactif ou produit en
 * double : 422 en français, jamais 500.
 */
describe('Transfert : exécuté une seule fois (lot 13-A)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let source: number;
  let destination: number;
  let inactif: number;
  let produitId: number;

  const stock = async (locationId: number) =>
    Number((await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, locationId])).rows[0]?.quantite ?? 0);
  const creer = (body: Record<string, unknown>) => request(app).post('/api/stock-transfers').set(auth()).send(body);

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES
         ($1, 'Dépôt transfert', 'depot', true), ($2, 'Boutique transfert', 'magasin', true), ($3, 'Site fermé', 'depot', false)
       RETURNING id`,
      [`TD-${suffix}`.slice(0, 20), `TB-${suffix}`.slice(0, 20), `TF-${suffix}`.slice(0, 20)]
    );
    [source, destination, inactif] = rows.map((r) => r.id);
    produitId = await TestDB.createTestProduct({ reference: `TRF-${suffix}`, nom: 'Article transféré', prix_vente: 1000, stock: 0 });
    await pool.query('INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 10, 500)', [produitId, source]);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('quatre « Exécuter » simultanés : un seul passe, le stock ne bouge qu’une fois', async () => {
    const cree = await creer({ location_source_id: source, location_destination_id: destination, lignes: [{ produit_id: produitId, quantite_demandee: 1 }] });
    expect(cree.status).toBe(201);
    const id = cree.body.data.id;
    const reponses = await Promise.all(
      Array.from({ length: 4 }, () => request(app).post(`/api/stock-transfers/${id}/complete`).set(auth()))
    );
    const statuts = reponses.map((r) => r.status).sort();
    expect(statuts).toEqual([200, 409, 409, 409]);
    expect(await stock(source)).toBe(9);
    expect(await stock(destination)).toBe(1);
    const { rows } = await pool.query('SELECT reference_liee, transfer_id FROM mouvements_stock WHERE transfer_id = $1', [id]);
    expect(rows).toHaveLength(2);
    expect(rows.every((m) => m.reference_liee === cree.body.data.numero_transfer)).toBe(true);
  });

  it('annuler un transfert déjà exécuté : refusé, rien ne bouge', async () => {
    const cree = await creer({ location_source_id: source, location_destination_id: destination, lignes: [{ produit_id: produitId, quantite_demandee: 1 }] });
    const id = cree.body.data.id;
    const [fait, annule] = await Promise.all([
      request(app).post(`/api/stock-transfers/${id}/complete`).set(auth()),
      request(app).post(`/api/stock-transfers/${id}/cancel`).set(auth()),
    ]);
    const { rows } = await pool.query('SELECT statut FROM stock_transfers WHERE id = $1', [id]);
    // Un seul des deux gestes l'emporte, jamais les deux.
    expect([fait.status < 300, annule.status < 300].filter(Boolean)).toHaveLength(1);
    expect(['livre', 'annule']).toContain(rows[0].statut);
    expect(await stock(source) + await stock(destination)).toBe(10);
  });

  it('site inconnu, site inactif, produit en double : 422 en français', async () => {
    const inconnu = await creer({ location_source_id: source, location_destination_id: 999999, lignes: [{ produit_id: produitId, quantite_demandee: 1 }] });
    expect(inconnu.status).toBe(422);
    expect(inconnu.body.error).toMatch(/arrivée n’existe pas/);
    const ferme = await creer({ location_source_id: source, location_destination_id: inactif, lignes: [{ produit_id: produitId, quantite_demandee: 1 }] });
    expect(ferme.status).toBe(422);
    const double = await creer({
      location_source_id: source,
      location_destination_id: destination,
      lignes: [{ produit_id: produitId, quantite_demandee: 1 }, { produit_id: produitId, quantite_demandee: 2 }],
    });
    expect(double.status).toBe(422);
    expect(double.body.error).toMatch(/deux fois/);
  });
});
