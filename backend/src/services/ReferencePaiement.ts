import { libelleModePaiement } from './NotificationService';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Référence d'une transaction telle qu'elle s'écrit : sans espaces autour, `null` si vide. */
export function referenceSaisie(reference?: string | null): string | null {
  const r = typeof reference === 'string' ? reference.trim() : '';
  return r ? r : null;
}

/**
 * Lot 07-F : la même référence (même mode, sans la casse ni les espaces
 * autour) a-t-elle déjà servi dans les dernières 24 heures, sur un paiement
 * de facture ou un acompte client ? Un numéro de transaction Wave ou Orange
 * ne paie qu'une fois : le revoir signale une saisie en double ou un reçu
 * présenté deux fois. Jamais un refus (question 7 : la référence reste
 * facultative) — un avertissement que l'écran affiche.
 *
 * À appeler AVANT d'écrire la nouvelle pièce : elle ne se trouve pas elle-même.
 */
export async function avertissementReference(
  q: Queryable,
  methode: string,
  reference?: string | null
): Promise<string | null> {
  const ref = referenceSaisie(reference);
  if (!ref) return null;
  const { rows } = await q.query(
    `SELECT piece, quand FROM (
       SELECT f.numero_facture AS piece, p.date_paiement AS quand
         FROM paiements p
         JOIN factures f ON f.id = p.facture_id
        WHERE p.methode_paiement = $1
          AND lower(btrim(p.reference)) = lower($2)
          AND p.deleted_at IS NULL
          AND p.source = 'direct'
          AND p.date_paiement >= LOCALTIMESTAMP - INTERVAL '24 hours'
       UNION ALL
       SELECT 'l’acompte ACO-' || a.id AS piece, a.date_acompte AS quand
         FROM acomptes_clients a
        WHERE a.methode_paiement = $1
          AND lower(btrim(a.reference_number)) = lower($2)
          AND a.deleted_at IS NULL
          AND a.date_acompte >= LOCALTIMESTAMP - INTERVAL '24 hours'
     ) deja
     ORDER BY quand DESC
     LIMIT 1`,
    [methode, ref]
  );
  if (rows.length === 0) return null;
  const quand = new Date(rows[0].quand);
  const heure = Number.isNaN(quand.getTime())
    ? ''
    : ` à ${String(quand.getHours()).padStart(2, '0')} h ${String(quand.getMinutes()).padStart(2, '0')}`;
  return `La référence ${libelleModePaiement(methode)} « ${ref} » a déjà servi${heure} pour ${rows[0].piece}. Vérifiez qu’il ne s’agit pas du même paiement.`;
}
