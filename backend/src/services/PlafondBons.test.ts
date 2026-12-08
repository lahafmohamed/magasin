import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { produitService } from './ProduitService';
import { creditService } from './CreditService';

/**
 * Lot 02-C (fiche 02, D4) : le plafond compte les bons non facturés.
 *
 * Avant : l'encours ne lisait que le reste dû des factures. Un client plafonné
 * à 1 500 000 (encours 352 220) recevait deux bons de 697 500 — le contrôle
 * voyait toujours 352 220 —, puis un troisième, livré sans contrôle ; après
 * facturation, encours 1 747 220. Maintenant : encours = factures dues + bons
 * à livrer et livrés non facturés, contrôlé à la création d'un bon, à son
 * passage à « livré », quand il grossit ou change de client, et à la facture
 * directe ; le message dit l'encours et la part des bons, en francs.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const factureIds: number[] = [];
const tiersIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

let portable: number; // 697 500, le prix des bons de la fiche
let ecran: number; // 352 220 : la facture déjà due de la fiche
let cable: number; // 100 000
let locationPortable: number;

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `PLB-${nom}-${suffix}`.slice(0, 40),
    nom: `${nom} ${suffix}`,
    prix_achat: Math.round(prix / 2),
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

async function client(nom: string, creditMax: number | null): Promise<{ id: number; nom: string }> {
  const id = await TestDB.createTestClient({ nom: `${nom} ${suffix}`, prenom: 'Test', credit_max: creditMax });
  tiersIds.push(id);
  return { id, nom: `${nom} ${suffix} Test` };
}

async function devisConfirme(tiersId: number, produitId: number, quantite: number, prix: number): Promise<number> {
  const res = await request(app)
    .post('/api/devis')
    .set(auth())
    .send({ tiers_id: tiersId, lignes: [{ produit_id: produitId, quantite, prix_unitaire: prix }] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return res.body.data.id;
}

const creerBon = (tiersId: number, devisId: number, produitId: number, quantite: number, prix: number) =>
  request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({ tiers_id: tiersId, devis_id: devisId, lignes: [{ produit_id: produitId, quantite_commandee: quantite, prix_unitaire: prix }] });

async function bon(tiersId: number, devisId: number, produitId: number, quantite: number, prix: number): Promise<number> {
  const res = await creerBon(tiersId, devisId, produitId, quantite, prix);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  blIds.push(res.body.data.id);
  return res.body.data.id;
}

const statutBon = (blId: number, statut: string) =>
  request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut });

const facturerDirect = (tiersId: number, produitId: number, prix: number) =>
  request(app)
    .post('/api/factures')
    .set(auth())
    .send({ tiers_id: tiersId, location_id: locationPortable, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: prix }] });

const plafond = (tiersId: number, creditMax: number | null) =>
  pool.query('UPDATE tiers SET credit_max = $1 WHERE id = $2', [creditMax, tiersId]);

const bonsDuClient = async (tiersId: number) =>
  (await pool.query('SELECT count(*)::int AS n FROM bons_livraison WHERE tiers_id = $1 AND deleted_at IS NULL', [tiersId])).rows[0]
    .n as number;

const stockPortable = async () =>
  Number(
    (
      await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [
        portable,
        locationPortable,
      ])
    ).rows[0].quantite
  );

const encours = async (tiersId: number) => {
  const c = await pool.connect();
  try {
    return await creditService.encours(c, tiersId);
  } finally {
    c.release();
  }
};

/** Montants comme `formatMontantFcfa` : espace insécable entre les groupes et avant « FCFA ». */
const nbsp = (s: string) => s.replace(/(?<=\d) (?=\d|FCFA)/g, '\u00a0');

