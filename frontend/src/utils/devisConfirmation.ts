import { toast } from 'sonner';
import type { PrixChangeDevis, ResultatStatutDevis } from '@/services/api';
import { toNumber } from '@/utils/format';

/** Ligne d'un devis lue par `GET /devis/:id` : son prix et celui du catalogue aujourd'hui. */
export interface LignePrixDevis {
  id?: number;
  produit_id?: number | null;
  produit_nom?: string | null;
  description?: string | null;
  prix_unitaire: number | string;
  prix_catalogue?: number | string | null;
}

/** Lot 01-A : les lignes dont le catalogue a changé le prix depuis le devis. */
export function prixChangesDesLignes(lignes: LignePrixDevis[] | null | undefined): PrixChangeDevis[] {
  return (lignes ?? []).flatMap((l) => {
    const catalogue = toNumber(l.prix_catalogue);
    const prixDevis = toNumber(l.prix_unitaire) ?? 0;
    if (catalogue === null || l.produit_id == null || catalogue === prixDevis) return [];
    return [
      {
        ligne_id: l.id ?? null,
        produit_id: l.produit_id,
        produit_nom: l.produit_nom ?? l.description ?? null,
        prix_devis: prixDevis,
        prix_catalogue: catalogue,
      },
    ];
  });
}

/** Prix changés portés par un refus 409 `DEVIS_EXPIRE`, s'il y en a. */
export function prixChangesDeLErreur(error: unknown): PrixChangeDevis[] | undefined {
  const liste = (error as { response?: { data?: { prix_changes?: unknown } } } | null)?.response?.data?.prix_changes;
  return Array.isArray(liste) ? (liste as PrixChangeDevis[]) : undefined;
}

/**
 * Lot 01-A : annonce une confirmation de devis. Quand un bon de ce devis
 * serait refusé aujourd'hui (crédit), le message le dit et ne propose pas
 * « Livrer » ; sinon « Livrer » est proposé si le rôle peut ouvrir le bon.
 */
export function annoncerConfirmation(
  numero: string,
  resultat: ResultatStatutDevis | null | undefined,
  livrer?: () => void
): void {
  if (resultat?.avertissement) {
    toast.warning(`Devis ${numero} confirmé`, { description: resultat.avertissement, duration: 12000 });
    return;
  }
  toast.success(`Devis ${numero} confirmé`, livrer ? { action: { label: 'Livrer', onClick: livrer } } : undefined);
}
