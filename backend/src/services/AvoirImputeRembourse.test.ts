import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

const factureService = new FactureService();
const VERIFIER = path.join(__dirname, '../../scripts/verifier-base.mjs');

/** Les montants des messages portent U+00A0 (formatMontantFcfa). */
const plain = (text: string) => String(text ?? '').split(String.fromCharCode(0xa0)).join(' ');

/**
 * Lot 05-B — rembourser ce qui est payé, déduire ce qui est dû (fiche 05,
 * D1, D5, D7).
 *
 * Avant le lot : un avoir sur une vente jamais payée se remboursait en
 * espèces (D1 : caisse −135 000, la facture restait due) ; un avoir de
 * 45 000 imputé sur une facture de 19 500 répartissait les 25 500 restants
 * sur de vieilles factures que personne n'avait choisies, le montant envoyé
 * étant ignoré (D5) ; et l'imputation comptait comme un virement encaissé
 * (D7). Règle : l'avoir se déduit d'office de sa facture d'origine jusqu'à ce
 * qu'elle doit ; il se rembourse au plus de l'argent reçu pour cette vente,
 * moins ce qui a déjà été rendu ; il se déduit d'une autre facture au montant
 * choisi ; ce qui reste reste sur l'avoir.
 */
describe('Avoirs : rembourser ce qui est payé, déduire ce qui est dû (lot 05-B)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let locationId: number;
  let tiersId: number;
  const factureIds: number[] = [];
  const produitIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function produit(prix: number) {
    const id = await TestDB.createTestProduct({ reference: `TEST-REF-05B-${suffix}-${produitIds.length}`, prix_vente: prix, stock: 0 });
    produitIds.push(id);
    await costedStockIn(pool, { produitId: id, locationId, quantite: 10, unitCost: Math.round(prix / 2) });
    return id;
  }

  /** Une vente au client de test : une ligne d'un produit à `prix`. */
  async function vente(prix: number) {
    const produitId = await produit(prix);
    const f = await factureService.create({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: prix }],
    });
    factureIds.push(f.id);
    return { id: f.id as number, numero: f.numero_facture as string, produitId };
  }

  async function payer(factureId: number, montant: number) {
    const res = await request(app)
      .post(`/api/factures/${factureId}/paiements`)
      .set(auth())
      .send({ montant, methode_paiement: 'virement', reference: `VIR-05B-${suffix}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res;
  }

  const avoirLibre = (factureId: number, montant: number) =>
    request(app)
      .post('/api/avoirs/manual')
      .set(auth())
      .send({
        tiers_id: tiersId,
        facture_origine_id: factureId,
        lignes: [{ description: 'Geste commercial', quantite: 1, prix_unitaire: montant }],
      });

  const rembourser = (avoirId: number, body: Record<string, unknown>) =>
    request(app).post(`/api/avoirs/${avoirId}/rembourser`).set(auth()).send({ methode_paiement: 'virement', ...body });

  const imputer = (avoirId: number, factureId: number, body: Record<string, unknown> = {}) =>
    request(app).post(`/api/avoirs/${avoirId}/apply-to-facture`).set(auth()).send({ facture_id: factureId, ...body });

  const statutAvoir = (id: number, statut: string) =>
    request(app).patch(`/api/avoirs/${id}/statut`).set(auth()).send({ statut });

  async function etatFacture(id: number) {
    const { rows: [f] } = await pool.query('SELECT montant_paye, remaining_due, statut FROM factures WHERE id = $1', [id]);
    return { paye: Number(f.montant_paye), reste: Number(f.remaining_due), statut: f.statut as string };
  }

  async function etatAvoir(id: number) {
    const { rows: [a] } = await pool.query(
      'SELECT statut, total, montant_impute, montant_rembourse FROM factures_avoir WHERE id = $1',
      [id]
    );
    return {
      statut: a.statut as string,
      total: Number(a.total),
      impute: Number(a.montant_impute),
      rembourse: Number(a.montant_rembourse),
    };
  }

  /** Un avoir écrit avant le lot : validé, jamais déduit de sa facture. */
  async function ancienAvoir(factureId: number, total: number) {
    const numero = `AVT-05B-${suffix}-${Math.floor(Math.random() * 1e6)}`;
    const { rows: [a] } = await pool.query(
      `INSERT INTO factures_avoir (numero_avoir, tiers_id, facture_origine_id, date_avoir, statut, sous_total, tva, total, avoir_type, location_id)
       VALUES ($1, $2, $3, CURRENT_DATE, 'valide', $4, 0, $4, 'remise_commerciale', $5) RETURNING id`,
      [numero, tiersId, factureId, total, locationId]
    );
    return { id: a.id as number, numero };
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T05B-${suffix}`.slice(0, 20), `Test 05-B ${suffix}`]
    );
    locationId = loc.id;
    tiersId = await TestDB.createTestClient({ nom: `Client 05-B ${suffix}` });
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM paiements WHERE avoir_id = ANY($1::int[])', [avoirIds]);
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
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('D1 : le retour d’une vente impayée solde la facture, et rien ne se rembourse', async () => {
    const f = await vente(135000);
    const retour = await request(app)
      .post('/api/retours')
      .set(auth())
      .send({ client_id: tiersId, lignes: [{ facture_id: f.id, produit_id: f.produitId, quantite: 1, raison: 'Test 05-B' }] });
    expect(retour.status, JSON.stringify(retour.body)).toBe(201);
    const retourId = retour.body.data.id;
    expect((await request(app).put(`/api/retours/${retourId}/statut`).set(auth()).send({ statut: 'traite' })).status).toBe(200);

    const res = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: retourId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const numero = res.body.data.numero_avoir;
    expect(res.body.data).toMatchObject({ montant_impute: 135000, reste: 0 });
    expect(plain(res.body.message)).toBe(`Avoir ${numero} créé : 135 000 FCFA déduits de la facture ${f.numero}.`);

    expect(await etatFacture(f.id)).toEqual({ paye: 135000, reste: 0, statut: 'payee' });
    expect(await etatAvoir(avoirId)).toEqual({ statut: 'utilise', total: 135000, impute: 135000, rembourse: 0 });
    const { rows: deductions } = await pool.query(
      'SELECT montant, methode_paiement, source, session_caisse_id, mouvement_caisse_id FROM paiements WHERE avoir_id = $1',
      [avoirId]
    );
    expect(deductions).toHaveLength(1);
    expect(deductions[0]).toMatchObject({ methode_paiement: 'avoir', source: 'avoir', session_caisse_id: null, mouvement_caisse_id: null });
    expect(Number(deductions[0].montant)).toBe(135000);

    // Rien à rendre : l'avoir est tout déduit, aucune sortie d'argent.
    const remb = await rembourser(avoirId, { reste_lu: 0 });
    expect(remb.status).toBe(409);
    expect(remb.body.code).toBe('AVOIR_DEJA_UTILISE');
    const { rows: lignes } = await pool.query(
      'SELECT 1 FROM compte_client_lignes WHERE tiers_id = $1 AND document_numero = $2',
      [tiersId, `REMB-${numero}`]
    );
    expect(lignes).toHaveLength(0);

    // La fiche facture montre la déduction, qui ne se supprime pas comme un paiement.
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    const p = (fiche.body.data.paiements as any[]).find((x) => x.avoir_id === avoirId);
    expect(p).toMatchObject({ numero_avoir: numero, methode_paiement: 'avoir', supprimable: false });
  });

  it('D1 : un avoir d’avant le lot sur une vente impayée ne se rembourse pas, il se déduit', async () => {
    const f = await vente(60000);
    const avoir = await ancienAvoir(f.id, 60000);

    const remb = await rembourser(avoir.id, { reste_lu: 60000, methode_paiement: 'espece' });
    expect(remb.status).toBe(422);
    expect(remb.body).toMatchObject({ code: 'AVOIR_NON_REMBOURSABLE', remboursable: 0, argent_recu: 0 });
    expect(plain(remb.body.error)).toBe(
      `La facture ${f.numero} n’a reçu aucun paiement : l’avoir ${avoir.numero} ne se rembourse pas, ses 60 000 FCFA se déduisent de ce que le client doit.`
    );
    const fiche = await request(app).get(`/api/avoirs/${avoir.id}`).set(auth());
    expect(fiche.body.data).toMatchObject({ reste: 60000, remboursable: 0, argent_recu_vente: 0 });

    const imp = await imputer(avoir.id, f.id, { reste_lu: 60000 });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    expect(imp.body.data).toMatchObject({ montant_impute: 60000, reste_avoir: 0, reste_du: 0, statut_facture: 'payee' });
    expect(await etatAvoir(avoir.id)).toMatchObject({ statut: 'utilise', impute: 60000, rembourse: 0 });
  });

  it('facture payée à moitié : la dette d’abord, puis seul l’argent reçu se rend, en plusieurs fois', async () => {
    const f = await vente(100000);
    await payer(f.id, 50000);

    const res = await avoirLibre(f.id, 100000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const numero = res.body.data.numero_avoir;
    expect(res.body.data).toMatchObject({ montant_impute: 50000, reste: 50000 });
    expect(plain(res.body.message)).toBe(
      `Avoir ${numero} créé : 50 000 FCFA déduits de la facture ${f.numero} ; 50 000 FCFA restent sur l’avoir.`
    );
    expect(await etatFacture(f.id)).toEqual({ paye: 100000, reste: 0, statut: 'payee' });
    expect(await etatAvoir(avoirId)).toMatchObject({ statut: 'valide', impute: 50000, rembourse: 0 });

    const fiche = await request(app).get(`/api/avoirs/${avoirId}`).set(auth());
    expect(fiche.body.data).toMatchObject({ reste: 50000, remboursable: 50000, argent_recu_vente: 50000, deja_rembourse_vente: 0 });
    expect(fiche.body.data.imputations).toEqual([
      expect.objectContaining({ facture_id: f.id, numero_facture: f.numero, montant: 50000, ancienne: false }),
    ]);

    const trop = await rembourser(avoirId, { montant: 60000, reste_lu: 50000 });
    expect(trop.status).toBe(422);
    expect(trop.body).toMatchObject({ code: 'REMBOURSEMENT_DEPASSE', remboursable: 50000 });

    const premier = await rembourser(avoirId, { montant: 20000, reste_lu: 50000 });
    expect(premier.status, JSON.stringify(premier.body)).toBe(201);
    expect(premier.body.data).toMatchObject({ montant: 20000, reste: 30000 });
    expect(plain(premier.body.message)).toBe(`Avoir ${numero} remboursé : 20 000 FCFA par virement. Il reste 30 000 FCFA sur l’avoir.`);

    // Le même envoi une deuxième fois (double clic, réseau) : rien ne sort.
    const renvoi = await rembourser(avoirId, { montant: 20000, reste_lu: 50000 });
    expect(renvoi.status).toBe(409);
    expect(renvoi.body).toMatchObject({ code: 'AVOIR_MODIFIE', reste: 30000 });

    const solde = await rembourser(avoirId, { reste_lu: 30000 });
    expect(solde.status, JSON.stringify(solde.body)).toBe(201);
    expect(solde.body.data).toMatchObject({ montant: 30000, reste: 0 });
    expect(await etatAvoir(avoirId)).toEqual({ statut: 'utilise', total: 100000, impute: 50000, rembourse: 50000 });

    // Jamais plus rendu que reçu pour cette vente.
    const { rows: [r] } = await pool.query(
      `SELECT COALESCE(SUM(montant_debit), 0)::float AS rendu FROM compte_client_lignes
        WHERE tiers_id = $1 AND document_numero = $2`,
      [tiersId, `REMB-${numero}`]
    );
    expect(r.rendu).toBe(50000);
    const detail = await request(app).get(`/api/avoirs/${avoirId}`).set(auth());
    expect(detail.body.data.remboursements.map((x: any) => x.montant)).toEqual([20000, 30000]);

    // Un avoir remboursé ne s'annule plus : l'argent est sorti.
    const annule = await statutAvoir(avoirId, 'annule');
    expect(annule.status).toBe(409);
    expect(annule.body.code).toBe('AVOIR_REMBOURSE');
  });

  it('un avoir d’avant le lot se rend dans la limite de l’argent reçu, puis se déduit', async () => {
    const f = await vente(100000);
    await payer(f.id, 40000);
    const avoir = await ancienAvoir(f.id, 100000);

    const trop = await rembourser(avoir.id, { montant: 50000, reste_lu: 100000 });
    expect(trop.status).toBe(422);
    expect(trop.body).toMatchObject({ code: 'REMBOURSEMENT_DEPASSE', remboursable: 40000, argent_recu: 40000 });
    expect(plain(trop.body.error)).toBe(
      `L’avoir ${avoir.numero} se rembourse au plus de 40 000 FCFA : la facture ${f.numero} a reçu 40 000 FCFA. Le reste de l’avoir se déduit d’une prochaine facture.`
    );

    expect((await rembourser(avoir.id, { montant: 40000, reste_lu: 100000 })).status).toBe(201);

    const encore = await rembourser(avoir.id, { reste_lu: 60000 });
    expect(encore.status).toBe(422);
    expect(encore.body.code).toBe('AVOIR_NON_REMBOURSABLE');
    expect(plain(encore.body.error)).toBe(
      `L’argent reçu pour la facture ${f.numero} (40 000 FCFA) a déjà été rendu : l’avoir ${avoir.numero} ne se rembourse plus, ses 60 000 FCFA se déduisent d’une prochaine facture.`
    );

    const imp = await imputer(avoir.id, f.id);
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    expect(imp.body.data).toMatchObject({ montant_impute: 60000, reste_avoir: 0, statut_facture: 'payee' });
    expect(await etatAvoir(avoir.id)).toEqual({ statut: 'utilise', total: 100000, impute: 60000, rembourse: 40000 });
  });

  it('D5 : 45 000 sur une facture de 19 500 → 25 500 restent sur l’avoir, les autres factures ne bougent pas', async () => {
    const vieille1 = await vente(7280);
    const vieille2 = await vente(18220);
    const origine = await vente(45000);
    await payer(origine.id, 45000);
    const cible = await vente(19500);

    const res = await avoirLibre(origine.id, 45000);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const numero = res.body.data.numero_avoir;
    expect(res.body.data).toMatchObject({ montant_impute: 0, reste: 45000 });
    expect(plain(res.body.message)).toBe(`Avoir ${numero} créé : 45 000 FCFA au crédit du client.`);

    const avant = await Promise.all([vieille1.id, vieille2.id, origine.id].map(etatFacture));
    const { rows: acomptesAvant } = await pool.query(
      'SELECT id, montant_restant, statut FROM acomptes_clients WHERE tiers_id = $1 ORDER BY id',
      [tiersId]
    );

    const imp = await imputer(avoirId, cible.id, { reste_lu: 45000 });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    expect(imp.body.data).toMatchObject({ montant_impute: 19500, reste_avoir: 25500, reste_du: 0, statut_facture: 'payee' });
    expect(plain(imp.body.message)).toBe(
      `Avoir ${numero} déduit de la facture ${cible.numero} : 19 500 FCFA. Facture soldée. L’avoir garde 25 500 FCFA.`
    );
    expect(await etatFacture(cible.id)).toEqual({ paye: 19500, reste: 0, statut: 'payee' });
    expect(await Promise.all([vieille1.id, vieille2.id, origine.id].map(etatFacture))).toEqual(avant);
    const { rows: acomptesApres } = await pool.query(
      'SELECT id, montant_restant, statut FROM acomptes_clients WHERE tiers_id = $1 ORDER BY id',
      [tiersId]
    );
    expect(acomptesApres).toEqual(acomptesAvant);
    expect(await etatAvoir(avoirId)).toMatchObject({ statut: 'valide', impute: 19500, rembourse: 0 });

    // Le montant choisi, et lui seul.
    const autre = await vente(30000);
    const partiel = await imputer(avoirId, autre.id, { montant: 10000, reste_lu: 25500 });
    expect(partiel.status, JSON.stringify(partiel.body)).toBe(200);
    expect(partiel.body.data).toMatchObject({ montant_impute: 10000, reste_avoir: 15500, reste_du: 20000, statut_facture: 'partielle' });
    expect(plain(partiel.body.message)).toBe(
      `Avoir ${numero} déduit de la facture ${autre.numero} : 10 000 FCFA. Reste dû : 20 000 FCFA. L’avoir garde 15 500 FCFA.`
    );
    expect(await Promise.all([vieille1.id, vieille2.id].map(etatFacture))).toEqual(avant.slice(0, 2));

    const depasse = await imputer(avoirId, autre.id, { montant: 20000 });
    expect(depasse.status).toBe(422);
    expect(depasse.body).toMatchObject({ code: 'IMPUTATION_DEPASSE', maximum: 15500, reste_du: 20000, reste_avoir: 15500 });

    const soldee = await imputer(avoirId, cible.id);
    expect(soldee.status).toBe(422);
    expect(soldee.body.code).toBe('FACTURE_SOLDEE');

    const perime = await imputer(avoirId, autre.id, { reste_lu: 25500 });
    expect(perime.status).toBe(409);
    expect(perime.body).toMatchObject({ code: 'AVOIR_MODIFIE', reste: 15500 });

    // Ce qui reste se rend encore, dans la limite de l'argent reçu pour sa vente.
    const fiche = await request(app).get(`/api/avoirs/${avoirId}`).set(auth());
    expect(fiche.body.data).toMatchObject({ reste: 15500, remboursable: 15500, argent_recu_vente: 45000 });
  });

  it('D7 : une déduction n’est pas un encaissement (statistiques, reçu, suppression)', async () => {
    const origine = await vente(20000);
    await payer(origine.id, 20000);
    const res = await avoirLibre(origine.id, 8000);
    expect(res.status).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const cible = await vente(12000);

    const statsAvant = await request(app).get('/api/paiements/stats').set(auth());
    expect(statsAvant.status).toBe(200);
    const imp = await imputer(avoirId, cible.id);
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    const statsApres = await request(app).get('/api/paiements/stats').set(auth());

    expect(statsApres.body.data.aujourdhui).toEqual(statsAvant.body.data.aujourdhui);
    expect(statsApres.body.data.mois_actuel).toEqual(statsAvant.body.data.mois_actuel);
    expect((statsApres.body.data.par_methode as any[]).map((m) => m.methode_paiement)).not.toContain('avoir');

    const { rows: [p] } = await pool.query('SELECT id FROM paiements WHERE avoir_id = $1', [avoirId]);
    const recu = await request(app).get(`/api/paiements/${p.id}/recu`).set(auth());
    expect(recu.status).toBe(422);
    expect(recu.body.code).toBe('RECU_AVOIR');

    const suppr = await request(app).delete(`/api/paiements/${p.id}`).set(auth());
    expect(suppr.status).toBe(409);
    expect(suppr.body.code).toBe('PAIEMENT_AVOIR');
    const modif = await request(app).put(`/api/paiements/${p.id}`).set(auth()).send({ montant: 1000 });
    expect(modif.status).toBe(409);
    expect(modif.body.code).toBe('PAIEMENT_AVOIR');
    expect(await etatFacture(cible.id)).toMatchObject({ paye: 8000, reste: 4000 });
  });

  it('D7 : l’audit de caisse ne liste pas la déduction d’un avoir', async () => {
    const origine = await vente(15000);
    await payer(origine.id, 15000);
    const res = await avoirLibre(origine.id, 5000);
    expect(res.status).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const cible = await vente(9000);
    const imp = await imputer(avoirId, cible.id);
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    const { rows: [p] } = await pool.query('SELECT id FROM paiements WHERE avoir_id = $1', [avoirId]);

    const audit = await request(app)
      .get(`/api/caisse/audit?source_kind=paiement&tiers_id=${tiersId}&limit=1000`)
      .set(auth());
    expect(audit.status, JSON.stringify(audit.body)).toBe(200);
    const ids = (audit.body.data as any[]).map((l) => Number(l.source_id));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).not.toContain(Number(p.id));
    expect((audit.body.data as any[]).map((l) => l.methode_paiement)).not.toContain('avoir');

    const { rows: [attendu] } = await pool.query(
      `SELECT COALESCE(SUM(p.montant), 0) AS total FROM paiements p
        WHERE p.deleted_at IS NULL AND p.avoir_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM acompte_applications aa
                            JOIN acomptes_clients a ON a.id = aa.acompte_id
                           WHERE aa.paiement_id = p.id
                             AND (a.avoir_id IS NOT NULL OR a.methode_paiement = 'compensation'))`
    );
    const ligne = (audit.body.summary as any[]).find((l) => l.source_kind === 'paiement');
    expect(Number(ligne.total_montant)).toBe(Number(attendu.total));
  });

  it('un paiement ne descend pas sous ce que les avoirs de sa facture ont déjà rendu', async () => {
    const f = await vente(40000);
    const pay = await payer(f.id, 40000);
    const paiementId = pay.body.data.direct_paiement_id;
    expect(paiementId).toBeTruthy();
    const res = await avoirLibre(f.id, 40000);
    expect(res.status).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const numero = res.body.data.numero_avoir;
    const remb = await rembourser(avoirId, { montant: 30000, reste_lu: 40000 });
    expect(remb.status, JSON.stringify(remb.body)).toBe(201);

    // Lot 08-D : un paiement par virement est dans la caisse — son montant ne
    // se modifie plus (il se supprime et se ressaisit) ; baisser ou corriger : 409.
    const baisse = await request(app).put(`/api/paiements/${paiementId}`).set(auth()).send({ montant: 20000 });
    expect(baisse.status, JSON.stringify(baisse.body)).toBe(409);

    const suppr = await request(app).delete(`/api/paiements/${paiementId}`).set(auth());
    expect(suppr.status, JSON.stringify(suppr.body)).toBe(409);
    expect(suppr.body.code).toBe('ARGENT_DEJA_RENDU');
    expect(plain(suppr.body.error)).toContain(numero);
    expect(plain(suppr.body.error)).toContain('30 000 FCFA');
    expect(plain(suppr.body.error)).toContain(f.numero);
    expect(await etatFacture(f.id)).toEqual({ paye: 40000, reste: 0, statut: 'payee' });

    const correction = await request(app).put(`/api/paiements/${paiementId}`).set(auth()).send({ montant: 35000 });
    expect(correction.status, JSON.stringify(correction.body)).toBe(409);
    expect(await etatFacture(f.id)).toEqual({ paye: 40000, reste: 0, statut: 'payee' });
  });

  it('annuler l’avoir défait ses déductions ; la facture qu’il a soldée ne s’annule pas avant lui', async () => {
    const f = await vente(30000);
    const res = await avoirLibre(f.id, 10000);
    expect(res.status).toBe(201);
    const avoirId = res.body.data.avoir_id;
    const numero = res.body.data.numero_avoir;
    expect(await etatFacture(f.id)).toEqual({ paye: 10000, reste: 20000, statut: 'partielle' });

    await expect(factureService.annuler(f.id)).rejects.toMatchObject({ code: 'FACTURE_AVOIR_ACTIF' });

    const annule = await statutAvoir(avoirId, 'annule');
    expect(annule.status, JSON.stringify(annule.body)).toBe(200);
    expect(await etatAvoir(avoirId)).toMatchObject({ statut: 'annule', impute: 0, rembourse: 0 });
    expect(await etatFacture(f.id)).toEqual({ paye: 0, reste: 30000, statut: 'en_attente' });
    expect((await pool.query('SELECT 1 FROM paiements WHERE avoir_id = $1', [avoirId])).rows).toHaveLength(0);
    const { rows: [trace] } = await pool.query(
      `SELECT new_values FROM audit_log WHERE table_name = 'factures_avoir' AND record_id = $1 AND action = 'cancel'`,
      [avoirId]
    );
    expect(trace.new_values).toMatchObject({ statut: 'annule', deductions_defaites: [{ facture: f.numero, montant: 10000 }] });
    expect(numero).toEqual(expect.any(String));

    await factureService.annuler(f.id);
    expect((await etatFacture(f.id)).statut).toBe('annulee');
  });

  it('deux remboursements simultanés : un seul passe ; remboursement et déduction simultanés : jamais plus que l’avoir', async () => {
    const f = await vente(40000);
    await payer(f.id, 40000);
    const res = await avoirLibre(f.id, 30000);
    expect(res.status).toBe(201);
    const avoirId = res.body.data.avoir_id;

    const doubles = await Promise.all([rembourser(avoirId, { reste_lu: 30000 }), rembourser(avoirId, { reste_lu: 30000 })]);
    expect(doubles.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await etatAvoir(avoirId)).toMatchObject({ statut: 'utilise', impute: 0, rembourse: 30000 });

    const g = await vente(25000);
    await payer(g.id, 25000);
    const second = await avoirLibre(g.id, 20000);
    expect(second.status).toBe(201);
    const secondId = second.body.data.avoir_id;
    const cible = await vente(50000);

    const melee = await Promise.all([rembourser(secondId, { reste_lu: 20000 }), imputer(secondId, cible.id, { reste_lu: 20000 })]);
    for (const r of melee) expect([200, 201, 409, 422], JSON.stringify(r.body)).toContain(r.status);
    expect(melee.filter((r) => r.status < 300)).toHaveLength(1);
    const etat = await etatAvoir(secondId);
    expect(etat.impute + etat.rembourse).toBe(20000);
    expect(etat.statut).toBe('utilise');
    expect((await etatFacture(cible.id)).paye).toBe(etat.impute);
  });

  it('le solde du client suit ses mouvements, déductions et remboursements compris', async () => {
    const { rows: [s] } = await pool.query('SELECT solde::float AS solde FROM soldes_clients WHERE tiers_id = $1', [tiersId]);
    const { rows: [m] } = await pool.query(
      'SELECT (COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0))::float AS solde FROM mouvements_client($1)',
      [tiersId]
    );
    expect(m.solde).toBe(s.solde);
    const compte = await request(app).get(`/api/tiers/${tiersId}/compte`).set(auth());
    expect(compte.status).toBe(200);
    const mentions = (compte.body.data.mouvements as any[]).filter((l) => /^Avoir .* déduit de /.test(l.libelle ?? ''));
    expect(mentions.length).toBeGreaterThan(0);
    for (const l of mentions) {
      expect(l).toMatchObject({ debit: 0, credit: 0, montant_mention: expect.any(Number) });
    }
  });

  it('le vérificateur liste une vente remboursée au-delà de l’argent reçu (avant le lot), et aucun avoir de ce fichier', async () => {
    // FAC-…204 avant le lot : vente à crédit, avoir remboursé en espèces
    // (repris par la 137 : montant_rembourse = total), ligne de relevé comprise.
    const f = await vente(135000);
    const numero = `AVT-05B-${suffix}-D1`;
    const { rows: [a] } = await pool.query(
      `INSERT INTO factures_avoir (numero_avoir, tiers_id, facture_origine_id, date_avoir, statut, sous_total, tva, total,
                                   avoir_type, location_id, montant_rembourse)
       VALUES ($1, $2, $3, CURRENT_DATE, 'utilise', 135000, 0, 135000, 'retour', $4, 135000) RETURNING id`,
      [numero, tiersId, f.id, locationId]
    );
    await pool.query(
      `INSERT INTO compte_client_lignes (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes)
       VALUES ($1, 'ajustement', $2, $3, 135000, 0, 'Remboursement d’avant le lot')`,
      [tiersId, a.id, `REMB-${numero}`]
    );

    const verif = spawnSync(process.execPath, [VERIFIER], { env: process.env, encoding: 'utf8' });
    const lignes = plain(verif.stdout).split('\n');
    const rendu = lignes.find((l) => l.includes('ont rendu plus que')) ?? '';
    expect(rendu).toContain(`${f.numero} (135 000 F rendus, 0 F reçus)`);
    const faux = lignes.find((l) => l.includes('ne suivent pas les déductions')) ?? '';
    const { rows: nos } = await pool.query('SELECT numero_avoir FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
    for (const { numero_avoir } of nos) expect(faux).not.toContain(numero_avoir);
    const desaccord = lignes.find((l) => l.includes('ne suit pas les mouvements')) ?? '';
    expect(desaccord).not.toContain(`Client 05-B ${suffix}`);
  });
});
