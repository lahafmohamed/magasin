/**
 * Qui voit quel argent dans les réponses de l'API (l'interface cache les
 * zones correspondantes, le serveur reste la garantie) :
 *
 * - E2 (décision du 2026-10-24) — le personnel de dépôt voit des quantités,
 *   pas de l'argent : aucun montant, coût, prix de vente, valeur de commande
 *   ni information client sur les écrans de réception, de stock et de
 *   transfert.
 * - Lot 3 — coûts d'achat et marges : seuls l'administrateur et le gérant
 *   voient ce que la boutique a payé sa marchandise (prix d'achat, coût moyen,
 *   valeur du stock au coût, valeur d'un mouvement, marge, prix d'une commande
 *   fournisseur). Le vendeur, le caissier et le lecteur gardent le prix de
 *   vente — ils vendent ou consultent le catalogue — et rien d'autre. Liste
 *   blanche : un rôle inconnu ou absent ne voit aucun coût.
 */
const QUANTITY_ONLY_ROLES = new Set(['depot_staff']);
const COST_ROLES = new Set(['admin', 'manager']);

/** True when the role may see amounts, costs and prices. */
export function seesAmounts(role?: string | null): boolean {
  return !QUANTITY_ONLY_ROLES.has(role ?? '');
}

/**
 * Lot 3 : true when the role may see purchase costs, CMP, stock value at
 * cost, movement values and margins — admin and manager only.
 */
export function seesCosts(role?: string | null): boolean {
  return COST_ROLES.has(role ?? '');
}

/** Money fields of products and stock rows. */
export const PRODUCT_MONEY_KEYS = [
  'prix_achat', 'prix_vente', 'cmp', 'valeur_stock', 'cout_moyen',
  'valeur_achat', 'valeur_vente', 'marge_potentielle',
  // Lot 15-C : valeur des mouvements de stock (historique d'un produit).
  'valeur', 'cout_unitaire', 'cmp_apres',
  // Lot 05-C/2 : valeur au coût des « Défectueux » (Valorisation du stock).
  'valeur_defectueux',
  // Lot 15-B : coût d'achat figé sur une ligne vendue ou livrée.
  'prix_achat_unitaire',
] as const;

/**
 * Money fields of purchase orders, receptions and their lines. Never a bare
 * `total`: list envelopes use it for the row count — redact `data`, not the
 * envelope.
 */
export const PURCHASE_MONEY_KEYS = [
  'sous_total', 'tva', 'total_ht', 'total_ttc',
  'prix_unitaire', 'total_ligne', 'cout_unitaire', 'valeur_totale',
  'prix_commande', 'prix_facture', 'ecart_prix', 'ecart_prix_pct',
  // Lot 17-B : coût moyen de l'emplacement de destination d'une réception.
  'cmp_emplacement',
  ...PRODUCT_MONEY_KEYS,
] as const;

/**
 * Lot 3 : le seul montant qu'un rôle sans accès aux coûts garde — le prix
 * de vente d'un produit. Tout le reste d'une liste de clés (prix d'achat,
 * coût moyen, valeurs, prix d'une commande fournisseur) est un coût.
 */
const SALE_PRICE_KEYS: ReadonlySet<string> = new Set(['prix_vente']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * Copy of `value` without the given keys, at any depth (plain objects and
 * arrays only; dates and other instances are kept as they are).
 */
export function omitKeysDeep<T>(value: T, keys: readonly string[]): T {
  const drop = new Set(keys);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isPlainObject(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) {
      if (!drop.has(k)) out[k] = walk(child);
    }
    return out;
  };
  return walk(value) as T;
}

/**
 * `value` without the money fields of `keys` that the role may not see:
 * - admin, manager: unchanged;
 * - dépôt (E2): every key of `keys`, sale price included;
 * - any other role (Lot 3): every key of `keys` but the sale price.
 */
export function redactForRole<T>(role: string | null | undefined, value: T, keys: readonly string[]): T {
  if (seesCosts(role)) return value;
  if (!seesAmounts(role)) return omitKeysDeep(value, keys);
  return omitKeysDeep(value, keys.filter((k) => !SALE_PRICE_KEYS.has(k)));
}

/** Lot 3 : ce qu'un rôle sans accès aux coûts lit d'une réévaluation, sans montant. */
export const LIBELLE_REEVALUATION = 'Réévaluation du coût';

/**
 * Lot 3 : l'historique de stock d'un produit tel que le rôle peut le lire —
 * sans valeur, coût ni coût moyen (`redactForRole`) et, hors administrateur
 * et gérant, une réévaluation n'a plus son motif : « Coût corrigé à
 * 12 500 FCFA : … » donne le coût dans le texte, et le motif libre du gérant
 * peut en contenir un autre. Tout le motif est remplacé, jamais filtré.
 */
export function redactMouvementsForRole<T>(role: string | null | undefined, rows: T): T {
  const lus = redactForRole(role, rows, PRODUCT_MONEY_KEYS);
  if (seesCosts(role) || !Array.isArray(lus)) return lus;
  return lus.map((m: unknown) =>
    isPlainObject(m) && m.type_mouvement === 'reevaluation' ? { ...m, raison: LIBELLE_REEVALUATION } : m
  ) as T;
}
