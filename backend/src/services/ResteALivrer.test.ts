import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { produitService } from './ProduitService';

/**
 * Lot 02-A (fiche 02, D2, D3) : on ne livre jamais plus que le devis.
 * - D2 : DEV-2026-00012 (riz 10, huile 2, 185 000) livré par le bon
 *   automatique, un bon partiel et un reliquat : riz −20, huile −6, factures
 *   400 000.
 * - D3 : 50 souris livrées sur un devis de 2, un portable hors devis accepté,
 *   3 portables commandés sur un devis de 2.
 * Maintenant : la confirmation ne crée plus de bon ; chaque bon est borné par
 * le reste de chaque ligne (`devis_livraison()`, migration 131), le devis
 * verrouillé : deux bons simultanés ne prennent pas deux fois le même reste.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let tiersId: number;
let riz: number; // 15 500 F
let huile: number; // 15 000 F
let souris: number; // 5 000 F
let portable: number; // 250 000 F, jamais sur un devis
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const factureIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `RAL-${nom}-${suffix}`,
    nom: `${nom} ${suffix}`,
    prix_achat: 1000,
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

type LigneDevis = { produit_id: number; quantite: number; prix_unitaire: number };

/** Devis créé et confirmé par l'API. */
async function devisConfirme(lignes: LigneDevis[]): Promise<number> {
  const res = await request(app).post('/api/devis').set(auth()).send({ tiers_id: tiersId, lignes });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return res.body.data.id;
}

type LigneBon = {
  produit_id: number;
  quantite_commandee: number;
  quantite_livree: number;
  prix_unitaire: number;
  hors_devis?: boolean;
};

async function creerBl(devisId: number, lignes: LigneBon[]) {
  const res = await request(app).post('/api/bons-livraison').set(auth()).send({ tiers_id: tiersId, devis_id: devisId, lignes });
  if (res.status === 201) blIds.push(res.body.data.id);
  return res;
}

