import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { produitService } from './ProduitService';

/**
 * Lot 01-A (fiche 01, D3, D4, D7 et D1) : un cycle de vie qui tient.
 *
 * Avant : aucune table de transitions. Un devis confirmé avec un bon repassait
 * en brouillon, un devis refusé ou annulé se reconfirmait, un devis se marquait
 * « refusé » après livraison (son bon ne se facturait plus) ; une validité au
 * 1er janvier 2020 était acceptée puis confirmée aux prix d'alors, « pas une
 * date » donnait une erreur 500 ; un devis facturé restait « Confirmé » ; un
 * devis livré se supprimait. Maintenant : Brouillon → Envoyé → Confirmé →
 * Facturé (posé tout seul quand tout le livré est facturé et que rien ne
 * reste), Refusé et Annulé sont des fins, Expiré (calculé) ne se confirme
 * qu'après prolongation, la confirmation avertit du crédit sans bloquer.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const factureIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

let riz: number; // 15 500
let cable: number; // 3 500
let sansLimite: { id: number; nom: string };

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `CYD-${nom}-${suffix}`.slice(0, 40),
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
  return { id, nom: `${nom} ${suffix} Test` };
}

type Ligne = [produitId: number, quantite: number, prix: number];
const lignesDe = (lignes: Ligne[]) =>
  lignes.map(([produit_id, quantite, prix_unitaire]) => ({ produit_id, quantite, prix_unitaire }));

async function devis(tiersId: number, lignes: Ligne[], extra: Record<string, unknown> = {}): Promise<{ id: number; numero: string }> {
  const res = await request(app).post('/api/devis').set(auth()).send({ tiers_id: tiersId, lignes: lignesDe(lignes), ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  return { id: res.body.data.id, numero: res.body.data.numero_devis };
}

const statut = (devisId: number, s: string, extra: Record<string, unknown> = {}) =>
  request(app).patch(`/api/devis/${devisId}/statut`).set(auth()).send({ statut: s, ...extra });

async function confirme(devisId: number) {
  const res = await statut(devisId, 'accepte');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const lire = async (devisId: number) => (await request(app).get(`/api/devis/${devisId}`).set(auth())).body.data;
const statutDevis = async (devisId: number) =>
  (await pool.query('SELECT statut FROM devis WHERE id = $1', [devisId])).rows[0].statut as string;
const modifier = (devisId: number, body: Record<string, unknown>) =>
  request(app).put(`/api/devis/${devisId}`).set(auth()).send(body);

async function bon(tiersId: number, devisId: number, produitId: number, quantite: number, prix: number) {
  const res = await request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({ tiers_id: tiersId, devis_id: devisId, lignes: [{ produit_id: produitId, quantite_commandee: quantite, prix_unitaire: prix }] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  blIds.push(res.body.data.id);
  return { id: res.body.data.id as number, numero: res.body.data.numero_bl as string };
}

const statutBon = (blId: number, s: string) =>
  request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: s });

async function livrer(blId: number) {
  const res = await statutBon(blId, 'livre');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function facturer(blId: number): Promise<number> {
  const res = await request(app).post(`/api/bons-livraison/${blId}/convert`).set(auth());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  factureIds.push(res.body.data.facture_id);
  return res.body.data.facture_id;
}

/** AAAA-MM-JJ, jours comptés depuis la date de la base. */
const jour = async (decalage: number) =>
  (await pool.query(`SELECT to_char(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS j`, [decalage])).rows[0].j as string;
const aujourdhuiFr = async () => (await pool.query(`SELECT to_char(CURRENT_DATE, 'DD/MM/YYYY') AS j`)).rows[0].j as string;
const validite = async (devisId: number) =>
  (await pool.query(`SELECT to_char(date_validite, 'YYYY-MM-DD') AS v FROM devis WHERE id = $1`, [devisId])).rows[0].v as string | null;
/** Un devis du 1er décembre 2025, valable jusqu'au 1er janvier 2026 : expiré. */
const expirer = (devisId: number) =>
  pool.query(`UPDATE devis SET date_devis = DATE '2025-12-01', date_validite = DATE '2026-01-01' WHERE id = $1`, [devisId]);
const liste = async (s: string, search: string) =>
  (await request(app).get(`/api/devis?statut=${s}&search=${encodeURIComponent(search)}`).set(auth())).body;

/** Montants comme `formatMontantFcfa` : espace insécable entre les groupes et avant « FCFA ». */
const nbsp = (s: string) => s.replace(/(?<=\d) (?=\d|FCFA)/g, ' ');

