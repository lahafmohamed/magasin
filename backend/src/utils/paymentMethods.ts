/**
 * Canonical payment-method list — mirrors the `paiements.methode_paiement`
 * CHECK constraint. Lives in utils rather than a service so any layer can
 * import it without creating a service-to-service cycle.
 */
export const PAYMENT_METHODS = [
  'espece', 'carte', 'cheque', 'virement',
  'mobile_money', 'orange_money', 'mtn_money', 'wave', 'moov_money',
] as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * Lot 07-F : modes proposés à la saisie. `mobile_money` (ancien mode générique)
 * reste lisible sur les anciennes lignes mais ne s'écrit plus : le soir, chaque
 * opérateur (Wave, Orange, MTN, Moov) se rapproche de son propre relevé, et un
 * « Mobile Money » sans opérateur ne se rapproche de rien.
 */
export const PAYMENT_METHODS_SAISIE = PAYMENT_METHODS.filter(
  (m): m is Exclude<PaymentMethod, 'mobile_money'> => m !== 'mobile_money'
);

/** Message du refus de `mobile_money` à la saisie (lot 07-F). */
export const MOBILE_MONEY_SANS_OPERATEUR =
  'Choisissez l’opérateur : Wave, Orange Money, MTN Money ou Moov Money.';

/** Paiements mobiles : une référence de transaction se note (facultative, question 7). */
export const MOBILE_MONEY_METHODS: readonly PaymentMethod[] = [
  'wave', 'orange_money', 'mtn_money', 'moov_money', 'mobile_money',
];

/**
 * Accepted where an advance or a supplier settlement may also be booked as a
 * compensation (offsetting a receivable against a payable) rather than an
 * actual movement of funds: acomptes_clients, acomptes_fournisseur,
 * paiements_fournisseur. Mirrors those tables' CHECK constraints.
 *
 * `paiements`, `mouvements_caisse` and `depenses` do NOT accept it — money
 * really moves there.
 */
export const PAYMENT_METHODS_WITH_COMPENSATION = [
  ...PAYMENT_METHODS,
  'compensation',
] as const;

export type PaymentMethodWithCompensation = (typeof PAYMENT_METHODS_WITH_COMPENSATION)[number];

/** Complément de phrase pour un message : « … enregistré en espèces / par carte ». */
const PAYMENT_METHOD_PHRASES: Record<PaymentMethod, string> = {
  espece: 'en espèces',
  carte: 'par carte',
  cheque: 'par chèque',
  virement: 'par virement',
  mobile_money: 'par Mobile Money',
  orange_money: 'par Orange Money',
  mtn_money: 'par MTN Money',
  wave: 'par Wave',
  moov_money: 'par Moov Money',
};

export function paymentMethodPhrase(method: PaymentMethod): string {
  return PAYMENT_METHOD_PHRASES[method] ?? 'par un autre mode de paiement';
}

export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return typeof value === 'string' && (PAYMENT_METHODS as readonly string[]).includes(value);
}

/**
 * Coerce an advance's payment method into one `paiements` accepts.
 *
 * `acomptes_clients.methode_paiement` allows 'compensation', which the
 * `paiements` CHECK does not — applying such an advance has to record the
 * settlement under a method the payments table recognises. 'virement' is the
 * closest non-cash equivalent, and it also sidesteps
 * `chk_paiement_espece_session` (cash payments require an open register).
 */
export function toPaiementMethod(value: unknown): PaymentMethod {
  return isPaymentMethod(value) ? value : 'virement';
}
