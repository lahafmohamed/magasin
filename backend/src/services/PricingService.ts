import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';

export interface PricingLigneInput {
  quantite: number;
  prix_unitaire: number;
  remise_pct?: number;
  remise_montant?: number;
}

export interface PricingTotals {
  sousTotal: number;
  remiseGlobale: number;
  remiseGlobalePct: number;
  total: number;
  totalLignes: number[];
  /**
   * Lot 03-B : part de la remise globale portée par chaque ligne, au prorata
   * des lignes (plus fort reste) — Σ parts = `remiseGlobale` exactement.
   */
  partsRemiseGlobale: number[];
}

/**
 * Lot 03-B : unité d'arrondi d'un document. Le FCFA n'a pas de centimes :
 * les documents de vente (facture, devis, bon de livraison, avoir) se comptent
 * en francs entiers. Les achats gardent le centime (coût moyen, prix
 * fournisseur au centime : fiche 15).
 */
export type Arrondi = 'franc' | 'centime';

export interface SalePriceLine {
  prix_unitaire: number | string;
}

/**
 * A normal sales document must never contain a free or invalid line. Products
 * with a missing catalogue price must be corrected before they can be sold.
 */
export function assertPositiveSalePrices(lignes: SalePriceLine[]): void {
  for (let index = 0; index < lignes.length; index += 1) {
    const price = Number(lignes[index].prix_unitaire);
    if (!Number.isFinite(price) || price <= 0) {
      throw businessError(
        422,
        `Ligne ${index + 1}: le prix unitaire doit être supérieur à zéro. Corrigez le prix de vente du produit avant de continuer.`,
        'ZERO_SALE_PRICE'
      );
    }
  }
}

/**
 * Round to the scale money is stored at (NUMERIC(15,2)).
 *
 * Every document total must go through this. Postgres rounds on insert anyway,
 * so a JS accumulator that stays unrounded produces a header rounded once at
 * the end while each line is rounded independently — and the two disagree.
 */
export function roundMoney(value: number): number {
  return parseFloat(value.toFixed(2));
}

/**
 * Lot 03-B : arrondi au franc, la moitié en s'éloignant de zéro (7 003,50 →
 * 7 004). Le passage par le centime efface le bruit des flottants
 * (3 × 3 500 × 0,667 = 7003.499999…) avant de choisir le franc.
 */
export function arrondiFranc(value: number): number {
  const centimes = roundMoney(value);
  return Math.sign(centimes) * Math.round(Math.abs(centimes)) || 0;
}

const arrondisseur = (arrondi: Arrondi): ((value: number) => number) =>
  arrondi === 'franc' ? arrondiFranc : roundMoney;

/**
 * Per-line totals plus their sum, both at the document's scale (centime by
 * default; `{ arrondi: 'franc' }` for sales — lot 03-B: the LINE is rounded,
 * never the unit price).
 *
 * Shared by sales and purchase documents. Unlike `calculateTotals` this does
 * NOT assert a positive unit price: a supplier line may legitimately be free
 * (warranty replacement, goodwill), while a sales line may not.
 *
 * Callers must persist the returned `totalLignes` rather than recomputing
 * `quantite * prix_unitaire` at insert time, or the stored lines drift from
 * the stored header.
 */
export function computeLineTotals(
  lignes: PricingLigneInput[],
  options: { arrondi?: Arrondi } = {}
): { totalLignes: number[]; sousTotal: number } {
  const arrondir = arrondisseur(options.arrondi ?? 'centime');
  let sousTotal = 0;
  const totalLignes: number[] = [];

  for (const ligne of lignes) {
    let ligneTotal = ligne.quantite * ligne.prix_unitaire;

    // Apply per-line discount if provided
    if (ligne.remise_pct && ligne.remise_pct > 0) {
      ligneTotal -= ligneTotal * (ligne.remise_pct / 100);
    }
    if (ligne.remise_montant && ligne.remise_montant > 0) {
      ligneTotal -= ligne.remise_montant;
    }

    // Ensure non-negative per line, rounded so stored line totals match reported sums
    ligneTotal = arrondir(Math.max(0, ligneTotal));
    totalLignes.push(ligneTotal);
    sousTotal += ligneTotal;
  }

  return { totalLignes, sousTotal: arrondir(sousTotal) };
}

/**
 * Lot 03-B : une remise ne dépasse jamais ce qu'elle réduit. Avant, une remise
 * de 750 sur une ligne de 500 donnait silencieusement une ligne à 0.
 */
export function assertRemisesValides(lignes: PricingLigneInput[]): void {
  lignes.forEach((ligne, index) => {
    const pct = Number(ligne.remise_pct ?? 0);
    const montant = Number(ligne.remise_montant ?? 0);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw businessError(422, `Ligne ${index + 1} : la remise doit être comprise entre 0 et 100 %.`, 'REMISE_INVALIDE');
    }
    if (!Number.isFinite(montant) || montant < 0) {
      throw businessError(422, `Ligne ${index + 1} : la remise ne peut pas être négative.`, 'REMISE_INVALIDE');
    }
    const brut = Number(ligne.quantite) * Number(ligne.prix_unitaire);
    const apresPct = brut - (brut * pct) / 100;
    if (montant > apresPct + 0.005) {
      throw businessError(
        422,
        `Ligne ${index + 1} : la remise (${formatMontantFcfa(montant)}) dépasse le montant de la ligne (${formatMontantFcfa(apresPct)}).`,
        'REMISE_TROP_GRANDE'
      );
    }
  });
}