async function statut(blId: number, s: string) {
  const res = await request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: s });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function facturer(blId: number): Promise<number> {
  const res = await request(app).post(`/api/bons-livraison/${blId}/convert`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  factureIds.push(res.body.data.facture_id);
  const { rows } = await pool.query('SELECT total::float FROM factures WHERE id = $1', [res.body.data.facture_id]);
  return rows[0].total;
}

async function stockTotal(produitId: number) {
  const { rows } = await pool.query('SELECT stock FROM produits WHERE id = $1', [produitId]);
  return Number(rows[0].stock);
}

async function devis(devisId: number) {
  const res = await request(app).get(`/api/devis/${devisId}`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
}

const ligne = (produit_id: number, commandee: number, livree: number, prix: number, extra: Partial<LigneBon> = {}): LigneBon => ({
  produit_id,
  quantite_commandee: commandee,
  quantite_livree: livree,
  prix_unitaire: prix,
  ...extra,
});

describe('Lot 02-A : on ne livre jamais plus que le devis', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    tiersId = await TestDB.createTestClient({ nom: `Client reste ${suffix}` });
    riz = await produit('Riz', 15500, 200);
    huile = await produit('Huile', 15000, 100);
    souris = await produit('Souris', 5000, 100);
    portable = await produit('Portable', 250000, 10);
  });

  afterAll(async () => {
    try {
      if (factureIds.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [factureIds]);
        await TestDB.deleteInvoicesByIds(factureIds);
      }
      const { rows: bls } = await pool.query('SELECT id FROM bons_livraison WHERE devis_id = ANY($1::int[])', [devisIds]);
      const tous = [...new Set([...blIds, ...bls.map((b) => b.id)])];
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [tous]);
      await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [tous]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
      await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
    } finally {
      await pool.end();
    }
  });

  it('la confirmation ne crée aucun bon : tout le devis reste à livrer', async () => {
    const devisId = await devisConfirme([{ produit_id: riz, quantite: 3, prix_unitaire: 15500 }]);
    const { rows } = await pool.query('SELECT id FROM bons_livraison WHERE devis_id = $1', [devisId]);
    expect(rows).toHaveLength(0);
    const d = await devis(devisId);
    expect(d.livraison).toEqual({ etat: 'aucune', quantite: 3, sur_bons: 0, livre: 0, reste: 3 });
    expect(d.lignes[0]).toMatchObject({ deja_livre: 0, livre: 0, reste: 3 });
  });

  it('D2 rejoué : riz 10 et huile 2 livrés en 6 + 0 puis 4 + 2 ; un troisième bon refusé ; stock −10 et −2, factures 185 000', async () => {
    const devisId = await devisConfirme([
      { produit_id: riz, quantite: 10, prix_unitaire: 15500 },
      { produit_id: huile, quantite: 2, prix_unitaire: 15000 },
    ]);
    const rizAvant = await stockTotal(riz);
    const huileAvant = await stockTotal(huile);

    const partiel = await creerBl(devisId, [ligne(riz, 10, 6, 15500), ligne(huile, 2, 0, 15000)]);
    expect(partiel.status, JSON.stringify(partiel.body)).toBe(201);
    let d = await devis(devisId);
    expect(d.lignes.map((l: any) => [l.deja_livre, l.reste])).toEqual([[6, 4], [0, 2]]);
    expect(d.livraison).toMatchObject({ etat: 'a_livrer', reste: 6 });

    const reliquat = await creerBl(devisId, [ligne(riz, 10, 4, 15500), ligne(huile, 2, 2, 15000)]);
    expect(reliquat.status, JSON.stringify(reliquat.body)).toBe(201);

    // Le bon de trop (avant : le bon automatique, une troisième sortie).
    const deTrop = await creerBl(devisId, [ligne(riz, 10, 1, 15500)]);
    expect(deTrop.status).toBe(409);
    expect(deTrop.body).toMatchObject({ code: 'RESTE_DEPASSE', ligne: 1, reste: 0 });
    expect(deTrop.body.error).toBe('Ligne 1 : tout est déjà sur d’autres bons (10 sur 10). Rien de plus à livrer.');

    await statut(partiel.body.data.id, 'livre');
    d = await devis(devisId);
    expect(d.livraison).toMatchObject({ etat: 'partielle', livre: 6, reste: 0 });
    await statut(reliquat.body.data.id, 'livre');
    expect(await stockTotal(riz)).toBe(rizAvant - 10);
    expect(await stockTotal(huile)).toBe(huileAvant - 2);
    d = await devis(devisId);
    expect(d.livraison).toEqual({ etat: 'complete', quantite: 12, sur_bons: 12, livre: 12, reste: 0 });

    const factures = [await facturer(partiel.body.data.id), await facturer(reliquat.body.data.id)];
    expect(factures).toEqual([93000, 92000]);
    expect(factures[0] + factures[1]).toBe(185000);
    expect((await creerBl(devisId, [ligne(huile, 2, 1, 15000)])).status).toBe(409);
  });

  it('un devis de 10 se livre en 6 puis 4, jamais un 7e de trop ; livré et facturé entre deux, le reste tient', async () => {
    const devisId = await devisConfirme([{ produit_id: riz, quantite: 10, prix_unitaire: 15500 }]);
    const six = await creerBl(devisId, [ligne(riz, 10, 6, 15500)]);
    expect(six.status, JSON.stringify(six.body)).toBe(201);
    await statut(six.body.data.id, 'livre');
    await facturer(six.body.data.id);

    const cinq = await creerBl(devisId, [ligne(riz, 10, 5, 15500)]);
    expect(cinq.status).toBe(409);
    expect(cinq.body).toMatchObject({ code: 'RESTE_DEPASSE', ligne: 1, livree: 5, reste: 4, deja_livre: 6, quantite_devis: 10 });
    expect(cinq.body.error).toBe('Ligne 1 : le devis n’en laisse que 4 à livrer (6 sur 10 déjà sur d’autres bons).');

    const quatre = await creerBl(devisId, [ligne(riz, 10, 4, 15500)]);
    expect(quatre.status, JSON.stringify(quatre.body)).toBe(201);
    expect(Number(quatre.body.data.total)).toBe(62000);
    expect((await devis(devisId)).lignes[0]).toMatchObject({ deja_livre: 10, livre: 6, reste: 0 });
  });

  it('D3 rejoué : livré > commandé, commandé > devis, article hors devis : refusés ; la case « ajout » ne vaut que hors devis', async () => {
    const devisId = await devisConfirme([{ produit_id: souris, quantite: 2, prix_unitaire: 5000 }]);
    const avant = await stockTotal(souris);

    const cinquante = await creerBl(devisId, [ligne(souris, 2, 50, 5000)]);
    expect(cinquante.status).toBe(409);
    expect(cinquante.body).toMatchObject({ code: 'LIVRE_SUPERIEUR_COMMANDE', ligne: 1 });

    const trois = await creerBl(devisId, [ligne(souris, 3, 2, 5000)]);
    expect(trois.status).toBe(409);
    expect(trois.body).toMatchObject({ code: 'COMMANDE_SUPERIEURE_DEVIS', commandee: 3, quantite_devis: 2 });

    const horsDevis = await creerBl(devisId, [ligne(souris, 2, 2, 5000), ligne(portable, 1, 1, 1000)]);
    expect(horsDevis.status).toBe(422);
    expect(horsDevis.body).toMatchObject({ code: 'PRODUIT_HORS_DEVIS', ligne: 2 });
    expect(horsDevis.body.error).toContain('Cochez « Ajout hors devis »');

    // « Ajout » coché : l'article absent du devis part, à son prix saisi.
    const ajout = await creerBl(devisId, [ligne(souris, 2, 2, 5000), ligne(portable, 1, 1, 250000, { hors_devis: true })]);
    expect(ajout.status, JSON.stringify(ajout.body)).toBe(201);
    expect(Number(ajout.body.data.total)).toBe(260000);
    const { rows } = await pool.query(
      `SELECT produit_id, parent_ligne_id FROM document_lignes WHERE document_type = 'bl' AND document_id = $1 ORDER BY id`,
      [ajout.body.data.id]
    );
    expect(rows[0].parent_ligne_id).not.toBeNull();
    expect(rows[1]).toMatchObject({ produit_id: portable, parent_ligne_id: null });

    // La case ne sert pas à livrer plus que le devis d'un article du devis.
    const encore = await creerBl(devisId, [ligne(souris, 2, 1, 5000, { hors_devis: true })]);
    expect(encore.status).toBe(409);
    expect(encore.body.code).toBe('RESTE_DEPASSE');
    const double = await creerBl(devisId, [ligne(portable, 1, 1, 250000, { hors_devis: true }), ligne(souris, 2, 0, 5000), ligne(souris, 2, 0, 5000)]);
    expect(double.status).toBe(422);
    expect(double.body.code).toBe('LIGNE_EN_DOUBLE');

    expect(await stockTotal(souris)).toBe(avant); // rien n'est sorti : aucun bon livré
  });

  it('annuler un bon rend son reste ; modifier un bon à livrer ne dépasse pas le reste des autres', async () => {
    const devisId = await devisConfirme([{ produit_id: riz, quantite: 10, prix_unitaire: 15500 }]);
    const a = await creerBl(devisId, [ligne(riz, 10, 6, 15500)]);
    const b = await creerBl(devisId, [ligne(riz, 10, 4, 15500)]);
    expect([a.status, b.status]).toEqual([201, 201]);

    const sept = await request(app).put(`/api/bons-livraison/${a.body.data.id}`).set(auth()).send({ lignes: [ligne(riz, 10, 7, 15500)] });
    expect(sept.status).toBe(409);
    expect(sept.body).toMatchObject({ code: 'RESTE_DEPASSE', reste: 6 });
    const cinq = await request(app).put(`/api/bons-livraison/${a.body.data.id}`).set(auth()).send({ lignes: [ligne(riz, 10, 5, 15500)] });
    expect(cinq.status, JSON.stringify(cinq.body)).toBe(200);
    expect((await devis(devisId)).lignes[0]).toMatchObject({ deja_livre: 9, reste: 1 });

    await statut(b.body.data.id, 'annule');
    expect((await devis(devisId)).lignes[0]).toMatchObject({ deja_livre: 5, reste: 5 });
    const apres = await creerBl(devisId, [ligne(riz, 10, 5, 15500)]);
    expect(apres.status, JSON.stringify(apres.body)).toBe(201);
  });

  it('deux bons simultanés sur le dernier reste : un seul passe (verrou sur le devis)', async () => {
    const devisId = await devisConfirme([{ produit_id: huile, quantite: 4, prix_unitaire: 15000 }]);
    const reponses = await Promise.all([
      creerBl(devisId, [ligne(huile, 4, 4, 15000)]),
      creerBl(devisId, [ligne(huile, 4, 4, 15000)]),
    ]);
    expect(reponses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(reponses.find((r) => r.status === 409)!.body.code).toBe('RESTE_DEPASSE');
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM bons_livraison WHERE devis_id = $1 AND deleted_at IS NULL AND statut <> 'annule'`,
      [devisId]
    );
    expect(rows[0].n).toBe(1);
  });

  it('la liste « à livrer » ne propose que les devis confirmés qui ont un reste', async () => {
    const reste = await devisConfirme([{ produit_id: huile, quantite: 2, prix_unitaire: 15000 }]);
    const complet = await devisConfirme([{ produit_id: huile, quantite: 1, prix_unitaire: 15000 }]);
    expect((await creerBl(complet, [ligne(huile, 1, 1, 15000)])).status).toBe(201);
    const brouillon = await request(app)
      .post('/api/devis')
      .set(auth())
      .send({ tiers_id: tiersId, lignes: [{ produit_id: huile, quantite: 1, prix_unitaire: 15000 }] });
    devisIds.push(brouillon.body.data.id);

    const liste = await request(app).get(`/api/devis?a_livrer=true&client_id=${tiersId}&limit=200`).set(auth());
    expect(liste.status).toBe(200);
    const ids = liste.body.data.map((d: any) => d.id);
    expect(ids).toContain(reste);
    expect(ids).not.toContain(complet);
    expect(ids).not.toContain(brouillon.body.data.id);
    expect(liste.body.pagination.total).toBe(ids.length);
  });

  it('un ancien bon non rattaché compte dans le reste ; un devis surlivré est listé par la vérification, rien n’est corrigé', async () => {
    const devisId = await devisConfirme([{ produit_id: riz, quantite: 2, prix_unitaire: 15500 }]);
    const { rows: [d] } = await pool.query('SELECT numero_devis, location_id FROM devis WHERE id = $1', [devisId]);
    // Forme d'avant les lots 03-A et 02-A : lignes sans `parent_ligne_id`, 5 livrés sur un devis de 2.
    const { rows: [bl] } = await pool.query(
      `INSERT INTO bons_livraison (numero_bl, tiers_id, devis_id, sous_total, tva, total, statut, location_id)
       VALUES ($1, $2, $3, 77500, 0, 77500, 'livre', $4) RETURNING id`,
      [`BL-SUR-${suffix}`, tiersId, devisId, d.location_id]
    );
    blIds.push(bl.id);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, quantite_livree, prix_unitaire, total_ligne)
       VALUES ('bl', $1, $2, 5, 5, 15500, 77500)`,
      [bl.id, riz]
    );

    const dd = await devis(devisId);
    expect(dd.lignes[0]).toMatchObject({ deja_livre: 5, livre: 5, reste: -3 });
    expect(dd.livraison).toMatchObject({ etat: 'complete', reste: 0 });
    const encore = await creerBl(devisId, [ligne(riz, 2, 1, 15500)]);
    expect(encore.status).toBe(409);
    expect(encore.body.code).toBe('RESTE_DEPASSE');

    const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
      env: process.env,
      encoding: 'utf8',
    });
    expect(verif.stdout).toContain(`${d.numero_devis} (RAL-Riz-${suffix} : 5 livrés pour 2)`);
    expect((await pool.query('SELECT quantite_livree FROM document_lignes WHERE document_id = $1 AND document_type = $2', [bl.id, 'bl'])).rows[0].quantite_livree).toBe(5);
  });
});
