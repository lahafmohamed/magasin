import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { returnService } from './ReturnService';
import creditNoteService from './CreditNoteService';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

const factureService = new FactureService();

/** Les montants des messages portent U+00A0 (formatMontantFcfa). */
const plain = (text: string) => String(text ?? '').split(String.fromCharCode(0xa0)).join(' ');

/**
 * Lot 05-A/1 — on ne crédite jamais plus qu'une vente (fiche 05).
 *
 * Avant le lot : un retour se faisait sur une facture annulée (D2, stock
 * remis deux fois), un avoir libre de 500 000 F passait sur une facture de
 * 6 000 F (D3), trois retours simultanés d'une seule basket en acceptaient
 * deux (D10, aucun verrou sur la facture), un avoir annulé se remettait
 * « validé » puis se remboursait (D11), un avoir imputé se supprimait (D12).
 * Règle : Σ avoirs actifs d'une facture + retours en cours ≤ son total.
 */
describe('Retours et avoirs : on ne crédite jamais plus qu’une vente (lot 05-A/1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  let locationId: number;
  let tiersId: number;
  const factureIds: number[] = [];
  const produitIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function produit(prix: number, stock = 20) {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-05A-${suffix}-${produitIds.length}`,
      prix_vente: prix,
      stock: 0,
    });
    produitIds.push(id);
    await costedStockIn(pool, { produitId: id, locationId, quantite: stock, unitCost: Math.round(prix / 2) });
    return id;
  }

  /** Une facture du client de test : [produit, quantité, prix]. */
  async function facture(lignes: Array<[number, number, number]>) {
    const f = await factureService.create({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: lignes.map(([produit_id, quantite, prix_unitaire]) => ({ produit_id, quantite, prix_unitaire })),
    });
    factureIds.push(f.id);
    return f;
  }

  const retourner = (lignes: Array<[number, number, number]>) =>
    request(app)
      .post('/api/retours')
      .set(auth())
      .send({
        client_id: tiersId,
        lignes: lignes.map(([facture_id, produit_id, quantite]) => ({ facture_id, produit_id, quantite, raison: 'Test 05-A' })),
      });

  const avoirLibre = (factureId: number, montant: number, extra: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/avoirs/manual')
      .set(auth())
      .send({
        tiers_id: tiersId,
        facture_origine_id: factureId,
        lignes: [{ description: 'Geste commercial', quantite: 1, prix_unitaire: montant }],
        ...extra,
      });

  async function payer(factureId: number, montant: number) {
    const res = await request(app)
      .post(`/api/factures/${factureId}/paiements`)
      .set(auth())
      .send({ montant, methode_paiement: 'virement', reference: `VIR-05A-${factureId}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }

  const statutAvoir = (id: number, statut: string) =>
    request(app).patch(`/api/avoirs/${id}/statut`).set(auth()).send({ statut });

  async function stockA(produitId: number): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  }

  const nbRetours = async (factureId: number) =>
    Number((await pool.query('SELECT count(DISTINCT retour_id)::int AS n FROM retour_lignes WHERE facture_id = $1', [factureId])).rows[0].n);

  const nbAvoirs = async (factureId: number) =>
    Number(
      (await pool.query('SELECT count(*)::int AS n FROM factures_avoir WHERE facture_origine_id = $1 AND deleted_at IS NULL', [factureId]))
        .rows[0].n
    );

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T05A-${suffix}`.slice(0, 20), `Test 05-A ${suffix}`]
    );
    locationId = loc.id;
    tiersId = await TestDB.createTestClient({ nom: `Client 05-A ${suffix}` });
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM acompte_applications WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM acomptes_clients WHERE tiers_id = $1', [tiersId]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
      await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
      await pool.query('DELETE FROM retour_lignes WHERE retour_id IN (SELECT id FROM retours WHERE tiers_id = $1)', [tiersId]);
      await pool.query('DELETE FROM retours WHERE tiers_id = $1', [tiersId]);
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('D2 : pas de retour ni d’avoir sur une facture annulée', async () => {
    const cable = await produit(3500);
    const f = await facture([[cable, 2, 3500]]);
    await factureService.annuler(f.id);
    expect((await pool.query('SELECT statut FROM factures WHERE id = $1', [f.id])).rows[0].statut).toBe('annulee');
    const stock = await stockA(cable);

    const res = await retourner([[f.id, cable, 1]]);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'FACTURE_ANNULEE' });
    expect(res.body.error).toBe(`La facture ${f.numero_facture} est annulée : on n’y fait pas de retour.`);
    expect(await nbRetours(f.id)).toBe(0);

    const avoir = await avoirLibre(f.id, 1000);
    expect(avoir.status).toBe(422);
    expect(avoir.body).toMatchObject({ code: 'FACTURE_ANNULEE' });
    expect(await nbAvoirs(f.id)).toBe(0);
    expect(await stockA(cable)).toBe(stock);
  });

  it('D2 : un retour en attente dont la facture a été annulée (données d’avant) ne s’approuve pas', async () => {
    const cable = await produit(3500);
    const f = await facture([[cable, 2, 3500]]);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: f.id, produit_id: cable, quantite: 1, raison: 'Test 05-A' }],
    });
    // L'annulation refuse une facture qui a un retour (FACTURE_RETOUR_ACTIF) :
    // ce cas vient des bases d'avant, il est posé à la main.
    await pool.query(`UPDATE factures SET statut = 'annulee' WHERE id = $1`, [f.id]);
    const stock = await stockA(cable);

    const res = await request(app).put(`/api/retours/${r.id}/statut`).set(auth()).send({ statut: 'traite' });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'FACTURE_ANNULEE' });
    expect(res.body.error).toContain(f.numero_facture);
    expect(await stockA(cable)).toBe(stock);
    const { rows: [ret] } = await pool.query('SELECT statut FROM retours WHERE id = $1', [r.id]);
    expect(ret.statut).toBe('en_attente');
    // Annuler le retour reste possible : c'est la sortie proposée.
    expect((await request(app).put(`/api/retours/${r.id}/statut`).set(auth()).send({ statut: 'annule' })).status).toBe(200);
  });

  it('D2 : l’avoir d’un retour approuvé dont la facture a été annulée (données d’avant) est refusé', async () => {
    const cable = await produit(3500);
    const f = await facture([[cable, 2, 3500]]);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: f.id, produit_id: cable, quantite: 1, raison: 'Test 05-A' }],
    });
    await returnService.updateStatut(r.id, 'traite');
    await pool.query(`UPDATE factures SET statut = 'annulee' WHERE id = $1`, [f.id]);

    const res = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: r.id });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'FACTURE_ANNULEE' });
    expect(await nbAvoirs(f.id)).toBe(0);
  });

  it('D3 : un avoir libre ne dépasse jamais le total de la facture', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);

    const enorme = await avoirLibre(f.id, 500000);
    expect(enorme.status, JSON.stringify(enorme.body)).toBe(422);
    expect(enorme.body).toMatchObject({
      code: 'CREDIT_DEPASSE_FACTURE',
      numero_facture: f.numero_facture,
      total_facture: 6000,
      montant_credite: 0,
      reste_creditable: 6000,
      montant: 500000,
    });
    expect(plain(enorme.body.error)).toBe(
      `La facture ${f.numero_facture} ne peut plus être créditée que de 6 000 FCFA (6 000 FCFA, dont 0 FCFA déjà crédités) : cet avoir en vaut 500 000 FCFA.`
    );

    expect((await avoirLibre(f.id, 4000)).status).toBe(201);
    const trop = await avoirLibre(f.id, 3000);
    expect(trop.status).toBe(422);
    expect(trop.body).toMatchObject({ montant_credite: 4000, reste_creditable: 2000 });
    expect((await avoirLibre(f.id, 2000)).status).toBe(201);
    const plein = await avoirLibre(f.id, 1);
    expect(plein.status).toBe(422);
    expect(plain(plein.body.error)).toBe(
      `La facture ${f.numero_facture} est déjà entièrement créditée (6 000 FCFA pour 6 000 FCFA) : cet avoir de 1 FCFA dépasserait la vente.`
    );

    // La fiche de la facture dit la même chose.
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    expect(fiche.body.data).toMatchObject({ montant_credite: 6000, reste_creditable: 0 });
  });

  it('D3 : un avoir libre du total, puis un retour : le retour est refusé, rien n’est écrit', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);
    const libre = await avoirLibre(f.id, 6000);
    expect(libre.status).toBe(201);

    const refuse = await retourner([[f.id, sac, 1]]);
    expect(refuse.status, JSON.stringify(refuse.body)).toBe(422);
    expect(refuse.body).toMatchObject({ code: 'CREDIT_DEPASSE_FACTURE', reste_creditable: 0, montant: 3000 });
    expect(plain(refuse.body.error)).toContain('ce retour de 3 000 FCFA dépasserait la vente');
    expect(await nbRetours(f.id)).toBe(0);

    // Le geste annulé, le retour passe ; il réserve sa part : un avoir libre
    // ne peut plus prendre que le reste.
    expect((await statutAvoir(libre.body.data.avoir_id, 'annule')).status).toBe(200);
    const ok = await retourner([[f.id, sac, 1]]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.message).toBe(`Retour ${ok.body.data.numero_retour} enregistré : approuvez-le pour remettre les articles en stock.`);
    expect((await avoirLibre(f.id, 3500)).body).toMatchObject({ code: 'CREDIT_DEPASSE_FACTURE', montant_credite: 3000 });
    expect((await avoirLibre(f.id, 3000)).status).toBe(201);
  });

  it('« Retour marchandise » est réservé à l’avoir d’un retour ; sans motif, un avoir libre est une remise', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);
    const res = await avoirLibre(f.id, 1000, { avoir_type: 'retour' });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'AVOIR_RETOUR_SANS_RETOUR' });
    expect(await nbAvoirs(f.id)).toBe(0);

    const sansMotif = await avoirLibre(f.id, 1000);
    expect(sansMotif.status).toBe(201);
    const { rows: [a] } = await pool.query('SELECT avoir_type FROM factures_avoir WHERE id = $1', [sansMotif.body.data.avoir_id]);
    expect(a.avoir_type).toBe('remise_commerciale');
  });

  it('l’avoir manuel d’un retour : sa facture, et au plus le montant du retour', async () => {
    const sac = await produit(2500);
    const f = await facture([[sac, 2, 2500]]);
    const g = await facture([[sac, 2, 2500]]);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: f.id, produit_id: sac, quantite: 1, raison: 'Test 05-A' }],
    });
    await returnService.updateStatut(r.id, 'traite');
    const ligne = { produit_id: sac, quantite: 1, prix_unitaire: 2500 };

    const autre = await request(app).post('/api/avoirs/manual').set(auth()).send({
      tiers_id: tiersId, facture_origine_id: g.id, retour_id: r.id, avoir_type: 'retour', lignes: [ligne],
    });
    expect(autre.status, JSON.stringify(autre.body)).toBe(422);
    expect(autre.body).toMatchObject({ code: 'RETOUR_AUTRE_FACTURE' });

    const plus = await request(app).post('/api/avoirs/manual').set(auth()).send({
      tiers_id: tiersId, facture_origine_id: f.id, retour_id: r.id, avoir_type: 'retour', lignes: [{ ...ligne, prix_unitaire: 3000 }],
    });
    expect(plus.status, JSON.stringify(plus.body)).toBe(422);
    expect(plus.body).toMatchObject({ code: 'AVOIR_DEPASSE_RETOUR' });

    const ok = await request(app).post('/api/avoirs/manual').set(auth()).send({
      tiers_id: tiersId, facture_origine_id: f.id, retour_id: r.id, avoir_type: 'retour', lignes: [ligne],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // Le retour ne compte plus à part : son avoir le remplace (2 500, pas 5 000).
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    expect(fiche.body.data).toMatchObject({ montant_credite: 2500, reste_creditable: 2500 });
  });

  it('un retour porte sur une seule facture', async () => {
    const sac = await produit(2500);
    const f = await facture([[sac, 1, 2500]]);
    const g = await facture([[sac, 1, 2500]]);
    const res = await retourner([[f.id, sac, 1], [g.id, sac, 1]]);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'RETOUR_UNE_FACTURE' });
    expect(await nbRetours(f.id)).toBe(0);
    expect(await nbRetours(g.id)).toBe(0);
  });

  it('D10 : trois retours simultanés d’une basket vendue, un seul passe', async () => {
    const basket = await produit(25000);
    const f = await facture([[basket, 1, 25000]]);
    const reponses = await Promise.all([1, 2, 3].map(() => retourner([[f.id, basket, 1]])));
    expect(reponses.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    expect(await nbRetours(f.id)).toBe(1);
  });

  it('deux avoirs libres simultanés qui dépassent ensemble la facture : un seul passe', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);
    const reponses = await Promise.all([avoirLibre(f.id, 4000), avoirLibre(f.id, 4000)]);
    expect(reponses.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await nbAvoirs(f.id)).toBe(1);
  });

  it('D11 : un avoir annulé ne revient plus, et ne se rembourse pas', async () => {
    const jean = await produit(14000);
    const f = await facture([[jean, 1, 14000]]);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: f.id, produit_id: jean, quantite: 1, raison: 'Test 05-A' }],
    });
    await returnService.updateStatut(r.id, 'traite');
    const avoir = await creditNoteService.createFromRetour(r.id, adminId);
    expect((await statutAvoir(avoir.avoir_id, 'annule')).status).toBe(200);
    // Le retour annulé, la marchandise ressort du stock…
    await returnService.updateStatut(r.id, 'annule');

    // … et l'avoir ne peut plus redevenir « validé » pour être remboursé.
    const revalide = await statutAvoir(avoir.avoir_id, 'valide');
    expect(revalide.status, JSON.stringify(revalide.body)).toBe(409);
    expect(revalide.body).toMatchObject({ code: 'AVOIR_ANNULE_DEFINITIF' });
    const rembourse = await request(app)
      .post(`/api/avoirs/${avoir.avoir_id}/rembourser`)
      .set(auth())
      .send({ methode_paiement: 'virement', reste_lu: 14000 });
    expect(rembourse.status).toBe(409);
    expect(rembourse.body.code).toBe('AVOIR_ANNULE');
    const { rows: [a] } = await pool.query('SELECT statut FROM factures_avoir WHERE id = $1', [avoir.avoir_id]);
    expect(a.statut).toBe('annule');
  });

  it('un avoir validé ne repasse pas en brouillon ; un avoir inconnu répond 404', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 1, 3000]]);
    // Facture payée : l'avoir reste « validé » (lot 05-B : sinon il s'en déduit et passe « utilisé »).
    await payer(f.id, 3000);
    const a = await avoirLibre(f.id, 1000);
    const brouillon = await statutAvoir(a.body.data.avoir_id, 'brouillon');
    expect(brouillon.status, JSON.stringify(brouillon.body)).toBe(409);
    expect(brouillon.body).toMatchObject({ code: 'TRANSITION_AVOIR_INTERDITE' });
    expect((await statutAvoir(a.body.data.avoir_id, 'valide')).status).toBe(200); // déjà validé : rien à faire
    expect((await statutAvoir(999999999, 'annule')).status).toBe(404);
  });

  it('D12 : un avoir qui a servi ne se supprime pas ; un avoir inutilisé se supprime et libère la facture', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);
    // Lot 05-B : déduit d'office de la facture impayée.
    const impute = await avoirLibre(f.id, 2000);
    expect(impute.body.data).toMatchObject({ montant_impute: 2000, reste: 0 });
    // Le reste payé : un avoir de plus reste au compte et se rembourse.
    await payer(f.id, 4000);
    const rembourse = await avoirLibre(f.id, 1000);
    expect(
      (
        await request(app)
          .post(`/api/avoirs/${rembourse.body.data.avoir_id}/rembourser`)
          .set(auth())
          .send({ methode_paiement: 'virement', reste_lu: 1000 })
      ).status
    ).toBe(201);

    for (const id of [impute.body.data.avoir_id, rembourse.body.data.avoir_id]) {
      const res = await request(app).delete(`/api/avoirs/${id}`).set(auth());
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: 'AVOIR_UTILISE' });
    }
    expect(await nbAvoirs(f.id)).toBe(2);

    const libre = await avoirLibre(f.id, 3000);
    expect(libre.status).toBe(201);
    expect((await request(app).delete(`/api/avoirs/${libre.body.data.avoir_id}`).set(auth())).status).toBe(200);
    expect((await request(app).delete(`/api/avoirs/${libre.body.data.avoir_id}`).set(auth())).status).toBe(404);
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    expect(fiche.body.data).toMatchObject({ montant_credite: 3000, reste_creditable: 3000 });
  });

  it('D4 : le même produit sur deux lignes (5 000 + 1 000) ne rend jamais plus que 6 000', async () => {
    const chemise = await produit(5000);
    const f = await facture([[chemise, 1, 5000], [chemise, 1, 1000]]);
    const a = await retourner([[f.id, chemise, 1]]);
    const b = await retourner([[f.id, chemise, 1]]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(Number(a.body.data.total) + Number(b.body.data.total)).toBe(6000);
    expect((await retourner([[f.id, chemise, 1]])).status).toBe(400);
  });

  it('un crédit déjà dépassé (données d’avant) bloque l’approbation et se lit dans le vérificateur', async () => {
    const sac = await produit(3000);
    const f = await facture([[sac, 2, 3000]]);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: f.id, produit_id: sac, quantite: 1, raison: 'Test 05-A' }],
    });
    // Avant le lot, un avoir de 500 000 F passait sur cette facture de 6 000 F.
    await pool.query(
      `INSERT INTO factures_avoir (numero_avoir, tiers_id, facture_origine_id, date_avoir, statut, sous_total, tva, total, avoir_type)
       VALUES ($1, $2, $3, CURRENT_DATE, 'valide', 500000, 0, 500000, 'remise_commerciale')`,
      [`TEST-AV-05A-${suffix}`, tiersId, f.id]
    );
    const stock = await stockA(sac);
    const res = await request(app).put(`/api/retours/${r.id}/statut`).set(auth()).send({ statut: 'traite' });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'CREDIT_DEPASSE_FACTURE' });
    expect(await stockA(sac)).toBe(stock);

    const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
      env: process.env,
      encoding: 'utf8',
    });
    const ligne = verif.stdout.split('\n').find((l) => l.includes('créditée(s) au-delà de leur total')) ?? '';
    expect(plain(ligne)).toContain(`${f.numero_facture} (503 000 F crédités pour 6 000 F)`);
  });
});
