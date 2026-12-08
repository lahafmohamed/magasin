import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 1 (ventes) — « Nouvelle facture » ne s'enregistre qu'une fois.
 *
 * `POST /api/factures` accepte `idempotency_key` : un renvoi après une coupure
 * (ou un double clic) avec la même clé et le même contenu rend la facture
 * déjà enregistrée (200, `idempotent: true`) sans ressortir le stock ni
 * débiter le client une seconde fois ; la même clé avec d'autres lignes est
 * refusée (409 `CLE_FACTURE_CONFLIT`). `GET /api/factures/par-cle/:cle` dit à
 * l'écran si la facture est passée.
 */
describe('Nouvelle facture : une saisie, une facture (POST /api/factures + idempotency_key)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  const cle = (nom: string) => `fi-test-${suffix}-${nom}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  let locationId: number;
  let tiersId: number;
  let produitId: number;
  const factureIds = new Set<number>();

  const facturer = (body: Record<string, unknown>) => request(app).post('/api/factures').set(auth()).send(body);
  const panier = (idempotency_key: string | undefined, quantite = 1, extra: Record<string, unknown> = {}) => ({
    tiers_id: tiersId,
    location_id: locationId,
    lignes: [{ produit_id: produitId, quantite, prix_unitaire: 5000 }],
    ...(idempotency_key ? { idempotency_key } : {}),
    ...extra,
  });

  async function stockMagasin(): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return Number(rows[0]?.quantite ?? 0);
  }

  async function facturesDeLaCle(key: string): Promise<number[]> {
    const { rows } = await pool.query('SELECT id FROM factures WHERE cle_vente = $1', [key]);
    return rows.map((r) => Number(r.id));
  }

  async function lignesDeFacture(): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM document_lignes WHERE document_type = 'facture' AND produit_id = $1`,
      [produitId]
    );
    return rows[0].n;
  }

  async function sortiesDeStock(): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM mouvements_stock
        WHERE produit_id = $1 AND location_id = $2 AND type_mouvement = 'vente'`,
      [produitId, locationId]
    );
    return rows[0].n;
  }

  async function debitsClient(): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM compte_client_lignes WHERE tiers_id = $1 AND type_operation = 'facture'`,
      [tiersId]
    );
    return rows[0].n;
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;

    const { rows: locs } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif)
       VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`TFI-${suffix}`.slice(0, 20), `Magasin factures ${suffix}`]
    );
    locationId = locs[0].id;

    // credit_max NULL : sans limite — la facture est à crédit (pas d'encaissement ici).
    tiersId = await TestDB.createTestClient({ nom: `Client facture clé ${suffix}` });
    produitId = await TestDB.createTestProduct({ reference: `FI-${suffix}`, nom: 'Souris clé', prix_vente: 5000, stock: 0 });
    await pool.query(
      `INSERT INTO stock_par_location (produit_id, location_id, quantite) VALUES ($1, $2, 30)
       ON CONFLICT (produit_id, location_id) DO UPDATE SET quantite = 30`,
      [produitId, locationId]
    );
  });

  afterAll(async () => {
    try {
      const { rows } = await pool.query(
        `SELECT DISTINCT dl.document_id AS id FROM document_lignes dl
          WHERE dl.document_type = 'facture' AND dl.produit_id = $1`,
        [produitId]
      );
      for (const r of rows) factureIds.add(Number(r.id));
      const ids = [...factureIds];
      if (ids.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [ids]);
        await TestDB.deleteInvoicesByIds(ids);
      }
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM produits WHERE id = $1', [produitId]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
      // La boutique de test : sa caisse (`magasins`) et son « Défectueux » suivent en cascade.
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
    } finally {
      await pool.end();
    }
  });

  it('crée la facture avec sa clé, et un renvoi rend la même facture sans rien ressortir du stock', async () => {
    const key = cle('renvoi');
    const avant = await stockMagasin();

    const premier = await facturer(panier(key, 2));
    expect(premier.status, JSON.stringify(premier.body)).toBe(201);
    expect(premier.body.message).toBe('Facture créée et stock mis à jour');
    const facture = premier.body.data;
    factureIds.add(facture.id);
    expect(facture).toMatchObject({ idempotent: false, total: 10000 });
    expect(facture.numero_facture).toMatch(/^FAC-\d{4}-\d{5}$/);
    expect(await stockMagasin()).toBe(avant - 2);

    // La clé et l'empreinte du contenu sont écrites sur la facture.
    const { rows: [ecrite] } = await pool.query('SELECT cle_vente, empreinte_vente FROM factures WHERE id = $1', [facture.id]);
    expect(ecrite.cle_vente).toBe(key);
    expect(ecrite.empreinte_vente).toMatch(/^[0-9a-f]{64}$/);

    const lignesAvant = await lignesDeFacture();
    const sortiesAvant = await sortiesDeStock();
    const debitsAvant = await debitsClient();

    // Renvoi (coupure, double clic) : la même facture, rien de plus. Les notes
    // corrigées entre-temps ne font pas une autre facture.
    const renvoi = await facturer(panier(key, 2, { notes: 'Ajoutée après la coupure' }));
    expect(renvoi.status, JSON.stringify(renvoi.body)).toBe(200);
    expect(renvoi.body.data).toEqual({
      id: facture.id,
      numero_facture: facture.numero_facture,
      total: 10000,
      idempotent: true,
    });
    expect(renvoi.body.message).toBe(`Facture ${facture.numero_facture} déjà enregistrée`);

    expect(await stockMagasin()).toBe(avant - 2);
    expect(await facturesDeLaCle(key)).toEqual([facture.id]);
    expect(await lignesDeFacture()).toBe(lignesAvant);
    expect(await sortiesDeStock()).toBe(sortiesAvant);
    expect(await debitsClient()).toBe(debitsAvant);
  });

  it('trois envois simultanés de la même saisie : une facture, un seul retrait de stock', async () => {
    const key = cle('simultane');
    const avant = await stockMagasin();
    const sortiesAvant = await sortiesDeStock();

    const reponses = await Promise.all([
      facturer(panier(key, 1)),
      facturer(panier(key, 1)),
      facturer(panier(key, 1)),
    ]);
    for (const r of reponses) expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const ids = new Set(reponses.map((r) => r.body.data.id));
    expect(ids.size).toBe(1);
    ids.forEach((id) => factureIds.add(id));

    expect(reponses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(reponses.filter((r) => r.body.data.idempotent === true)).toHaveLength(2);
    expect(await facturesDeLaCle(key)).toHaveLength(1);
    expect(await stockMagasin()).toBe(avant - 1);
    expect(await sortiesDeStock()).toBe(sortiesAvant + 1);
  });

  it('même clé, autres lignes : 409 CLE_FACTURE_CONFLIT qui nomme la facture, rien d’écrit', async () => {
    const key = cle('autre');
    const premier = await facturer(panier(key, 1));
    expect(premier.status).toBe(201);
    factureIds.add(premier.body.data.id);
    const avant = await stockMagasin();
    const sortiesAvant = await sortiesDeStock();

    const autre = await facturer(panier(key, 3));
    expect(autre.status).toBe(409);
    expect(autre.body.success).toBe(false);
    expect(autre.body.code).toBe('CLE_FACTURE_CONFLIT');
    expect(autre.body.error).toContain(premier.body.data.numero_facture);
    // L'écran ouvre la facture déjà enregistrée sans relecture.
    expect(autre.body.facture_id).toBe(premier.body.data.id);
    expect(autre.body.numero_facture).toBe(premier.body.data.numero_facture);

    // Une remise sur le total en plus est aussi un autre contenu.
    const remise = await facturer(panier(key, 1, { remise_globale: 1000 }));
    expect(remise.status).toBe(409);
    expect(remise.body.code).toBe('CLE_FACTURE_CONFLIT');

    expect(await stockMagasin()).toBe(avant);
    expect(await sortiesDeStock()).toBe(sortiesAvant);
    expect(await facturesDeLaCle(key)).toEqual([premier.body.data.id]);
  });

  it('GET /factures/par-cle/:cle : la facture enregistrée sous la clé, 404 FACTURE_ABSENTE sinon', async () => {
    const key = cle('lecture');
    const cree = await facturer(panier(key, 1));
    expect(cree.status).toBe(201);
    factureIds.add(cree.body.data.id);

    const lu = await request(app).get(`/api/factures/par-cle/${encodeURIComponent(key)}`).set(auth());
    expect(lu.status).toBe(200);
    expect(lu.body.data).toMatchObject({
      id: cree.body.data.id,
      numero_facture: cree.body.data.numero_facture,
      total: 5000,
      statut: 'en_attente',
    });
    // L'empreinte reste côté serveur.
    expect(lu.body.data).not.toHaveProperty('empreinte');
    expect(lu.body.data).not.toHaveProperty('empreinte_vente');

    const absente = await request(app).get(`/api/factures/par-cle/${cle('jamais-envoyee')}`).set(auth());
    expect(absente.status).toBe(404);
    expect(absente.body.code).toBe('FACTURE_ABSENTE');

    const courte = await request(app).get('/api/factures/par-cle/abc').set(auth());
    expect(courte.status).toBe(400);

    const anonyme = await request(app).get(`/api/factures/par-cle/${encodeURIComponent(key)}`);
    expect(anonyme.status).toBe(401);
  });

  it('sans clé : chaque envoi crée sa facture, aucune clé écrite (comportement d’avant)', async () => {
    const avant = await stockMagasin();
    const a = await facturer(panier(undefined, 1));
    const b = await facturer(panier(undefined, 1));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    factureIds.add(a.body.data.id);
    factureIds.add(b.body.data.id);
    expect(a.body.data.id).not.toBe(b.body.data.id);
    expect(await stockMagasin()).toBe(avant - 2);
    const { rows } = await pool.query('SELECT cle_vente FROM factures WHERE id = ANY($1::int[])', [
      [a.body.data.id, b.body.data.id],
    ]);
    expect(rows.every((r) => r.cle_vente === null)).toBe(true);
  });

  it('refuse une clé trop courte (validation du schéma), sans rien écrire', async () => {
    const avant = await stockMagasin();
    const res = await facturer(panier('court', 1));
    expect(res.status).toBe(400);
    expect(await stockMagasin()).toBe(avant);
  });
});
