import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { checkPeriodIsOpen } from './PeriodService';
import { logger } from '../utils/logger';
import { ClientAllocationService } from './ClientAllocationService';
import { AuditService } from './AuditService';
import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';
import { toPaiementMethod } from '../utils/paymentMethods';

export interface CreateCompensationInput {
  tiers_id: number;
  date_compensation: string;
  montant: number;
  factures_client_ids?: number[];
  factures_fournisseur_ids?: number[];
  notes?: string;
  cree_par?: number;
}

export interface AnnulerCompensationInput {
  motif: string;
  userId: number | null;
}

/** Méthode d'un paiement issu d'une compensation (les tables de paiement n'acceptent pas « compensation »). */
const METHODE_APPLICATION = toPaiementMethod('compensation');

const roundMoney = (n: number) => Math.round(n * 100) / 100;

/**
 * Compensation client/fournisseur (lot 04-J, question 14 : gardée, réduite).
 *
 * Un contact à la fois client et fournisseur : ce qu'il vous doit et ce que
 * vous lui devez s'éteignent ensemble, pour le montant choisi, **sur les
 * factures choisies des deux côtés** — plus sur les soldes. Une seule
 * opération (la ligne `compensations`) ; les deux acomptes techniques
 * (`methode_paiement = 'compensation'`) qui la portent sont appliqués tout de
 * suite et en entier aux factures choisies : il ne reste jamais d'acompte de
 * compensation disponible, et un tel acompte ne se rembourse pas
 * (`AcompteService`). Annuler la compensation défait tout, d'un geste.
 *
 * Avant : les montants étaient contrôlés sur les soldes, les deux acomptes
 * partaient « plus anciennes d'abord » sur n'importe quelle facture, la
 * répartition se refaisait après le COMMIT (et déplaçait au passage les
 * autres acomptes du client), et l'acompte restait remboursable.
 */
export class CompensationService {

