import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { businessError } from '../utils/errors';
import { checkPeriodIsOpen } from './PeriodService';
import { caisseMagasinService } from './CaisseMagasinService';
import { ClientAllocationService } from './ClientAllocationService';
import { logger } from '../utils/logger';
import { AuditService, champsChanges } from './AuditService';
import { PAYMENT_METHODS, PaymentMethod, paymentMethodPhrase } from '../utils/paymentMethods';
import { NotificationService } from './NotificationService';
import { formatMontantFcfa } from '../utils/money';
import { roundMoney } from './PricingService';
import { mouvementLibelle, tiersNomSql } from '../utils/caisseLibelle';
import { acteurDe, boutiquesDeVente } from './StockMagasinService';
import { avertissementReference, referenceSaisie } from './ReferencePaiement';

// Payment methods now live in utils/paymentMethods so non-service layers can
// import them without a cycle. Re-exported here for existing importers.
export { PAYMENT_METHODS };
export type { PaymentMethod };

export interface CreatePaiementInput {
  factureId: number;
  montant: number;
  methode_paiement: PaymentMethod;
  date_paiement?: string;
  reference?: string;
  notes?: string;
  session_caisse_id?: number;
  idempotency_key?: string;
  /** Explicit request to settle `montant` from the client's acomptes first (D3). */
  appliquer_acomptes?: boolean;
  /** @deprecated No-op since D3 — not applying acomptes is the default. Wins over `appliquer_acomptes`. */
  skip_acompte_application?: boolean;
  userId: number | null;
}

export interface CreatePaiementResult {
  idempotent?: boolean;
  existing?: Record<string, unknown>;
  facture_id: number;
  numero_facture: string;
  /** The amount entered: always equals applique_depuis_acomptes + direct_montant. */
  montant_recu: number;
  /** Taken from the client's acomptes — only on an explicit request (appliquer_acomptes). */
  applique_depuis_acomptes: number;
  applications: { acompte_id: number; paiement_id: number; montant: number }[];
  direct_paiement_id: number | null;
  /** Recorded as a payment in `methode_paiement` (cash in the till when espece). */
  direct_montant: number;
  methode_paiement: PaymentMethod;
  session_caisse_id: number | null;
  /** Lot 13-D1 : boutique où l'argent a été reçu (peut différer de celle de la facture). */
  encaisse_location_id?: number | null;
  /** Till movement written for direct_montant, null when no open session was involved. */
  mouvement_caisse_id: number | null;
  encaisse_en_caisse: boolean;
  /** Invoice state after the recompute (E1: the payment settles this invoice). */
  reste_du: number;
  statut_facture: string;
  /**
   * Lot 07-F : la même référence (même mode) a déjà servi dans les dernières
   * 24 heures — un avertissement, jamais un refus.
   */
  avertissement?: string | null;
  /** Client's acompte balance still available after this payment. */
  acomptes_disponibles: number;
  message: string;
}

/**
 * French sentence describing exactly what was recorded, e.g.
 * « Paiement de 70 000 FCFA enregistré en espèces. Reste dû : 30 000 FCFA. »
 */
function describePayment(r: {
  direct: number;
  applied: number;
  methode: PaymentMethod;
  resteDu: number;
}): string {
  const phrase = paymentMethodPhrase(r.methode);
  let first: string;
  if (r.applied > 0 && r.direct > 0) {
    first = `${formatMontantFcfa(r.applied)} pris sur l’acompte et ${formatMontantFcfa(r.direct)} payés ${phrase}.`;
  } else if (r.applied > 0) {
    first = `${formatMontantFcfa(r.applied)} pris sur l’acompte.`;
  } else {
    first = `Paiement de ${formatMontantFcfa(r.direct)} enregistré ${phrase}.`;
  }
  const second = r.resteDu > 0.005
    ? `Reste dû : ${formatMontantFcfa(r.resteDu)}.`
    : 'Facture soldée.';
  return `${first} ${second}`;
}

export interface UpdatePaiementInput {
  montant?: number;
  methode_paiement?: PaymentMethod;
  reference?: string;
  notes?: string;
  date_paiement?: string;
}

/**
 * Lot 05-B : par vente du client, ce que ses avoirs ont déjà rendu et l'argent
 * reçu pour elle (`argent_recu_facture`). Lu avant et après la modification ou
 * la suppression d'un paiement : un geste qui ferait passer l'argent reçu sous
 * ce qui a été rendu est refusé. Un écart d'avant le lot (listé par
 * verifier-base.mjs) ne bloque rien tant qu'il ne grandit pas.
 */
type ArgentRendu = Map<number, { numero: string; recu: number; rendu: number; avoirs: string[] }>;

async function argentRenduParVente(client: PoolClient, tiersId: number): Promise<ArgentRendu> {
  const { rows } = await client.query(
    `SELECT f.id, f.numero_facture, argent_recu_facture(f.id) AS recu, r.rendu, r.avoirs
       FROM (SELECT fa.facture_origine_id AS facture_id, SUM(fa.montant_rembourse) AS rendu,
                    array_agg(fa.numero_avoir ORDER BY fa.id) AS avoirs
               FROM factures_avoir fa
              WHERE fa.deleted_at IS NULL AND fa.statut IN ('valide', 'utilise')
                AND fa.montant_rembourse > 0
              GROUP BY fa.facture_origine_id) r
       JOIN factures f ON f.id = r.facture_id
      WHERE f.tiers_id = $1`,
    [tiersId]
  );
  return new Map(
    rows.map((r: any) => [
      Number(r.id),
      {
        numero: r.numero_facture,
        recu: roundMoney(parseFloat(r.recu) || 0),
        rendu: roundMoney(parseFloat(r.rendu) || 0),
        avoirs: r.avoirs ?? [],
      },
    ])
  );
}

