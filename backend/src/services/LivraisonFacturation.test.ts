import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { produitService } from './ProduitService';
import { FactureService } from './FactureService';
import { montantLivre } from './LivraisonDevis';

/**
 * Lot 03-A (fiche 03, défauts 4.1, 4.5, 4.6 ; fiche 02, D1, D10, D11) :
 * facturer ce qui a été livré.
 * - Une ligne livrée à 0 sortait du stock et se facturait en entier
 *   (`quantite_livree || quantite_commandee`) : BL 14 000, facture 31 500.
 * - La remise du devis se perdait : devis −10 % puis −5 % = 132 525, facture
 *   155 000.
 * - `POST /devis/:id/convert` ne facturait que le dernier bon livré ; les
 *   autres ne se facturaient plus.
 * Maintenant : chaque ligne de bon vient de sa ligne de devis (prix, remises,
 * part de la remise sur le total au prorata de ce qui est livré), la facture
 * recopie le bon, une ligne à 0 n'est ni sortie ni facturée.
 */
const factureService = new FactureService();
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let adminId: number;
let tiersId: number;
let ecran: number; // 3 500 F
let clavier: number; // 3 500 F
let riz: number; // 15 500 F
let k120: number; // 9 500 F
let sandisk: number; // 7 500 F
const factureIds: number[] = [];
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `LF-${nom}-${suffix}`,
    nom: `${nom} ${suffix}`,
    prix_achat: 1000,
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

type LigneDevis = { produit_id: number; quantite: number; prix_unitaire: number; remise_pct?: number; remise_montant?: number };

/**
 * Devis créé et confirmé par l'API, puis un bon de tout le devis par
 * `POST /bons-livraison` (lot 02-A : la confirmation ne crée plus de bon).
 */