describe('Lot 01-A : un cycle de vie du devis qui tient', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    riz = await produit('Riz', 15500, 60);
    cable = await produit('Cable', 3500, 60);
    sansLimite = await client('Ecole 01A', null);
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

  it('D3 : un devis qui a un bon ne redevient pas un brouillon ; son bon annulé, il se modifie et se reconfirme, sans 500', async () => {
    const d = await devis(sansLimite.id, [[cable, 2, 3500]]);
    await confirme(d.id);
    const b = await bon(sansLimite.id, d.id, cable, 2, 3500);

    const refus = await statut(d.id, 'brouillon');
    expect(refus.status).toBe(409);
    expect(refus.body).toMatchObject({
      code: 'DEVIS_AVEC_BL',
      error: `Le devis ${d.numero} a déjà un bon de livraison à livrer (${b.numero}) : annulez ce bon avant de remettre le devis en brouillon.`,
    });
    expect(await statutDevis(d.id)).toBe('accepte');
    // Confirmé, il ne se modifie pas (avant : la reconfirmation reprenait l'ancien bon de 2 unités).
    const modifConfirme = await modifier(d.id, { lignes: lignesDe([[cable, 20, 3500]]) });
    expect(modifConfirme.status).toBe(409);
    expect(modifConfirme.body).toMatchObject({ code: 'DEVIS_NON_MODIFIABLE', error: `Le devis ${d.numero} est confirmé : il ne se modifie plus.` });

    expect((await statutBon(b.id, 'annule')).status).toBe(200);
    expect((await statut(d.id, 'brouillon')).status).toBe(200);
    const modif = await modifier(d.id, { lignes: lignesDe([[cable, 20, 3500]]) });
    expect(modif.status, JSON.stringify(modif.body)).toBe(200);
    await confirme(d.id);

    const fiche = await lire(d.id);
    expect(Number(fiche.total)).toBe(70000);
    expect(fiche.lignes).toHaveLength(1);
    expect(fiche.lignes[0]).toMatchObject({ deja_livre: 0, reste: 20 });
  });

  it('D3 : refusé et annulé sont des fins — ni reconfirmés, ni remis en brouillon, ni modifiés', async () => {
    const refuse = await devis(sansLimite.id, [[cable, 1, 3500]]);
    expect((await statut(refuse.id, 'refuse')).status).toBe(200);
    const reconfirme = await statut(refuse.id, 'accepte');
    expect(reconfirme.status).toBe(409);
    expect(reconfirme.body).toMatchObject({
      code: 'TRANSITION_DEVIS_INTERDITE',
      error: `Le devis ${refuse.numero} a été refusé par le client : son statut ne change plus. Si le client revient, faites un nouveau devis.`,
    });
    expect((await statut(refuse.id, 'brouillon')).status).toBe(409);
    expect((await modifier(refuse.id, { notes: 'Relance' })).status).toBe(409);

    const annule = await devis(sansLimite.id, [[cable, 1, 3500]]);
    expect((await statut(annule.id, 'annule')).status).toBe(200);
    const relance = await statut(annule.id, 'accepte');
    expect(relance.status).toBe(409);
    expect(relance.body).toMatchObject({
      code: 'TRANSITION_DEVIS_INTERDITE',
      error: `Le devis ${annule.numero} est annulé : son statut ne change plus. Si le client revient, faites un nouveau devis.`,
    });
    const modifAnnule = await modifier(annule.id, { notes: 'Relance' });
    expect(modifAnnule.status).toBe(409);
    expect(modifAnnule.body).toMatchObject({ code: 'DEVIS_NON_MODIFIABLE', error: `Le devis ${annule.numero} est annulé : il ne se modifie plus.` });
    expect(await statutDevis(annule.id)).toBe('annule');

    // Confirmé → envoyé : interdit. Redemander le statut actuel ne change rien.
    const c = await devis(sansLimite.id, [[cable, 1, 3500]]);
    await confirme(c.id);
    const envoye = await statut(c.id, 'envoye');
    expect(envoye.status).toBe(409);
    expect(envoye.body).toMatchObject({
      code: 'TRANSITION_DEVIS_INTERDITE',
      error: `Le devis ${c.numero} est « Confirmé » : il ne passe pas à « Envoyé ».`,
    });
    expect((await statut(c.id, 'accepte')).status).toBe(200);
    expect(await statutDevis(c.id)).toBe('accepte');
  });

  it('D3 : « refusé » est interdit dès que la marchandise est partie ; à livrer, son bon est annulé avec le devis', async () => {
    const d = await devis(sansLimite.id, [[cable, 3, 3500]]);
    await confirme(d.id);
    const b = await bon(sansLimite.id, d.id, cable, 3, 3500);
    await livrer(b.id);

    const refus = await statut(d.id, 'refuse');
    expect(refus.status).toBe(409);
    expect(refus.body).toMatchObject({
      code: 'DEVIS_BL_LIVRE',
      error: `Impossible de marquer ce devis comme refusé : son bon de livraison ${b.numero} est déjà livré. Si la marchandise revient, annulez d’abord ce bon de livraison : ses articles seront remis en stock.`,
    });
    expect(await statutDevis(d.id)).toBe('accepte');
    // Son bon se facture toujours (avant : « On ne peut pas facturer sans devis confirmé. »).
    await facturer(b.id);

    const d2 = await devis(sansLimite.id, [[cable, 2, 3500]]);
    await confirme(d2.id);
    const b2 = await bon(sansLimite.id, d2.id, cable, 2, 3500);
    expect((await statut(d2.id, 'refuse')).status).toBe(200);
    expect((await pool.query('SELECT statut FROM bons_livraison WHERE id = $1', [b2.id])).rows[0].statut).toBe('annule');
  });

  it('D4 : une validité qui n’est pas une date, ou antérieure au devis, est refusée en 400 — jamais en 500', async () => {
    const lignes = lignesDe([[cable, 1, 3500]]);
    const passe = await request(app).post('/api/devis').set(auth()).send({ tiers_id: sansLimite.id, lignes, date_validite: '2020-01-01' });
    expect(passe.status).toBe(400);
    expect(passe.body).toMatchObject({
      code: 'VALIDITE_AVANT_DEVIS',
      error: `La validité ne peut pas précéder la date du devis (${await aujourdhuiFr()}).`,
    });
    for (const mauvaise of ['pas une date', '2026-02-31', '01/12/2026']) {
      const res = await request(app).post('/api/devis').set(auth()).send({ tiers_id: sansLimite.id, lignes, date_validite: mauvaise });
      expect(res.status, `${mauvaise} : ${JSON.stringify(res.body)}`).toBe(400);
    }

    const dans10 = await jour(10);
    const d = await devis(sansLimite.id, [[cable, 1, 3500]], { date_validite: dans10 });
    expect(await validite(d.id)).toBe(dans10);
    for (const mauvaise of ['pas une date', '2026-13-01']) {
      const res = await modifier(d.id, { date_validite: mauvaise });
      expect(res.status, `${mauvaise} : ${JSON.stringify(res.body)}`).toBe(400);
    }
    const avantDevis = await modifier(d.id, { date_validite: '2020-01-01' });
    expect(avantDevis.status).toBe(400);
    expect(avantDevis.body.code).toBe('VALIDITE_AVANT_DEVIS');
    // Vide : la validité ne change pas.
    const vide = await modifier(d.id, { date_validite: '', notes: 'Livraison à l’école' });
    expect(vide.status, JSON.stringify(vide.body)).toBe(200);
    expect(await validite(d.id)).toBe(dans10);
  });

  it('D4 : un devis expiré se voit, ne se confirme pas, et se confirme une fois prolongé — aux prix du devis', async () => {
    const souris = await produit('Souris', 15500, 10);
    const d = await devis(sansLimite.id, [[souris, 2, 15500], [cable, 1, 3500]]);
    const enCours = async () => (await request(app).get('/api/devis/stats').set(auth())).body.data.en_cours.count as number;
    const avant = await enCours();
    await expirer(d.id);
    await pool.query('UPDATE produits SET prix_vente = 16500 WHERE id = $1', [souris]);

    // « Expiré » est calculé : liste, puce, fiche ; plus compté « à confirmer ».
    expect(await enCours()).toBe(avant - 1);
    const fiche = await lire(d.id);
    expect(fiche).toMatchObject({ statut: 'brouillon', expire: true });
    expect(fiche.lignes.map((l: any) => Number(l.prix_catalogue))).toEqual([16500, 3500]);
    const expires = await liste('expire', d.numero);
    expect(expires.data.map((x: any) => x.id)).toEqual([d.id]);
    expect(expires.data[0].expire).toBe(true);
    expect(await liste('brouillon', d.numero)).toMatchObject({ data: [], pagination: { total: 0 } });

    const refus = await statut(d.id, 'accepte');
    expect(refus.status).toBe(409);
    expect(refus.body).toMatchObject({
      code: 'DEVIS_EXPIRE',
      error: `Le devis ${d.numero} était valable jusqu’au 01/01/2026 : prolongez-le pour le confirmer. Le prix du catalogue a changé pour 1 article.`,
      date_validite: '2026-01-01',
      prix_changes: [{ produit_id: souris, produit_nom: `Souris ${suffix}`, prix_devis: 15500, prix_catalogue: 16500 }],
    });
    expect(refus.body.prix_changes).toHaveLength(1);
    expect((await statut(d.id, 'envoye')).body.code).toBe('DEVIS_EXPIRE');
    const passee = await statut(d.id, 'accepte', { prolonger_jusqu_au: '2020-01-01' });
    expect(passee.status).toBe(400);
    expect(passee.body.code).toBe('PROLONGATION_INVALIDE');
    expect((await statut(d.id, 'accepte', { prolonger_jusqu_au: 'demain' })).status).toBe(400);
    expect(await statutDevis(d.id)).toBe('brouillon');

    const nouvelle = await jour(15);
    const ok = await statut(d.id, 'accepte', { prolonger_jusqu_au: nouvelle });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const apres = await lire(d.id);
    expect(apres).toMatchObject({ statut: 'accepte', expire: false });
    expect(await validite(d.id)).toBe(nouvelle);
    // Le devis garde ses prix : 2 × 15 500 + 3 500.
    expect(Number(apres.total)).toBe(34500);
    expect(Number(apres.lignes[0].prix_unitaire)).toBe(15500);

    // Expiré, il se refuse toujours ; sans validité (anciens devis), il reste un brouillon à confirmer.
    const e2 = await devis(sansLimite.id, [[cable, 1, 3500]]);
    await expirer(e2.id);
    expect((await statut(e2.id, 'refuse')).status).toBe(200);
    const sansDate = await devis(sansLimite.id, [[cable, 1, 3500]]);
    await pool.query('UPDATE devis SET date_validite = NULL WHERE id = $1', [sansDate.id]);
    const brouillons = await liste('brouillon', sansDate.numero);
    expect(brouillons.data.map((x: any) => x.id)).toEqual([sansDate.id]);
    expect(brouillons.data[0].expire).toBe(false);
  });

  it('D1 : livré 4 + 6 puis facturé deux fois → « Facturé » ; la seconde facture annulée, il redevient « Confirmé » et se livre encore', async () => {
    const d = await devis(sansLimite.id, [[riz, 10, 15500]]);
    await confirme(d.id);
    const b1 = await bon(sansLimite.id, d.id, riz, 4, 15500);
    await livrer(b1.id);
    await facturer(b1.id);
    expect(await statutDevis(d.id)).toBe('accepte');

    const b2 = await bon(sansLimite.id, d.id, riz, 6, 15500);
    await livrer(b2.id);
    expect(await statutDevis(d.id)).toBe('accepte'); // livré, pas encore facturé
    const f2 = await facturer(b2.id);
    expect(await statutDevis(d.id)).toBe('converti');
    expect(await lire(d.id)).toMatchObject({ statut: 'converti', livraison: { etat: 'complete', reste: 0 } });
    expect((await statut(d.id, 'annule')).body.code).toBe('TRANSITION_DEVIS_INTERDITE');
    expect((await statut(d.id, 'brouillon')).status).toBe(409);
    const encore = await request(app)
      .post('/api/bons-livraison')
      .set(auth())
      .send({ tiers_id: sansLimite.id, devis_id: d.id, lignes: [{ produit_id: riz, quantite_commandee: 1, prix_unitaire: 15500 }] });
    expect(encore.status).toBe(409);
    expect(encore.body.code).toBe('DEVIS_FACTURE');
    expect(encore.body.error).toBe(
      `Le devis ${d.numero} est facturé : tout ce qu’il prévoyait a été livré et facturé. Pour livrer davantage, faites un nouveau devis.`
    );

    const annulation = await request(app).put(`/api/factures/${f2}/statut`).set(auth()).send({ statut: 'annulee' });
    expect(annulation.status, JSON.stringify(annulation.body)).toBe(200);
    expect(await statutDevis(d.id)).toBe('accepte');
    expect((await lire(d.id)).livraison).toMatchObject({ etat: 'partielle', reste: 6 });

    const b3 = await bon(sansLimite.id, d.id, riz, 6, 15500);
    await livrer(b3.id);
    await facturer(b3.id);
    expect(await statutDevis(d.id)).toBe('converti');

    // Un devis soldé avant le lot est resté « Confirmé » : le vérificateur le
    // liste, la migration 133 le passe à « Facturé » ; un devis qui a encore à
    // livrer reste « Confirmé ».
    await pool.query(`UPDATE devis SET statut = 'accepte' WHERE id = $1`, [d.id]);
    const partiel = await devis(sansLimite.id, [[riz, 10, 15500]]);
    await confirme(partiel.id);
    const p1 = await bon(sansLimite.id, partiel.id, riz, 4, 15500);
    await livrer(p1.id);
    await facturer(p1.id);
    const soldes = () => {
      const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
        env: process.env,
        encoding: 'utf8',
      });
      return verif.stdout.match(/encore « Confirmé » \(lot 01-A : la migration 133 les passe à « Facturé »\) : (.*)/)?.[1] ?? '';
    };
    expect(soldes()).toContain(d.numero);
    expect(soldes()).not.toContain(partiel.numero);

    // La 133 passe par migrate.mjs, comme à la mise à jour d'un client : sa
    // NOTICE (les devis passés) est imprimée, pg la jetait sans écouteur.
    await pool.query(`DELETE FROM schema_migrations WHERE filename = '133_devis_soldes_factures.sql'`);
    const migration = spawnSync(process.execPath, [path.join(__dirname, '../../migrate.mjs')], {
      cwd: path.join(__dirname, '../..'),
      env: process.env,
      encoding: 'utf8',
    });
    expect(migration.status, migration.stdout + migration.stderr).toBe(0);
    expect(migration.stdout).toMatch(
      /NOTICE : 133 : \d+ devis tout livré\(s\) et tout facturé\(s\) passent de « Confirmé » à « Facturé » : .+/
    );
    expect(migration.stdout).toContain(d.numero);
    expect(await statutDevis(d.id)).toBe('converti');
    expect(await statutDevis(partiel.id)).toBe('accepte');
    expect(soldes()).not.toContain(d.numero);
  });

  it('Supprimer : seulement un devis sans bon ni facture', async () => {
    const d = await devis(sansLimite.id, [[cable, 1, 3500]]);
    await confirme(d.id);
    const b = await bon(sansLimite.id, d.id, cable, 1, 3500);
    const refus = await request(app).delete(`/api/devis/${d.id}`).set(auth());
    expect(refus.status).toBe(409);
    expect(refus.body).toMatchObject({
      code: 'DEVIS_AVEC_BL',
      error: `Le devis ${d.numero} a un bon de livraison à livrer (${b.numero}) : il ne se supprime pas. Annulez d’abord le devis.`,
    });
    expect((await pool.query('SELECT deleted_at FROM devis WHERE id = $1', [d.id])).rows[0].deleted_at).toBeNull();

    expect((await statut(d.id, 'annule')).status).toBe(200);
    expect((await request(app).delete(`/api/devis/${d.id}`).set(auth())).status).toBe(200);
    expect((await request(app).delete(`/api/devis/${d.id}`).set(auth())).status).toBe(404);
    expect((await request(app).delete('/api/devis/99999999').set(auth())).status).toBe(404);

    const facture = await devis(sansLimite.id, [[cable, 1, 3500]]);
    await confirme(facture.id);
    const bf = await bon(sansLimite.id, facture.id, cable, 1, 3500);
    await livrer(bf.id);
    await facturer(bf.id);
    const refusFacture = await request(app).delete(`/api/devis/${facture.id}`).set(auth());
    expect(refusFacture.status).toBe(409);
    expect(refusFacture.body).toMatchObject({ code: 'DEVIS_FACTURE', error: `Le devis ${facture.numero} est facturé : il ne se supprime pas.` });
  });

  it('D7 : la confirmation ne contrôle plus le crédit — elle avertit, montants en francs', async () => {
    const sansCredit = await client('Sans credit 01A', 0);
    const d = await devis(sansCredit.id, [[riz, 2, 15500]]);
    const res = await statut(d.id, 'accepte');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await statutDevis(d.id)).toBe('accepte');
    expect(res.body.data.avertissement).toBe(
      `Un bon de livraison de ce devis serait refusé aujourd’hui. Pas de crédit accordé à ${sansCredit.nom} ; le gérant peut en ouvrir un.`
    );

    const plafonne = await client('Plafond 01A', 20000);
    const d2 = await devis(plafonne.id, [[riz, 2, 15500]]);
    const res2 = await statut(d2.id, 'accepte');
    expect(res2.status, JSON.stringify(res2.body)).toBe(200);
    expect(res2.body.data.avertissement).toBe(
      `Un bon de livraison de ce devis serait refusé aujourd’hui. Plafond de crédit dépassé pour ${plafonne.nom} : ${nbsp('encours 0 FCFA ; avec ce devis, 31 000 FCFA pour un plafond de 20 000 FCFA.')}`
    );

    const d3 = await devis(sansLimite.id, [[riz, 2, 15500]]);
    const res3 = await statut(d3.id, 'accepte');
    expect(res3.status).toBe(200);
    expect(res3.body.data.avertissement ?? null).toBeNull();
  });
});
