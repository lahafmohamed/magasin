/**
 * Correspondance sans ambiguïté d'une saisie de produit : code-barres exact,
 * puis référence exacte (casse ignorée). Partagée par `ProductCombobox` et la
 * douchette de la vente comptoir (lot 07-D) : jamais « le seul résultat
 * approchant ».
 */
export function exactMatch<P extends { code_barre?: string | null; reference?: string | null }>(
  results: P[],
  query: string
): P | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const byBarcode = results.find((p) => p.code_barre && p.code_barre === q);
  if (byBarcode) return byBarcode;
  const lower = q.toLocaleLowerCase('fr-FR');
  return results.find((p) => p.reference && p.reference.toLocaleLowerCase('fr-FR') === lower);
}
