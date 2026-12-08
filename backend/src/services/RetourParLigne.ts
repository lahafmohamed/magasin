/**
 * Lot 05-A/2 — on ne rend que ce qui a été vendu, ligne par ligne.
 *
 * Une ligne de retour rend une ligne de facture (`retour_lignes.document_ligne_id`).
 * Le rendu de chaque ligne vient de `retours_par_ligne()` (migration 134), seule
 * définition, lue aussi par `GET /factures/:id` et `scripts/verifier-base.mjs`.
 *
 * Le montant rendu est celui de la ligne vendue : son total, moins sa part de
 * la remise globale d'une facture d'avant le lot 03-B (répartie au plus fort
 * reste, la somme des lignes fait le total de la facture), au prorata des
 * unités, au franc, par arrondi cumulé sur les unités déjà rendues de la ligne.
 * Une ligne rendue en entier rend son montant au franc inférieur : une
 * facture ne se crédite jamais au-delà de son total par les arrondis.
 */
import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { arrondiFranc, repartirRemise, roundMoney } from './PricingService';

type Db = Pick<PoolClient, 'query'> | typeof pool;

export interface LigneVendue {
  ligne_id: number;
  /** NULL pour une ligne sans produit : elle ne se rend pas. */
  produit_id: number | null;
  quantite: number;
  prix_unitaire: number;
  total_ligne: number;
  /** Unités déjà rendues (retours non annulés, en attente compris). */
  rendu: number;
  /** Ce que la ligne a coûté au client : son total, remise globale déduite. */
  montant_vendu: number;
}

/**
 * Montant vendu de chaque ligne : son total, moins sa part de la remise
 * globale (écart entre la somme des lignes et le total de la facture). En
 * francs quand tout est en francs, au centime sinon (anciennes factures).
 */
export function montantsVendus(totaux: number[], totalFacture: number): number[] {
  const lignes = totaux.map((t) => roundMoney(Number(t) || 0));
  const somme = roundMoney(lignes.reduce((a, b) => a + Math.max(0, b), 0));
  const remise = roundMoney(somme - (Number(totalFacture) || 0));
  // Une facture dont le total dépasse ses lignes, ou négatif : rien à répartir.
  if (remise <= 0 || somme <= 0 || remise > somme) return lignes;
  const enFrancs = Number.isInteger(remise) && lignes.every((t) => Number.isInteger(t));
  const parts = repartirRemise(remise, lignes.map((t) => Math.max(0, t)), enFrancs ? 'franc' : 'centime');
  return lignes.map((t, i) => roundMoney(t - parts[i]));
}

/**
 * Montant rendu quand `rendues` unités d'une ligne sont revenues. Le montant
 * d'un retour est `partRendue(après) − partRendue(avant)` : rendre une ligne de
 * 7 004 F unité par unité donne 2 335 + 2 334 + 2 335.
 */
export function partRendue(montantVendu: number, quantite: number, rendues: number): number {
  if (quantite <= 0 || rendues <= 0) return 0;
  const entier = Math.floor(roundMoney(montantVendu));
  if (rendues >= quantite) return entier;
  return Math.min(arrondiFranc((montantVendu * rendues) / quantite), entier);
}

/** Les lignes d'une facture, avec leur rendu et leur montant vendu, dans l'ordre. */
export async function lignesVendues(
  db: Db,
  factureId: number,
  options: { exclureRetourId?: number | null } = {}
): Promise<LigneVendue[]> {
  const { rows } = await db.query(
    `SELECT ligne_id, produit_id, quantite, prix_unitaire, total_ligne, rendu
       FROM retours_par_ligne($1, $2)`,
    [factureId, options.exclureRetourId ?? null]
  );
  const { rows: factureRows } = await db.query('SELECT total FROM factures WHERE id = $1', [factureId]);
  const montants = montantsVendus(
    rows.map((r) => Number(r.total_ligne)),
    Number(factureRows[0]?.total ?? 0)
  );
  return rows.map((r, i) => ({
    ligne_id: Number(r.ligne_id),
    produit_id: r.produit_id == null ? null : Number(r.produit_id),
    quantite: Number(r.quantite),
    prix_unitaire: Number(r.prix_unitaire),
    total_ligne: Number(r.total_ligne),
    rendu: Number(r.rendu),
    montant_vendu: montants[i],
  }));
}
