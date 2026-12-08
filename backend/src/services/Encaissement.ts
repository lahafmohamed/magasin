/**
 * Lot 05-B (D7) — seule définition d'un encaissement parmi les lignes de
 * `paiements` : de l'argent reçu d'un client.
 *
 * Ne le sont pas, bien qu'elles règlent une facture :
 * - la déduction d'un avoir (`avoir_id`, mode et origine « avoir ») ;
 * - l'application d'un acompte né d'un avoir (ancienne imputation, d'avant le
 *   lot) ou d'une compensation : aucun argent n'est entré.
 *
 * Même règle que `argent_recu_facture()` (migration 137), qui borne les
 * remboursements d'avoir. Lue par les statistiques d'encaissement
 * (`/paiements/stats`, accueil) et l'audit de caisse.
 */
export function encaissementSql(alias = 'p'): string {
  return `(${alias}.avoir_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM acompte_applications aa_enc
                             JOIN acomptes_clients a_enc ON a_enc.id = aa_enc.acompte_id
                            WHERE aa_enc.paiement_id = ${alias}.id
                              AND (a_enc.avoir_id IS NOT NULL OR a_enc.methode_paiement = 'compensation')))`;
}