  static async create(input: CreateCompensationInput): Promise<any> {
    await checkPeriodIsOpen(new Date(input.date_compensation));

    const idsClient = [...new Set((input.factures_client_ids ?? []).map(Number))].filter((n) => n > 0);
    const idsFournisseur = [...new Set((input.factures_fournisseur_ids ?? []).map(Number))].filter((n) => n > 0);
    if (idsClient.length === 0 || idsFournisseur.length === 0) {
      throw businessError(
        422,
        'Choisissez les factures à compenser des deux côtés : au moins une facture client et une facture fournisseur.',
        'FACTURES_A_CHOISIR'
      );
    }
    const montant = Number(input.montant);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Le contact d'abord : deux compensations du même contact passent
      //    l'une après l'autre.
      const { rows: tiersRows } = await client.query(
        `SELECT id, raison_sociale, est_client, est_fournisseur
           FROM tiers WHERE id = $1 AND deleted_at IS NULL
          FOR UPDATE`,
        [input.tiers_id]
      );
      if (!tiersRows.length) throw businessError(404, 'Contact introuvable');
      const tiers = tiersRows[0];
      if (!tiers.est_client || !tiers.est_fournisseur) {
        throw businessError(422, 'La compensation demande un contact à la fois client et fournisseur.');
      }

      // 2. Les factures choisies, verrouillées dans l'ordre du recalcul des
      //    soldes (date, puis numéro) : jamais d'interblocage avec lui.
      const { rows: facturesClient } = await client.query(
        `SELECT id, numero_facture, tiers_id, statut, deleted_at, location_id,
                GREATEST(total - montant_paye, 0) AS reste
           FROM factures
          WHERE id = ANY($1::int[])
          ORDER BY date_facture ASC, id ASC
          FOR UPDATE`,
        [idsClient]
      );
      const { rows: facturesFournisseur } = await client.query(
        `SELECT ff.id, ff.numero_facture_interne, ff.tiers_id, ff.statut,
                ff.total - COALESCE((SELECT SUM(pf.montant) FROM paiements_fournisseur pf
                                      WHERE pf.facture_id = ff.id AND pf.deleted_at IS NULL), 0) AS reste
           FROM factures_fournisseur ff
          WHERE ff.id = ANY($1::int[])
          ORDER BY ff.id ASC
          FOR UPDATE OF ff`,
        [idsFournisseur]
      );
      if (facturesClient.length !== idsClient.length || facturesFournisseur.length !== idsFournisseur.length) {
        throw businessError(404, 'Une des factures choisies est introuvable.', 'FACTURE_INTROUVABLE');
      }
      for (const f of facturesClient) {
        if (Number(f.tiers_id) !== Number(input.tiers_id)) {
          throw businessError(422, `La facture ${f.numero_facture} n’est pas de ce contact.`, 'FACTURE_AUTRE_CONTACT');
        }
        if (f.deleted_at || f.statut === 'annulee') {
          throw businessError(422, `La facture ${f.numero_facture} est annulée : elle ne se compense pas.`, 'FACTURE_ANNULEE');
        }
        if (!(parseFloat(f.reste) > 0)) {
          throw businessError(422, `La facture ${f.numero_facture} est déjà soldée.`, 'FACTURE_SOLDEE');
        }
      }
      for (const f of facturesFournisseur) {
        if (Number(f.tiers_id) !== Number(input.tiers_id)) {
          throw businessError(422, `La facture fournisseur ${f.numero_facture_interne} n’est pas de ce contact.`, 'FACTURE_AUTRE_CONTACT');
        }
        if (f.statut === 'annulee') {
          throw businessError(422, `La facture fournisseur ${f.numero_facture_interne} est annulée : elle ne se compense pas.`, 'FACTURE_ANNULEE');
        }
        if (!(parseFloat(f.reste) > 0)) {
          throw businessError(422, `La facture fournisseur ${f.numero_facture_interne} est déjà réglée.`, 'FACTURE_SOLDEE');
        }
      }

      // 3. Le montant, contrôlé sur les factures choisies (plus sur les soldes).
      const resteClient = roundMoney(facturesClient.reduce((s, f) => s + parseFloat(f.reste), 0));
      const resteFournisseur = roundMoney(facturesFournisseur.reduce((s, f) => s + parseFloat(f.reste), 0));
      const maxComp = Math.min(resteClient, resteFournisseur);
      if (montant > maxComp + 0.005) {
        throw businessError(
          422,
          `La compensation (${formatMontantFcfa(montant)}) dépasse ce que les factures choisies permettent : ${formatMontantFcfa(maxComp)}, ` +
            `le moins élevé de ce que le client doit sur elles (${formatMontantFcfa(resteClient)}) et de ce que vous devez sur les factures fournisseur choisies (${formatMontantFcfa(resteFournisseur)}).`,
          'COMPENSATION_DEPASSE',
          { maximum: maxComp, reste_client: resteClient, reste_fournisseur: resteFournisseur }
        );
      }

      // Lu avant tout paiement : la répartition ne fera partir aucun autre acompte.
      const acomptesDejaComptes = await ClientAllocationService.countedAcompteMoney(input.tiers_id, client);

      const { rows: numeros } = await client.query(`SELECT numero FROM plan_comptable WHERE numero IN ('401','411')`);
      const comptes = new Set(numeros.map((r: { numero: string }) => r.numero));
      if (!comptes.has('401') || !comptes.has('411')) {
        throw new Error('Comptes comptables 401/411 introuvables dans le plan comptable');
      }
      const pieceNum = `COMP-${input.tiers_id}-${Date.now()}`;

      // OD : Débit 401 (dette fournisseur), Crédit 411 (créance client).
      const { rows: ecritureRows } = await client.query(
        `INSERT INTO ecritures_comptables
           (numero_piece, date_ecriture, journal, compte_numero, tiers_id, libelle, debit, credit, reference_type, reference_id)
         VALUES
           ($1, $2, 'OD', '401', $3, $4, $5, 0, 'compensation', NULL),
           ($1, $2, 'OD', '411', $3, $4, 0, $5, 'compensation', NULL)
         RETURNING id`,
        [pieceNum, input.date_compensation, input.tiers_id, `Compensation tiers ${tiers.raison_sociale}`, montant]
      );

      const { rows: compRows } = await client.query(
        `INSERT INTO compensations (tiers_id, date_compensation, montant, factures_client_ids,
           factures_fournisseur_ids, ecriture_id, notes, cree_par)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          input.tiers_id,
          input.date_compensation,
          montant,
          idsClient,
          idsFournisseur,
          ecritureRows[0]?.id ?? null,
          input.notes || null,
          input.cree_par || null,
        ]
      );
      const compensation = compRows[0];

      // 4. Les deux acomptes techniques de la compensation…
      const { rows: [acompteClient] } = await client.query(
        `INSERT INTO acomptes_clients
           (tiers_id, montant, montant_restant, methode_paiement, notes, cree_par,
            date_acompte, idempotency_key, reference_number)
         VALUES ($1, $2, $2, 'compensation', $3, $4, $5, $6, $7) RETURNING id`,
        [input.tiers_id, montant, `Compensation ${pieceNum}`, input.cree_par || null,
         input.date_compensation, `compensation:${compensation.id}:client`, pieceNum]
      );
      const { rows: [acompteFournisseur] } = await client.query(
        `INSERT INTO acomptes_fournisseur
           (tiers_id, montant, montant_restant, methode_paiement, notes, cree_par,
            date_acompte, idempotency_key, reference_number)
         VALUES ($1, $2, $2, 'compensation', $3, $4, $5, $6, $7) RETURNING id`,
        [input.tiers_id, montant, `Compensation ${pieceNum}`, input.cree_par || null,
         input.date_compensation, `compensation:${compensation.id}:fournisseur`, pieceNum]
      );

      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, date_operation, type_operation, document_id, document_numero,
            montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, $2, 'compensation', $3, $4, 0, $5, $6, $7)`,
        [input.tiers_id, input.date_compensation, compensation.id, pieceNum,
         montant, `Compensation ${pieceNum}`, input.cree_par || null]
      );
      await client.query(
        `INSERT INTO compte_fournisseur_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'compensation', $2, $3, $4, 0, $5, $6)`,
        [input.tiers_id, compensation.id, pieceNum, montant, `Compensation ${pieceNum}`, input.cree_par || null]
      );

      // 5. … appliqués tout de suite, en entier, aux factures choisies (les
      //    plus anciennes d'abord parmi elles).
      //    La boutique de chaque facture est lue une fois pour toutes ; le
      //    paiement et son application restent par facture (leurs triggers
      //    recalculent la facture et l'acompte ligne par ligne), les lignes de
      //    compte partent en une requête après la boucle.
      const locations = [...new Set(facturesClient.map((f) => f.location_id).filter((l) => l != null).map(Number))];
      const magasinParLocation = new Map<number, number>();
      if (locations.length > 0) {
        const { rows: magasinRows } = await client.query(
          'SELECT DISTINCT ON (location_id) location_id, id FROM magasins WHERE location_id = ANY($1::int[]) ORDER BY location_id, id',
          [locations]
        );
        for (const r of magasinRows) magasinParLocation.set(Number(r.location_id), Number(r.id));
      }
      const lignesCompteClient: Array<{ paiementId: number; part: number; notes: string }> = [];
      let resteAAppliquer = montant;
      for (const f of facturesClient) {
        if (resteAAppliquer <= 0.005) break;
        const part = roundMoney(Math.min(parseFloat(f.reste), resteAAppliquer));
        if (part <= 0) continue;
        const magasinId = f.location_id ? magasinParLocation.get(Number(f.location_id)) ?? null : null;
        const { rows: [pay] } = await client.query(
          `INSERT INTO paiements (facture_id, montant, methode_paiement, date_paiement, reference, notes, magasin_id, source, cree_par)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, $6, 'acompte_application', $7)
           RETURNING id`,
          [f.id, part, METHODE_APPLICATION, pieceNum, `Compensation ${pieceNum} appliquée à ${f.numero_facture}`,
           magasinId, input.cree_par || null]
        );
        await client.query(
          `INSERT INTO acompte_applications (acompte_id, facture_id, paiement_id, montant, cree_par, notes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [acompteClient.id, f.id, pay.id, part, input.cree_par || null, `Compensation ${pieceNum}`]
        );
        lignesCompteClient.push({ paiementId: pay.id, part, notes: `Compensation ${pieceNum} appliquée à ${f.numero_facture}` });
        resteAAppliquer = roundMoney(resteAAppliquer - part);
      }
      if (lignesCompteClient.length > 0) {
        await client.query(
          `INSERT INTO compte_client_lignes
             (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
           SELECT $1, 'paiement', v.paiement_id, 'PAI-' || v.paiement_id, 0, v.part, v.notes, $5
             FROM unnest($2::int[], $3::numeric[], $4::text[]) WITH ORDINALITY AS v(paiement_id, part, notes, rang)
            ORDER BY v.rang`,
          [input.tiers_id, lignesCompteClient.map((l) => l.paiementId), lignesCompteClient.map((l) => l.part),
           lignesCompteClient.map((l) => l.notes), input.cree_par || null]
        );
      }

      const lignesCompteFournisseur: Array<{ paiementId: number; part: number; notes: string }> = [];
      resteAAppliquer = montant;
      for (const f of facturesFournisseur) {
        if (resteAAppliquer <= 0.005) break;
        const part = roundMoney(Math.min(parseFloat(f.reste), resteAAppliquer));
        if (part <= 0) continue;
        const { rows: [pay] } = await client.query(
          `INSERT INTO paiements_fournisseur
             (facture_id, montant, methode_paiement, date_paiement, reference, notes, source, effectue_par)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, 'acompte_application', $6)
           RETURNING id`,
          [f.id, part, METHODE_APPLICATION, pieceNum, `Compensation ${pieceNum} appliquée à ${f.numero_facture_interne}`,
           input.cree_par || null]
        );
        await client.query(
          `INSERT INTO acompte_applications_fournisseur (acompte_id, facture_id, paiement_id, montant, cree_par)
           VALUES ($1, $2, $3, $4, $5)`,
          [acompteFournisseur.id, f.id, pay.id, part, input.cree_par || null]
        );
        lignesCompteFournisseur.push({
          paiementId: pay.id,
          part,
          notes: `Compensation ${pieceNum} appliquée à ${f.numero_facture_interne}`,
        });
        resteAAppliquer = roundMoney(resteAAppliquer - part);
      }
      if (lignesCompteFournisseur.length > 0) {
        await client.query(
          `INSERT INTO compte_fournisseur_lignes
             (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
           SELECT $1, 'paiement', v.paiement_id, 'PAIF-' || v.paiement_id, v.part, 0, v.notes, $5
             FROM unnest($2::int[], $3::numeric[], $4::text[]) WITH ORDINALITY AS v(paiement_id, part, notes, rang)
            ORDER BY v.rang`,
          [input.tiers_id, lignesCompteFournisseur.map((l) => l.paiementId), lignesCompteFournisseur.map((l) => l.part),
           lignesCompteFournisseur.map((l) => l.notes), input.cree_par || null]
        );
      }

      // 6. Soldes des factures client, dans la transaction ; aucun autre
      //    acompte du client ne part (plafond = l'argent déjà compté).
      await ClientAllocationService.recomputeClientAllocations(input.tiers_id, {
        transaction: client,
        userId: input.cree_par ?? null,
        acomptePoolCap: acomptesDejaComptes,
      });

      // Lot 26-A1 : la compensation laisse sa ligne, dans la transaction.
      await AuditService.trace(client, {
        userId: input.cree_par ?? null,
        action: 'compensation',
        table: 'tiers',
        recordId: input.tiers_id,
        documentNumero: pieceNum,
        montant,
        motif: input.notes || null,
        apres: {
          compensation_id: compensation.id,
          date_compensation: input.date_compensation,
          tiers: tiers.raison_sociale,
          factures_client: facturesClient.map((f) => f.numero_facture),
          factures_fournisseur: facturesFournisseur.map((f) => f.numero_facture_interne),
        },
      });

      await client.query('COMMIT');
      logger.info({ tiersId: input.tiers_id, montant }, 'Compensation created');
      return { ...compensation, numero_piece: pieceNum };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 04-J : annuler une compensation défait tout, d'un geste — les
   * applications sur les factures des deux côtés (elles redeviennent dues),
   * les deux acomptes techniques, l'écriture (contre-passée), et la ligne
   * passe « annulée » avec son motif. Jamais d'effacement de la trace.
   */
  static async annuler(tiersId: number, compensationId: number, input: AnnulerCompensationInput): Promise<any> {
    const motif = input.motif?.trim() || '';
    if (motif.length < 3) {
      throw businessError(422, 'Indiquez pourquoi la compensation est annulée.', 'MOTIF_REQUIS');
    }
    await checkPeriodIsOpen(new Date());

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: tiersRows } = await client.query(
        'SELECT id, raison_sociale FROM tiers WHERE id = $1 FOR UPDATE',
        [tiersId]
      );
      if (!tiersRows.length) throw businessError(404, 'Contact introuvable');

      const { rows: compRows } = await client.query(
        'SELECT * FROM compensations WHERE id = $1 AND tiers_id = $2 FOR UPDATE',
        [compensationId, tiersId]
      );
      const compensation = compRows[0];
      if (!compensation) throw businessError(404, 'Compensation introuvable.', 'COMPENSATION_INTROUVABLE');
      if (compensation.statut !== 'valide') {
        throw businessError(409, 'Cette compensation est déjà annulée.', 'COMPENSATION_ANNULEE');
      }

      const acomptesDejaComptes = await ClientAllocationService.countedAcompteMoney(tiersId, client);

      const { rows: [acompteClient] } = await client.query(
        `SELECT id, reference_number FROM acomptes_clients
          WHERE idempotency_key = $1 AND deleted_at IS NULL FOR UPDATE`,
        [`compensation:${compensationId}:client`]
      );
      const { rows: [acompteFournisseur] } = await client.query(
        `SELECT id, reference_number FROM acomptes_fournisseur
          WHERE idempotency_key = $1 AND deleted_at IS NULL FOR UPDATE`,
        [`compensation:${compensationId}:fournisseur`]
      );
      const pieceNum: string | null = acompteClient?.reference_number ?? acompteFournisseur?.reference_number ?? null;

      // Côté client : les applications et leurs paiements disparaissent, les
      // factures redeviennent dues (trigger de reste dû) ; l'acompte technique
      // est retiré.
      if (acompteClient) {
        const { rows: applications } = await client.query(
          'SELECT paiement_id, facture_id FROM acompte_applications WHERE acompte_id = $1',
          [acompteClient.id]
        );
        if (applications.length > 0) {
          await client.query(
            `SELECT id FROM factures WHERE id = ANY($1::int[]) ORDER BY date_facture ASC, id ASC FOR UPDATE`,
            [applications.map((a: { facture_id: number }) => a.facture_id)]
          );
          await client.query('DELETE FROM acompte_applications WHERE acompte_id = $1', [acompteClient.id]);
          await client.query('DELETE FROM paiements WHERE id = ANY($1::int[])', [
            applications.map((a: { paiement_id: number }) => a.paiement_id),
          ]);
        }
        await client.query('UPDATE acomptes_clients SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [acompteClient.id]);
        await client.query(
          `INSERT INTO compte_client_lignes
             (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
           VALUES ($1, 'compensation', $2, $3, $4, 0, $5, $6)`,
          [tiersId, compensationId, pieceNum, compensation.montant, `Annulation de la compensation ${pieceNum ?? compensationId} : ${motif}`,
           input.userId]
        );
      }

      // Côté fournisseur : applications retirées, paiements marqués supprimés
      // (le reste dû des factures suit), acompte technique retiré.
      if (acompteFournisseur) {
        const { rows: applications } = await client.query(
          'SELECT paiement_id FROM acompte_applications_fournisseur WHERE acompte_id = $1',
          [acompteFournisseur.id]
        );
        await client.query('DELETE FROM acompte_applications_fournisseur WHERE acompte_id = $1', [acompteFournisseur.id]);
        if (applications.length > 0) {
          await client.query(
            `UPDATE paiements_fournisseur
                SET deleted_at = CURRENT_TIMESTAMP,
                    notes = concat_ws(' — ', notes, $2::text)
              WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
            [applications.map((a: { paiement_id: number }) => a.paiement_id), `Compensation annulée : ${motif}`]
          );
        }
        await client.query('UPDATE acomptes_fournisseur SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [acompteFournisseur.id]);
        await client.query(
          `INSERT INTO compte_fournisseur_lignes
             (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
           VALUES ($1, 'compensation', $2, $3, 0, $4, $5, $6)`,
          [tiersId, compensationId, pieceNum, compensation.montant,
           `Annulation de la compensation ${pieceNum ?? compensationId} : ${motif}`, input.userId]
        );
      }

      // L'écriture OD est contre-passée, ligne pour ligne, datée du jour.
      if (pieceNum) {
        await client.query(
          `INSERT INTO ecritures_comptables
             (numero_piece, date_ecriture, journal, compte_numero, tiers_id, libelle, debit, credit, reference_type, reference_id)
           SELECT numero_piece, CURRENT_DATE, journal, compte_numero, tiers_id,
                  'Annulation : ' || libelle, credit, debit, reference_type, reference_id
             FROM ecritures_comptables
            WHERE numero_piece = $1 AND reference_type = 'compensation'`,
          [pieceNum]
        );
      }

      const { rows: [apres] } = await client.query(
        `UPDATE compensations
            SET statut = 'annule',
                notes = concat_ws(' — ', notes, $2::text)
          WHERE id = $1
          RETURNING *`,
        [compensationId, `Annulée : ${motif}`]
      );

      await ClientAllocationService.recomputeClientAllocations(tiersId, {
        transaction: client as PoolClient,
        userId: input.userId,
        acomptePoolCap: acomptesDejaComptes,
      });

      await AuditService.trace(client, {
        userId: input.userId,
        action: 'annuler',
        table: 'compensations',
        recordId: compensationId,
        documentNumero: pieceNum,
        montant: parseFloat(compensation.montant),
        motif,
        avant: { statut: 'valide' },
        apres: { statut: 'annule', tiers: tiersRows[0].raison_sociale },
      });

      await client.query('COMMIT');
      return apres;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 04-J : les factures que la compensation peut éteindre, des deux côtés
   * — factures client dues et factures fournisseur à payer de ce contact,
   * plus anciennes d'abord.
   */
  static async facturesCompensables(tiersId: number): Promise<{
    client: Array<{ id: number; numero: string; date: string; reste: number }>;
    fournisseur: Array<{ id: number; numero: string; numero_fournisseur: string | null; date: string; reste: number }>;
  }> {
    const [{ rows: client }, { rows: fournisseur }] = await Promise.all([
      pool.query(
        `SELECT id, numero_facture AS numero, to_char(date_facture, 'YYYY-MM-DD') AS date,
                GREATEST(total - montant_paye, 0) AS reste
           FROM factures
          WHERE tiers_id = $1 AND statut <> 'annulee' AND deleted_at IS NULL AND total - montant_paye > 0
          ORDER BY date_facture ASC, id ASC`,
        [tiersId]
      ),
      pool.query(
        `SELECT * FROM (
           SELECT ff.id, ff.numero_facture_interne AS numero, ff.numero_facture_fournisseur AS numero_fournisseur,
                  to_char(ff.date_facture, 'YYYY-MM-DD') AS date,
                  ff.total - COALESCE((SELECT SUM(pf.montant) FROM paiements_fournisseur pf
                                        WHERE pf.facture_id = ff.id AND pf.deleted_at IS NULL), 0) AS reste
             FROM factures_fournisseur ff
            WHERE ff.tiers_id = $1 AND ff.statut <> 'annulee'
         ) f
         WHERE f.reste > 0
         ORDER BY f.date ASC, f.id ASC`,
        [tiersId]
      ),
    ]);
    return {
      client: client.map((f) => ({ ...f, id: Number(f.id), reste: parseFloat(f.reste) })),
      fournisseur: fournisseur.map((f) => ({ ...f, id: Number(f.id), reste: parseFloat(f.reste) })),
    };
  }

  static async getForTiers(tiersId: number): Promise<any[]> {
    // Lot 04-J : la liste garde les compensations annulées (avec leur motif) :
    // une annulation ne fait pas disparaître la trace.
    const { rows } = await pool.query(
      `SELECT c.*, t.raison_sociale,
              (SELECT a.reference_number FROM acomptes_clients a
                WHERE a.idempotency_key = 'compensation:' || c.id || ':client' LIMIT 1) AS numero_piece
       FROM compensations c
       JOIN tiers t ON t.id = c.tiers_id
       WHERE c.tiers_id = $1
       ORDER BY c.date_compensation DESC, c.created_at DESC`,
      [tiersId]
    );
    return rows;
  }
}
