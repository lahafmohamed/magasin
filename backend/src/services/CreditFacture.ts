import type { PoolClient } from 'pg';
import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';

type Requetable = Pick<PoolClient, 'query'>;

/**
 * Lot 05-A/1 : ce qu'une facture a déjà crédité, et ce qu'elle peut encore
 * créditer — la seule définition, lue par le retour, l'avoir, la fiche de la
 * facture (`GET /factures/:id`) et `verifier-base.mjs` (même requête).
 *
 * Crédité = avoirs actifs (ni annulés ni supprimés) dont la facture d'origine
 *           est F
 *         + lignes sur F des retours non annulés qui n'ont pas encore leur avoir
 *           sur F : l'avoir d'un retour vaut le retour, il est donc compté dès
 *           le retour (sinon un avoir libre pris entre-temps passerait, et
 *           l'avoir du retour approuvé deviendrait impossible).
 * Reste créditable = total de F − crédité, jamais négatif.
 *
 * Un ancien retour à plusieurs factures (son avoir n'a pas de facture
 * d'origine) compte ses lignes sur chacune de ses factures.
 */
export const CREDITE_SUR_FACTURE_SQL = (facture: string, exclureRetour = 'NULL') => `
  COALESCE((SELECT SUM(fa.total) FROM factures_avoir fa
             WHERE fa.facture_origine_id = ${facture}
               AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule'), 0)
+ COALESCE((SELECT SUM(rl.total_ligne) FROM retour_lignes rl
              JOIN retours r ON r.id = rl.retour_id
             WHERE rl.facture_id = ${facture}
               AND r.statut IS DISTINCT FROM 'annule'
               AND r.id IS DISTINCT FROM ${exclureRetour}
               AND NOT EXISTS (SELECT 1 FROM factures_avoir fa
                                WHERE fa.retour_id = r.id AND fa.facture_origine_id = ${facture}
                                  AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule')), 0)`;

export interface CreditFacture {
  facture_id: number;
  numero_facture: string;
  statut: string;
  total: number;
  /** Avoirs actifs + retours en cours sur cette facture. */
  montant_credite: number;
  /** total − crédité, jamais négatif. */
  reste_creditable: number;
}

/**
 * Le crédit d'une facture. `exclureRetourId` : retour dont la part ne compte
 * pas (son avoir est en train d'être créé, ou il est en train d'être
 * approuvé et le montant demandé est le sien).
 */
export async function creditFacture(
  db: Requetable,
  factureId: number,
  options: { exclureRetourId?: number | null } = {}
): Promise<CreditFacture | null> {
  const { rows } = await db.query(
    `SELECT f.id, f.numero_facture, f.statut, f.total,
            ${CREDITE_SUR_FACTURE_SQL('f.id', '$2::int')} AS credite
       FROM factures f
      WHERE f.id = $1 AND f.deleted_at IS NULL`,
    [factureId, options.exclureRetourId ?? null]
  );
  const f = rows[0];
  if (!f) return null;
  const total = Number(f.total) || 0;
  const credite = Number(f.credite) || 0;
  return {
    facture_id: Number(f.id),
    numero_facture: f.numero_facture,
    statut: f.statut,
    total,
    montant_credite: credite,
    reste_creditable: Math.max(total - credite, 0),
  };
}

/** Une facture annulée ne reçoit ni retour ni avoir (D2). */
export function refuserFactureAnnulee(
  facture: { numero_facture: string; statut: string },
  piece: 'retour' | 'avoir' | 'approbation'
): void {
  if (facture.statut !== 'annulee') return;
  const suite = {
    retour: 'on n’y fait pas de retour.',
    avoir: 'on n’y fait pas d’avoir.',
    approbation: 'ce retour ne peut pas être approuvé. Annulez le retour.',
  }[piece];
  throw businessError(422, `La facture ${facture.numero_facture} est annulée : ${suite}`, 'FACTURE_ANNULEE', {
    numero_facture: facture.numero_facture,
  });
}

/**
 * Refuse (422 `CREDIT_DEPASSE_FACTURE`) un retour ou un avoir qui ferait
 * créditer la facture de plus que son total (D3). À appeler la facture
 * verrouillée (`FOR UPDATE`) : deux avoirs simultanés se suivent, le second
 * voit le premier.
 */
export async function exigerCreditPossible(
  db: Requetable,
  factureId: number,
  montant: number,
  options: { exclureRetourId?: number | null; piece: 'retour' | 'avoir' }
): Promise<CreditFacture> {
  const credit = await creditFacture(db, factureId, options);
  if (!credit) throw businessError(404, 'Facture introuvable.');
  if (credit.montant_credite + montant <= credit.total) return credit;
  const cette = options.piece === 'retour' ? 'ce retour' : 'cet avoir';
  const details = {
    numero_facture: credit.numero_facture,
    total_facture: credit.total,
    montant_credite: credit.montant_credite,
    reste_creditable: credit.reste_creditable,
    montant,
  };
  const message =
    credit.reste_creditable <= 0
      ? `La facture ${credit.numero_facture} est déjà entièrement créditée ` +
        `(${formatMontantFcfa(credit.montant_credite)} pour ${formatMontantFcfa(credit.total)}) : ` +
        `${cette} de ${formatMontantFcfa(montant)} dépasserait la vente.`
      : `La facture ${credit.numero_facture} ne peut plus être créditée que de ` +
        `${formatMontantFcfa(credit.reste_creditable)} (${formatMontantFcfa(credit.total)}, dont ` +
        `${formatMontantFcfa(credit.montant_credite)} déjà crédités) : ${cette} en vaut ${formatMontantFcfa(montant)}.`;
  throw businessError(422, message, 'CREDIT_DEPASSE_FACTURE', details);
}

/**
 * Verrouille les factures d'un retour, dans l'ordre du moteur d'imputation
 * (`date_facture, id`) : la facture d'abord, puis le retour, puis l'avoir —
 * le même ordre partout, sinon deux gestes croisés s'attendent l'un l'autre.
 */
export async function verrouillerFacturesDuRetour(
  db: Requetable,
  retourId: number
): Promise<Array<{ id: number; numero_facture: string; statut: string; total: number; part_retour: number }>> {
  const { rows } = await db.query(
    `SELECT f.id, f.numero_facture, f.statut, f.total
       FROM factures f
      WHERE f.id IN (SELECT rl.facture_id FROM retour_lignes rl WHERE rl.retour_id = $1)
      ORDER BY f.date_facture, f.id
        FOR UPDATE`,
    [retourId]
  );
  const { rows: parts } = await db.query(
    `SELECT facture_id, COALESCE(SUM(total_ligne), 0) AS part FROM retour_lignes WHERE retour_id = $1 GROUP BY facture_id`,
    [retourId]
  );
  const partDe = new Map(parts.map((p: { facture_id: number; part: string }) => [Number(p.facture_id), Number(p.part) || 0]));
  return rows.map((f: { id: number; numero_facture: string; statut: string; total: string }) => ({
    id: Number(f.id),
    numero_facture: f.numero_facture,
    statut: f.statut,
    total: Number(f.total) || 0,
    part_retour: partDe.get(Number(f.id)) ?? 0,
  }));
}
