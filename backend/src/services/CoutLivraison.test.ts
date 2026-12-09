import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';
import { produitService } from './ProduitService';
import { applyStockMovement } from './StockCostingService';

/**
 * Lot 15-B (fiche 15, D2) : le bon de livraison garde le coût du jour de la
 * livraison. Avant : livré à 1 800, facturé après une réception à 3 000 →
 * coût 2 400 (le prix d'achat du moment), fiche facture « coût 4 800, marge
 * 200, 4 % » au lieu de 3 600, 1 400, 28 %. Maintenant : le passage à « livré »
 * fige sur chaque ligne le coût moyen du site qui livre (même source que la
 * vente directe, lot 10-B, et que la valeur du mouvement, lot 15-C) ; la
 * conversion le recopie ; un ancien bon sans coût prend le coût du jour et
 * `verifier-base.mjs` le signale.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let tiersId: number;
let fixtures: RoleFixture[] = [];
const tokens: Record<string, string> = {};
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const factureIds: number[] = [];
const auth = (jeton = adminToken) => ({ Authorization: `Bearer ${jeton}` });

/** Produit à 2 500, coût 1 800, `stock` unités au site principal. */
async function produit(nom: string, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `CLV-${nom}-${suffix}`,
    nom: `${nom} ${suffix}`,
    prix_achat: 1800,
    prix_vente: 2500,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

async function devisConfirme(produitId: number, quantite: number): Promise<number> {
  const res = await request(app)
    .post('/api/devis')
    .set(auth())
    .send({ tiers_id: tiersId, lignes: [{ produit_id: produitId, quantite, prix_unitaire: 2500 }] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return res.body.data.id;
}

async function bon(devisId: number, produitId: number, commandee: number, livree: number): Promise<{ id: number; numero: string; location: number }> {
  const res = await request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({
      tiers_id: tiersId,
      devis_id: devisId,
      lignes: [{ produit_id: produitId, quantite_commandee: commandee, quantite_livree: livree, prix_unitaire: 2500 }],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  blIds.push(res.body.data.id);
  const { rows } = await pool.query('SELECT numero_bl, location_id FROM bons_livraison WHERE id = $1', [res.body.data.id]);
  return { id: res.body.data.id, numero: rows[0].numero_bl, location: Number(rows[0].location_id) };
}

async function livrer(blId: number) {
  const res = await request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: 'livre' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** Réception de `quantite` au coût `cout`, comme une réception fournisseur (stock puis mouvement, une transaction). */
async function recevoir(produitId: number, locationId: number, quantite: number, cout: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await applyStockMovement(client, {
      produitId,
      locationId,
      delta: quantite,
      unitCost: cout,
      type: 'commande',
      raison: `Réception test 15-B ${suffix}`,
      reference: `REC-15B-${suffix}`,
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function facturer(blId: number): Promise<number> {
  const res = await request(app).post(`/api/bons-livraison/${blId}/convert`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  factureIds.push(res.body.data.facture_id);
  return res.body.data.facture_id;
}

/** Coût et marge d'une facture, avec la formule des rapports (`ReportingService`). */
async function margeFacture(factureId: number) {
  const { rows } = await pool.query(
    `SELECT SUM(total_ligne)::float AS total,
            SUM(quantite * prix_achat_unitaire)::float AS cout,
            SUM(total_ligne - quantite * prix_achat_unitaire)::float AS marge
     FROM document_lignes WHERE document_type = 'facture' AND document_id = $1`,
    [factureId]
  );
  return rows[0];
}

const coutDuBon = async (blId: number) =>
  (
    await pool.query(
      "SELECT prix_achat_unitaire::float AS cout FROM document_lignes WHERE document_type = 'bl' AND document_id = $1 ORDER BY id",
      [blId]
    )
  ).rows.map((r) => r.cout);

const cmp = async (produitId: number, locationId: number) =>
  Number(
    (await pool.query('SELECT cmp FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, locationId]))
      .rows[0].cmp
  );

describe('Lot 15-B : le bon de livraison garde le coût du jour de la livraison', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    tiersId = await TestDB.createTestClient({ nom: `Client coût livraison ${suffix}` });
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const l = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens[f.role] = l.body.data.token;
    }
  });

  afterAll(async () => {
    try {
      if (factureIds.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [factureIds]);
        await TestDB.deleteInvoicesByIds(factureIds);
      }
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
      await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
      await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
      await removeRoleFixtures(fixtures);
    } finally {
      await pool.end();
    }
  });

  it('D2 rejoué : livré à 1 800, réception à 3 000, facturé : coût 3 600, marge 1 400 (avant : 4 800 et 200)', async () => {
    const p = await produit('Cable', 4);
    const devisId = await devisConfirme(p, 2);
    const bl = await bon(devisId, p, 2, 2);
    await livrer(bl.id);

    // Le coût figé est celui du mouvement de sortie (lot 15-C), même source.
    expect(await coutDuBon(bl.id)).toEqual([1800]);
    const { rows: mvt } = await pool.query(
      'SELECT cout_unitaire::float AS cout, valeur::float AS valeur FROM mouvements_stock WHERE reference_liee = $1 AND produit_id = $2',
      [bl.numero, p]
    );
    expect(mvt).toEqual([{ cout: 1800, valeur: -3600 }]);

    await recevoir(p, bl.location, 2, 3000);
    expect(await cmp(p, bl.location)).toBe(2400);

    // Les notes d'un bon livré se modifient encore (02-B) : le coût ne bouge pas.
    const notes = await request(app).put(`/api/bons-livraison/${bl.id}`).set(auth()).send({ notes: 'Remis au gardien' });
    expect(notes.status, JSON.stringify(notes.body)).toBe(200);
    expect(await coutDuBon(bl.id)).toEqual([1800]);

    const factureId = await facturer(bl.id);
    const { rows: lignes } = await pool.query(
      "SELECT prix_achat_unitaire::float AS cout FROM document_lignes WHERE document_type = 'facture' AND document_id = $1",
      [factureId]
    );
    expect(lignes).toEqual([{ cout: 1800 }]);
    expect(await margeFacture(factureId)).toEqual({ total: 5000, cout: 3600, marge: 1400 });
  });

  it('deux bons d’un devis, livrés de part et d’autre d’une réception : chacun garde son coût (figé à la livraison, pas à la création)', async () => {
    const p = await produit('Souris', 2);
    const devisId = await devisConfirme(p, 3);
    const bl1 = await bon(devisId, p, 3, 1);
    await livrer(bl1.id);
    // Le second bon est créé avant la réception, livré après : son coût est celui de sa sortie.
    const bl2 = await bon(devisId, p, 3, 2);
    expect(await coutDuBon(bl2.id)).toEqual([0]);
    await recevoir(p, bl1.location, 1, 3000); // 1 à 1 800 + 1 à 3 000 → 2 400
    await livrer(bl2.id);
    expect(await coutDuBon(bl1.id)).toEqual([1800]);
    expect(await coutDuBon(bl2.id)).toEqual([2400]);

    const f1 = await facturer(bl1.id);
    const f2 = await facturer(bl2.id);
    expect(await margeFacture(f1)).toEqual({ total: 2500, cout: 1800, marge: 700 });
    expect(await margeFacture(f2)).toEqual({ total: 5000, cout: 4800, marge: 200 });
  });

  it('un ancien bon livré sans coût : facturé au coût moyen du jour de son site, et signalé par le vérificateur', async () => {
    const p = await produit('Clavier', 3);
    const devisId = await devisConfirme(p, 1);
    const bl = await bon(devisId, p, 1, 1);
    await livrer(bl.id);
    // Bon livré avant 15-B : aucun coût sur sa ligne.
    await pool.query("UPDATE document_lignes SET prix_achat_unitaire = 0 WHERE document_type = 'bl' AND document_id = $1", [bl.id]);
    await recevoir(p, bl.location, 2, 3000); // 2 à 1 800 + 2 à 3 000 → 2 400

    const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
      env: { ...process.env },
      encoding: 'utf8',
    });
    const sortie = `${verif.stdout}\n${verif.stderr}`;
    expect(sortie).toContain('sans coût de livraison');
    expect(sortie).toContain(bl.numero);

    const factureId = await facturer(bl.id);
    expect(await margeFacture(factureId)).toEqual({ total: 2500, cout: 2400, marge: 100 });
  });

  it('le coût d’une ligne de bon reste au gérant et à l’admin', async () => {
    const p = await produit('Ecran', 2);
    const devisId = await devisConfirme(p, 1);
    const bl = await bon(devisId, p, 1, 1);
    await livrer(bl.id);

    const admin = await request(app).get(`/api/bons-livraison/${bl.id}`).set(auth());
    expect(admin.status).toBe(200);
    expect(Number(admin.body.data.lignes[0].prix_achat_unitaire)).toBe(1800);
    for (const role of ['manager']) {
      const res = await request(app).get(`/api/bons-livraison/${bl.id}`).set(auth(tokens[role]));
      expect(res.status, role).toBe(200);
      expect(Number(res.body.data.lignes[0].prix_achat_unitaire), role).toBe(1800);
    }
    for (const role of ['magasin_staff']) {
      const res = await request(app).get(`/api/bons-livraison/${bl.id}`).set(auth(tokens[role]));
      expect(res.status, role).toBe(200);
      expect(res.body.data.lignes[0], role).not.toHaveProperty('prix_achat_unitaire');
      expect(res.body.data.lignes[0].quantite_livree, role).toBe(1);
    }
    // Lot 24-A1 : le bon de livraison est l'écran du vendeur et des responsables
    // (`salesDocuments`) ; caissier, dépôt et lecteur n'en lisent plus aucun.
    for (const role of ['caissier', 'depot_staff', 'viewer']) {
      const res = await request(app).get(`/api/bons-livraison/${bl.id}`).set(auth(tokens[role]));
      expect(res.status, role).toBe(403);
    }
  });
});
