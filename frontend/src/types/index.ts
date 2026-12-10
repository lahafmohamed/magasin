export interface Produit {
  id: number;
  reference: string;
  nom: string;
  code_barre: string | null;
  description: string | null;
  categorie: string | null;
  prix_achat: number;
  prix_vente: number;
  stock: number;
  stock_min: number;
}

export interface Tiers {
  id: number;
  code: string;
  raison_sociale: string;
  prenom: string | null;
  telephone: string | null;
  email: string | null;
  adresse: string | null;
  nif: string | null;
  rccm: string | null;
  est_client: boolean;
  est_fournisseur: boolean;
  /** Lot 06-A : `null` = sans limite (choix du gérant), 0 = pas de crédit, > 0 = plafond. */
  credit_max: number | string | null;
  credit_bloque?: boolean;
  credit_bloque_motif?: string | null;
  credit_bloque_le?: string | null;
  delai_paiement: string | null;
  delai_livraison: number;
  notes: string | null;
  solde_client_actuel: number;
  acompte_client_disponible: number;
  solde_fournisseur_actuel: number;
  solde_client_live?: number;
  solde_fournisseur_live?: number;
  solde_net?: number;
  deleted_at: string | null;
  /** Lot 19-A : archivé = absent des listes et des recherches de contacts. */
  archive_le?: string | null;
  created_at: string;
  updated_at: string;
}

// Legacy alias — existing pages still reference Client
export type Client = Tiers & { nom: string };

export interface FactureLigne {
  id: number;
  facture_id: number;
  produit_id: number;
  produit_nom: string;
  produit_reference: string;
  quantite: number;
  /** Prix saisi, avant remise (lot 03-B ; avant, le prix net). */
  prix_unitaire: number;
  /** Remise en % de la ligne (lot 03-B). */
  remise_pct?: number | string | null;
  /** Remise en montant de la ligne, part de la remise sur le total comprise (lot 03-B). */
  remise_montant?: number | string | null;
  /** Ce que la ligne coûte au client, en francs entiers. */
  total_ligne: number;
  /** Lot 05-A/2 : unités déjà rendues (retours non annulés, en attente compris). */
  quantite_rendue?: number;
  /** Lot 05-A/2 : ce que la ligne a coûté au client, remise globale d'une ancienne facture déduite. */
  montant_vendu?: number | string;
}

export interface Facture {
  id: number;
  numero_facture: string;
  /** Colonne réelle en base (`factures.tiers_id`). */
  tiers_id?: number;
  /** Alias hérité : absent de la plupart des projections — préférer `tiers_id`. */
  client_id?: number;
  client_nom: string;
  client_prenom: string | null;
  date_facture: string;
  sous_total: number;
  tva: number;
  total: number;
  montant_paye?: number;
  remaining_due?: number;
  /** Lot 05-A/1 (`GET /factures/:id`) : avoirs actifs + retours en cours sur la facture. */
  montant_credite?: number | string;
  /** Lot 05-A/1 (`GET /factures/:id`) : total − crédité, jamais négatif. */
  reste_creditable?: number | string;
  statut: 'payee' | 'partielle' | 'en_attente' | 'annulee';
  notes: string | null;
  /** Boutique de la vente (`factures.location_id`, `GET /factures/:id`). */
  location_id?: number | null;
}

export interface Paiement {
  id: number;
  facture_id: number;
  montant: number;
  /** `avoir` : déduction d'un avoir (lot 05-B), écrite par le serveur, jamais saisie. */
  methode_paiement: 'espece' | 'carte' | 'cheque' | 'virement' | 'mobile_money' | 'orange_money' | 'mtn_money' | 'wave' | 'moov_money' | 'avoir';
  date_paiement: string;
  reference: string | null;
  notes: string | null;
  source?: 'direct' | 'acompte_application' | 'reversal' | 'avoir';
  /** Lot 05-B : avoir déduit de la facture par ce paiement (aucun argent reçu). */
  avoir_id?: number | null;
  numero_avoir?: string | null;
  mouvement_caisse_id?: number | null;
  session_caisse_id?: number | null;
  /** Faux quand le serveur refuserait la suppression (acompte, caisse ou période clôturée). */
  supprimable?: boolean;
  suppression_bloquee?: string | null;
}

/**
 * E1-R1 : argent d'un paiement qui règle une autre facture que celle où il a
 * été enregistré (données ré-imputées, facture annulée). Vu depuis une page de
 * facture : l'autre facture, le montant et le paiement d'origine.
 */
export interface PaiementReport {
  facture_id: number;
  numero_facture: string;
  montant: number | string;
  paiement_id: number;
  methode_paiement: string;
  date_paiement: string;
}

export interface FactureComplete extends Facture {
  lignes?: FactureLigne[];
  paiements?: Paiement[];
  /** Paiements de cette facture qui règlent d'autres factures (elle était déjà soldée ou est annulée). */
  excedent_reporte?: PaiementReport[];
  /** Argent reçu des paiements d'autres factures. */
  recu_par_report?: PaiementReport[];
  /** Part des paiements de cette facture qui ne règle aucune facture. */
  excedent_non_affecte?: number | string;
  origine?: {
    devis_id?: number;
    numero_devis?: string;
    bl_id?: number;
    numero_bl?: string;
    avoir_id?: number;
    numero_avoir?: string;
  } | null;
}