/**
 * Lot 03-B : répartit `montant` sur des lignes au prorata de leurs `bases`, en
 * unités entières (francs, ou centimes), par la méthode du plus fort reste :
 * Σ parts = `montant` exactement et aucune part ne dépasse sa base. Les restes
 * égaux vont à la plus grosse ligne, puis à la première.
 *
 * Calcul en entiers exacts (BigInt) : 155 000 F répartis sur des lignes de
 * plusieurs millions ne perdent pas un franc dans les flottants.
 */
export function repartirRemise(montant: number, bases: number[], arrondi: Arrondi = 'franc'): number[] {
  const echelle = arrondi === 'franc' ? 1 : 100;
  const total = BigInt(Math.round(montant * echelle));
  const unites = bases.map((b) => BigInt(Math.max(0, Math.round(b * echelle))));
  const somme = unites.reduce((a, b) => a + b, BigInt(0));
  if (total <= BigInt(0) || somme <= BigInt(0)) return bases.map(() => 0);
  if (total > somme) {
    throw businessError(422, 'La remise dépasse le montant à répartir.', 'REMISE_TROP_GRANDE');
  }
  const parts = unites.map((u) => (total * u) / somme);
  const restes = unites.map((u) => (total * u) % somme);
  let reste = total - parts.reduce((a, b) => a + b, BigInt(0));
  const ordre = unites
    .map((_, i) => i)
    .sort((a, b) => {
      if (restes[a] !== restes[b]) return restes[b] > restes[a] ? 1 : -1;
      if (unites[a] !== unites[b]) return unites[b] > unites[a] ? 1 : -1;
      return a - b;
    });
  for (const i of ordre) {
    if (reste <= BigInt(0)) break;
    parts[i] += BigInt(1);
    reste -= BigInt(1);
  }
  return parts.map((p) => Number(p) / echelle);
}

/**
 * Calculate totals for a sales document (facture, devis, BL, avoir).
 *
 * Lot 03-B : en francs entiers par défaut — chaque ligne est arrondie au franc
 * (la moitié vers le haut), la remise globale aussi. Une remise plus grande que
 * ce qu'elle réduit est refusée (422), jamais plafonnée en silence.
 *
 * @param lignes   Line items with quantite and prix_unitaire
 * @param remise_globale    Optional global discount amount
 * @param remise_globale_pct Optional global discount percentage (wins over the amount)
 * @returns PricingTotals with sousTotal, remise, total and each line's share of the global discount
 */
export function calculateTotals(
  lignes: PricingLigneInput[],
  remise_globale?: number,
  remise_globale_pct?: number,
  options: { arrondi?: Arrondi } = {}
): PricingTotals {
  const arrondi = options.arrondi ?? 'franc';
  const arrondir = arrondisseur(arrondi);
  assertPositiveSalePrices(lignes);
  assertRemisesValides(lignes);

  const { totalLignes, sousTotal } = computeLineTotals(lignes, { arrondi });

  const remiseGlobalePct = Number(remise_globale_pct || 0);
  if (!Number.isFinite(remiseGlobalePct) || remiseGlobalePct < 0 || remiseGlobalePct > 100) {
    throw businessError(422, 'La remise sur le total doit être comprise entre 0 et 100 %.', 'REMISE_INVALIDE');
  }
  const remiseGlobale =
    remiseGlobalePct > 0
      ? arrondir((sousTotal * remiseGlobalePct) / 100)
      : arrondir(Number(remise_globale || 0));
  if (!Number.isFinite(remiseGlobale) || remiseGlobale < 0) {
    throw businessError(422, 'La remise sur le total ne peut pas être négative.', 'REMISE_INVALIDE');
  }
  if (remiseGlobale > sousTotal) {
    throw businessError(
      422,
      `La remise sur le total (${formatMontantFcfa(remiseGlobale)}) dépasse le montant des lignes (${formatMontantFcfa(sousTotal)}).`,
      'REMISE_TROP_GRANDE'
    );
  }

  return {
    sousTotal,
    remiseGlobale,
    remiseGlobalePct: roundMoney(remiseGlobalePct),
    total: arrondir(sousTotal - remiseGlobale),
    totalLignes,
    partsRemiseGlobale: repartirRemise(remiseGlobale, totalLignes, arrondi),
  };
}

/**
 * Lot 03-B : sur une facture, la remise sur le total est portée par les lignes
 * — chaque ligne ajoute sa part à `remise_montant` et la retire de son total.
 * La somme des lignes est alors ce que le client paie : un retour rembourse le
 * prix réellement payé, les rapports par produit comptent le net, et
 * l'écriture de vente reste équilibrée (701 = 411 = total).
 */
export function lignesAvecRemiseRepartie<T extends PricingLigneInput>(
  lignes: T[],
  totaux: Pick<PricingTotals, 'totalLignes' | 'partsRemiseGlobale'>
): Array<T & { remise_montant: number; total_ligne: number }> {
  return lignes.map((ligne, index) => {
    const part = totaux.partsRemiseGlobale[index] ?? 0;
    return {
      ...ligne,
      remise_montant: roundMoney(Number(ligne.remise_montant ?? 0) + part),
      total_ligne: roundMoney(totaux.totalLignes[index] - part),
    };
  });
}
