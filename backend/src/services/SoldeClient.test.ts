import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { creditService } from './CreditService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

const VERIFIER = path.join(__dirname, '../../scripts/verifier-base.mjs');
const MIGRATION = path.join(__dirname, '../db/136_solde_client_unique.sql');

/** Le calcul d'avant le lot (migration 135), pour rejouer la 136 comme sur une base à mettre à jour. */
const ANCIEN_CALCUL = `CREATE OR REPLACE FUNCTION public.calculer_solde_client(p_tiers_id integer) RETURNS numeric
    LANGUAGE plpgsql
    AS $$
DECLARE v_solde NUMERIC(15,2);
BEGIN
  SELECT
    COALESCE(SUM(f.total),0)
    - COALESCE((SELECT SUM(p.montant) FROM paiements p JOIN factures f2 ON f2.id = p.facture_id WHERE f2.tiers_id = p_tiers_id AND f2.deleted_at IS NULL),0)
    - COALESCE((SELECT SUM(fa.total) FROM factures_avoir fa WHERE fa.tiers_id = p_tiers_id AND fa.statut IN ('valide','utilise') AND fa.deleted_at IS NULL),0)
    - COALESCE((SELECT SUM(ac.montant) FROM acomptes_clients ac WHERE ac.tiers_id = p_tiers_id AND ac.statut IN ('disponible','utilise')),0)
  INTO v_solde
  FROM factures f
  WHERE f.tiers_id = p_tiers_id AND f.statut != 'annulee' AND f.deleted_at IS NULL;
  RETURN COALESCE(v_solde, 0);
END;
$$;`;

/**
 * Lot 04-A — un seul solde client, juste partout (fiche 04 : D1, relevé, B5).
 *
 * Avant le lot, la fiche et la liste retiraient un acompte ET les paiements
 * qui en sortent : T7 (660 000 facturés, 500 000 versés dont un acompte de
 * 200 000) affichait « −40 000, vous lui devez » quand il doit 160 000. Le
 * relevé PDF, Crédit clients et le plafond oubliaient acomptes et avoirs non
 * imputés ; un acompte partiellement utilisé disparaissait de partout.
 *
 * Solde = Σ reste dû des factures vivantes − Σ reste des acomptes − Σ avoirs
 * validés non utilisés. Chaque scénario le lit dans toutes les vues.
 */
