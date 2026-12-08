import { useEffect, useState } from 'react';
import { produitService, type StockEmplacement } from '@/services/api';
import { formatNumber } from '@/utils/format';

/**
 * « 12 à Vridi, 3 à Dépôt central » : le stock du produit dans les autres
 * emplacements, le plus fourni d'abord (au plus trois). Vide s'il n'y en a pas.
 */
export function stockAilleursTexte(rows: StockEmplacement[], ici: number | null | undefined): string {
  const autres = rows.filter((r) => r.location_id !== ici && r.quantite > 0);
  return autres
    .slice(0, 3)
    .map((r) => `${formatNumber(r.quantite)} à ${r.nom}`)
    .concat(autres.length > 3 ? ['…'] : [])
    .join(', ');
}

/**
 * Lot 07-C : sous une ligne de vente qui dépasse le stock du magasin, dire où
 * l'article se trouve ailleurs. Chargé à l'affichage ; un échec ne montre rien
 * (la ligne garde son message de stock insuffisant).
 */
export function StockAilleurs({ produitId, ici }: { produitId: number; ici: number | null | undefined }) {
  const [texte, setTexte] = useState<string | null>(null);

  useEffect(() => {
    let actif = true;
    produitService
      .getStockEmplacements(produitId)
      .then((rows) => {
        if (actif) setTexte(stockAilleursTexte(rows, ici));
      })
      .catch(() => {
        if (actif) setTexte(null);
      });
    return () => {
      actif = false;
    };
  }, [produitId, ici]);

  if (texte === null) return null;
  return <>{texte ? `Ailleurs : ${texte}.` : 'Aucun autre emplacement n’en a.'}</>;
}
