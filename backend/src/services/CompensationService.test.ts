import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes, magasinPrincipal } from '../test/helpers';

/**
 * Lot 04-J (question 14 : gardée, réduite) : la compensation éteint des
 * factures choisies des deux côtés, d'un seul enregistrement — ses acomptes
 * techniques sont appliqués tout de suite, ne se remboursent pas, et elle
 * s'annule d'un geste. Aucun autre acompte du client ne bouge.
 */
describe('Compensation réduite et verrouillée (lot 04-J)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let produitId: number;
  let principalId: number;
  let mixte: number;
  let autre: number;
  const f: Record<string, number> = {};
  const ff: Record<string, number> = {};

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const aujourdHui = () => new Date().toISOString().slice(0, 10);
  const ok = (res: request.Response, quoi: string) => {
    expect(res.status, `${quoi} : ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body.data ?? res.body;
  };
  const facture = async (tiersId: number, montant: number) =>
    Number(
      ok(
        await request(app)
          .post('/api/factures')
          .set(auth())
          .send({ tiers_id: tiersId, location_id: principalId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: montant }] }),
        `facture ${montant}`
      ).id
    );
  const factureFournisseur = async (tiersId: number, montant: number, n: string) =>
    Number(
      ok(
        await request(app)
          .post('/api/factures-fournisseur')
          .set(auth())
          .send({
            tiers_id: tiersId,
            numero_facture_fournisseur: `FF-04J-${n}-${suffix}`,
            date_facture: aujourdHui(),
            lignes: [{ description: `Prestation 04-J ${n}`, quantite: 1, prix_unitaire: montant }],
          }),
        `facture fournisseur ${montant}`
      ).id
    );
  const resteClient = async (id: number) =>
    Number((await pool.query('SELECT GREATEST(total - montant_paye, 0) AS r FROM factures WHERE id = $1', [id])).rows[0].r);
  const resteFournisseur = async (id: number) =>
    Number(
      (
        await pool.query(
          `SELECT total - COALESCE((SELECT SUM(montant) FROM paiements_fournisseur WHERE facture_id = $1 AND deleted_at IS NULL), 0) AS r
             FROM factures_fournisseur WHERE id = $1`,
          [id]
        )
      ).rows[0].r
    );
  /** Solde client (vue 136), relevé (Σ débit − crédit) et solde fournisseur du contact. */
  const comptes = async () => {
    const { rows: [r] } = await pool.query(
      `SELECT calculer_solde_client($1)::float AS client,
              (SELECT COALESCE(SUM(debit - credit), 0) FROM mouvements_client($1))::float AS releve,
              calculer_solde_fournisseur($1)::float AS fournisseur`,
      [mixte]
    );
    return r as { client: number; releve: number; fournisseur: number };
  };
  const compenser = (montant: number, client: number[], fournisseur: number[], tiers = mixte) =>
    request(app)
      .post(`/api/tiers/${tiers}/compensation`)
      .set(auth())
      .send({ date_compensation: aujourdHui(), montant, factures_client_ids: client, factures_fournisseur_ids: fournisseur });

  beforeAll(async () => {
    token = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    await assurerCaissesOuvertes();
    principalId = (await pool.query('SELECT location_id FROM magasins WHERE id = $1', [await magasinPrincipal()])).rows[0].location_id;
    produitId = await TestDB.createTestProduct({ reference: `04J-${suffix}`, nom: `Article 04-J ${suffix}`, prix_vente: 1000, stock: 0 });
    await pool.query(
      `INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 100, 100)
       ON CONFLICT (produit_id, location_id) DO UPDATE SET quantite = 100`,
      [produitId, principalId]
    );
    mixte = await TestDB.createTestClient({ nom: `Mixte 04-J ${suffix}` });
    autre = await TestDB.createTestClient({ nom: `Autre 04-J ${suffix}` });
    await pool.query('UPDATE tiers SET est_fournisseur = true, credit_max = NULL WHERE id = ANY($1::int[])', [[mixte, autre]]);
    f.ancienne = await facture(mixte, 30000);
    f.recente = await facture(mixte, 20000);
    f.autreContact = await facture(autre, 5000);
    ff.petite = await factureFournisseur(mixte, 25000, 'A');
    ff.grande = await factureFournisseur(mixte, 40000, 'B');
  });

  afterAll(async () => {
    try {
      // Les factures client du test ne restent pas dues : un autre fichier compte les débiteurs.
      await TestDB.deleteInvoicesByIds(Object.values(f));
    } catch {
      // base jetable : le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('liste les factures dues des deux côtés', async () => {
    const res = await request(app).get(`/api/tiers/${mixte}/compensation/factures`).set(auth());
    const data = ok(res, 'factures compensables');
    expect(data.client.map((x: { id: number }) => x.id)).toEqual([f.ancienne, f.recente]);
    expect(data.fournisseur.map((x: { id: number }) => x.id)).toEqual([ff.petite, ff.grande]);
  });

  it('refuse sans facture choisie, au-delà des factures choisies, ou une facture d’un autre contact', async () => {
    const sansChoix = await request(app)
      .post(`/api/tiers/${mixte}/compensation`)
      .set(auth())
      .send({ date_compensation: aujourdHui(), montant: 1000 });
    expect(sansChoix.status).toBe(400);
    const depasse = await compenser(35000, [f.ancienne, f.recente], [ff.petite]);
    expect(depasse.status).toBe(422);
    expect(depasse.body.code).toBe('COMPENSATION_DEPASSE');
    expect(depasse.body.maximum).toBe(25000);
    const autreContact = await compenser(1000, [f.autreContact], [ff.petite]);
    expect(autreContact.status).toBe(422);
    expect(autreContact.body.code).toBe('FACTURE_AUTRE_CONTACT');
    expect(await pool.query('SELECT 1 FROM compensations WHERE tiers_id = $1', [mixte])).toMatchObject({ rowCount: 0 });
  });

  it('éteint les factures choisies, la plus ancienne d’abord, sans toucher un autre acompte du client', async () => {
    // Un acompte ordinaire du client : il reste disponible après la compensation.
    const acompte = ok(
      await request(app)
        .post(`/api/tiers/${mixte}/acomptes-client`)
        .set(auth())
        .send({ montant: 7000, methode_paiement: 'virement', magasin_id: await magasinPrincipal() }),
      'acompte'
    );
    const acompteId = Number(acompte.id);
    // Doit 50 000 moins l'acompte de 7 000 ; on lui doit 65 000.
    expect(await comptes()).toEqual({ client: 43000, releve: 43000, fournisseur: 65000 });

    const res = await compenser(25000, [f.ancienne, f.recente], [ff.petite, ff.grande]);
    const comp = ok(res, 'compensation');
    expect(res.status).toBe(201);
    expect(await resteClient(f.ancienne)).toBe(5000);
    expect(await resteClient(f.recente)).toBe(20000);
    expect(await resteFournisseur(ff.petite)).toBe(0);
    expect(await resteFournisseur(ff.grande)).toBe(40000);

    const { rows: techniques } = await pool.query(
      `SELECT 'client' AS cote, montant_restant FROM acomptes_clients WHERE idempotency_key = $1
       UNION ALL
       SELECT 'fournisseur', montant_restant FROM acomptes_fournisseur WHERE idempotency_key = $2`,
      [`compensation:${comp.id}:client`, `compensation:${comp.id}:fournisseur`]
    );
    expect(techniques.map((t) => Number(t.montant_restant))).toEqual([0, 0]);
    expect(Number((await pool.query('SELECT montant_restant FROM acomptes_clients WHERE id = $1', [acompteId])).rows[0].montant_restant)).toBe(7000);
    // Les deux soldes baissent de 25 000 ; le relevé suit le solde ; aucun argent n'a bougé.
    expect(await comptes()).toEqual({ client: 18000, releve: 18000, fournisseur: 40000 });
    expect(
      (await pool.query(`SELECT 1 FROM mouvements_caisse WHERE reference_type = 'compensation' OR libelle ILIKE '%compensation%'`)).rowCount
    ).toBe(0);

    // L'acompte technique ne se rembourse pas.
    const { rows: [technique] } = await pool.query('SELECT id FROM acomptes_clients WHERE idempotency_key = $1', [
      `compensation:${comp.id}:client`,
    ]);
    const remb = await request(app)
      .post(`/api/acomptes/${technique.id}/refund`)
      .set(auth())
      .send({ montant: 1, methode_paiement: 'virement' });
    expect(remb.status).toBe(409);
    expect(remb.body.code).toBe('ACOMPTE_COMPENSATION');
  });

  it('s’annule d’un geste, motif obligatoire : les factures redeviennent dues, la trace reste', async () => {
    const { rows: [comp] } = await pool.query(`SELECT id FROM compensations WHERE tiers_id = $1 AND statut = 'valide'`, [mixte]);
    const sansMotif = await request(app).post(`/api/tiers/${mixte}/compensations/${comp.id}/annuler`).set(auth()).send({ motif: '' });
    expect(sansMotif.status).toBe(400);
    const res = await request(app)
      .post(`/api/tiers/${mixte}/compensations/${comp.id}/annuler`)
      .set(auth())
      .send({ motif: 'Saisie sur la mauvaise facture' });
    ok(res, 'annulation');
    expect(await resteClient(f.ancienne)).toBe(30000);
    expect(await resteFournisseur(ff.petite)).toBe(25000);
    // Soldes et relevé reviennent à l'avant-compensation : l'annulée n'est plus créditée.
    expect(await comptes()).toEqual({ client: 43000, releve: 43000, fournisseur: 65000 });
    const { rows: releve } = await pool.query(`SELECT type FROM mouvements_client($1) WHERE type LIKE 'compensation%'`, [mixte]);
    expect(releve).toEqual([]);
    // Le relevé de la fiche (côtés client et fournisseur) ne la montre plus (round 3).
    const compte = ok(await request(app).get(`/api/tiers/${mixte}/compte`).set(auth()), 'compte');
    expect(compte.mouvements.filter((m: { type: string }) => m.type.startsWith('compensation'))).toEqual([]);
    const { rows: [petite] } = await pool.query('SELECT statut FROM factures_fournisseur WHERE id = $1', [ff.petite]);
    expect(petite.statut).not.toBe('payee');
    const { rows: [apres] } = await pool.query('SELECT statut, notes FROM compensations WHERE id = $1', [comp.id]);
    expect(apres.statut).toBe('annule');
    expect(apres.notes).toContain('Saisie sur la mauvaise facture');
    const { rows: acomptes } = await pool.query(
      `SELECT deleted_at FROM acomptes_clients WHERE idempotency_key = $1
       UNION ALL SELECT deleted_at FROM acomptes_fournisseur WHERE idempotency_key = $2`,
      [`compensation:${comp.id}:client`, `compensation:${comp.id}:fournisseur`]
    );
    expect(acomptes.every((a) => a.deleted_at !== null)).toBe(true);
    // L'écriture est contre-passée : la pièce s'annule à 0.
    const { rows: [od] } = await pool.query(
      `SELECT COALESCE(SUM(debit - credit), 0)::float AS net, COUNT(*)::int AS n
         FROM ecritures_comptables
        WHERE reference_type = 'compensation' AND numero_piece = (
          SELECT reference_number FROM acomptes_clients WHERE idempotency_key = $1)`,
      [`compensation:${comp.id}:client`]
    );
    expect(od).toEqual({ net: 0, n: 4 });
    const liste = ok(await request(app).get(`/api/tiers/${mixte}/compensations`).set(auth()), 'liste');
    expect(liste.find((c: { id: number }) => c.id === comp.id)).toMatchObject({ statut: 'annule' });
    const encore = await request(app)
      .post(`/api/tiers/${mixte}/compensations/${comp.id}/annuler`)
      .set(auth())
      .send({ motif: 'Deuxième fois' });
    expect(encore.status).toBe(409);
    expect(encore.body.code).toBe('COMPENSATION_ANNULEE');
  });
});
