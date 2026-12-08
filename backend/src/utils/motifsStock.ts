/**
 * Lot 12-D : motifs d'une correction de stock (`mouvements_stock.motif_code`).
 * « inventaire » est écrit par la validation d'un inventaire, « manquant au
 * transfert » par la réception d'un transfert (lot 13-E) : jamais saisis.
 */
export const MOTIFS_CORRECTION = ['casse', 'vol', 'perime', 'erreur', 'consommation', 'don', 'trouve'] as const;
export type MotifCorrection = (typeof MOTIFS_CORRECTION)[number];
export type MotifMouvement = MotifCorrection | 'inventaire' | 'manquant_transfert';

/** Motifs qui retirent du stock (une perte). */
export const MOTIFS_SORTIE: readonly MotifCorrection[] = ['casse', 'vol', 'perime', 'consommation', 'don'];

export const MOTIF_LIBELLES: Record<MotifMouvement, string> = {
  casse: 'Casse',
  vol: 'Vol',
  perime: 'Périmé',
  erreur: 'Erreur de saisie',
  consommation: 'Consommation interne',
  don: 'Don',
  trouve: 'Article retrouvé',
  inventaire: 'Inventaire',
  manquant_transfert: 'Manquant au transfert',
};

/**
 * Le sens d'un motif : une casse ne fait pas monter le stock, un article
 * retrouvé ne le fait pas baisser. Renvoie le message de refus, ou null.
 */
export function refusSensMotif(motif: string | null | undefined, delta: number): string | null {
  if (!motif || delta === 0) return null;
  const libelle = MOTIF_LIBELLES[motif as MotifMouvement] ?? motif;
  if ((MOTIFS_SORTIE as readonly string[]).includes(motif) && delta > 0) {
    return `« ${libelle} » retire du stock : ce mouvement en ajouterait. Choisissez « Erreur de saisie » ou « Article retrouvé ».`;
  }
  if (motif === 'trouve' && delta < 0) {
    return `« ${libelle} » ajoute du stock : ce mouvement en retirerait. Choisissez un motif de sortie ou « Erreur de saisie ».`;
  }
  return null;
}