function refuserArgentRenduDepasse(avant: ArgentRendu, apres: ArgentRendu): void {
  for (const [id, v] of apres) {
    const ecart = v.rendu - v.recu;
    const lu = avant.get(id);
    const ecartAvant = lu ? lu.rendu - lu.recu : 0;
    if (ecart > 0.005 && ecart > ecartAvant + 0.005) {
      const plusieurs = v.avoirs.length > 1;
      throw businessError(
        409,
        `${plusieurs ? 'Les avoirs' : 'L’avoir'} ${v.avoirs.join(', ')} ${plusieurs ? 'ont' : 'a'} déjà rendu ` +
          `${formatMontantFcfa(v.rendu)} au client pour la facture ${v.numero} : l’argent reçu pour cette vente ` +
          `ne peut pas descendre sous ce montant (il serait de ${formatMontantFcfa(v.recu)}).`,
        'ARGENT_DEJA_RENDU'
      );
    }
  }
}

/**
 * Payment transaction orchestration. All business rules throw businessError
 * (4xx) — controllers map them via businessStatusOf and never leak raw errors.
 */
export class PaiementService {
  /**
   * Record a payment on a facture.
   *  1. Idempotency short-circuit (idempotency_key).
   *  2. Only when explicitly requested (`appliquer_acomptes`): settle part of
   *     `montant` from available acomptes FIFO, never more than `montant` —
   *     each application creates a paiements row (source='acompte_application')
   *     and an acompte_applications ledger row. No caisse movement.
   *  3. The rest of `montant` (all of it by default) is recorded as a direct
   *     paiement plus one mouvement_caisse line when a session is resolvable.
   *     Caisse error = rollback.
   *  4. Recompute (E1: each payment pinned to its own invoice) with the
   *     acompte pool capped at what the invoices already counted: recording a
   *     payment never spends a deposit as a side effect (decision D3).
   */
  async create(input: CreatePaiementInput): Promise<CreatePaiementResult> {
    // Contrôles de forme avant de prendre une connexion (refaits par le cœur).
    if (!input.montant || Number(input.montant) <= 0) {
      throw businessError(400, 'Le montant doit être supérieur à 0');
    }
    if (!input.methode_paiement || !PAYMENT_METHODS.includes(input.methode_paiement)) {
      throw businessError(400, 'Méthode de paiement invalide');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const { result, afterCommit } = await this.createInTransaction(client, input);
      await client.query('COMMIT');
      await afterCommit();
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      // Lot 2 (filet) : la même clé déjà validée par un autre envoi — l'index
      // unique `uq_paiements_idempotency` refuse le doublon (23505). Le
      // paiement existant est rendu (200 « déjà enregistré »), jamais un 500.
      if (input.idempotency_key && (error as { code?: string })?.code === '23505') {
        const { rows } = await pool.query('SELECT * FROM paiements WHERE idempotency_key = $1', [input.idempotency_key]);
        if (rows[0]) {
          return { idempotent: true, existing: rows[0] } as unknown as CreatePaiementResult;
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Corps de `create` dans une transaction ouverte par l'appelant (vente
   * comptoir : facture et paiements validés ensemble). La trace du journal
   * est écrite ici, dans la transaction ; `afterCommit` notifie : à n'appeler
   * qu'après le COMMIT.
   */
  async createInTransaction(
    client: PoolClient,
    input: CreatePaiementInput
  ): Promise<{ result: CreatePaiementResult; afterCommit: () => Promise<void> }> {
    const {
      factureId, montant, methode_paiement, date_paiement, reference, notes,
      session_caisse_id, idempotency_key, appliquer_acomptes, skip_acompte_application, userId,
    } = input;
    const applyAcomptes = appliquer_acomptes === true && skip_acompte_application !== true;

    if (!montant || Number(montant) <= 0) {
      throw businessError(400, 'Le montant doit être supérieur à 0');
    }
    if (!methode_paiement || !PAYMENT_METHODS.includes(methode_paiement)) {
      throw businessError(400, 'Méthode de paiement invalide');
    }

    {
      // Without a date from the caller, the payment is stamped by the database
      // clock — the one that stamped the invoice (date_facture = CURRENT_TIMESTAMP)
      // and the acomptes. The Node clock (used before) can lag it by tens of ms on
      // Windows: a payment recorded right after its invoice then looked older than
      // the invoice, and the FIFO rule « a direct payment cannot settle an invoice
      // issued after it » left that invoice unpaid (flaky PaiementController tests).
      const datePaiement: string = date_paiement || (
        await client.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS maintenant`)
      ).rows[0].maintenant;

      // Reject postings into a closed accounting period
      await checkPeriodIsOpen(new Date(datePaiement), client);

      // Idempotency — lot 2 : deux envois de la même clé (double clic, renvoi
      // après une coupure) passent l'un après l'autre, sous un verrou
      // consultatif pris AVANT la relecture. Sans lui, le second ne voyait pas
      // encore le premier : il attendait le verrou de la facture, puis refusait
      // le montant (« dépasse le reste dû ») ou heurtait l'index unique (500).
      if (idempotency_key) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 11))', [`paiement:${idempotency_key}`]);
        const { rows: dup } = await client.query(
          'SELECT * FROM paiements WHERE idempotency_key = $1',
          [idempotency_key]
        );
        if (dup.length > 0) {
          return {
            result: { idempotent: true, existing: dup[0] } as unknown as CreatePaiementResult,
            afterCommit: async () => {},
          };
        }
      }

      // Lock facture row to serialize concurrent payments
      const { rows: factureRows } = await client.query(
        `SELECT f.id, f.numero_facture, f.tiers_id, f.statut, f.location_id, f.total, f.montant_paye,
                GREATEST(f.total - f.montant_paye, 0) AS remaining,
                (SELECT ${tiersNomSql('t')} FROM tiers t WHERE t.id = f.tiers_id) AS client_nom
         FROM factures f WHERE f.id = $1 FOR UPDATE OF f`,
        [factureId]
      );

      if (factureRows.length === 0) {
        throw businessError(404, 'Facture non trouvée');
      }

      const facture = factureRows[0];
      if (facture.statut === 'annulee') {
        throw businessError(400, 'Impossible d\'ajouter un paiement sur une facture annulée');
      }

      const clientId = facture.tiers_id;
      const locationId = facture.location_id;
      const remainingDue = parseFloat(facture.remaining);
      const montantNum = Number(montant);

      if (montantNum > remainingDue + 0.005) {
        throw businessError(422, `Montant (${montantNum}) dépasse le reste dû (${remainingDue})`);
      }

      // Lot 13-D1 : l'argent entre dans le tiroir où il est posé. La facture garde
      // sa boutique ; le paiement (`paiements.magasin_id`, session) est celui de
      // la boutique de l'encaisseur. Avant : la caisse de la boutique de la
      // facture, même quand le vendeur encaissait à l'autre bout de la ville
      // (MAG-1 +6 300, MAG-2 0 alors que l'argent était à MAG-2).
      const acteur = userId ? await acteurDe(userId, client) : null;
      const partout = !acteur || acteur.role === 'admin' || acteur.role === 'manager';
      const boutiques = partout ? null : await boutiquesDeVente(acteur!, client);
      let encaisseLocationId: number | null = locationId ?? null;
      let effectiveSessionCaisseId: number | null = null;
      let effectiveMagasinId: number | null = null;

      if (session_caisse_id) {
        // Session nommée par l'écran : ouverte, et d'une boutique de l'encaisseur.
        const { rows: sessRows } = await client.query(
          `SELECT s.id, s.statut, s.magasin_id, m.location_id, m.nom AS magasin_nom
             FROM sessions_caisse s JOIN magasins m ON m.id = s.magasin_id
            WHERE s.id = $1`,
          [session_caisse_id]
        );
        const sess = sessRows[0];
        if (!sess) throw businessError(404, 'Session de caisse introuvable.');
        if (sess.statut !== 'ouverte') {
          throw businessError(409, `La caisse de ${sess.magasin_nom} est clôturée : encaissez sur une caisse ouverte.`, 'CAISSE_FERMEE');
        }
        if (boutiques && !boutiques.some((b) => b.id === Number(sess.location_id))) {
          throw businessError(403, `Vous n’êtes pas affecté à ${sess.magasin_nom} : encaissez sur la caisse de votre boutique.`, 'HORS_AFFECTATION');
        }
        effectiveSessionCaisseId = Number(sess.id);
        effectiveMagasinId = Number(sess.magasin_id);
        encaisseLocationId = Number(sess.location_id);
      } else {
        if (boutiques) {
          if (boutiques.length === 0) {
            throw businessError(
              403,
              'Vous n’êtes affecté à aucune boutique : l’administrateur l’indique sur votre fiche (Utilisateurs).',
              'AUCUNE_BOUTIQUE'
            );
          }
          // Sa boutique si la facture en est ; sinon sa boutique par défaut.
          if (!boutiques.some((b) => b.id === Number(locationId))) encaisseLocationId = boutiques[0].id;
        }
        // Lot 08-D : une ancienne facture sans boutique s'encaisse dans la
        // boutique principale (comme son stock) — l'argent a toujours un tiroir.
        if (!encaisseLocationId) {
          const { rows: principale } = await client.query(
            `SELECT id FROM stock_locations
              WHERE est_principal = true AND actif = true AND location_type = 'magasin'
              ORDER BY id LIMIT 1`
          );
          if (principale[0]) encaisseLocationId = Number(principale[0].id);
        }
        if (encaisseLocationId) {
          const { rows: magRows } = await client.query(
            'SELECT id FROM magasins WHERE location_id = $1 LIMIT 1',
            [encaisseLocationId]
          );
          if (magRows.length > 0) effectiveMagasinId = magRows[0].id;
        }
        if (effectiveMagasinId) {
          const { rows: sessRows } = await client.query(
            'SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = $2 LIMIT 1',
            [effectiveMagasinId, 'ouverte']
          );
          if (sessRows.length > 0) effectiveSessionCaisseId = sessRows[0].id;
        }
      }

      const encaisseAilleurs = encaisseLocationId != null && locationId != null && Number(encaisseLocationId) !== Number(locationId);
      const nomsBoutiques = encaisseAilleurs
        ? (
            await client.query('SELECT id, nom FROM stock_locations WHERE id = ANY($1::int[])', [[encaisseLocationId, locationId]])
          ).rows.reduce((acc: Record<number, string>, r: { id: number; nom: string }) => ({ ...acc, [Number(r.id)]: r.nom }), {})
        : {};

      // Lot 08-D / 07-F : tout argent reçu entre dans la session de caisse,
      // quel que soit le mode — Wave, carte ou chèque compris. Avant, seules
      // les espèces exigeaient une caisse ouverte : un Wave reçu caisse fermée
      // n'était compté nulle part (le soir, Wave attendu ≠ Wave réel). La part
      // prise sur un acompte (`appliquer_acomptes`) ne fait entrer aucun
      // argent : seule la part directe exige la caisse (contrôle à l'étape 2).
      const exigerCaisseOuverte = async (): Promise<number> => {
        if (effectiveSessionCaisseId) return effectiveSessionCaisseId;
        const { rows: nomRows } = encaisseLocationId
          ? await client.query('SELECT nom FROM stock_locations WHERE id = $1', [encaisseLocationId])
          : { rows: [] as Array<{ nom: string }> };
        const ou = nomRows[0]?.nom ? `de ${nomRows[0].nom}` : 'de ce magasin';
        throw businessError(
          409,
          `La caisse ${ou} est fermée : ouvrez-la avant d’encaisser ${paymentMethodPhrase(methode_paiement)}.`,
          'CAISSE_FERMEE'
        );
      };
      if (!applyAcomptes) await exigerCaisseOuverte();

      // Read before any payment row moves: acompte money the invoices already
      // count (legacy state) must survive the recompute below.
      const countedAcomptes = await ClientAllocationService.countedAcompteMoney(clientId, client);

      // ── Step 1: explicit acompte application (opt-in only) ──
      let appliedFromAcomptes = 0;
      const applications: { acompte_id: number; paiement_id: number; montant: number }[] = [];

      if (applyAcomptes) {
        const { rows: acomptes } = await client.query(
          `SELECT id, montant_restant
           FROM acomptes_clients
           WHERE tiers_id = $1
             AND statut IN ('disponible','partiellement_utilise')
             AND COALESCE(deleted_at, NULL) IS NULL
             AND montant_restant > 0
           ORDER BY date_acompte ASC, id ASC
           FOR UPDATE`,
          [clientId]
        );

        // Never more than the amount entered: `montant` is the total settled.
        let remainingNeeded = Math.min(remainingDue, montantNum);
        for (const ac of acomptes) {
          if (remainingNeeded <= 0) break;
          const acRestant = parseFloat(ac.montant_restant);
          const toApply = Math.min(acRestant, remainingNeeded);
          if (toApply <= 0) continue;

          // Create paiement row for this application
          const { rows: payRows } = await client.query(
            `INSERT INTO paiements (
              facture_id, montant, methode_paiement, date_paiement,
              reference, notes, session_caisse_id, magasin_id, source, cree_par
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'acompte_application',$9)
            RETURNING id`,
            [factureId, toApply, methode_paiement, datePaiement,
              `Acompte n° ${ac.id}`, `Acompte n° ${ac.id} appliqué`,
              null, effectiveMagasinId, userId]
          );

          await client.query(
            `INSERT INTO acompte_applications (acompte_id, facture_id, paiement_id, montant, cree_par)
             VALUES ($1,$2,$3,$4,$5)`,
            [ac.id, factureId, payRows[0].id, toApply, userId]
          );

          // Ledger: credit (client paid via acompte balance)
          await client.query(
            `INSERT INTO compte_client_lignes
               (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
             VALUES ($1, 'paiement', $2, $3, 0, $4, $5, $6)`,
            [clientId, payRows[0].id, `PAI-${payRows[0].id}`, toApply,
              `Acompte n° ${ac.id} appliqué à ${facture.numero_facture}`, userId]
          );

          applications.push({ acompte_id: ac.id, paiement_id: payRows[0].id, montant: toApply });
          appliedFromAcomptes = roundMoney(appliedFromAcomptes + toApply);
          remainingNeeded = roundMoney(remainingNeeded - toApply);
        }
      }

      // ── Step 2: direct payment for the rest (all of `montant` by default) ──
      const directMontant = roundMoney(Math.max(0, montantNum - appliedFromAcomptes));
      let directPaiementId: number | null = null;
      let mouvementCaisseId: number | null = null;

      let avertissement: string | null = null;

      if (directMontant > 0) {
        const sessionEncaissement = await exigerCaisseOuverte();
        // Lu avant l'écriture : le paiement ne se trouve pas lui-même.
        avertissement = await avertissementReference(client, methode_paiement, reference);
        const { rows: payRows } = await client.query(
          `INSERT INTO paiements (
            facture_id, montant, methode_paiement, date_paiement,
            reference, notes, session_caisse_id, magasin_id, source,
            idempotency_key, cree_par
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'direct',$9,$10)
          RETURNING id, date_paiement`,
          [factureId, directMontant, methode_paiement, datePaiement,
            reference || null, notes || null,
            sessionEncaissement, effectiveMagasinId,
            idempotency_key || null, userId]
        );
        directPaiementId = payRows[0].id;

        // Le mouvement de caisse, pour tout mode (lot 08-D), avec la référence
        // de la transaction (lot 07-F). Une erreur annule le paiement.
        const mouvement = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: sessionEncaissement,
          type: 'encaissement',
          categorie: 'paiement_client',
          montant: directMontant,
          methode_paiement,
          reference_type: 'paiement',
          reference_id: directPaiementId!,
          reference_externe: referenceSaisie(reference),
          libelle: mouvementLibelle(`Paiement ${facture.numero_facture}`, facture.client_nom),
          user_id: userId || undefined,
          idempotency_key: idempotency_key ? `${idempotency_key}:mvt` : undefined,
        });

        await client.query(
          'UPDATE paiements SET mouvement_caisse_id = $1 WHERE id = $2',
          [mouvement.id, directPaiementId]
        );
        mouvementCaisseId = mouvement.id;

        // Ledger
        await client.query(
          `INSERT INTO compte_client_lignes
             (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
           VALUES ($1, 'paiement', $2, $3, 0, $4, $5, $6)`,
          [clientId, directPaiementId, `PAI-${directPaiementId}`, directMontant, notes || null, userId]
        );
      }

      await ClientAllocationService.recomputeClientAllocations(clientId, {
        transaction: client,
        acomptePoolCap: countedAcomptes,
      });

      // What the user should be told: the invoice and deposit state after the
      // recompute. Since E1 (2026-10-24) the payment stays on this invoice; only
      // a legacy overpayment of it can still flow to the client's oldest one.
      const { rows: afterRows } = await client.query(
        `SELECT f.statut, GREATEST(f.total - f.montant_paye, 0) AS reste_du,
                (SELECT COALESCE(SUM(a.montant_restant), 0) FROM acomptes_clients a
                 WHERE a.tiers_id = f.tiers_id AND a.deleted_at IS NULL
                   AND a.statut <> 'rembourse' AND a.montant_restant > 0) AS acomptes_disponibles
         FROM factures f WHERE f.id = $1`,
        [factureId]
      );
      const resteDu = roundMoney(parseFloat(afterRows[0].reste_du));
      const acomptesDisponibles = roundMoney(parseFloat(afterRows[0].acomptes_disponibles));

      // Trace dans la transaction (vente comptoir comprise) : un ROLLBACK
      // l'efface avec le paiement. La notification reste après le COMMIT.
      await AuditService.trace(client, {
        userId: userId,
        action: 'create',
        table: 'paiements',
        recordId: directPaiementId ?? applications[0]?.paiement_id ?? factureId,
        documentNumero: facture.numero_facture,
        montant: montantNum,
        magasinId: effectiveMagasinId != null ? Number(effectiveMagasinId) : null,
        apres: {
          facture_id: factureId,
          montant: montantNum,
          methode_paiement,
          applique_depuis_acomptes: appliedFromAcomptes,
          direct_montant: directMontant,
          ...(reference ? { reference } : {}),
        },
      });

      const afterCommit = async () => {
      // Notification après COMMIT, non bloquante (cf. FactureService.create).
      NotificationService.safely(() =>
        NotificationService.paymentReceived({
          facture_numero: factureRows[0].numero_facture,
          montant: montantNum,
          methode: methode_paiement,
        })
      );
      };

      const result: CreatePaiementResult = {
        facture_id: factureId,
        numero_facture: facture.numero_facture,
        montant_recu: montantNum,
        applique_depuis_acomptes: appliedFromAcomptes,
        applications,
        direct_paiement_id: directPaiementId,
        direct_montant: directMontant,
        methode_paiement,
        session_caisse_id: directPaiementId ? effectiveSessionCaisseId : null,
        avertissement,
        mouvement_caisse_id: mouvementCaisseId,
        encaisse_en_caisse: mouvementCaisseId !== null,
        reste_du: resteDu,
        statut_facture: afterRows[0].statut,
        acomptes_disponibles: acomptesDisponibles,
        message:
          describePayment({
            direct: directMontant,
            applied: appliedFromAcomptes,
            methode: methode_paiement,
            resteDu,
          }) +
          (encaisseAilleurs && directMontant > 0
            ? ` Encaissé à ${nomsBoutiques[Number(encaisseLocationId)]} pour une facture de ${nomsBoutiques[Number(locationId)]}.`
            : ''),
        encaisse_location_id: encaisseLocationId,
      };
      return { result, afterCommit };
    }
  }

  /**
   * Update a payment (triggers FIFO reallocation). Financial fields are only
   * editable when the payment has no caisse movement and is not an acompte
   * application; the target period(s) must be open.
   */
  async update(id: number, input: UpdatePaiementInput, userId: number | null = null): Promise<void> {
    const { montant, methode_paiement, reference, notes, date_paiement } = input;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: existingPayment } = await client.query(
        `SELECT p.*, f.tiers_id, f.numero_facture
         FROM paiements p
         JOIN factures f ON f.id = p.facture_id
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [id]
      );

      if (existingPayment.length === 0) {
        throw businessError(404, 'Paiement non trouvé');
      }

      const payment = existingPayment[0];

      if (montant !== undefined && montant <= 0) {
        throw businessError(400, 'Le montant doit être supérieur à 0');
      }

      // Lot 05-B : la déduction d'un avoir n'est pas un paiement saisi ; elle
      // se défait en annulant l'avoir.
      if (payment.avoir_id) {
        throw businessError(409, 'Déduction d’un avoir : annulez l’avoir, pas ce paiement.', 'PAIEMENT_AVOIR');
      }

      const changesFinancials =
        montant !== undefined || methode_paiement !== undefined || date_paiement !== undefined;

      if (changesFinancials) {
        // An acompte-application line mirrors an acompte_applications ledger row;
        // editing its amount would desynchronize the acompte balance.
        if (payment.source === 'acompte_application') {
          throw businessError(409, 'Paiement issu d\'un acompte — modifiez l\'acompte, pas ce paiement');
        }
        // A caisse-linked payment already produced a till movement at the original
        // amount; supprimer puis recréer keeps the till consistent.
        if (payment.mouvement_caisse_id) {
          throw businessError(409, 'Paiement lié à un mouvement de caisse — supprimez puis recréez le paiement');
        }

        // Closed accounting periods are immutable (original date and, if moved, the new one)
        await checkPeriodIsOpen(new Date(payment.date_paiement), client);
        if (date_paiement) {
          await checkPeriodIsOpen(new Date(date_paiement), client);
        }

        // New amount must not exceed the facture's remaining due (old amount released)
        if (montant !== undefined) {
          const { rows: factureRows } = await client.query(
            `SELECT GREATEST(total - montant_paye, 0) AS remaining
             FROM factures WHERE id = $1 FOR UPDATE`,
            [payment.facture_id]
          );
          const available = parseFloat(factureRows[0].remaining) + parseFloat(payment.montant);
          if (Number(montant) > available + 0.005) {
            throw businessError(422, `Montant (${montant}) dépasse le reste dû (${available})`);
          }
        }
      }

      // Before the row moves (D3: editing a payment never spends a deposit).
      const countedAcomptes = await ClientAllocationService.countedAcompteMoney(payment.tiers_id, client);
      const renduAvant = await argentRenduParVente(client, payment.tiers_id);

      await client.query(
        `UPDATE paiements SET
          montant = COALESCE($1, montant),
          methode_paiement = COALESCE($2, methode_paiement),
          reference = COALESCE($3, reference),
          notes = COALESCE($4, notes),
          date_paiement = COALESCE($5, date_paiement)
         WHERE id = $6`,
        [montant, methode_paiement, reference, notes, date_paiement, id]
      );

      await ClientAllocationService.recomputeClientAllocations(payment.tiers_id, {
        transaction: client,
        acomptePoolCap: countedAcomptes,
      });
      // Lot 05-B : l'argent déjà rendu par les avoirs d'une vente reste reçu.
      refuserArgentRenduDepasse(renduAvant, await argentRenduParVente(client, payment.tiers_id));

      // Trace dans la transaction : seuls les champs envoyés et changés.
      const envoyes = (['montant', 'methode_paiement', 'reference', 'notes', 'date_paiement'] as const).filter(
        (c) => input[c] !== undefined && input[c] !== null
      );
      const changes = champsChanges(payment, input, [...envoyes]);
      if (changes) {
        await AuditService.trace(client, {
          userId: userId,
          action: 'update',
          table: 'paiements',
          recordId: id,
          documentNumero: payment.numero_facture,
          montant: montant !== undefined ? Number(montant) : parseFloat(payment.montant),
          magasinId: payment.magasin_id != null ? Number(payment.magasin_id) : null,
          avant: changes.avant,
          apres: changes.apres,
        });
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Delete a payment (triggers FIFO reallocation). Reverses the caisse
   * movement into its (still open) session and writes a ledger reversal.
   */
  async delete(id: number, userId: number | null): Promise<void> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: existingPayment } = await client.query(
        `SELECT p.*, f.tiers_id, f.numero_facture,
                (SELECT ${tiersNomSql('t')} FROM tiers t WHERE t.id = f.tiers_id) AS client_nom
         FROM paiements p
         JOIN factures f ON f.id = p.facture_id
         WHERE p.id = $1
         FOR UPDATE OF p`,
        [id]
      );

      if (existingPayment.length === 0) {
        throw businessError(404, 'Paiement non trouvé');
      }

      const payment = existingPayment[0];

      // acompte_applications.paiement_id is ON DELETE SET NULL: deleting this row
      // would leave the acompte consumed while the facture becomes unpaid.
      if (payment.source === 'acompte_application') {
        throw businessError(409, 'Paiement issu d\'un acompte — annulez l\'application d\'acompte, pas ce paiement');
      }

      // Lot 05-B : la déduction d'un avoir se défait en annulant l'avoir.
      if (payment.avoir_id) {
        throw businessError(409, 'Déduction d’un avoir : annulez l’avoir, pas ce paiement.', 'PAIEMENT_AVOIR');
      }

      // Closed accounting periods are immutable
      await checkPeriodIsOpen(new Date(payment.date_paiement), client);

      // Before the row goes (D3): deleting a payment reopens the invoice, and an
      // available deposit must not silently fill the gap.
      const countedAcomptes = await ClientAllocationService.countedAcompteMoney(payment.tiers_id, client);
      const renduAvant = await argentRenduParVente(client, payment.tiers_id);

      // Reverse the till movement so the caisse balance stays true. Only an
      // open session can absorb the reversal — a closed one has been counted.
      if (payment.mouvement_caisse_id) {
        const { rows: mvtRows } = await client.query(
          `SELECT m.session_caisse_id, s.statut AS session_statut
           FROM mouvements_caisse m
           JOIN sessions_caisse s ON s.id = m.session_caisse_id
           WHERE m.id = $1`,
          [payment.mouvement_caisse_id]
        );
        if (mvtRows.length > 0) {
          if (mvtRows[0].session_statut !== 'ouverte') {
            throw businessError(409, 'Paiement lié à une session de caisse fermée — suppression impossible');
          }
          // Lot 23-C : un contre-mouvement du paiement (même catégorie, lié à
          // son mouvement), plus un faux « remboursement client » : la caisse
          // et `ChiffresService` disent le même encaissé ce jour-là.
          const inverse = await caisseMagasinService.enregistrerMouvement(client, {
            session_caisse_id: mvtRows[0].session_caisse_id,
            type: 'decaissement',
            categorie: 'paiement_client',
            montant: parseFloat(payment.montant),
            methode_paiement: payment.methode_paiement,
            reference_type: 'paiement',
            reference_id: payment.id,
            reverses_mouvement_id: Number(payment.mouvement_caisse_id),
            libelle: mouvementLibelle(`Annulation paiement ${payment.numero_facture}`, payment.client_nom),
            user_id: userId || undefined,
          });
          await client.query('UPDATE mouvements_caisse SET reversed_by_mouvement_id = $1 WHERE id = $2', [
            inverse.id,
            payment.mouvement_caisse_id,
          ]);
        }
      }

      // Customer ledger: reversal debit entry for payment deletion
      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'ajustement', $2, $3, $4, 0, $5, $6)`,
        [
          payment.tiers_id,
          payment.id,
          `ANNUL-PAI-${payment.id}`,
          payment.montant,
          `Annulation paiement PAI-${payment.id}`,
          userId,
        ]
      );

      await client.query('DELETE FROM paiements WHERE id = $1', [id]);

      await ClientAllocationService.recomputeClientAllocations(payment.tiers_id, {
        transaction: client,
        acomptePoolCap: countedAcomptes,
      });
      // Lot 05-B : l'argent déjà rendu par les avoirs d'une vente reste reçu.
      refuserArgentRenduDepasse(renduAvant, await argentRenduParVente(client, payment.tiers_id));

      // Trace dans la transaction, avec ce qu'était le paiement.
      await AuditService.trace(client, {
        userId: userId,
        action: 'delete',
        table: 'paiements',
        recordId: id,
        documentNumero: payment.numero_facture,
        montant: parseFloat(payment.montant),
        magasinId: payment.magasin_id != null ? Number(payment.magasin_id) : null,
        avant: { facture_id: payment.facture_id, montant: payment.montant, methode_paiement: payment.methode_paiement },
      });

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      logger.debug({ err: error, paiementId: id }, 'Suppression paiement annulée');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 08-K : « Changer le mode » d'un paiement (gérant, admin), motif
   * obligatoire, sans rien effacer.
   *
   * - Sa session de caisse est ouverte : son mouvement est contre-passé (même
   *   mode que lui, `reverses_mouvement_id`) et un nouveau est écrit avec le
   *   bon mode ; le paiement pointe vers le nouveau. Une sortie d'espèces
   *   au-delà du tiroir reste refusée (l'argent n'y est plus).
   * - Sa journée est close : jamais de réouverture. Deux mouvements de
   *   catégorie `correction` (l'ancien mode sort, le nouveau entre) vont dans
   *   la session ouverte de la boutique, liés au mouvement d'origine ; ils ne
   *   touchent ni les espèces attendues ni les totaux du jour, et la session
   *   close garde son écart avec l'écart corrigé à côté (`ecart_corrige`).
   */
  async changerMode(
    id: number,
    input: { methode_paiement: PaymentMethod; motif: string; userId: number | null }
  ): Promise<{ paiement_id: number; ancien_mode: string; nouveau_mode: string; session_close: boolean; ecart_corrige: number | null; message: string }> {
    const motif = input.motif?.trim() || '';
    if (motif.length < 3) throw businessError(422, 'Indiquez pourquoi le mode change.', 'MOTIF_REQUIS');
    const nouveau = input.methode_paiement;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: [paiement] } = await client.query(
        `SELECT p.*, f.numero_facture, f.statut AS facture_statut,
                (SELECT ${tiersNomSql('t')} FROM tiers t WHERE t.id = f.tiers_id) AS client_nom
           FROM paiements p JOIN factures f ON f.id = p.facture_id
          WHERE p.id = $1 FOR UPDATE OF p`,
        [id]
      );
      if (!paiement || paiement.deleted_at) throw businessError(404, 'Paiement non trouvé');
      if (paiement.source !== 'direct' || paiement.avoir_id) {
        throw businessError(409, 'Seul un paiement reçu se corrige ainsi (ni acompte appliqué, ni avoir déduit).', 'PAIEMENT_NON_CORRIGEABLE');
      }
      if (!paiement.mouvement_caisse_id) {
        throw businessError(409, 'Ce paiement n’est pas passé par la caisse : il ne se corrige pas ici.', 'PAIEMENT_HORS_CAISSE');
      }
      const ancien: PaymentMethod = paiement.methode_paiement;
      if (ancien === nouveau) {
        throw businessError(422, `Ce paiement est déjà enregistré ${paymentMethodPhrase(nouveau)}.`, 'MODE_INCHANGE');
      }
      await checkPeriodIsOpen(new Date(paiement.date_paiement), client);
      const montant = parseFloat(paiement.montant);

      const { rows: [origine] } = await client.query(
        `SELECT m.id, m.session_caisse_id, s.statut AS session_statut, s.magasin_id, s.ecart
           FROM mouvements_caisse m JOIN sessions_caisse s ON s.id = m.session_caisse_id
          WHERE m.id = $1`,
        [paiement.mouvement_caisse_id]
      );
      if (!origine) throw businessError(409, 'Le mouvement de caisse de ce paiement est introuvable.', 'PAIEMENT_HORS_CAISSE');
      const libelle = mouvementLibelle(`Paiement ${paiement.numero_facture}`, paiement.client_nom);

      let sessionClose = false;
      let ecartCorrige: number | null = null;

      if (origine.session_statut === 'ouverte') {
        const inverse = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: origine.session_caisse_id,
          type: 'decaissement',
          categorie: 'paiement_client',
          montant,
          methode_paiement: ancien,
          reference_type: 'paiement',
          reference_id: id,
          reverses_mouvement_id: Number(origine.id),
          libelle: `${libelle} — mode corrigé (${motif})`.slice(0, 255),
          user_id: input.userId ?? undefined,
        });
        await client.query('UPDATE mouvements_caisse SET reversed_by_mouvement_id = $1 WHERE id = $2', [inverse.id, origine.id]);
        const remplace = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: origine.session_caisse_id,
          type: 'encaissement',
          categorie: 'paiement_client',
          montant,
          methode_paiement: nouveau,
          reference_type: 'paiement',
          reference_id: id,
          reference_externe: paiement.reference ?? null,
          libelle,
          user_id: input.userId ?? undefined,
        });
        await client.query('UPDATE paiements SET methode_paiement = $1, mouvement_caisse_id = $2 WHERE id = $3', [
          nouveau,
          remplace.id,
          id,
        ]);
      } else {
        // Journée close : la correction va dans la session ouverte de la même
        // boutique, sans toucher aux espèces ni aux totaux du jour.
        sessionClose = true;
        const { rows: [ouverte] } = await client.query(
          `SELECT s.id, m.nom AS magasin_nom FROM magasins m
             LEFT JOIN sessions_caisse s ON s.magasin_id = m.id AND s.statut = 'ouverte'
            WHERE m.id = $1`,
          [origine.magasin_id]
        );
        if (!ouverte?.id) {
          throw businessError(
            409,
            `La journée de ce paiement est close : ouvrez la caisse de ${ouverte?.magasin_nom ?? 'la boutique'} pour y enregistrer la correction.`,
            'CAISSE_FERMEE'
          );
        }
        const sortie = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: Number(ouverte.id),
          type: 'decaissement',
          categorie: 'correction',
          montant,
          methode_paiement: ancien,
          reference_type: 'paiement',
          reference_id: id,
          reverses_mouvement_id: Number(origine.id),
          libelle: `Correction ${paiement.numero_facture} (journée close) : n’était pas ${paymentMethodPhrase(ancien)} — ${motif}`.slice(0, 255),
          user_id: input.userId ?? undefined,
        });
        await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: Number(ouverte.id),
          type: 'encaissement',
          categorie: 'correction',
          montant,
          methode_paiement: nouveau,
          reference_type: 'paiement',
          reference_id: id,
          reverses_mouvement_id: Number(origine.id),
          reference_externe: paiement.reference ?? null,
          libelle: `Correction ${paiement.numero_facture} (journée close) : reçu ${paymentMethodPhrase(nouveau)} — ${motif}`.slice(0, 255),
          user_id: input.userId ?? undefined,
        });
        await client.query(
          'UPDATE mouvements_caisse SET reversed_by_mouvement_id = COALESCE(reversed_by_mouvement_id, $1) WHERE id = $2',
          [sortie.id, origine.id]
        );
        await client.query('UPDATE paiements SET methode_paiement = $1 WHERE id = $2', [nouveau, id]);

        // L'écart corrigé de la journée close : ses espèces attendues
        // changent de ce que ses corrections font entrer ou sortir en espèces.
        const { rows: [effet] } = await client.query(
          `SELECT COALESCE(SUM(CASE WHEN c.type = 'encaissement' THEN c.montant ELSE -c.montant END), 0) AS especes
             FROM mouvements_caisse c
             JOIN mouvements_caisse o ON o.id = c.reverses_mouvement_id
            WHERE c.categorie = 'correction' AND c.methode_paiement = 'espece'
              AND o.session_caisse_id = $1`,
          [origine.session_caisse_id]
        );
        const { rows: [corrigee] } = await client.query(
          `UPDATE sessions_caisse SET ecart_corrige = ROUND(ecart - $2::numeric, 2)
            WHERE id = $1 RETURNING ecart_corrige`,
          [origine.session_caisse_id, parseFloat(effet.especes)]
        );
        ecartCorrige = corrigee?.ecart_corrige != null ? parseFloat(corrigee.ecart_corrige) : null;
      }

      await AuditService.trace(client, {
        userId: input.userId,
        action: 'changer_mode',
        table: 'paiements',
        recordId: id,
        documentNumero: paiement.numero_facture,
        montant,
        motif,
        magasinId: origine.magasin_id,
        avant: { methode_paiement: ancien },
        apres: { methode_paiement: nouveau, session_close: sessionClose, ecart_corrige: ecartCorrige },
      });

      await client.query('COMMIT');
      return {
        paiement_id: id,
        ancien_mode: ancien,
        nouveau_mode: nouveau,
        session_close: sessionClose,
        ecart_corrige: ecartCorrige,
        message: sessionClose
          ? `Mode corrigé : ${formatMontantFcfa(montant)} reçus ${paymentMethodPhrase(nouveau)}. La journée close garde son écart${
              ecartCorrige !== null ? ` ; écart corrigé : ${formatMontantFcfa(ecartCorrige)}` : ''
            }.`
          : `Mode corrigé : ${formatMontantFcfa(montant)} reçus ${paymentMethodPhrase(nouveau)}.`,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const paiementService = new PaiementService();