export interface Avoir {
  id: number;
  numero_avoir: string;
  client_id: number;
  client_nom: string;
  client_prenom: string | null;
  date_avoir: string;
  total: number;
  statut: 'brouillon' | 'valide' | 'utilise' | 'annule';
  notes: string | null;
  avoir_type: string | null;
  facture_origine_id?: number;
  facture_origine_numero?: string;
  retour_id?: number;
  numero_retour?: string;
  /** Lot 05-B : déduit des factures du client, remboursé, reste (total − les deux). */
  montant_impute?: number | string;
  montant_rembourse?: number | string;
}

export interface AvoirLigne {
  id: number;
  document_id: number;
  produit_id: number | null;
  produit_nom: string | null;
  produit_reference: string | null;
  description: string | null;
  quantite: number;
  prix_unitaire: number;
  total_ligne: number;
}

/** Lot 05-B : une déduction de l'avoir sur une facture (paiement d'origine « avoir »). */
export interface AvoirImputation {
  paiement_id: number | null;
  facture_id: number;
  numero_facture: string;
  montant: number | string;
  date: string;
  /** Imputation d'avant le lot 05-B (par un acompte né de l'avoir). */
  ancienne?: boolean;
}

/** Un remboursement de l'avoir au client (lu dans le journal d'audit). */
export interface AvoirRemboursement {
  date?: string | null;
  montant?: number | string | null;
  methode_paiement?: string | null;
  reference?: string | null;
  mouvement_caisse_id?: number | null;
  rembourse_par_nom?: string | null;
}

export interface AvoirComplete extends Avoir {
  lignes?: AvoirLigne[];
  /** Lot 05-B : ce qui reste à utiliser (déduire ou rembourser). */
  reste?: number | string;
  /** Ce qui se rembourse : min(reste, argent reçu pour la vente − déjà rendu). 0 sans facture d'origine. */
  remboursable?: number | string;
  /** Argent reçu pour la facture d'origine (paiements, hors déductions d'avoir). */
  argent_recu_vente?: number | string | null;
  /** Déjà rendu sur cette vente par ses avoirs. */
  deja_rembourse_vente?: number | string | null;
  imputations?: AvoirImputation[];
  remboursements?: AvoirRemboursement[];
}

export interface StatsDashboard {
  total_factures: { count: number; montant: number };
  factures_mois: { count: number; montant: number };
  /** Lot 05-D : chiffre d'affaires net des avoirs, depuis toujours et du mois en cours. */
  chiffre_affaires?: { total: number; mois: number };
  alertes_stock: number;
}

import { Banknote, CreditCard, FileMinus, ScrollText, Landmark, HandCoins, Wallet, Smartphone, type LucideIcon } from 'lucide-react';
import { PAYMENT_METHOD_LABELS, type PaymentMethod } from '../utils/paymentMethod';

/**
 * Display metadata for every method a payment row can carry.
 *
 * Covers every method (the legacy `mobile_money` included) plus `acompte` and `avoir`, which are
 * display-only: they label a payment sourced from an advance application or
 * the deduction of a credit note (lot 05-B), never something a user can pick. Build selectable option lists from `PAYMENT_METHOD_OPTIONS`
 * in utils/paymentMethod, not from this map's keys.
 *
 * Libellés repris de `PAYMENT_METHOD_LABELS` (source unique). Couleur : un mode
 * de paiement se distingue par son libellé et son icône ; en étiquette, `<Tag
 * hue={paymentMethodHue(m)}>`. Pas d'icône « $ » pour un produit en FCFA
 * (acompte : HandCoins, plus CircleDollarSign).
 */
export const METHODES_PAIEMENT: Record<
  PaymentMethod | 'acompte' | 'avoir',
  { label: string; Icon: LucideIcon }
> = {
  espece: { label: PAYMENT_METHOD_LABELS.espece, Icon: Banknote },
  carte: { label: PAYMENT_METHOD_LABELS.carte, Icon: CreditCard },
  cheque: { label: PAYMENT_METHOD_LABELS.cheque, Icon: ScrollText },
  virement: { label: PAYMENT_METHOD_LABELS.virement, Icon: Landmark },
  acompte: { label: PAYMENT_METHOD_LABELS.acompte, Icon: HandCoins },
  avoir: { label: PAYMENT_METHOD_LABELS.avoir, Icon: FileMinus },
  mobile_money: { label: PAYMENT_METHOD_LABELS.mobile_money, Icon: Smartphone },
  wave: { label: PAYMENT_METHOD_LABELS.wave, Icon: Smartphone },
  orange_money: { label: PAYMENT_METHOD_LABELS.orange_money, Icon: Smartphone },
  mtn_money: { label: PAYMENT_METHOD_LABELS.mtn_money, Icon: Smartphone },
  moov_money: { label: PAYMENT_METHOD_LABELS.moov_money, Icon: Smartphone },
};

export const FALLBACK_PAIEMENT_ICON: LucideIcon = Wallet;
