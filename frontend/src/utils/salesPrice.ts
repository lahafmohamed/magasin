/**
 * Return a usable sales price, or null when the catalogue price must be fixed
 * before the product can be selected for a sales document.
 */
export function getValidSalePrice(value: unknown): number | null {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : Number.NaN;

  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Raison pour laquelle un produit ne peut pas entrer sur un document de vente
 * (prix catalogue absent ou nul), sinon `null`.
 */
export function saleDisabledReason(product: { prix_vente: unknown }): string | null {
  return getValidSalePrice(product.prix_vente) === null
    ? 'Prix de vente non renseigné : corrigez la fiche produit.'
    : null;
}

/** Nombre fini, sinon 0 — une saisie en cours (`NaN`) ne fausse pas les totaux. */
function finite(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Arrondi à l'échelle où l'argent est stocké (`NUMERIC(15,2)`), comme le serveur. */
function roundMoney(value: number): number {
  return parseFloat(value.toFixed(2));
}

/**
 * Lot 03-B : arrondi au franc, la moitié en s'éloignant de zéro (7 003,50 →
 * 7 004). Copie exacte de `arrondiFranc` du serveur (`PricingService.ts`) : le
 * passage par le centime efface le bruit des flottants avant de choisir le
 * franc. Le FCFA n'a pas de centimes.
 */
export function arrondiFranc(value: number): number {
  const centimes = roundMoney(finite(value));
  return Math.sign(centimes) * Math.round(Math.abs(centimes)) || 0;
}

/**
 * Lot 05-A/2 : montant rendu quand `rendues` unités d'une ligne vendue sont
 * revenues — copie exacte de `partRendue` du serveur (`RetourParLigne.ts`). Un
 * retour vaut `partRendue(après) − partRendue(avant)` ; une ligne rendue en
 * entier rend son montant au franc inférieur.
 */
export function partRendue(montantVendu: number, quantite: number, rendues: number): number {
  if (quantite <= 0 || rendues <= 0) return 0;
  const entier = Math.floor(roundMoney(finite(montantVendu)));
  if (rendues >= quantite) return entier;
  return Math.min(arrondiFranc((finite(montantVendu) * rendues) / quantite), entier);
}

/** Remise en % bornée à 0–100 et ramenée au centième, comme le schéma du serveur. */
function remisePct(value: number | undefined): number {
  return Math.round(Math.min(100, Math.max(0, finite(value))) * 100) / 100;
}

export interface SalesLineAmounts {
  quantite: number;
  prix_unitaire: number;
  /** Remise en % ; absente = 0. */
  remise_pct?: number;
  /** Remise en montant (FCFA), appliquée après le pourcentage ; absente = 0. */
  remise_montant?: number;
  /** Prix de revient unitaire ; absent = 0 (marge non calculable). */
  prix_revient?: number;
}

/** Ligne avant remise, au franc : quantité × prix saisi. */
export function lineGross(line: SalesLineAmounts): number {
  return arrondiFranc(Math.max(0, finite(line.quantite) * finite(line.prix_unitaire)));
}

/**
 * Total net d'une ligne de vente, calculé comme le serveur
 * (`computeLineTotals` en francs) : quantité × prix, moins la remise en %,
 * moins la remise en montant, puis arrondi au franc. C'est la LIGNE qui est
 * arrondie, jamais le prix : 3 × 3 500 à −33,3 % font 7 004, pas 3 × 2 335.
 */
export function lineTotal(line: SalesLineAmounts): number {
  let total = finite(line.quantite) * finite(line.prix_unitaire);
  const pct = remisePct(line.remise_pct);
  if (pct > 0) total -= total * (pct / 100);
  const montant = Math.max(0, finite(line.remise_montant));
  if (montant > 0) total -= montant;
  return arrondiFranc(Math.max(0, total));
}

/** Remise sur le total d'un document : un montant, ou un pourcentage (qui l'emporte). */
export interface RemiseGlobale {
  montant?: number;
  pct?: number;
}

/** Remise sur le total, au franc, calculée sur la somme des lignes nettes comme le serveur. */
export function remiseSurTotal(subtotal: number, remise?: RemiseGlobale): number {
  const pct = remisePct(remise?.pct);
  if (pct > 0) return arrondiFranc((finite(subtotal) * pct) / 100);
  return arrondiFranc(Math.max(0, finite(remise?.montant)));
}

/**
 * Part de `montant` portée par chaque ligne, au prorata de `bases`, en francs
 * entiers, par la méthode du plus fort reste : Σ parts = `montant` exactement.
 * Copie de `repartirRemise` du serveur : la facture enregistrée porte ces parts
 * dans la remise de chaque ligne. Un montant plus grand que la somme des bases
 * est refusé par le serveur : ici, rien n'est réparti.
 */
export function repartirRemise(montant: number, bases: ReadonlyArray<number>): number[] {
  const total = BigInt(Math.round(finite(montant)));
  const unites = bases.map((b) => BigInt(Math.max(0, Math.round(finite(b)))));
  const somme = unites.reduce((a, b) => a + b, BigInt(0));
  if (total <= BigInt(0) || somme <= BigInt(0) || total > somme) return bases.map(() => 0);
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
  return parts.map((p) => Number(p));
}

export interface SalesTotals {
  /** Σ lignes avant remise (quantité × prix saisi, au franc). */
  gross: number;
  /** Remises des lignes (≥ 0). */
  lineDiscount: number;
  /** Σ lignes nettes, avant la remise sur le total. */
  subtotal: number;
  /** Remise sur le total (≥ 0). */
  globalDiscount: number;
  /** Vrai quand la remise sur le total dépasse les lignes : le serveur la refuse. */
  globalDiscountTooLarge: boolean;
  /** Toutes les remises : lignes et total. */
  discount: number;
  /** Total du document : ce que le client paie, en francs entiers. */
  total: number;
  /** Total net de chaque ligne, avant la remise sur le total. */
  lineTotals: number[];
  /** Total de chaque ligne une fois portée sa part de la remise sur le total (ce que la facture enregistre). */
  netLineTotals: number[];
  /** Σ quantité × prix de revient. */
  cost: number;
  /** Total − coût. */
  margin: number;
  /** Marge / total × 100 ; `null` tant que le total est nul. */
  marginPct: number | null;
  units: number;
  lines: number;
}

/**
 * Totaux d'un document de vente, calculés comme le serveur (sans TVA, en
 * francs entiers) : le montant affiché est le montant encaissable.
 */
export function computeSalesTotals(lines: ReadonlyArray<SalesLineAmounts>, remise?: RemiseGlobale): SalesTotals {
  let gross = 0;
  let subtotal = 0;
  let cost = 0;
  let units = 0;
  const lineTotals: number[] = [];
  for (const line of lines) {
    const qty = finite(line.quantite);
    const net = lineTotal(line);
    lineTotals.push(net);
    gross += lineGross(line);
    subtotal += net;
    cost += qty * finite(line.prix_revient);
    units += qty;
  }
  const globalDiscount = remiseSurTotal(subtotal, remise);
  const globalDiscountTooLarge = globalDiscount > subtotal;
  const parts = repartirRemise(globalDiscount, lineTotals);
  const total = Math.max(0, subtotal - globalDiscount);
  const margin = total - cost;
  return {
    gross,
    lineDiscount: Math.max(0, gross - subtotal),
    subtotal,
    globalDiscount,
    globalDiscountTooLarge,
    discount: Math.max(0, gross - total),
    total,
    lineTotals,
    netLineTotals: lineTotals.map((t, i) => t - (parts[i] ?? 0)),
    cost,
    margin,
    marginPct: total > 0 ? (margin / total) * 100 : null,
    units,
    lines: lines.length,
  };
}

/**
 * Prix net d'une unité : le total net de la ligne (ou `netTotal`, quand une
 * remise sur le total en porte une part) divisé par la quantité.
 */
export function netUnitPrice(line: SalesLineAmounts, netTotal = lineTotal(line)): number {
  const qty = finite(line.quantite);
  return qty > 0 ? netTotal / qty : lineTotal({ ...line, quantite: 1 });
}

/** Vrai quand le prix net d'une ligne passe sous son prix de revient connu. */
export function isBelowCost(line: SalesLineAmounts, netTotal?: number): boolean {
  const cost = finite(line.prix_revient);
  return cost > 0 && netUnitPrice(line, netTotal) < cost;
}

/**
 * Lot 03-A : montant d'une livraison de `quantite` unités d'une ligne de devis
 * dont le net (remises de ligne et part de la remise sur le total déduites)
 * vaut `net` pour `quantiteDevis` unités, après `dejaLivre` unités sur d'autres
 * bons. `N(x) = arrondiFranc(net × x / quantiteDevis)`, le bon vaut
 * `N(déjà + quantité) − N(déjà)` : exact sur tout découpage, 0 pour 0 livré.
 * Copie exacte de `montantLivre` (backend `services/LivraisonDevis.ts`).
 */
export function montantLivre(net: number, quantiteDevis: number, dejaLivre: number, quantite: number): number {
  if (!(quantite > 0) || !(quantiteDevis > 0)) return 0;
  const cumul = (x: number) => arrondiFranc((finite(net) * x) / quantiteDevis);
  const deja = Math.max(0, finite(dejaLivre));
  return cumul(deja + quantite) - cumul(deja);
}