describe('Lot 02-C : le plafond compte les bons non facturés', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    portable = await produit('Portable', 697500, 20);
    ecran = await produit('Ecran', 352220, 10);
    cable = await produit('Cable', 100000, 40);
    locationPortable = Number(
      (await pool.query('SELECT location_id FROM stock_par_location WHERE produit_id = $1 AND quantite > 0', [portable])).rows[0]
        .location_id
    );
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
    } finally {
      await pool.end();
    }
  });

  it('D4 rejoué : le deuxième bon de 697 500 est refusé, le message dit l’encours et la part des bons', async () => {
    const kone = await client('KONE D4', 1500000);
    const due = await facturerDirect(kone.id, ecran, 352220);
    expect(due.status, JSON.stringify(due.body)).toBe(201);
    factureIds.push(due.body.data.id);

    await bon(kone.id, await devisConfirme(kone.id, portable, 1, 697500), portable, 1, 697500);
    const deuxieme = await creerBon(kone.id, await devisConfirme(kone.id, portable, 1, 697500), portable, 1, 697500);

    // Avant le lot : 201, l'encours lu restait 352 220.
    expect(deuxieme.status, JSON.stringify(deuxieme.body)).toBe(422);
    expect(deuxieme.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(deuxieme.body.error).toBe(
      `Plafond de crédit dépassé pour ${kone.nom} : ` +
        nbsp('encours 1 049 720 FCFA, dont 697 500 FCFA à livrer ; avec ce bon, 1 747 220 FCFA pour un plafond de 1 500 000 FCFA.')
    );
    expect(await bonsDuClient(kone.id)).toBe(1);
  });

  it('les chiffres de la fiche : deux bons livrés non facturés, le troisième bon et une facture directe refusés ; facturer un bon reste permis', async () => {
    const kone = await client('KONE fiche', null);
    const due = await facturerDirect(kone.id, ecran, 352220);
    expect(due.status, JSON.stringify(due.body)).toBe(201);
    factureIds.push(due.body.data.id);

    // Deux bons livrés pendant que le crédit était sans limite (comme avant ce lot, où ils ne comptaient pas).
    const bl1 = await bon(kone.id, await devisConfirme(kone.id, portable, 1, 697500), portable, 1, 697500);
    const bl2 = await bon(kone.id, await devisConfirme(kone.id, portable, 1, 697500), portable, 1, 697500);
    expect((await statutBon(bl1, 'livre')).status).toBe(200);
    expect((await statutBon(bl2, 'livre')).status).toBe(200);
    await plafond(kone.id, 1500000);

    const troisieme = await creerBon(kone.id, await devisConfirme(kone.id, portable, 1, 697500), portable, 1, 697500);
    expect(troisieme.status, JSON.stringify(troisieme.body)).toBe(422);
    expect(troisieme.body.error).toBe(
      `Plafond de crédit dépassé pour ${kone.nom} : ` +
        nbsp('encours 1 747 220 FCFA, dont 1 395 000 FCFA livrés non facturés ; avec ce bon, 2 444 720 FCFA pour un plafond de 1 500 000 FCFA.')
    );
    expect(troisieme.body).toMatchObject({
      plafond: 1500000,
      encours: 1747220,
      factures_dues: 352220,
      livre_non_facture: 1395000,
      a_livrer: 0,
      apres: 2444720,
    });

    // La facture directe lit le même encours.
    const directe = await facturerDirect(kone.id, ecran, 352220);
    expect(directe.status, JSON.stringify(directe.body)).toBe(422);
    expect(directe.body.error).toMatch(/encours 1\s747\s220\sFCFA, dont 1\s395\s000\sFCFA livrés non facturés ; avec cette facture, 2\s099\s440\sFCFA/);
    expect(directe.body.plafond).toBe(1500000);

    // Facturer un bon livré ne fait rien avancer de plus : permis, encours inchangé.
    const conv = await request(app).post(`/api/bons-livraison/${bl1}/convert`).set(auth());
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    factureIds.push(conv.body.data.facture_id);
    expect(await encours(kone.id)).toEqual({
      factures_dues: 1049720,
      livre_non_facture: 697500,
      a_livrer: 0,
      // Lot 04-A : ni acompte ni avoir à déduire ici.
      acomptes_disponibles: 0,
      avoirs_disponibles: 0,
      total: 1747220,
    });
  });

  it('« livré » recontrôle le crédit : plafond baissé ou crédit bloqué → refusé avant toute sortie ; redemander « livré », facturer et annuler passent', async () => {
    const awa = await client('AWA livraison', 1000000);
    const bl = await bon(awa.id, await devisConfirme(awa.id, portable, 1, 697500), portable, 1, 697500);
    const petit = await bon(awa.id, await devisConfirme(awa.id, cable, 2, 100000), cable, 2, 100000);
    const stockAvant = await stockPortable();
    const numero = (await pool.query('SELECT numero_bl FROM bons_livraison WHERE id = $1', [bl])).rows[0].numero_bl;
    const sorties = async () =>
      (
        await pool.query('SELECT count(*)::int AS n FROM mouvements_stock WHERE produit_id = $1 AND raison = $2', [
          portable,
          `Livraison — BL ${numero}`,
        ])
      ).rows[0].n as number;

    await plafond(awa.id, 500000);
    const baisse = await statutBon(bl, 'livre');
    // Avant le lot : 200 et le portable sortait.
    expect(baisse.status, JSON.stringify(baisse.body)).toBe(422);
    expect(baisse.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(baisse.body.error).toBe(
      `Plafond de crédit dépassé pour ${awa.nom} : ` +
        nbsp('encours 200 000 FCFA, dont 200 000 FCFA à livrer ; avec ce bon, 897 500 FCFA pour un plafond de 500 000 FCFA.')
    );
    expect(baisse.body).toMatchObject({ plafond: 500000, encours: 200000, a_livrer: 200000, apres: 897500 });
    expect(await stockPortable()).toBe(stockAvant);
    expect((await pool.query('SELECT statut FROM bons_livraison WHERE id = $1', [bl])).rows[0].statut).toBe('valide');
    expect(await sorties()).toBe(0);

    await plafond(awa.id, 1000000);
    await pool.query(
      `UPDATE tiers SET credit_bloque = true, credit_bloque_motif = 'Chèque rejeté', credit_bloque_le = CURRENT_TIMESTAMP WHERE id = $1`,
      [awa.id]
    );
    const bloque = await statutBon(bl, 'livre');
    expect(bloque.status).toBe(422);
    expect(bloque.body.code).toBe('CREDIT_BLOQUE');
    expect(bloque.body.error).toMatch(/Chèque rejeté/);

    await pool.query('UPDATE tiers SET credit_bloque = false, credit_bloque_motif = NULL, credit_bloque_le = NULL WHERE id = $1', [awa.id]);
    expect((await statutBon(bl, 'livre')).status).toBe(200);
    expect(await stockPortable()).toBe(stockAvant - 1);
    expect(await sorties()).toBe(1);

    // Le crédit retiré ensuite : un double clic sur « livré » ne fait rien et ne refuse rien,
    // la facture du bon livré passe, l'annulation d'un bon à livrer aussi.
    await plafond(awa.id, 0);
    expect((await statutBon(bl, 'livre')).status).toBe(200);
    expect(await stockPortable()).toBe(stockAvant - 1);
    expect(await sorties()).toBe(1);
    const conv = await request(app).post(`/api/bons-livraison/${bl}/convert`).set(auth());
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    factureIds.push(conv.body.data.facture_id);
    expect((await statutBon(petit, 'annule')).status).toBe(200);
  });

  it('un bon modifié : grossir au-delà du plafond est refusé, diminuer passe toujours, changer de client est contrôlé', async () => {
    const salif = await client('SALIF modif', 1000000);
    const sansCredit = await client('SANS credit modif', 0);
    const devis = await devisConfirme(salif.id, cable, 10, 100000);
    const bl = await bon(salif.id, devis, cable, 4, 100000);
    const due = await facturerDirect(salif.id, ecran, 352220);
    expect(due.status, JSON.stringify(due.body)).toBe(201);
    factureIds.push(due.body.data.id);

    const modifier = (body: Record<string, unknown>) => request(app).put(`/api/bons-livraison/${bl}`).set(auth()).send(body);
    const ligne = (q: number) => ({ lignes: [{ produit_id: cable, quantite_commandee: q, prix_unitaire: 100000 }] });
    const totalBon = async () => Number((await pool.query('SELECT total FROM bons_livraison WHERE id = $1', [bl])).rows[0].total);

    // 352 220 + 700 000 > 1 000 000 (le bon lui-même n'est pas compté deux fois).
    const plus = await modifier(ligne(7));
    expect(plus.status, JSON.stringify(plus.body)).toBe(422);
    expect(plus.body.error).toBe(
      `Plafond de crédit dépassé pour ${salif.nom} : ` +
        nbsp('encours 352 220 FCFA ; avec ce bon, 1 052 220 FCFA pour un plafond de 1 000 000 FCFA.')
    );
    expect(await totalBon()).toBe(400000);

    const unPeuPlus = await modifier(ligne(6));
    expect(unPeuPlus.status, JSON.stringify(unPeuPlus.body)).toBe(200);
    expect(await totalBon()).toBe(600000);

    await pool.query(
      `UPDATE tiers SET credit_bloque = true, credit_bloque_motif = 'Litige', credit_bloque_le = CURRENT_TIMESTAMP WHERE id = $1`,
      [salif.id]
    );
    const moins = await modifier(ligne(2));
    expect(moins.status, JSON.stringify(moins.body)).toBe(200);
    expect(await totalBon()).toBe(200000);
    expect((await modifier({ notes: 'Livrer avant midi' })).status).toBe(200);

    const autreClient = await modifier({ tiers_id: sansCredit.id });
    expect(autreClient.status, JSON.stringify(autreClient.body)).toBe(422);
    expect(autreClient.body.code).toBe('CREDIT_NON_ACCORDE');
    expect(Number((await pool.query('SELECT tiers_id FROM bons_livraison WHERE id = $1', [bl])).rows[0].tiers_id)).toBe(salif.id);
  });

  it('deux bons simultanés qui tiennent chacun mais pas ensemble : un seul passe', async () => {
    const yao = await client('YAO simultane', 1000000);
    const d1 = await devisConfirme(yao.id, portable, 1, 697500);
    const d2 = await devisConfirme(yao.id, portable, 1, 697500);
    const reponses = await Promise.all([
      creerBon(yao.id, d1, portable, 1, 697500),
      creerBon(yao.id, d2, portable, 1, 697500),
    ]);
    for (const r of reponses) if (r.status === 201) blIds.push(r.body.data.id);
    // Avant le lot : 201 et 201, 1 395 000 avancés pour un plafond de 1 000 000.
    expect(reponses.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(reponses.find((r) => r.status === 422)!.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(await bonsDuClient(yao.id)).toBe(1);
  });
});
