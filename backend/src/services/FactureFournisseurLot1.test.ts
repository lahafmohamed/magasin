import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pool from '../db/connection';
import { approvisionnerCaisse, assurerCaissesOuvertes, magasinPrincipal } from '../test/helpers';
import { factureFournisseurService } from './FactureFournisseurService';
import { tiersService } from './TiersService';
import { FactureFournisseurController } from '../controllers/FactureFournisseurController';

/**
 * Lot 1 — Achats et solde fournisseur.
 *
 * - Un paiement fournisseur verrouille sa facture : une facture annulée le
 *   refuse (409), deux paiements simultanés sont comptés tous les deux sans
 *   jamais dépasser le total, et un renvoi avec la même clé ne paie pas deux fois.
 * - La migration 141 annule les factures automatiques des commandes avec
 *   `montant_paye = 0` et supprime (`deleted_at`) leurs applications
 *   d'acompte : ni la tuile « Reste à payer » ni le solde du contact ne
 *   doivent les compter.
 */
describe('Lot 1 — paiement fournisseur et solde fournisseur', () => {
  const tiersIds: number[] = [];
  const factureIds: number[] = [];
  /** Lot 18-B : l'argent sort de la caisse ouverte de la boutique principale. */
  let magasinId: number;

  beforeAll(async () => {
    const sessions = await assurerCaissesOuvertes();
    magasinId = await magasinPrincipal();
    // Des espèces dans le tiroir : un paiement en espèces n'en sort pas plus qu'il n'y en a (lot 08-B).
    await approvisionnerCaisse(sessions.get(magasinId)!, 1_000_000);
  });

  afterEach(async () => {
    // Ordre des clés étrangères : lignes de compte (factures et paiements),
    // paiements, lignes, écritures de la pièce, factures, contacts.
    // Le journal d'audit est en ajout seul (migration 119) : on ne le vide pas.
    if (tiersIds.length) {
      await pool.query('DELETE FROM compte_fournisseur_lignes WHERE tiers_id = ANY($1::int[])', [tiersIds]);
    }
    if (factureIds.length) {
      await pool.query('DELETE FROM paiements_fournisseur WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM facture_fournisseur_lignes WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query(
        `DELETE FROM ecritures_comptables WHERE piece_type = 'facture_fournisseur' AND piece_id = ANY($1::int[])`,
        [factureIds]
      );
      await pool.query('DELETE FROM factures_fournisseur WHERE id = ANY($1::int[])', [factureIds]);
      factureIds.length = 0;
    }
    if (tiersIds.length) {
      await pool.query('DELETE FROM tiers WHERE id = ANY($1::int[])', [tiersIds]);
      tiersIds.length = 0;
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  const suffixe = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

  async function creerFournisseur(): Promise<number> {
    const s = suffixe();
    const { rows: [tiers] } = await pool.query(
      `INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur)
       VALUES ($1, $2, false, true) RETURNING id`,
      [`L1-${s}`.slice(0, 20), `TEST LOT1 ACHATS ${s}`]
    );
    tiersIds.push(tiers.id);
    return tiers.id;
  }

  async function creerFacture(tiersId: number, total: number): Promise<number> {
    const { id } = await factureFournisseurService.create({
      tiers_id: tiersId,
      numero_facture_fournisseur: `L1-${suffixe()}`.slice(0, 40),
      date_facture: new Date().toISOString().split('T')[0],
      lignes: [{ description: 'Ligne test lot 1', quantite: 1, prix_unitaire: total }],
    });
    factureIds.push(id);
    return id;
  }

  /** Ce que fait la migration 141 d'une facture automatique de commande. */
  async function annulerCommeLa141(factureId: number): Promise<void> {
    await pool.query(
      `UPDATE factures_fournisseur SET statut = 'annulee', montant_paye = 0, reste_due = 0 WHERE id = $1`,
      [factureId]
    );
  }

  async function etatFacture(factureId: number) {
    const { rows: [f] } = await pool.query(
      'SELECT montant_paye, reste_due, statut FROM factures_fournisseur WHERE id = $1',
      [factureId]
    );
    return { montant_paye: Number(f.montant_paye), reste_due: Number(f.reste_due), statut: f.statut as string };
  }

  async function paiementsDe(factureId: number) {
    const { rows } = await pool.query(
      'SELECT id, montant, idempotency_key FROM paiements_fournisseur WHERE facture_id = $1 AND deleted_at IS NULL ORDER BY id',
      [factureId]
    );
    return rows.map((r) => ({ id: r.id as number, montant: Number(r.montant), cle: r.idempotency_key as string | null }));
  }

  async function lignesDeComptePaiement(tiersId: number): Promise<number> {
    const { rows: [r] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM compte_fournisseur_lignes WHERE tiers_id = $1 AND type_operation = 'paiement'`,
      [tiersId]
    );
    return r.n;
  }

  /**
   * Lance les envois pendant qu'une autre transaction tient la facture, les
   * laisse se bloquer sur elle, puis la relâche : ils repartent ensemble.
   */
  async function enMemeTemps<T>(factureId: number, envois: Array<() => Promise<T>>) {
    const verrou = await pool.connect();
    try {
      await verrou.query('BEGIN');
      await verrou.query('SELECT id FROM factures_fournisseur WHERE id = $1 FOR UPDATE', [factureId]);
      const reglees = Promise.allSettled(envois.map((envoi) => envoi()));
      const limite = Date.now() + 5000;
      while (Date.now() < limite) {
        const { rows: [r] } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if (r.n >= envois.length) break;
        await new Promise((attente) => setTimeout(attente, 20));
      }
      await verrou.query('COMMIT');
      return await reglees;
    } finally {
      verrou.release();
    }
  }

  function fauxEchange(factureId: number, body: Record<string, unknown>) {
    const req = {
      params: { id: String(factureId) },
      body,
      user: undefined,
      headers: {},
      ip: '127.0.0.1',
      get: () => undefined,
    } as any;
    const res = {
      statusCode: 200,
      payload: undefined as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.payload = payload;
        return this;
      },
    };
    return { req, res };
  }

  it('refuse un paiement sur une facture annulée (409) et n’écrit rien', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100_000);
    await annulerCommeLa141(factureId);

    await expect(
      factureFournisseurService.recordPayment(factureId, 1_000, 'virement', undefined, undefined, undefined, undefined, { magasinId })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FACTURE_ANNULEE',
      message: "Impossible d'enregistrer un paiement sur une facture fournisseur annulée.",
    });

    // Par l'API : 409, message français et code métier.
    const { req, res } = fauxEchange(factureId, { montant: 1_000, methode_paiement: 'virement' });
    await FactureFournisseurController.recordPayment(req, res as any);
    expect(res.statusCode).toBe(409);
    expect(res.payload).toMatchObject({
      success: false,
      code: 'FACTURE_ANNULEE',
      error: "Impossible d'enregistrer un paiement sur une facture fournisseur annulée.",
    });

    expect(await paiementsDe(factureId)).toEqual([]);
    expect(await lignesDeComptePaiement(tiersId)).toBe(0);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 0, reste_due: 0, statut: 'annulee' });
  });

  it('rend le paiement existant quand la même clé est renvoyée, sans écrire deux fois', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100_000);
    const cle = `test-lot1-${suffixe()}`;

    const premier = await factureFournisseurService.recordPayment(factureId, 100_000, 'virement', 'VIR-001', undefined, undefined, cle, { magasinId });
    expect(premier).toMatchObject({
      idempotent: false,
      facture_id: factureId,
      montant: 100_000,
      montant_paye: 100_000,
      reste_due: 0,
      statut: 'payee',
    });

    // La facture est soldée : le renvoi ne doit pas répondre « dépasse le reste dû ».
    const renvoi = await factureFournisseurService.recordPayment(factureId, 100_000, 'virement', 'VIR-001', undefined, undefined, cle, { magasinId });
    expect(renvoi).toMatchObject({ idempotent: true, id: premier.id, montant: 100_000, statut: 'payee' });

    // Par l'API : 200, même paiement, message du rejeu.
    const { req, res } = fauxEchange(factureId, {
      montant: 100_000, methode_paiement: 'virement', reference: 'VIR-001', idempotency_key: cle,
    });
    await FactureFournisseurController.recordPayment(req, res as any);
    expect(res.statusCode).toBe(200);
    expect(res.payload).toMatchObject({
      success: true,
      message: 'Ce paiement a déjà été enregistré.',
      data: { idempotent: true, id: premier.id },
    });

    expect(await paiementsDe(factureId)).toEqual([{ id: premier.id, montant: 100_000, cle }]);
    expect(await lignesDeComptePaiement(tiersId)).toBe(1);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 100_000, reste_due: 0, statut: 'payee' });
  });

  it('refuse la même clé pour un autre paiement (409)', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100_000);
    const autreFactureId = await creerFacture(tiersId, 100_000);
    const cle = `test-lot1-${suffixe()}`;

    await factureFournisseurService.recordPayment(factureId, 40_000, 'virement', undefined, undefined, undefined, cle, { magasinId });

    const conflit = { statusCode: 409, code: 'CLE_PAIEMENT_DEJA_UTILISEE' };
    // Autre montant sur la même facture.
    await expect(
      factureFournisseurService.recordPayment(factureId, 30_000, 'virement', undefined, undefined, undefined, cle, { magasinId })
    ).rejects.toMatchObject(conflit);
    // Autre mode de paiement.
    await expect(
      factureFournisseurService.recordPayment(factureId, 40_000, 'cheque', undefined, undefined, undefined, cle, { magasinId })
    ).rejects.toMatchObject(conflit);
    // Autre facture.
    await expect(
      factureFournisseurService.recordPayment(autreFactureId, 40_000, 'virement', undefined, undefined, undefined, cle, { magasinId })
    ).rejects.toMatchObject(conflit);

    expect((await paiementsDe(factureId)).map((p) => p.montant)).toEqual([40_000]);
    expect(await paiementsDe(autreFactureId)).toEqual([]);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 40_000, reste_due: 60_000, statut: 'partiellement_payee' });
  });

  it('deux paiements simultanés qui dépasseraient le total : un seul passe', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100);

    const resultats = await enMemeTemps(factureId, [
      () => factureFournisseurService.recordPayment(factureId, 60, 'virement', undefined, undefined, undefined, undefined, { magasinId }),
      () => factureFournisseurService.recordPayment(factureId, 60, 'virement', undefined, undefined, undefined, undefined, { magasinId }),
    ]);

    expect(resultats.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refus = resultats.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refus).toHaveLength(1);
    expect(refus[0].reason).toMatchObject({ statusCode: 400 });
    expect(refus[0].reason.message).toContain('dépasse le reste dû (40)');

    expect((await paiementsDe(factureId)).map((p) => p.montant)).toEqual([60]);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 60, reste_due: 40, statut: 'partiellement_payee' });
    expect(await lignesDeComptePaiement(tiersId)).toBe(1);
  });

  it('deux paiements simultanés qui tiennent dans le total : les deux sont comptés', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100);

    const resultats = await enMemeTemps(factureId, [
      () => factureFournisseurService.recordPayment(factureId, 40, 'virement', undefined, undefined, undefined, undefined, { magasinId }),
      () => factureFournisseurService.recordPayment(factureId, 40, 'espece', undefined, undefined, undefined, undefined, { magasinId }),
    ]);

    expect(resultats.every((r) => r.status === 'fulfilled')).toBe(true);
    // Le second voit le premier : rien d'écrasé, montant_paye = 40 + 40.
    expect((await paiementsDe(factureId)).map((p) => p.montant)).toEqual([40, 40]);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 80, reste_due: 20, statut: 'partiellement_payee' });
    expect(await lignesDeComptePaiement(tiersId)).toBe(2);
  });

  it('deux envois simultanés avec la même clé : un seul paiement', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 100);
    const cle = `test-lot1-${suffixe()}`;

    const resultats = await enMemeTemps(factureId, [
      () => factureFournisseurService.recordPayment(factureId, 30, 'virement', undefined, undefined, undefined, cle, { magasinId }),
      () => factureFournisseurService.recordPayment(factureId, 30, 'virement', undefined, undefined, undefined, cle, { magasinId }),
    ]);

    expect(resultats.every((r) => r.status === 'fulfilled')).toBe(true);
    const valeurs = resultats.map((r) => (r as PromiseFulfilledResult<{ idempotent: boolean; id: number }>).value);
    expect(valeurs.map((v) => v.idempotent).sort()).toEqual([false, true]);
    expect(valeurs[0].id).toBe(valeurs[1].id);

    expect(await paiementsDe(factureId)).toEqual([{ id: valeurs[0].id, montant: 30, cle }]);
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 30, reste_due: 70, statut: 'partiellement_payee' });
    expect(await lignesDeComptePaiement(tiersId)).toBe(1);
  });

  it('les statistiques ne comptent ni la valeur ni le reste dû d’une facture annulée', async () => {
    const avant = await factureFournisseurService.getStats();

    const tiersId = await creerFournisseur();
    await creerFacture(tiersId, 5_000);
    const annuleeId = await creerFacture(tiersId, 7_000);
    await annulerCommeLa141(annuleeId);

    const apres = await factureFournisseurService.getStats();
    expect(Number(apres.valeur_totale) - Number(avant.valeur_totale)).toBeCloseTo(5_000, 2);
    // Avant le lot 1 : 5 000 + 7 000 (total − montant_paye = 7 000 − 0 sur l'annulée).
    expect(Number(apres.reste_du_total) - Number(avant.reste_du_total)).toBeCloseTo(5_000, 2);
    // La puce « Toutes » compte encore la facture annulée, comme la liste.
    expect(Number(apres.total_factures) - Number(avant.total_factures)).toBe(2);
  });

  it('TiersService.getCompte : un paiement fournisseur supprimé ne compte ni dans le solde ni dans les mouvements', async () => {
    const tiersId = await creerFournisseur();
    const factureId = await creerFacture(tiersId, 10_000);
    const vivant = await factureFournisseurService.recordPayment(factureId, 3_000, 'virement', 'VIR-VIVANT', undefined, undefined, undefined, { magasinId });

    // Comme la 141 : une application d'acompte retirée, et un paiement direct supprimé.
    await pool.query(
      `INSERT INTO paiements_fournisseur (facture_id, montant, methode_paiement, source, deleted_at, notes)
       VALUES ($1, 2000, 'virement', 'acompte_application', CURRENT_TIMESTAMP, 'Retiré (test lot 1)'),
              ($1, 1000, 'virement', 'direct', CURRENT_TIMESTAMP, 'Supprimé (test lot 1)')`,
      [factureId]
    );
    expect(await etatFacture(factureId)).toEqual({ montant_paye: 3_000, reste_due: 7_000, statut: 'partiellement_payee' });

    const compte = await tiersService.getCompte(tiersId);
    expect(compte.totaux.fournisseur).toEqual({
      total_facture_fourn: 10_000,
      total_paye_fourn: 3_000,
      total_acompte_fourn: 0,
      solde_fournisseur: 7_000,
    });
    // Même solde que la définition en base (`calculer_solde_fournisseur`).
    expect(Number(compte.tiers.solde_fournisseur_live)).toBe(7_000);

    const paiements = compte.mouvements.filter((m: any) => m.type === 'paiement_fourn');
    expect(paiements).toHaveLength(1);
    expect(paiements[0]).toMatchObject({ document_id: vivant.id, debit: 3_000, credit: 0 });
  });
});