async function devisConfirme(lignes: LigneDevis[], remise?: { remise_globale?: number; remise_globale_pct?: number }) {
  const res = await request(app).post('/api/devis').set(auth()).send({ tiers_id: tiersId, lignes, ...remise });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const devisId = res.body.data.id as number;
  devisIds.push(devisId);
  const ok = await request(app).patch(`/api/devis/${devisId}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  const { rows } = await pool.query('SELECT id FROM bons_livraison WHERE devis_id = $1', [devisId]);
  expect(rows).toHaveLength(0);
  const get = await request(app).get(`/api/devis/${devisId}`).set(auth());
  const bon = await request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({
      tiers_id: tiersId,
      devis_id: devisId,
      lignes: get.body.data.lignes.map((l: any) => ({
        devis_ligne_id: l.id,
        produit_id: l.produit_id,
        quantite_commandee: Number(l.quantite),
        quantite_livree: Number(l.quantite),
        prix_unitaire: Number(l.prix_unitaire),
      })),
    });
  expect(bon.status, JSON.stringify(bon.body)).toBe(201);
  blIds.push(bon.body.data.id);
  return { devisId, bonToutId: bon.body.data.id as number };
}

async function annulerBl(blId: number) {
  const res = await request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: 'annule' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function creerBl(devisId: number, lignes: Array<Record<string, unknown>>) {
  const res = await request(app).post('/api/bons-livraison').set(auth()).send({ tiers_id: tiersId, devis_id: devisId, lignes });
  if (res.status === 201) blIds.push(res.body.data.id);
  return res;
}

async function livrer(blId: number) {
  const res = await request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: 'livre' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function facturer(blId: number) {
  const res = await request(app).post(`/api/bons-livraison/${blId}/convert`).set(auth());
  if (res.status === 200) factureIds.push(res.body.data.facture_id);
  return res;
}

async function blRow(id: number) {
  const { rows } = await pool.query(
    'SELECT numero_bl, statut, sous_total::float, total::float, location_id FROM bons_livraison WHERE id = $1',
    [id]
  );
  return rows[0];
}

async function lignes(type: 'bl' | 'facture', id: number) {
  const { rows } = await pool.query(
    `SELECT produit_id, quantite, quantite_livree, prix_unitaire::float, remise_pct::float,
            remise_montant::float, total_ligne::float, parent_ligne_id
       FROM document_lignes WHERE document_type = $1 AND document_id = $2 ORDER BY id`,
    [type, id]
  );
  return rows;
}

async function factureTotal(id: number) {
  const { rows } = await pool.query('SELECT total::float, sous_total::float, statut FROM factures WHERE id = $1', [id]);
  return rows[0];
}

async function stock(produitId: number, locationId: number) {
  const { rows } = await pool.query(
    'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
    [produitId, locationId]
  );
  return rows.length ? Number(rows[0].quantite) : 0;
}

describe('Lot 03-A : facturer ce qui a été livré', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    adminId = (await pool.query("SELECT id FROM utilisateurs WHERE username = 'admin'")).rows[0].id;
    tiersId = await TestDB.createTestClient({ nom: `Client livraison ${suffix}` });
    ecran = await produit('Ecran', 3500, 100);
    clavier = await produit('Clavier', 3500, 100);
    riz = await produit('Riz', 15500, 100);
    k120 = await produit('K120', 9500, 100);
    sandisk = await produit('SanDisk', 7500, 100);
  });

  afterAll(async () => {
    try {
      if (factureIds.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [factureIds]);
        await TestDB.deleteInvoicesByIds(factureIds);
      }
      if (blIds.length) {
        await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
        await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      }
      if (devisIds.length) {
        await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
        await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      }
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
    } finally {
      await pool.end();
    }
  });

  it('montantLivre : exact sur tout découpage, 0 pour 0 livré', () => {
    expect(montantLivre(23345, 10, 0, 3)).toBe(7004);
    expect(montantLivre(23345, 10, 3, 3)).toBe(7003);
    expect(montantLivre(23345, 10, 6, 4)).toBe(9338);
    expect(montantLivre(23345, 10, 0, 10)).toBe(23345);
    expect(montantLivre(23345, 10, 4, 0)).toBe(0);
  });

  it('4.1 rejoué : livré 0 n’est ni sorti ni facturé — BL 14 000 → facture 14 000, et l’annulation ne rend que le livré', async () => {
    const { devisId, bonToutId } = await devisConfirme([
      { produit_id: ecran, quantite: 4, prix_unitaire: 3500 },
      { produit_id: clavier, quantite: 5, prix_unitaire: 3500 },
    ]);
    // Le bon créé à la confirmation livre tout le devis, lignes rattachées.
    expect(await blRow(bonToutId)).toMatchObject({ total: 31500, sous_total: 31500, statut: 'valide' });
    const { rows: devisLignes } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'devis' AND document_id = $1 ORDER BY id`,
      [devisId]
    );
    expect((await lignes('bl', bonToutId)).map((l) => l.parent_ligne_id)).toEqual(devisLignes.map((l) => l.id));

    // Le clavier ne part pas : livré 0 (par modification du bon, le cas 4.1 « par modification »).
    const put = await request(app)
      .put(`/api/bons-livraison/${bonToutId}`)
      .set(auth())
      .send({
        lignes: [
          { produit_id: ecran, quantite_commandee: 4, quantite_livree: 4, prix_unitaire: 3500 },
          { produit_id: clavier, quantite_commandee: 5, quantite_livree: 0, prix_unitaire: 3500 },
        ],
      });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await blRow(bonToutId)).toMatchObject({ total: 14000, sous_total: 14000 });
    expect(await lignes('bl', bonToutId)).toMatchObject([
      { produit_id: ecran, quantite: 4, quantite_livree: 4, total_ligne: 14000 },
      { produit_id: clavier, quantite: 5, quantite_livree: 0, total_ligne: 0 },
    ]);

    const { location_id: site } = await blRow(bonToutId);
    const avant = { ecran: await stock(ecran, site), clavier: await stock(clavier, site) };
    await livrer(bonToutId);
    expect(await stock(ecran, site)).toBe(avant.ecran - 4);
    expect(await stock(clavier, site)).toBe(avant.clavier); // avant : −5

    const conv = await facturer(bonToutId);
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    const factureId = conv.body.data.facture_id;
    expect(await factureTotal(factureId)).toMatchObject({ total: 14000, sous_total: 14000 }); // avant : 31 500
    expect(await lignes('facture', factureId)).toMatchObject([{ produit_id: ecran, quantite: 4, total_ligne: 14000 }]);

    // Annuler la facture rend l'écran, pas un clavier qui n'est jamais parti.
    await factureService.annuler(factureId, adminId);
    expect(await stock(ecran, site)).toBe(avant.ecran);
    expect(await stock(clavier, site)).toBe(avant.clavier);
    expect((await blRow(bonToutId)).statut).toBe('annule');

    // Le bon annulé ne se « refacture » plus : avant, 200 avec la facture annulée.
    const encore = await facturer(bonToutId);
    expect(encore.status).toBe(409);
    expect(encore.body).toMatchObject({ code: 'BL_ANNULE', error: expect.stringMatching(/est annulé : il ne se facture plus/) });
  });

  it('un bon tout à 0 est refusé, à la création comme à la modification', async () => {
    const { devisId, bonToutId } = await devisConfirme([{ produit_id: ecran, quantite: 2, prix_unitaire: 3500 }]);
    const put = await request(app)
      .put(`/api/bons-livraison/${bonToutId}`)
      .set(auth())
      .send({ lignes: [{ produit_id: ecran, quantite_commandee: 2, quantite_livree: 0, prix_unitaire: 3500 }] });
    expect(put.status).toBe(422);
    expect(put.body.code).toBe('BL_VIDE');
    expect(await blRow(bonToutId)).toMatchObject({ total: 7000 }); // rien n'a changé
    await annulerBl(bonToutId);
    const res = await creerBl(devisId, [{ produit_id: ecran, quantite_commandee: 2, quantite_livree: 0, prix_unitaire: 3500 }]);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'BL_VIDE', error: expect.stringMatching(/Rien à livrer/) });
  });

  it('4.5 rejoué : devis −10 % puis −5 % = 132 525 sur le devis, le bon et la facture (avant : facture 155 000)', async () => {
    const { devisId, bonToutId } = await devisConfirme(
      [{ produit_id: riz, quantite: 10, prix_unitaire: 15500, remise_pct: 10 }],
      { remise_globale_pct: 5 }
    );
    const { rows: [devis] } = await pool.query('SELECT sous_total::float, remise_globale::float, total::float FROM devis WHERE id = $1', [devisId]);
    expect(devis).toEqual({ sous_total: 139500, remise_globale: 6975, total: 132525 });

    expect(await blRow(bonToutId)).toMatchObject({ total: 132525, sous_total: 132525 });
    // Prix, remise de ligne, part de la remise sur le total : le bon dit tout.
    expect(await lignes('bl', bonToutId)).toMatchObject([
      { quantite: 10, quantite_livree: 10, prix_unitaire: 15500, remise_pct: 10, remise_montant: 6975, total_ligne: 132525 },
    ]);
    await livrer(bonToutId);
    const conv = await facturer(bonToutId);
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    expect(await factureTotal(conv.body.data.facture_id)).toMatchObject({ total: 132525, sous_total: 132525 });
    expect(await lignes('facture', conv.body.data.facture_id)).toMatchObject([
      { quantite: 10, prix_unitaire: 15500, remise_pct: 10, remise_montant: 6975, total_ligne: 132525 },
    ]);
  });

  it('un bon saisi à la main reprend aussi la remise du devis (par ligne de devis, ou par produit)', async () => {
    const { devisId, bonToutId } = await devisConfirme(
      [{ produit_id: riz, quantite: 10, prix_unitaire: 15500, remise_pct: 10 }],
      { remise_globale_pct: 5 }
    );
    await annulerBl(bonToutId);
    const res = await creerBl(devisId, [{ produit_id: riz, quantite_commandee: 10, quantite_livree: 10, prix_unitaire: 15500 }]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Number(res.body.data.total)).toBe(132525);
    expect(await blRow(res.body.data.id)).toMatchObject({ total: 132525 });
  });

  it('trois bons partiels (3 + 3 + 4) à −33,3 % : chacun facturé à son montant, ensemble le devis au franc près', async () => {
    const { devisId, bonToutId } = await devisConfirme([{ produit_id: ecran, quantite: 10, prix_unitaire: 3500, remise_pct: 33.3 }]);
    const { rows: [devis] } = await pool.query('SELECT total::float FROM devis WHERE id = $1', [devisId]);
    expect(devis.total).toBe(23345);
    await annulerBl(bonToutId);
    const { rows: [ligneDevis] } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'devis' AND document_id = $1`,
      [devisId]
    );

    const totaux: number[] = [];
    for (const q of [3, 3, 4]) {
      const res = await creerBl(devisId, [
        { devis_ligne_id: ligneDevis.id, produit_id: ecran, quantite_commandee: 10, quantite_livree: q, prix_unitaire: 3500 },
      ]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await livrer(res.body.data.id);
      const conv = await facturer(res.body.data.id);
      expect(conv.status, JSON.stringify(conv.body)).toBe(200);
      const facture = await factureTotal(conv.body.data.facture_id);
      expect(facture.total).toBe(Number(res.body.data.total)); // le bon = sa facture
      totaux.push(facture.total);
    }
    expect(totaux).toEqual([7004, 7003, 9338]);
    expect(totaux.reduce((a, b) => a + b, 0)).toBe(23345);

    // L'écran lit ce qui est déjà livré et le net de chaque ligne.
    const get = await request(app).get(`/api/devis/${devisId}`).set(auth());
    expect(get.body.data.lignes[0]).toMatchObject({ net: 23345, deja_livre: 10, part_remise_globale: 0 });
  });

  it('remise ronde sur le total, livrée en deux fois : la part de chaque ligne suit ce qui est livré', async () => {
    const { devisId, bonToutId } = await devisConfirme(
      [
        { produit_id: k120, quantite: 5, prix_unitaire: 9500 },
        { produit_id: sandisk, quantite: 2, prix_unitaire: 7500 },
      ],
      { remise_globale: 2500 }
    );
    await annulerBl(bonToutId);
    const get = await request(app).get(`/api/devis/${devisId}`).set(auth());
    expect(get.body.data.lignes.map((l: any) => [l.part_remise_globale, l.net, l.deja_livre])).toEqual([
      [1900, 45600, 0],
      [600, 14400, 0],
    ]);

    const premier = await creerBl(devisId, [
      { produit_id: k120, quantite_commandee: 5, quantite_livree: 2, prix_unitaire: 9500 },
      { produit_id: sandisk, quantite_commandee: 2, quantite_livree: 1, prix_unitaire: 7500 },
    ]);
    const second = await creerBl(devisId, [
      { produit_id: k120, quantite_commandee: 5, quantite_livree: 3, prix_unitaire: 9500 },
      { produit_id: sandisk, quantite_commandee: 2, quantite_livree: 1, prix_unitaire: 7500 },
    ]);
    expect(Number(premier.body.data.total)).toBe(25440); // 18 240 + 7 200
    expect(Number(second.body.data.total)).toBe(34560); // 27 360 + 7 200
    const factures: number[] = [];
    for (const bl of [premier, second]) {
      await livrer(bl.body.data.id);
      const conv = await facturer(bl.body.data.id);
      expect(conv.status, JSON.stringify(conv.body)).toBe(200);
      factures.push((await factureTotal(conv.body.data.facture_id)).total);
    }
    expect(factures).toEqual([25440, 34560]);
    expect(factures[0] + factures[1]).toBe(60000);
  });

  it('un bon reprend le prix du devis et n’en livre que les lignes', async () => {
    const { devisId, bonToutId } = await devisConfirme([{ produit_id: ecran, quantite: 2, prix_unitaire: 3500 }]);
    const autre = await devisConfirme([{ produit_id: ecran, quantite: 2, prix_unitaire: 3500 }]);
    await annulerBl(bonToutId);
    const prix = await creerBl(devisId, [{ produit_id: ecran, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 1 }]);
    expect(prix.status).toBe(422);
    expect(prix.body).toMatchObject({ code: 'PRIX_HORS_DEVIS', error: expect.stringMatching(/diffère de celui du devis/) });
    const { rows: [ligneAutre] } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'devis' AND document_id = $1`,
      [autre.devisId]
    );
    const etrangere = await creerBl(devisId, [
      { devis_ligne_id: ligneAutre.id, produit_id: ecran, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 3500 },
    ]);
    expect(etrangere.status).toBe(422);
    expect(etrangere.body.code).toBe('LIGNE_HORS_DEVIS');
  });

  it('4.6 : POST /devis/:id/convert n’existe plus ; un devis « converti » d’avant laisse facturer ses autres bons', async () => {
    const { devisId, bonToutId } = await devisConfirme([{ produit_id: ecran, quantite: 6, prix_unitaire: 3500 }]);
    const res = await request(app).post(`/api/devis/${devisId}/convert`).set(auth());
    expect(res.status).toBe(404);

    // Deux bons livrés (4 puis 2), puis l'ancienne conversion directe : le
    // premier facturé, le devis passé « converti ».
    await request(app)
      .put(`/api/bons-livraison/${bonToutId}`)
      .set(auth())
      .send({ lignes: [{ produit_id: ecran, quantite_commandee: 6, quantite_livree: 4, prix_unitaire: 3500 }] })
      .expect(200);
    const reste = await creerBl(devisId, [{ produit_id: ecran, quantite_commandee: 6, quantite_livree: 2, prix_unitaire: 3500 }]);
    expect(reste.status, JSON.stringify(reste.body)).toBe(201);
    expect(Number(reste.body.data.total)).toBe(7000);
    await livrer(bonToutId);
    await livrer(reste.body.data.id);
    const premier = await facturer(bonToutId);
    expect(premier.status).toBe(200);
    await pool.query("UPDATE devis SET statut = 'converti', facture_id = $1 WHERE id = $2", [premier.body.data.facture_id, devisId]);

    const second = await facturer(reste.body.data.id); // avant : 400 « On ne peut pas facturer sans devis confirmé »
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await factureTotal(second.body.data.facture_id)).total).toBe(7000);

    // Une facture d'avant rattachée à aucun bon couvrait tout le devis : refus.
    await pool.query('UPDATE factures SET bl_id = NULL WHERE id = $1', [premier.body.data.facture_id]);
    await pool.query('UPDATE bons_livraison SET facture_id = NULL WHERE id = $1', [bonToutId]);
    await pool.query("UPDATE bons_livraison SET facture_id = NULL, statut = 'livre' WHERE id = $1", [reste.body.data.id]);
    const double = await facturer(reste.body.data.id);
    expect(double.status).toBe(409);
    expect(double.body.code).toBe('DEVIS_DEJA_FACTURE');
  });

  it('un bon d’avant 03-A (lignes non rattachées) se facture comme avant, et la vérification le signale', async () => {
    const { rows: [devis] } = await pool.query(
      `INSERT INTO devis (numero_devis, tiers_id, sous_total, total, statut, location_id)
       VALUES ($1, $2, 31500, 31500, 'accepte',
               (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1))
       RETURNING id, location_id`,
      [`DEV-LF-${suffix}`, tiersId]
    );
    devisIds.push(devis.id);
    // Forme laissée par l'ancien PUT : livré 5 enregistré (`||`) mais total 0.
    const { rows: [bl] } = await pool.query(
      `INSERT INTO bons_livraison (numero_bl, tiers_id, devis_id, sous_total, tva, total, statut, location_id)
       VALUES ($1, $2, $3, 14000, 0, 14000, 'livre', $4) RETURNING id`,
      [`BL-LEG-${suffix}`, tiersId, devis.id, devis.location_id]
    );
    blIds.push(bl.id);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, quantite_livree, prix_unitaire, total_ligne)
       VALUES ('bl', $1, $2, 4, 4, 3500, 14000), ('bl', $1, $3, 5, 5, 3500, 0)`,
      [bl.id, ecran, clavier]
    );

    const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
      env: process.env,
      encoding: 'utf8',
    });
    expect(verif.stdout).toMatch(new RegExp(`BL-LEG-${suffix} \\(livre : 5 × 3500(\\.00)? ≠ 0(\\.00)?\\)`));

    const conv = await facturer(bl.id);
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    // Rien de corrigé en silence : le montant d'avant 03-A (le stock est sorti pour 5).
    expect((await factureTotal(conv.body.data.facture_id)).total).toBe(31500);
  });
});