describe('Un seul solde client, juste partout (lot 04-A)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let locationId: number;
  let magasinId: number;
  let produitId: number;
  const tiersIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const jour = (decalage: number) => {
    const d = new Date();
    d.setDate(d.getDate() + decalage);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  function ok(res: request.Response, quoi: string) {
    expect(res.status, `${quoi} : ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body.data ?? res.body;
  }

  /** Un client « sans limite » (le crédit n'est pas le sujet, sauf dans les tests du plafond). */
  async function contact(nom: string, options: { fournisseur?: boolean; creditMax?: number | null } = {}) {
    const id = await TestDB.createTestClient({ nom: `04A ${nom} ${suffix}` });
    // Sans prénom : le nom est celui que disent les messages (« 04A B5 … »).
    await pool.query('UPDATE tiers SET credit_max = $2, est_fournisseur = $3, prenom = NULL WHERE id = $1', [
      id,
      options.creditMax === undefined ? null : options.creditMax,
      Boolean(options.fournisseur),
    ]);
    tiersIds.push(id);
    return id;
  }
  const facture = async (tiersId: number, montant: number) =>
    ok(
      await request(app)
        .post('/api/factures')
        .set(auth())
        .send({ tiers_id: tiersId, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: montant }] }),
      `facture ${montant}`
    ).id as number;
  const payer = async (factureId: number, montant: number) =>
    ok(
      await request(app)
        .post('/api/paiements')
        .set(auth())
        .send({ facture_id: factureId, montant, methode_paiement: 'virement', reference: `VIR-04A-${factureId}-${montant}` }),
      `paiement ${montant}`
    );
  async function acompte(tiersId: number, montant: number): Promise<number> {
    const a = ok(
      await request(app)
        .post(`/api/tiers/${tiersId}/acomptes-client`)
        .set(auth())
        .send({ montant, methode_paiement: 'virement', magasin_id: magasinId, reference_number: `ACO-04A-${tiersId}-${montant}` }),
      `acompte ${montant}`
    );
    return Number(a.id ?? a.acompte?.id);
  }
  const resteAcompte = async (id: number) =>
    Number((await pool.query('SELECT montant_restant FROM acomptes_clients WHERE id = $1', [id])).rows[0].montant_restant);
  const resteFacture = async (id: number) =>
    Number((await pool.query('SELECT remaining_due FROM factures WHERE id = $1', [id])).rows[0].remaining_due);
  /** Applique ce qui reste de l'acompte (le moteur a pu le faire seul à la création). */
  async function appliquer(acompteId: number, factureId: number, montant?: number) {
    const m = Math.min(montant ?? Infinity, await resteAcompte(acompteId), await resteFacture(factureId));
    if (m > 0) {
      ok(await request(app).post(`/api/acomptes/${acompteId}/apply`).set(auth()).send({ facture_id: factureId, montant: m }), `application ${m}`);
    }
  }
  async function avoir(tiersId: number, factureId: number, montant: number): Promise<number> {
    const a = ok(
      await request(app)
        .post('/api/avoirs/manual')
        .set(auth())
        .send({
          tiers_id: tiersId,
          facture_origine_id: factureId,
          avoir_type: 'remise_commerciale',
          lignes: [{ description: 'Geste commercial 04-A', quantite: 1, prix_unitaire: montant }],
        }),
      `avoir ${montant}`
    );
    // Créé validé ; depuis le lot 05-B, déduit d'office de ce que sa facture doit encore.
    return Number(a.avoir_id);
  }
  /**
   * Lot 04-J : la compensation porte sur des factures choisies des deux côtés —
   * par défaut, toutes les factures dues du contact (lues avant l'envoi).
   */
  async function compenser(tiersId: number, montant: number, ids?: { client: number[]; fournisseur: number[] }) {
    const choix =
      ids ??
      (await (async () => {
        const f = (await request(app).get(`/api/tiers/${tiersId}/compensation/factures`).set(auth())).body.data;
        return {
          client: f.client.map((x: { id: number }) => x.id),
          fournisseur: f.fournisseur.map((x: { id: number }) => x.id),
        };
      })());
    const res = await request(app)
      .post(`/api/tiers/${tiersId}/compensation`)
      .set(auth())
      .send({ date_compensation: jour(0), montant, factures_client_ids: choix.client, factures_fournisseur_ids: choix.fournisseur });
    return Object.assign(res, { choix });
  }

  /** Le solde du client dans chaque vue. */
  async function vues(tiersId: number) {
    const code = (await pool.query('SELECT code FROM tiers WHERE id = $1', [tiersId])).rows[0].code as string;
    const liste = await request(app).get('/api/tiers').query({ search: code }).set(auth());
    const compte = await request(app).get(`/api/tiers/${tiersId}/compte`).set(auth());
    const releve = await request(app).get(`/api/tiers/${tiersId}/releve-detaille`).set(auth());
    const relances = await request(app).get('/api/reports/receivables').query({ search: code }).set(auth());
    expect([liste.status, compte.status, releve.status, relances.status]).toEqual([200, 200, 200, 200]);
    const mvClient = (compte.body.data.mouvements as Array<{ role: string; debit: number; credit: number }>).filter(
      (m) => m.role === 'Client'
    );
    const lignesPdf = releve.body.data.lignes as Array<{ solde: number }>;
    const relance = (relances.body.data as Array<{ client_id: number; total_du: string }>).find((r) => r.client_id === tiersId);
    return {
      sql: Number((await pool.query('SELECT calculer_solde_client($1) AS s', [tiersId])).rows[0].s),
      liste: Number((liste.body.data as Array<{ id: number; solde_client_live: string }>).find((t) => t.id === tiersId)?.solde_client_live),
      fiche: Number(compte.body.data.totaux.client.solde_client),
      releve_ecran: mvClient.reduce((s, m) => s + Number(m.debit) - Number(m.credit), 0),
      releve_ecran_cloture: Number(compte.body.data.releve?.client?.solde_cloture),
      releve_pdf: Number(releve.body.data.solde_final),
      releve_pdf_derniere_ligne: lignesPdf.length ? Number(lignesPdf[lignesPdf.length - 1].solde) : 0,
      plafond: (await creditService.encours(pool, tiersId)).total,
      relances: relance ? Number(relance.total_du) : null,
    };
  }
  /** Toutes les vues donnent `solde` ; Crédit clients ne liste que qui doit. */
  const partout = (solde: number) => ({
    sql: solde,
    liste: solde,
    fiche: solde,
    releve_ecran: solde,
    releve_ecran_cloture: solde,
    releve_pdf: solde,
    releve_pdf_derniere_ligne: solde,
    plafond: solde,
    relances: solde > 0 ? solde : null,
  });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T04A-${suffix}`.slice(0, 20), `Test 04-A ${suffix}`]
    );
    locationId = loc.id;
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-04A-${suffix}`, prix_vente: 5000, stock: 0 });
    await costedStockIn(pool, { produitId, locationId, quantite: 80, unitCost: 1000 });
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      // Rien ne reste dû ni crédité : d'autres fichiers comptent la dette de toute la base.
      await pool.query('UPDATE factures SET deleted_at = CURRENT_TIMESTAMP WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query('UPDATE acomptes_clients SET deleted_at = CURRENT_TIMESTAMP WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query('UPDATE factures_avoir SET deleted_at = CURRENT_TIMESTAMP WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [tiersIds]);
    } finally {
      await pool.end();
    }
  });

  it('T7 : un acompte qui a servi ne compte pas deux fois (D1)', async () => {
    const t7 = await contact('T7');
    const a = await facture(t7, 300000);
    const b = await facture(t7, 360000);
    const ac = await acompte(t7, 200000);
    await appliquer(ac, a);
    await payer(a, await resteFacture(a));
    await payer(b, 300000 - 100000);
    // 660 000 facturés, 500 000 versés (dont l'acompte) : il doit 160 000.
    expect(await vues(t7)).toEqual(partout(160000));
    const compte = (await request(app).get(`/api/tiers/${t7}/compte`).set(auth())).body.data;
    expect(compte.totaux.client).toMatchObject({ factures_dues: 160000, acomptes_disponibles: 0, avoirs_disponibles: 0, solde_client: 160000 });
    // L'acompte est un crédit à son arrivée ; son application n'est qu'une mention.
    const mentions = compte.mouvements.filter((m: { type: string }) => m.type === 'application_client');
    expect(mentions.map((m: { debit: number; credit: number; montant_mention: number }) => [m.debit, m.credit, m.montant_mention])).toEqual([
      [0, 0, 200000],
    ]);
  });

  it('Dette F : facture annulée, acompte appliqué, avoir à imputer (fiche 06, D3)', async () => {
    const df = await contact('Dette F');
    const a = await facture(df, 100000);
    const b = await facture(df, 85000);
    const c = await facture(df, 30000);
    ok(await request(app).put(`/api/factures/${c}/statut`).set(auth()).send({ statut: 'annulee' }), 'annulation');
    const ac = await acompte(df, 20000);
    await appliquer(ac, a);
    await payer(b, 65000);
    await avoir(df, b, 15500);
    // 185 000 facturés, 85 000 versés, 15 500 d'avoir (déduits de b depuis le lot 05-B) : 84 500.
    expect(await vues(df)).toEqual(partout(84500));
  });

  it('acompte disponible, rien de facturé : on lui doit 50 000', async () => {
    const dispo = await contact('Acompte dispo');
    await acompte(dispo, 50000);
    expect(await vues(dispo)).toEqual(partout(-50000));
  });

  it('acompte utilisé en partie puis remboursé en partie : on lui doit le reste', async () => {
    const partiel = await contact('Acompte partiel');
    const f = await facture(partiel, 40000);
    const ac = await acompte(partiel, 100000);
    await appliquer(ac, f, 40000);
    // Un remboursement d'acompte sort par la caisse de sa boutique, déjà
    // ouverte (lot 08-D : l'acompte par virement y est entré).
    await assurerCaissesOuvertes();
    ok(
      await request(app).post(`/api/acomptes/${ac}/refund`).set(auth()).send({ montant: 30000, methode_paiement: 'virement', notes: 'Lot 04-A' }),
      'remboursement'
    );
    // 100 000 reçus, 40 000 facturés, 30 000 rendus : on lui doit 30 000.
    expect(await vues(partiel)).toEqual(partout(-30000));
    const mv = (await request(app).get(`/api/tiers/${partiel}/compte`).set(auth())).body.data.mouvements;
    expect(mv.filter((m: { type: string }) => m.type === 'remboursement_acompte').map((m: { debit: number }) => m.debit)).toEqual([30000]);
  });

  it('avoir imputé avec un surplus, puis avoir remboursé', async () => {
    const avoirs = await contact('Avoirs');
    const f1 = await facture(avoirs, 45000);
    await payer(f1, 25500);
    // Lot 05-B : 19 500 déduits d'office de f1, 25 500 restent sur l'avoir.
    const av1 = await avoir(avoirs, f1, 45000);
    expect(await vues(avoirs)).toEqual(partout(-25500));
    const f2 = await facture(avoirs, 60000);
    ok(
      await request(app).post(`/api/avoirs/${av1}/apply-to-facture`).set(auth()).send({ facture_id: f2, montant: 10000 }),
      'imputation'
    );
    ok(
      await request(app)
        .post(`/api/avoirs/${av1}/rembourser`)
        .set(auth())
        .send({ methode_paiement: 'virement', reference: 'VIR-AV-04A', reste_lu: 15500 }),
      'remboursement avoir'
    );
    // 105 000 facturés, 25 500 versés, avoir de 45 000 : 19 500 déduits de f1, 10 000 de f2, 15 500 rendus en argent.
    expect(await vues(avoirs)).toEqual(partout(50000));
  });

  it('compensation : le solde client est juste, la compensation va jusqu’au bout', async () => {
    const mixte = await contact('Mixte', { fournisseur: true });
    await facture(mixte, 100000);
    ok(
      await request(app)
        .post('/api/factures-fournisseur')
        .set(auth())
        .send({
          tiers_id: mixte,
          numero_facture_fournisseur: `FF-04A-${suffix}`,
          date_facture: jour(0),
          lignes: [{ description: 'Prestation 04-A', quantite: 1, prix_unitaire: 80000 }],
        }),
      'facture fournisseur'
    );
    const premiere = await compenser(mixte, 50000);
    ok(premiere, 'compensation 50 000');
    expect(await vues(mixte)).toEqual(partout(50000));
    // Il doit encore 50 000, on lui doit 30 000 : les 30 000 se compensent (500 avant le lot).
    const reste = await compenser(mixte, 30000);
    expect(reste.status, JSON.stringify(reste.body)).toBe(201);
    expect(await vues(mixte)).toEqual(partout(20000));
    // Lot 04-J : sur une facture fournisseur déjà réglée, refus en français, pas une erreur serveur.
    const trop = await compenser(mixte, 1000, premiere.choix);
    expect(trop.status, JSON.stringify(trop.body)).toBe(422);
    expect(trop.body.error).toMatch(/fournisseur/);
  });

  it('compensation : trois envois simultanés ne compensent pas plus que dû', async () => {
    const triple = await contact('Triple', { fournisseur: true });
    await facture(triple, 30000);
    ok(
      await request(app)
        .post('/api/factures-fournisseur')
        .set(auth())
        .send({
          tiers_id: triple,
          numero_facture_fournisseur: `FF-04A-T-${suffix}`,
          date_facture: jour(0),
          lignes: [{ description: 'Prestation 04-A', quantite: 1, prix_unitaire: 100000 }],
        }),
      'facture fournisseur'
    );
    // Il doit 30 000 (on lui doit 100 000) : une seule compensation de 20 000
    // tient, les deux autres lisent son solde après la première (le verrou du
    // contact les met en file, la lecture vient après le verrou).
    const reponses = await Promise.all([1, 2, 3].map(() => compenser(triple, 20000)));
    const statuts = reponses.map((r) => r.status).sort();
    expect(statuts, JSON.stringify(reponses.map((r) => r.body))).toEqual([201, 422, 422]);
    const { rows: [total] } = await pool.query(
      'SELECT COALESCE(SUM(montant), 0)::float AS compense, COUNT(*)::int AS n FROM compensations WHERE tiers_id = $1',
      [triple]
    );
    expect(total).toEqual({ compense: 20000, n: 1 });
    expect(await vues(triple)).toEqual(partout(10000));
  });

  it('plafond : l’acompte disponible compte (B5)', async () => {
    const b5 = await contact('B5', { creditMax: 100000 });
    await acompte(b5, 10000);
    // Plafond 100 000, 10 000 d'avance : 105 000 font 95 000 de crédit.
    const passe = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: b5, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 105000 }] });
    expect(passe.status, JSON.stringify(passe.body)).toBe(201);
    // Une autre avance de 10 000, puis 120 000 : 95 000 − 10 000 + 120 000 = 205 000.
    await acompte(b5, 10000);
    const refus = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: b5, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 120000 }] });
    expect(refus.status, JSON.stringify(refus.body)).toBe(422);
    expect(refus.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    // Lot 04-B : l'acompte n'est plus déduit d'office de la facture — il reste disponible ; l'encours net est le même.
    expect(refus.body).toMatchObject({ plafond: 100000, encours: 85000, factures_dues: 105000, acomptes_disponibles: 20000, avoirs_disponibles: 0, apres: 205000 });
    // Montants en espaces insécables (formatMontantFcfa) ; le nom garde ses espaces.
    expect(refus.body.error).toBe(
      `Plafond de crédit dépassé pour 04A B5 ${suffix} : ` +
        'encours 85 000 FCFA, après 20 000 FCFA d’acomptes et d’avoirs déduits ; avec cette facture, 205 000 FCFA pour un plafond de 100 000 FCFA.'.replace(
          /(?<=\d) (?=\d|FCFA)/g,
          '\u00a0'
        )
    );
  });

  it('pas de crédit : une vente couverte par l’acompte du client passe', async () => {
    const sansCredit = await contact('Sans crédit', { creditMax: 0 });
    await acompte(sansCredit, 50000);
    const couverte = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: sansCredit, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 30000 }] });
    expect(couverte.status, JSON.stringify(couverte.body)).toBe(201);
    const nonCouverte = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({ tiers_id: sansCredit, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 80000 }] });
    expect(nonCouverte.status, JSON.stringify(nonCouverte.body)).toBe(422);
    expect(nonCouverte.body.code).toBe('CREDIT_NON_ACCORDE');
    // Lot 04-B : la première facture n'a pas consommé l'acompte (il se propose) : le message compte ce qu'il doit déjà.
    expect(nonCouverte.body.error).toMatch(/ne couvrent pas/);
  });

  it('relevé : solde d’ouverture, période, application en mention', async () => {
    const periode = await contact('Période');
    const f = await facture(periode, 100000);
    await payer(f, 30000);
    await pool.query(`UPDATE factures SET date_facture = CURRENT_DATE - 40 WHERE id = $1`, [f]);
    await pool.query(`UPDATE paiements SET date_paiement = CURRENT_DATE - 35 WHERE facture_id = $1`, [f]);
    const ac = await acompte(periode, 20000);
    await appliquer(ac, f, 20000);
    expect(await vues(periode)).toEqual(partout(50000));

    // Depuis il y a 30 jours : 70 000 au départ, l'acompte, la mention, 50 000 à l'arrivée.
    const depuis = (await request(app).get(`/api/tiers/${periode}/compte`).query({ from: jour(-30) }).set(auth())).body.data;
    expect(depuis.releve.client).toEqual({ solde_ouverture: 70000, solde_cloture: 50000 });
    expect(depuis.mouvements.map((m: { type: string; debit: number; credit: number }) => [m.type, m.debit, m.credit])).toEqual([
      ['acompte_client', 0, 20000],
      ['application_client', 0, 0],
    ]);
    // Jusqu'à il y a 32 jours : la facture et le paiement, 70 000 à cette date.
    const jusqua = (await request(app).get(`/api/tiers/${periode}/compte`).query({ to: jour(-32) }).set(auth())).body.data;
    expect(jusqua.releve.client).toEqual({ solde_ouverture: null, solde_cloture: 70000 });
    // Le PDF : même départ, même arrivée.
    const pdf = (await request(app).get(`/api/tiers/${periode}/releve-detaille`).query({ from: jour(-30) }).set(auth())).body.data;
    expect(pdf.solde_ouverture).toBe(70000);
    expect(pdf.lignes[0]).toMatchObject({ designation: expect.stringMatching(/^Solde au /), solde: 70000 });
    expect(pdf.solde_final).toBe(50000);
    expect(Number(pdf.lignes[pdf.lignes.length - 1].solde)).toBe(50000);
  });

  it('Crédit clients : total net, tranches brutes, à déduire', async () => {
    const df = await contact('Relance nette');
    const a = await facture(df, 100000);
    // Un avoir qui reste au compte : sa facture est payée (lot 05-B : sinon il s'en déduit).
    const o = await facture(df, 15500);
    await payer(o, 15500);
    await avoir(df, o, 15500);
    const couvert = await contact('Relance couverte');
    await facture(couvert, 40000);
    await acompte(couvert, 50000);
    // L'acompte a pu être déduit d'office par le moteur : on lui doit 10 000 quoi qu'il arrive.
    expect((await vues(couvert)).sql).toBe(-10000);

    const lire = async (query: Record<string, string | number>) =>
      (await request(app).get('/api/reports/receivables').query(query).set(auth())).body.data as Array<Record<string, string | number>>;
    const [ligne] = await lire({ search: `Relance nette ${suffix}` });
    expect({
      factures_dues: Number(ligne.factures_dues),
      a_deduire: Number(ligne.a_deduire),
      total_du: Number(ligne.total_du),
      moins_30_jours: Number(ligne.moins_30_jours),
    }).toEqual({ factures_dues: 100000, a_deduire: 15500, total_du: 84500, moins_30_jours: 100000 });
    // Le montant minimum porte sur le net ; un client couvert par son crédit ne se relance pas.
    expect(await lire({ search: `Relance nette ${suffix}`, min_amount: 90000 })).toEqual([]);
    expect(await lire({ search: `Relance couverte ${suffix}` })).toEqual([]);
    // Une boutique choisie : ses factures dues, sans déduction (le crédit vaut pour toutes).
    const [boutique] = await lire({ search: `Relance nette ${suffix}`, location_id: locationId });
    expect([Number(boutique.total_du), Number(boutique.a_deduire)]).toEqual([100000, 0]);
    // L'export porte les mêmes colonnes.
    const exporte = (await request(app).get('/api/reports/receivables/export').query({ search: `Relance nette ${suffix}` }).set(auth())).body
      .data[0];
    expect([Number(exporte.factures_dues), Number(exporte.a_deduire), Number(exporte.total_du)]).toEqual([100000, 15500, 84500]);
  });

  it('accueil, Crédit clients, rapports et vérificateur : la même dette, nette', async () => {
    const relances = await request(app).get('/api/reports/receivables').set(auth());
    const accueil = await request(app).get('/api/reports/dashboard').set(auth());
    const verif = spawnSync(process.execPath, [VERIFIER, '--json'], { env: process.env, encoding: 'utf8' });
    expect(verif.status, verif.stderr).toBe(0);
    // Formule de la fiche, écrite ici sans la fonction : Σ des soldes positifs.
    const { rows: [attendu] } = await pool.query(`
      WITH s AS (
        SELECT t.id,
          COALESCE((SELECT SUM(remaining_due) FROM factures WHERE tiers_id = t.id AND statut <> 'annulee' AND deleted_at IS NULL), 0)
          - COALESCE((SELECT SUM(montant_restant) FROM acomptes_clients WHERE tiers_id = t.id AND deleted_at IS NULL AND statut <> 'rembourse'), 0)
          - COALESCE((SELECT SUM(total - montant_impute - montant_rembourse) FROM factures_avoir
                       WHERE tiers_id = t.id AND statut IN ('valide', 'utilise') AND deleted_at IS NULL), 0) AS solde
        FROM tiers t)
      SELECT COALESCE(SUM(solde) FILTER (WHERE solde > 0), 0)::numeric AS dettes,
             COUNT(*) FILTER (WHERE solde > 0)::int AS clients,
             COALESCE(-SUM(solde) FILTER (WHERE solde < 0), 0)::numeric AS credits
        FROM s`);
    const dette = Number(attendu.dettes);
    expect(dette).toBeGreaterThan(0);
    expect(Number(relances.body.summary.montant_total)).toBe(dette);
    expect(Number(relances.body.pagination.total)).toBe(attendu.clients);
    expect(Number(accueil.body.data.creances.total)).toBe(dette);
    expect(Number(accueil.body.data.creances.clients)).toBe(attendu.clients);
    const chiffres = JSON.parse(verif.stdout);
    expect(Number(chiffres.dettes_clients)).toBe(dette);
    expect(Number(chiffres.credits_clients)).toBe(Number(attendu.credits));
  });

  it('vérificateur : un solde qui ne suit pas ses mouvements est signalé, « Recalculer » le répare', async () => {
    // État d'avant juillet 2026 : un acompte compté sur la facture sans paiement ni application.
    const ancien = await contact('Ancien acompte');
    const code = (await pool.query('SELECT code FROM tiers WHERE id = $1', [ancien])).rows[0].code as string;
    await pool.query(
      `INSERT INTO factures (numero_facture, tiers_id, location_id, date_facture, sous_total, total, montant_paye, remaining_due, statut)
       VALUES ($1, $2, $3, CURRENT_DATE - 5, 50000, 50000, 20000, 30000, 'partielle')`,
      [`FAC-04A-${suffix}`, ancien, locationId]
    );
    await pool.query(
      `INSERT INTO acomptes_clients (tiers_id, montant, montant_restant, methode_paiement, date_acompte)
       VALUES ($1, 20000, 20000, 'virement', CURRENT_DATE - 6)`,
      [ancien]
    );
    // Les restes disent 10 000 (30 000 − 20 000) ; les mouvements 30 000 : l'acompte compte deux fois.
    expect(Number((await pool.query('SELECT calculer_solde_client($1) AS s', [ancien])).rows[0].s)).toBe(10000);
    const avant = spawnSync(process.execPath, [VERIFIER], { env: process.env, encoding: 'utf8' });
    expect(avant.stdout).toMatch(new RegExp(`client\\(s\\) dont le solde ne suit pas les mouvements[^\\n]*${code}[^\\n]*10 000 F[^\\n]*30 000 F`));

    // « Recalculer » (simulation, puis appliquer en acceptant l'écart) range l'acompte sur la facture.
    const simulation = await request(app).post('/api/tiers/recompute-allocations').set(auth()).send({ tiers_id: ancien });
    expect(simulation.status, JSON.stringify(simulation.body)).toBe(200);
    expect(Number((await pool.query('SELECT calculer_solde_client($1) AS s', [ancien])).rows[0].s)).toBe(10000);
    const applique = await request(app)
      .post('/api/tiers/recompute-allocations')
      .set(auth())
      .send({ tiers_id: ancien, appliquer: true, accepter_ecarts: true });
    expect(applique.status, JSON.stringify(applique.body)).toBe(200);
    expect(await vues(ancien)).toEqual(partout(30000));
    const apres = spawnSync(process.execPath, [VERIFIER], { env: process.env, encoding: 'utf8' });
    expect(apres.stdout).not.toMatch(new RegExp(`ne suit pas les mouvements[^\\n]*${code}`));
  });

  it('migration 136 : rejouable, elle dit ce qui change', async () => {
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    const client = await pool.connect();
    const notices: string[] = [];
    const ecoute = (n: { message?: string }) => notices.push(n.message ?? '');
    client.on('notice', ecoute);
    try {
      await client.query('BEGIN');
      // La base de test a déjà la 136 : on remet le calcul d'avant le lot, et un
      // client sur qui les deux calculs divergent (un avoir déjà utilisé, que
      // l'ancien calcul retirait encore).
      await client.query(ANCIEN_CALCUL);
      const { rows: [t] } = await client.query(
        `INSERT INTO tiers (raison_sociale, est_client, credit_max) VALUES ($1, true, 0) RETURNING id`,
        [`04A Migration ${suffix}`]
      );
      await client.query(
        `INSERT INTO factures_avoir (numero_avoir, tiers_id, sous_total, total, statut) VALUES ($1, $2, 500000000, 500000000, 'utilise')`,
        [`AV-04A-${suffix}`, t.id]
      );
      await client.query(sql);
      await client.query(sql);
      await client.query('ROLLBACK');
    } finally {
      client.off('notice', ecoute);
      client.release();
    }
    expect(notices.some((n) => n.startsWith('136 : dette clients'))).toBe(true);
    // La première fois, elle dit qui change de solde ; rejouée, plus personne.
    const changent = notices.filter((n) => n.startsWith('136 : ') && n.includes('changent de solde'));
    expect(changent).toHaveLength(1);
    expect(changent[0]).toMatch(new RegExp(`04A Migration ${suffix}[^,]*: -500 000 000 F → 0 F`));
  });
});
