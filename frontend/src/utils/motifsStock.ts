/**
 * Motifs d'un mouvement de stock (`mouvements_stock.motif_code`, lot 12-D) :
 * une seule liste de libellés pour « Ajuster » et le rapport « Pertes et
 * écarts » (lots 15-D, 12-F). `sans_motif` : une perte d'avant le lot 12-D,
 * qui n'avait pas de motif.
 */
export const MOTIF_STOCK_LABELS: Record<string, string> = {
  casse: 'Casse',
  vol: 'Vol',
  perime: 'Périmé',
  erreur: 'Erreur de saisie',
  consommation: 'Consommation interne',
  don: 'Don',
  trouve: 'Article retrouvé',
  inventaire: 'Inventaire',
  manquant_transfert: 'Manquant au transfert',
  sans_motif: 'Perte sans motif',
};

/** Libellé d'un motif ; un code inconnu est rendu tel quel. */
export function motifStockLabel(code: string | null | undefined): string {
  if (!code) return MOTIF_STOCK_LABELS.sans_motif;
  return MOTIF_STOCK_LABELS[code] ?? code;
}
