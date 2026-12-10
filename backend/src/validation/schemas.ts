import { z } from 'zod';
import { isStrongPassword, PASSWORD_POLICY_MESSAGE } from '../utils/security';
import { PAYMENT_METHODS, MOBILE_MONEY_SANS_OPERATEUR } from '../utils/paymentMethods';
import { MOTIFS_CORRECTION, MOTIFS_SORTIE, refusSensMotif } from '../utils/motifsStock';

// Single source of truth for accepted payment methods — mirrors the CHECK
// constraints on paiements / mouvements_caisse / depenses. Declared here so
// every schema below builds from it instead of re-listing the literals.
/**
 * Mode de paiement d'une écriture d'argent. Lot 07-F : `mobile_money` (ancien
 * mode sans opérateur) reste dans la base et à l'affichage, mais ne s'écrit
 * plus — un refus en français qui demande l'opérateur.
 */
const paymentMethodEnum = z
  .enum(PAYMENT_METHODS)
  .refine((m) => m !== 'mobile_money', { message: MOBILE_MONEY_SANS_OPERATEUR });

/**
 * Lot 03-B : le FCFA n'a pas de centimes. Tout montant qu'un client paie, qu'on
 * lui rend ou qui entre dans un tiroir est un nombre entier de francs (0,5 F
 * créait un reste dû de « 1 F » impossible à solder). Les achats gardent le
 * centime (prix fournisseur, coût moyen).
 */
export const SANS_CENTIMES = 'Montant en francs entiers, sans centimes.';
const montantFrancs = (message = 'Montant doit être positif') =>
  z.coerce.number().int(SANS_CENTIMES).positive(message);
/**
 * Lot 4 : clé de saisie d'un encaissement, 74 caractères au plus. Les colonnes
 * `idempotency_key` sont en `varchar(80)` et la vente comptoir décline sa clé
 * en `clé:N` (chaque paiement) puis `clé:N:mvt` (son mouvement de caisse),
 * 6 caractères de plus. Au-delà de 74, PostgreSQL refusait l'écriture et la
 * vente répondait 500 au lieu d'un refus clair.
 */
export const CLE_IDEMPOTENCE_MAX = 74;
const cleIdempotence = () =>
  z.string().max(CLE_IDEMPOTENCE_MAX, `Clé de saisie trop longue : ${CLE_IDEMPOTENCE_MAX} caractères au plus.`);
/** Remise en % : 0 à 100, deux décimales (la précision de la colonne). */
const remisePct = z.coerce
  .number({ error: 'Remise en pourcentage invalide.' })
  .min(0, 'La remise ne peut pas être négative.')
  .max(100, 'La remise ne peut pas dépasser 100 %.')
  .transform((v) => Math.round(v * 100) / 100);

// ============================================
// Auth schemas
// ============================================
export const loginSchema = z.object({
  username: z.string().min(1, 'Username requis'),
  password: z.string().min(1, 'Mot de passe requis'),
});

export const registerSchema = z.object({
  username: z.string().min(3, 'Username doit avoir au moins 3 caractères').max(100),
  email: z.string().email('Adresse e-mail invalide.').optional().or(z.literal('')),
  // Enforce the same strength policy as the controller (was a weak min(6)).
  password: z.string().refine(isStrongPassword, PASSWORD_POLICY_MESSAGE),
  nom_complet: z.string().max(255).optional().or(z.literal('')),
  // Free-form: the app has 6 roles (admin/manager/caissier/depot_staff/
  // magasin_staff/viewer); the controller resolves the role by name.
  role: z.string().max(50).default('caissier'),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Mot de passe actuel requis'),
  newPassword: z.string().refine(isStrongPassword, PASSWORD_POLICY_MESSAGE),
});

// ============================================
// Produit schemas
// ============================================
// Lot 10-E : plafonds lisibles au lieu d'une erreur 500 (NUMERIC(15,2), integer).
const PRIX_MAX = 999_999_999_999;
const QUANTITE_MAX = 1_000_000_000;
const prixProduit = (quoi: string) =>
  z.coerce
    .number({ error: `Saisissez le ${quoi} en chiffres.` })
    .nonnegative(`Le ${quoi} ne peut pas être négatif.`)
    .max(PRIX_MAX, `Le ${quoi} ne peut pas dépasser 999 999 999 999 FCFA.`);
const quantiteProduit = (quoi: string) =>
  z.coerce
    .number({ error: `Saisissez le ${quoi} en nombre entier.` })
    .int(`Saisissez le ${quoi} en nombre entier.`)
    .nonnegative(`Le ${quoi} ne peut pas être négatif.`)
    .max(QUANTITE_MAX, `Le ${quoi} ne peut pas dépasser 1 000 000 000.`);

export const createProduitSchema = z.object({
  // Facultative : laissée vide, l'API en donne une (P-00001…, lot 10-E).
  reference: z.string().trim().max(50, 'La référence ne doit pas dépasser 50 caractères.').optional().or(z.literal('')),
  nom: z.string().trim().min(1, 'Saisissez le nom du produit.').max(255, 'Le nom ne doit pas dépasser 255 caractères.'),
  code_barre: z.string().trim().max(50, 'Code-barres trop long (50 caractères maximum)').optional().or(z.literal('')),
  description: z.string().max(1000).optional().or(z.literal('')),
  // `null` = sans catégorie : l'écran l'envoie ainsi, l'API le refusait (lot 10-E).
  categorie: z.string().trim().max(100, 'La catégorie ne doit pas dépasser 100 caractères.').nullable().optional(),
  prix_achat: prixProduit('prix d’achat'),
  prix_vente: prixProduit('prix de vente'),
  stock: quantiteProduit('stock').default(0),
  stock_min: quantiteProduit('stock minimum').default(5),
  fournisseur_id: z.coerce.number().int().positive('Fournisseur ID invalide').optional(),
  location_id: z.coerce.number().int().positive('Location ID invalide').optional(),
  initial_stock: quantiteProduit('stock initial').optional(),
}).superRefine((data, ctx) => {
  if (data.location_id !== undefined && data.initial_stock === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['initial_stock'],
      message: 'Stock initial requis quand un depot est selectionne',
    });
  }
});

export const updateProduitSchema = z.object({
  reference: z.string().trim().min(1, 'Saisissez la référence du produit.').max(50, 'La référence ne doit pas dépasser 50 caractères.').optional(),
  nom: z.string().trim().min(1, 'Saisissez le nom du produit.').max(255, 'Le nom ne doit pas dépasser 255 caractères.').optional(),
  code_barre: z.string().trim().max(50, 'Code-barres trop long (50 caractères maximum)').optional().or(z.literal('')).optional(),
  description: z.string().max(1000).optional().or(z.literal('')).optional(),
  categorie: z.string().trim().max(100, 'La catégorie ne doit pas dépasser 100 caractères.').nullable().optional(),
  prix_achat: prixProduit('prix d’achat').optional(),
  prix_vente: prixProduit('prix de vente').optional(),
  stock_min: quantiteProduit('stock minimum').optional(),
  fournisseur_id: z.coerce.number().int().positive('Fournisseur ID invalide').nullable().optional(),
  // stock intentionally omitted: use PATCH /:id/stock to adjust stock levels
});

/**
 * Lot 12-A : « Fixer à » envoie le stock voulu (`fixer_a`) et celui que
 * l'écran affichait (`stock_lu`) ; le serveur calcule l'écart sur le stock
 * verrouillé et refuse (409) si le stock a bougé entre-temps. Sinon,
 * `quantite` reste un écart signé.
 */
const STOCK_FIXE_MAX = 10_000_000;
const quantiteOuFixerA = {
  quantite: z.coerce.number().int().refine(val => val !== 0, 'La quantité ne peut pas être zéro').optional(),
  fixer_a: z.coerce
    .number({ error: 'Saisissez le nouveau stock en chiffres.' })
    .int('Le nouveau stock est un nombre entier.')
    .min(0, 'Le stock ne peut pas être négatif.')
    .max(STOCK_FIXE_MAX, 'Nouveau stock trop grand.')
    .optional(),
  stock_lu: z.coerce
    .number({ error: 'Stock lu invalide.' })
    .int('Stock lu invalide.')
    .min(0, 'Stock lu invalide.')
    .optional(),
};
function exigerQuantiteOuFixerA(
  v: { quantite?: number; fixer_a?: number; stock_lu?: number },
  ctx: z.RefinementCtx
) {
  if (v.fixer_a !== undefined) {
    if (v.quantite !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['quantite'], message: 'Envoyez une quantité ou un nouveau stock, pas les deux.' });
    }
    if (v.stock_lu === undefined) {
      ctx.addIssue({ code: 'custom', path: ['stock_lu'], message: 'Le stock affiché à l’écran manque : rechargez la page.' });
    }
  } else if (v.quantite === undefined) {
    ctx.addIssue({ code: 'custom', path: ['quantite'], message: 'Saisissez une quantité.' });
  }
}

/**
 * Lot 12-D : le motif d'une correction, choisi dans une liste ; le texte
 * (`raison`) le précise. Une casse ne fait pas monter le stock, un article
 * retrouvé ne le fait pas baisser (« Fixer à » : vérifié par le service, qui
 * seul connaît l'écart).
 */
const motifCorrection = z.enum(MOTIFS_CORRECTION, {
  error: 'Choisissez le motif : casse, vol, périmé, erreur de saisie, consommation interne, don ou article retrouvé.',
});
function verifierSensMotif(v: { quantite?: number; motif_code?: string }, ctx: z.RefinementCtx) {
  if (v.quantite === undefined) return;
  const refus = refusSensMotif(v.motif_code, v.quantite);
  if (refus) ctx.addIssue({ code: 'custom', path: ['motif_code'], message: refus });
}

export const adjustStockSchema = z
  .object({
    ...quantiteOuFixerA,
    location_id: z.coerce.number().int().positive('Location ID invalide').optional(),
    motif_code: motifCorrection,
    raison: z.string().max(500).optional().or(z.literal('')),
  })
  .superRefine((v, ctx) => {
    exigerQuantiteOuFixerA(v, ctx);
    verifierSensMotif(v, ctx);
  });

export const stockMovementSchema = z
  .object({
    // Lot 12-D : plus de fausse « vente » ni de « réception » par ici — elles
    // passent par une facture, une réception ou un transfert.
    type_mouvement: z.enum(['ajustement', 'perte'], {
      error: 'Seuls un ajustement ou une perte se saisissent ici : une vente passe par une facture, une entrée par une réception.',
    }),
    ...quantiteOuFixerA,
    location_id: z.coerce.number().int().positive('Location ID invalide').optional(),
    motif_code: motifCorrection,
    raison: z.string().max(500).optional().or(z.literal('')),
    reference_liee: z.string().max(50).optional().or(z.literal('')),
  })
  .superRefine((v, ctx) => {
    exigerQuantiteOuFixerA(v, ctx);
    if (v.fixer_a !== undefined && v.type_mouvement !== 'ajustement') {
      ctx.addIssue({ code: 'custom', path: ['fixer_a'], message: 'Un nouveau stock se fixe par un ajustement.' });
    }
    if (v.type_mouvement === 'perte') {
      if (v.quantite !== undefined && v.quantite > 0) {
        ctx.addIssue({ code: 'custom', path: ['quantite'], message: 'Une perte retire du stock : saisissez une quantité négative.' });
      }
      if (!(MOTIFS_SORTIE as readonly string[]).includes(v.motif_code)) {
        ctx.addIssue({ code: 'custom', path: ['motif_code'], message: 'Une perte a pour motif une casse, un vol, un article périmé, une consommation ou un don.' });
      }
    }
    verifierSensMotif(v, ctx);
  });

// ============================================
// Tiers schemas (unified clients + fournisseurs)
// ============================================
// Lot 06-A : `credit_max` NULL = sans limite (choix du gérant), 0 = pas de
// crédit (défaut), > 0 = plafond. `null` doit survivre à la validation :
// `z.coerce.number()` le changerait en 0, donc en « pas de crédit ».
const creditMaxSchema = z
  .union([
    z.null(),
    z.coerce.number().nonnegative().max(15000000, 'Le plafond maximum est de 15 000 000 FCFA'),
  ])
  .optional();

export const createTiersSchema = z.object({
  raison_sociale: z.string().trim().min(1, 'Saisissez le nom ou la raison sociale.').max(255),
  prenom: z.string().max(100).optional().or(z.literal('')),
  telephone: z.string().max(20).optional().or(z.literal('')),
  email: z.string().email('Adresse e-mail invalide.').max(255).optional().or(z.literal('')),
  adresse: z.string().max(1000).optional().or(z.literal('')),
  nif: z.string().max(50).optional().or(z.literal('')),
  rccm: z.string().max(50).optional().or(z.literal('')),
  est_client: z.boolean(),
  est_fournisseur: z.boolean(),
  credit_max: creditMaxSchema,
  delai_paiement: z.string().max(50).optional().or(z.literal('')),
  delai_livraison: z.coerce.number().int().nonnegative().optional(),
  notes: z.string().max(2000).optional().or(z.literal('')),
}).refine(d => d.est_client || d.est_fournisseur, {
  message: 'Cochez au moins un rôle : client ou fournisseur.',
});

export const updateTiersSchema = z.object({
  raison_sociale: z.string().min(1).max(255).optional(),
  prenom: z.string().max(100).optional().or(z.literal('')),
  telephone: z.string().max(20).optional().or(z.literal('')),
  email: z.string().email('Adresse e-mail invalide.').max(255).optional().or(z.literal('')),
  adresse: z.string().max(1000).optional().or(z.literal('')),
  nif: z.string().max(50).optional().or(z.literal('')),
  rccm: z.string().max(50).optional().or(z.literal('')),
  est_client: z.boolean().optional(),
  est_fournisseur: z.boolean().optional(),
  credit_max: creditMaxSchema,
  delai_paiement: z.string().max(50).optional().or(z.literal('')),
  delai_livraison: z.coerce.number().int().nonnegative().optional(),
  notes: z.string().max(2000).optional().or(z.literal('')),
  // Lot 06-A : couper le crédit d'un client (gérant, admin). Le motif est
  // obligatoire pour bloquer ; débloquer l'efface.
  credit_bloque: z.boolean().optional(),
  credit_bloque_motif: z.string().trim().max(500, 'Le motif tient en 500 caractères au plus.').optional(),
}).superRefine((d, ctx) => {
  if (d.credit_bloque === true && !d.credit_bloque_motif) {
    ctx.addIssue({ code: 'custom', path: ['credit_bloque_motif'], message: 'Indiquez pourquoi le crédit est bloqué.' });
  }
});

export const createCompensationSchema = z.object({
  date_compensation: z.string().min(1, 'Date requise'),
  // Lot 03-B : la compensation solde des factures client, en francs entiers.
  montant: montantFrancs(),
  // Lot 04-J : la compensation porte sur des factures choisies, des deux côtés.
  factures_client_ids: z
    .array(z.number().int().positive())
    .min(1, 'Choisissez au moins une facture client à compenser.')
    .max(200),
  factures_fournisseur_ids: z
    .array(z.number().int().positive())
    .min(1, 'Choisissez au moins une facture fournisseur à compenser.')
    .max(200),
  notes: z.string().max(2000).optional().or(z.literal('')),
});

// Lot 08-K : changer le mode d'un paiement (caisse ouverte ou journée close), motif obligatoire.
export const changerModePaiementSchema = z.object({
  methode_paiement: paymentMethodEnum,
  motif: z.string().trim().min(3, 'Indiquez pourquoi le mode change.').max(500),
});

// Lot 04-J : annuler une compensation, motif obligatoire.
export const annulerCompensationSchema = z.object({
  motif: z.string().trim().min(3, 'Indiquez pourquoi la compensation est annulée.').max(500),
});

// ============================================
// Facture schemas
// ============================================
// Lot 03-B : une remise envoyée est appliquée, jamais ignorée — un champ
// inconnu (« remise » au lieu de « remise_pct ») est refusé (400) au lieu
// d'être retiré en silence, ce qui facturait le prix plein.
export const factureLigneSchema = z.strictObject({
  produit_id: z.coerce.number().int().positive('ID produit requis'),
  quantite: z.coerce.number().int().positive('Quantité doit être positive'),
  prix_unitaire: z.coerce.number().positive('Le prix unitaire doit être supérieur à zéro'),
  remise_pct: remisePct.optional(),
  remise_montant: z.coerce
    .number({ error: 'Remise invalide.' })
    .int(SANS_CENTIMES)
    .nonnegative('La remise ne peut pas être négative.')
    .optional(),
});

export const createFactureSchema = z.strictObject({
  tiers_id: z.coerce.number().int().positive('Tiers ID requis').optional(),
  client_id: z.coerce.number().int().positive('Client ID requis').optional(),
  location_id: z.coerce.number().int().positive('Location ID invalide').optional(),
  date_facture: z.string().datetime().optional().or(z.literal('')),
  notes: z.string().max(2000).optional().or(z.literal('')),
  lignes: z.array(factureLigneSchema).min(1, 'Au moins une ligne requise'),
  // Lot 03-B : remise sur le total (« 155 000 → 150 000 »), répartie sur les lignes.
  remise_globale: z.coerce
    .number({ error: 'Remise sur le total invalide.' })
    .int(SANS_CENTIMES)
    .nonnegative('La remise ne peut pas être négative.')
    .optional(),
  remise_globale_pct: remisePct.optional(),
  idempotency_key: z.string().min(8).max(80).optional(),
}).superRefine((data, ctx) => {
  if (data.tiers_id === undefined && data.client_id === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['tiers_id'],
      message: 'Tiers ID ou Client ID requis',
    });
  }
}).transform((data) => {
  return {
    ...data,
    tiers_id: data.tiers_id ?? data.client_id!,
  };
});

export const updateFactureStatutSchema = z.object({
  statut: z.enum(['payee', 'partielle', 'en_attente', 'annulee']),
});

// ============================================
// Lot 23-B : liste des factures — période, boutiques, statuts
// ============================================
const STATUTS_FACTURE = ['payee', 'partielle', 'en_attente', 'annulee'] as const;
const jourAAAAMMJJ = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date attendue au format AAAA-MM-JJ.')
  .refine(estJourDuCalendrier, 'Date invalide.');

/**
 * Lot 01-A : « 2026-02-31 » a le bon format, mais ce jour n'existe pas —
 * `Date.parse` l'acceptait (V8 le reporte au 3 mars) et PostgreSQL le refusait
 * en 500. On reconstruit le jour et on vérifie qu'il retombe sur lui-même.
 */
function estJourDuCalendrier(jour: string): boolean {
  const [annee, mois, quantieme] = jour.split('-').map(Number);
  const date = new Date(Date.UTC(annee, mois - 1, quantieme));
  return date.getUTCFullYear() === annee && date.getUTCMonth() === mois - 1 && date.getUTCDate() === quantieme;
}

/** « a,b » ou ['a','b'] → ['a','b'] ; vide → absent. */
const listeSeparee = (v: unknown) => {
  if (v === undefined || v === null || v === '') return undefined;
  const brut = Array.isArray(v) ? v.join(',') : String(v);
  const morceaux = brut.split(',').map((s) => s.trim()).filter(Boolean);
  return morceaux.length > 0 ? morceaux : undefined;
};
export const listFacturesQuerySchema = z
  .object({
    search: z.string().trim().max(100).optional(),
    statut: z.preprocess(
      listeSeparee,
      z.array(z.enum(STATUTS_FACTURE, { error: 'Statut de facture inconnu.' })).max(4).optional()
    ),
    du: z.preprocess((v) => (v === '' ? undefined : v), jourAAAAMMJJ.optional()),
    au: z.preprocess((v) => (v === '' ? undefined : v), jourAAAAMMJJ.optional()),
    location_id: z.preprocess(
      listeSeparee,
      z.array(z.coerce.number({ error: 'Boutique invalide.' }).int('Boutique invalide.').positive('Boutique invalide.')).max(50).optional()
    ),
  })
  .refine((q) => !q.du || !q.au || q.du <= q.au, { message: 'La date de fin précède la date de début.', path: ['au'] });

// ============================================
// Paiement schemas
// ============================================
export const createPaiementSchema = z.object({
  // facture_id is optional here: present in body for the standalone POST /paiements route,
  // or supplied via the URL param on POST /factures/:factureId/paiements
  facture_id: z.coerce.number().int().positive().optional(),
  montant: montantFrancs(),
  methode_paiement: paymentMethodEnum,
  date_paiement: z.string().optional(),
  reference: z.string().max(100).optional().or(z.literal('')),
  notes: z.string().max(1000).optional().or(z.literal('')),
  session_caisse_id: z.coerce.number().int().positive().optional(),
  idempotency_key: cleIdempotence().optional(),
  // D3 : un paiement enregistre exactement `montant`. Les acomptes du client ne
  // sont imputés que sur demande explicite (`appliquer_acomptes: true`) ou via
  // POST /acomptes/:id/apply. `skip_acompte_application` est conservé pour les
  // clients d'API existants ; c'est désormais le comportement par défaut.
  appliquer_acomptes: z.boolean().optional(),
  skip_acompte_application: z.boolean().optional(),
});

// ============================================
// Étiquettes : codes-barres internes (lot 3, migration 110)
// ============================================
export const genererCodesBarresSchema = z.object({
  produit_ids: z
    .array(z.coerce.number().int().positive())
    .min(1, 'Choisissez au moins un produit.')
    .max(500, '500 produits au plus à la fois.'),
});

// Lot 10-B : corriger le coût d'un produit (gérant, admin)
export const corrigerCoutSchema = z.object({
  cout: z.coerce
    .number({ error: 'Saisissez le nouveau coût en chiffres.' })
    .positive('Le coût doit être supérieur à 0.')
    .max(PRIX_MAX, 'Le coût ne peut pas dépasser 999 999 999 999 FCFA.'),
  motif: z
    .string({ error: 'Dites pourquoi le coût change.' })
    .trim()
    .max(500, 'Motif trop long (500 caractères au plus).')
    .optional(),
  apercu: z.boolean().optional(),
}).superRefine((v, ctx) => {
  // L'aperçu n'écrit rien : le motif n'est exigé que pour corriger.
  if (!v.apercu && (v.motif ?? '').length < 3) {
    ctx.addIssue({ code: 'custom', path: ['motif'], message: 'Dites pourquoi le coût change (3 caractères au moins).' });
  }
});

// ============================================
// Vente comptoir (facture + encaissement en une transaction)
// ============================================
export const venteComptoirSchema = z.strictObject({
  tiers_id: z.coerce.number().int().positive().optional(),
  location_id: z.coerce.number().int().positive().optional(),
  lignes: z
    .array(
      // Lot 03-B : pas de remise au comptoir (saisie : lot 07-H) — un champ en
      // trop est refusé, jamais ignoré.
      z.strictObject({
        produit_id: z.coerce.number().int().positive(),
        quantite: z.coerce.number().int('Quantité entière attendue.').positive('Quantité supérieure à 0 attendue.'),
        prix_unitaire: z.coerce.number().positive('Prix supérieur à 0 attendu.'),
      })
    )
    .min(1, 'Ajoutez au moins un article avant d’encaisser.')
    .max(500, 'Une vente comptoir ne peut pas dépasser 500 lignes.'),
  paiements: z
    .array(
      z.strictObject({
        methode_paiement: paymentMethodEnum,
        montant: montantFrancs('Montant supérieur à 0 attendu.').optional(),
        reference: z.string().max(100).optional(),
      })
    )
    .min(1, 'Choisissez un mode de paiement.')
    .max(4, 'Quatre modes de paiement au plus par vente.'),
  especes_recues: z.coerce.number().int(SANS_CENTIMES).nonnegative().max(1_000_000_000).optional(),
  idempotency_key: cleIdempotence().min(8).optional(),
  notes: z.string().max(1000).optional(),
});

// ============================================
// Commande schemas
// ============================================
export const commandeLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive('Produit ID requis'),
  quantite: z.coerce.number().int().positive('Quantité doit être positive'),
  prix_unitaire: z.coerce.number().nonnegative('Prix unitaire doit être positif'),
});

export const createCommandeSchema = z.object({
  tiers_id: z.coerce.number().int().positive('Tiers ID requis'),
  date_commande: z.string().datetime().optional().or(z.literal('')),
  notes: z.string().max(2000).optional().or(z.literal('')),
  date_livraison_prevue: z.string().optional().or(z.literal('')),
  lignes: z.array(commandeLigneSchema).min(1, 'Au moins une ligne requise'),
});

// Lot 16-B : les six états ; le service décide du passage (409 sinon).
export const updateCommandeStatutSchema = z.object({
  statut: z.enum(['brouillon', 'envoyee', 'recue_partiel', 'recue', 'soldee', 'annulee'], {
    error: 'Statut de commande inconnu.',
  }),
  motif: z.string().trim().max(500, 'Motif : 500 caractères au plus.').optional().or(z.literal('')),
});

// ============================================
// Facture fournisseur (supplier invoice) schemas
// ============================================
export const factureFournisseurLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive().optional(),
  description: z.string().max(500).optional().or(z.literal('')),
  quantite: z.coerce.number().positive('Quantité doit être positive'),
  prix_unitaire: z.coerce.number().nonnegative('Prix unitaire invalide'),
}).refine(l => l.produit_id !== undefined || (l.description && l.description.length > 0), {
  message: 'Chaque ligne doit avoir un produit ou une description',
});

export const createFactureFournisseurSchema = z.object({
  tiers_id: z.coerce.number().int().positive().optional(),
  fournisseur_id: z.coerce.number().int().positive().optional(),
  reception_id: z.coerce.number().int().positive().optional(),
  commande_id: z.coerce.number().int().positive().optional(),
  numero_facture_fournisseur: z.string().min(1, 'Numéro de facture requis').max(100),
  date_facture: z.string().min(1, 'Date de facture requise'),
  date_echeance: z.string().optional().or(z.literal('')),
  condition_paiement: z.string().max(100).optional().or(z.literal('')),
  notes: z.string().max(2000).optional().or(z.literal('')),
  lignes: z.array(factureFournisseurLigneSchema).min(1, 'Au moins une ligne requise'),
}).refine(d => d.tiers_id !== undefined || d.fournisseur_id !== undefined, {
  message: 'Fournisseur (tiers_id) requis',
});

export const recordFactureFournisseurPaiementSchema = z.object({
  montant: z.coerce.number().positive('Montant doit être positif'),
  methode_paiement: paymentMethodEnum,
  reference: z.string().max(100).optional().or(z.literal('')),
  idempotency_key: z.string().min(8).max(80).optional(),
  // Lot 18-B : la caisse d'où sort l'argent (session ou caisse), et la date du paiement.
  magasin_id: z.coerce.number().int().positive().optional(),
  session_caisse_id: z.coerce.number().int().positive().optional(),
  date_paiement: z.string().max(40).optional(),
});

// ============================================
// Payroll schemas
// ============================================
export const createPayrollRunSchema = z.object({
  periode: z.string().regex(/^\d{4}-\d{2}$/, "Période au format 'YYYY-MM' requise"),
  notes: z.string().max(2000).optional().or(z.literal('')),
});

export const updatePayslipSchema = z.object({
  primes: z.coerce.number().nonnegative('Primes invalides').optional(),
  deductions: z.coerce.number().nonnegative('Déductions invalides').optional(),
  notes: z.string().max(1000).optional().or(z.literal('')),
});

export const markPayrollPaidSchema = z.object({
  methode_paiement: paymentMethodEnum.optional(),
});

// ============================================
// Devis schemas
// ============================================
export const devisLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive('Produit ID requis').optional(),
  description: z.string().max(255).optional().or(z.literal('')),
  quantite: z.coerce.number().int().positive('Quantité doit être positive'),
  prix_unitaire: z.coerce.number().positive('Le prix unitaire doit être supérieur à zéro'),
  remise_pct: z.coerce.number().nonnegative().max(100).optional(),
  remise_montant: z.coerce.number().nonnegative().optional(),
});

/**
 * Lot 01-A : la validité d'un devis est un jour du calendrier (AAAA-MM-JJ) ;
 * vide = non fournie (création : J+30, modification : inchangée). « Pas une
 * date » répondait 500. Le service vérifie qu'elle ne précède pas le devis.
 */
const validiteDevis = z.preprocess(
  (v) => (v === '' || v === null ? undefined : v),
  jourAAAAMMJJ.optional()
);

export const createDevisSchema = z.object({
  tiers_id: z.coerce.number().int().positive('Tiers ID requis'),
  lignes: z.array(devisLigneSchema).min(1, 'Au moins une ligne requise'),
  date_validite: validiteDevis,
  notes: z.string().max(2000).optional().or(z.literal('')),
  conditions: z.string().max(2000).optional().or(z.literal('')),
  location_id: z.coerce.number().int().positive().optional(),
  remise_globale: z.coerce.number().nonnegative().optional(),
  remise_globale_pct: z.coerce.number().nonnegative().max(100).optional(),
});

export const updateDevisSchema = z.object({
  tiers_id: z.coerce.number().int().positive().optional(),
  lignes: z.array(devisLigneSchema).optional(),
  date_validite: validiteDevis,
  notes: z.string().max(2000).optional().or(z.literal('')).optional(),
  conditions: z.string().max(2000).optional().or(z.literal('')).optional(),
  location_id: z.coerce.number().int().positive().optional(),
  remise_globale: z.coerce.number().nonnegative().optional(),
  remise_globale_pct: z.coerce.number().nonnegative().max(100).optional(),
});

export const updateDevisStatutSchema = z.object({
  // « converti » reste accepté ici pour que le service dise pourquoi il le refuse
  // (« Facturé » est posé tout seul) ; « Expiré » se calcule, il ne se choisit pas.
  statut: z.enum(['brouillon', 'envoye', 'accepte', 'refuse', 'annule', 'converti']),
  // Lot 01-A : nouvelle fin de validité d'un devis expiré, à confirmer ou envoyer.
  prolonger_jusqu_au: z.preprocess((v) => (v === '' || v === null ? undefined : v), jourAAAAMMJJ.optional()),
});

// ============================================
// Bon de livraison schemas
// ============================================
export const bonLivraisonLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive('Produit ID requis').optional(),
  description: z.string().max(255).optional().or(z.literal('')),
  quantite_commandee: z.coerce.number().int().positive('Quantité commandée doit être positive'),
  quantite_livree: z.coerce.number().int().nonnegative().optional(),
  prix_unitaire: z.coerce.number().positive('Le prix unitaire doit être supérieur à zéro'),
  // Lot 03-A : la ligne du devis livrée (à défaut, une ligne du même produit).
  devis_ligne_id: z.coerce.number().int().positive().optional(),
  // Lot 02-A : article absent du devis livré quand même (case « Ajout hors devis »).
  hors_devis: z.boolean().optional(),
});

export const createBonLivraisonSchema = z.object({
  tiers_id: z.coerce.number().int().positive('Tiers ID requis'),
  devis_id: z.coerce.number().int().positive('Devis ID requis'),
  lignes: z.array(bonLivraisonLigneSchema).min(1, 'Au moins une ligne requise'),
  notes: z.string().max(2000).optional().or(z.literal('')),
  adresse_livraison: z.string().max(1000).optional().or(z.literal('')),
  date_livraison_prevue: z.string().optional().or(z.literal('')),
  location_id: z.coerce.number().int().positive().optional(),
});

export const updateBonLivraisonSchema = z.object({
  tiers_id: z.coerce.number().int().positive().optional(),
  lignes: z.array(bonLivraisonLigneSchema).optional(),
  notes: z.string().max(2000).optional().or(z.literal('')).optional(),
  adresse_livraison: z.string().max(1000).optional().or(z.literal('')).optional(),
  date_livraison_prevue: z.string().optional().or(z.literal('')).optional(),
  location_id: z.coerce.number().int().positive().optional(),
});

export const updateBonLivraisonStatutSchema = z.object({
  statut: z.enum(['brouillon', 'valide', 'livre', 'facture', 'annule']),
});

// ============================================
// Avoir (credit note) schemas
// ============================================
export const avoirLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive('Produit ID requis').optional(),
  description: z.string().max(255).optional().or(z.literal('')),
  quantite: z.coerce.number().int().positive('Quantité doit être positive'),
  prix_unitaire: z.coerce.number().positive('Le prix unitaire doit être supérieur à zéro'),
});

export const createAvoirFromRetourSchema = z.object({
  retour_id: z.coerce.number().int().positive('Retour ID requis'),
});

export const createAvoirManualSchema = z.object({
  tiers_id: z.coerce.number().int().positive('Tiers ID requis'),
  facture_origine_id: z.coerce.number().int().positive('Facture d\'origine requise'),
  retour_id: z.coerce.number().int().positive().optional(),
  lignes: z.array(avoirLigneSchema).min(1, 'Au moins une ligne requise'),
  avoir_type: z.enum(['retour', 'echange', 'remise_commerciale', 'erreur']).optional(),
  notes: z.string().max(2000).optional().or(z.literal('')),
  location_id: z.coerce.number().int().positive().optional(),
});

export const updateAvoirStatutSchema = z.object({
  statut: z.enum(['brouillon', 'valide', 'annule', 'utilise']),
});

// ============================================
// Company Settings schema
// ============================================
export const companySettingsSchema = z.object({
  nom: z.string().min(1, 'Nom requis').max(100, 'Nom max 100 caractères').optional(),
  adresse: z.string().max(500).nullable().optional().or(z.literal('')),
  telephone: z.string().max(50).nullable().optional().or(z.literal('')),
  email: z.string().email('Adresse e-mail invalide.').max(100).nullable().optional().or(z.literal('')),
  site_web: z.string().max(100).nullable().optional().or(z.literal('')),
  nif: z.string().max(50).nullable().optional().or(z.literal('')),
  rc: z.string().max(50).nullable().optional().or(z.literal('')),
  ai: z.string().max(50).nullable().optional().or(z.literal('')),
  cb: z.string().max(100).nullable().optional().or(z.literal('')),
  devise: z.string().min(1, 'Devise requise').max(10, 'Devise max 10 caractères').optional(),
  logo_url: z.string().max(2 * 1024 * 1024, 'Le logo ne doit pas dépasser 2 Mo').nullable().optional().or(z.literal('')),
  taux_conversion: z.coerce.number().positive('Taux de conversion doit être positif').max(999999).optional(),
  // Modules masqués dans l'interface (migration 098). Le catalogue des clés vit
  // côté frontend : on ne valide donc que la forme, pas l'appartenance — sinon
  // toute nouvelle entrée du catalogue exigerait un déploiement backend.
  modules_desactives: z
    .array(z.string().regex(/^[a-z0-9-]{1,50}$/, 'Clé de module invalide'))
    .max(200, 'Trop de modules désactivés')
    .optional(),
  // Profil métier (migration 109) : mêmes valeurs que la contrainte CHECK.
  type_activite: z
    .enum(['general', 'informatique', 'habillement', 'libre_service'], { error: 'Type d’activité inconnu.' })
    .optional(),
  ticket_message: z
    .string()
    .max(300, 'Le message du ticket ne doit pas dépasser 300 caractères.')
    .nullable()
    .optional(),
  // Lot 08-B : plafond d'une sortie d'argent sans accord du gérant (FCFA entiers).
  plafond_sortie_caisse: z.coerce.number().int(SANS_CENTIMES).nonnegative('Le plafond doit être positif ou nul.').max(1_000_000_000).optional(),
});

// ============================================
// CRM schemas (crm_interactions / crm_taches, migration 068)
// ============================================
export const createCrmInteractionSchema = z.object({
  tiers_id: z.coerce.number().int().positive('Tiers requis'),
  type: z.string().min(1, 'Type requis').max(50),
  sujet: z.string().min(1, 'Sujet requis').max(200),
  description: z.string().max(5000).optional().or(z.literal('')),
  date_interaction: z.string().max(40).optional().or(z.literal('')),
  date_rappel: z.string().max(40).nullable().optional().or(z.literal('')),
  priorite: z.string().max(20).optional(),
  statut: z.string().max(20).optional(),
});

export const updateCrmInteractionSchema = createCrmInteractionSchema
  .omit({ tiers_id: true })
  .partial();

export const createCrmTacheSchema = z.object({
  tiers_id: z.coerce.number().int().positive().nullable().optional(),
  titre: z.string().min(1, 'Titre requis').max(200),
  description: z.string().max(5000).optional().or(z.literal('')),
  priorite: z.string().max(20).optional(),
  date_echeance: z.string().max(40).nullable().optional().or(z.literal('')),
  assigne_a: z.coerce.number().int().positive().nullable().optional(),
});

export const updateCrmTacheStatutSchema = z.object({
  statut: z.string().min(1, 'Statut requis').max(20),
});

// ============================================
// Acompte schemas (client + fournisseur)
// ============================================
export const applyAcompteSchema = z.object({
  facture_id: z.coerce.number().int().positive('Facture ID requis'),
  montant: z.coerce.number().positive('Montant doit être positif'),
  idempotency_key: cleIdempotence().optional(),
});

export const refundAcompteSchema = z.object({
  montant: z.coerce.number().positive('Montant doit être positif'),
  methode_paiement: paymentMethodEnum,
  session_caisse_id: z.coerce.number().int().positive().optional(),
  notes: z.string().max(1000).optional().or(z.literal('')),
  idempotency_key: cleIdempotence().optional(),
});

// Lot 03-B : côté client, en francs entiers (le fournisseur garde le centime).
export const applyAcompteClientSchema = applyAcompteSchema.extend({ montant: montantFrancs() });
export const refundAcompteClientSchema = refundAcompteSchema.extend({ montant: montantFrancs() });

// PATCH /retours/:id/statut
export const updateReturnStatutSchema = z.object({
  statut: z.enum(['en_attente', 'traite', 'annule']),
});

// POST /avoirs/:id/apply-to-facture — lot 05-B : le montant choisi (défaut :
// tout ce que la facture doit et que l'avoir porte) ; `reste_lu`, le reste de
// l'avoir lu à l'écran (409 s'il a changé).
export const applyAvoirToFactureSchema = z.object({
  facture_id: z.coerce.number().int().positive('Facture requise'),
  montant: montantFrancs().optional(),
  reste_lu: z.coerce.number().min(0, 'Reste lu invalide.').optional(),
});

// POST /avoirs/:id/rembourser — pay a valid credit note back (E3). Lot 05-B :
// `montant` (défaut : tout ce qui se rembourse) et `reste_lu` obligatoire — un
// renvoi trouve un autre reste et ne rembourse pas deux fois.
export const rembourserAvoirSchema = z.object({
  methode_paiement: paymentMethodEnum,
  montant: montantFrancs().optional(),
  reste_lu: z.coerce.number({ error: 'Indiquez le reste de l’avoir lu à l’écran.' }).min(0, 'Reste lu invalide.'),
  notes: z.string().max(1000, 'Note trop longue (1 000 caractères maximum).').optional().or(z.literal('')),
  reference: z.string().max(100, 'Référence trop longue (100 caractères maximum).').optional().or(z.literal('')),
});

// POST /tiers/recompute-allocations — one-time E1 re-spread (simulation by default).
export const recomputeAllocationsSchema = z.object({
  appliquer: z.boolean().optional(),
  accepter_ecarts: z.boolean().optional(),
  tiers_id: z.coerce.number().int().positive().optional(),
});

// PUT /paiements/:id — partial update; rewrites amount then recomputes FIFO.
export const updatePaiementSchema = z.object({
  montant: montantFrancs().optional(),
  methode_paiement: paymentMethodEnum.optional(),
  reference: z.string().max(100).optional().or(z.literal('')),
  notes: z.string().max(1000).optional().or(z.literal('')),
  date_paiement: z.string().optional(),
});

// POST /stock-transfers — inter-location stock move.
export const createStockTransferSchema = z.object({
  location_source_id: z.coerce.number().int().positive('Location source requise'),
  location_destination_id: z.coerce.number().int().positive('Location destination requise'),
  notes: z.string().max(1000).optional().or(z.literal('')),
  lignes: z.array(z.object({
    produit_id: z.coerce.number().int().positive(),
    quantite_demandee: z.coerce.number().int().positive('Quantité doit être > 0'),
  })).min(1, 'Au moins une ligne requise'),
});

// POST /stock-transfers/:id/recevoir (lot 13-E) — sans lignes : tout l'expédié est arrivé.
export const recevoirTransfertSchema = z
  .object({
    lignes: z
      .array(
        z.object({
          produit_id: z.coerce.number().int().positive(),
          quantite_recue: z.coerce.number().int('Quantité entière requise').min(0, 'Quantité négative'),
        })
      )
      .optional(),
  })
  .strict();

// POST/PUT /stock-locations
export const createStockLocationSchema = z.object({
  code: z.string().min(1, 'Code requis').max(20),
  nom: z.string().min(1, 'Nom requis').max(100),
  adresse: z.string().max(500).optional().or(z.literal('')),
  responsable_id: z.coerce.number().int().positive().optional().nullable(),
  est_principal: z.boolean().optional(),
  // Lot 08-G / 13-B : le type décide (vente, caisse), plus le nom.
  location_type: z.enum(['magasin', 'depot'], { error: 'Choisissez « Boutique » ou « Dépôt ».' }),
});
export const updateStockLocationSchema = createStockLocationSchema.partial();

// Admin user management (create / update)
const strongPassword = z.string().refine(isStrongPassword, PASSWORD_POLICY_MESSAGE);

export const adminCreateUserSchema = z.object({
  username: z.string().min(1, 'Username requis').max(50),
  password: strongPassword,
  role_id: z.coerce.number().int().positive('role_id requis'),
  email: z.string().email('Adresse e-mail invalide.').optional().or(z.literal('')),
  nom_complet: z.string().max(200).optional().or(z.literal('')),
  location_ids: z.array(z.coerce.number().int().positive()).optional(),
  // Lot 13-C : emplacement par défaut, parmi les emplacements cochés.
  location_defaut_id: z.coerce.number().int().positive().nullable().optional(),
});

export const adminUpdateUserSchema = z.object({
  email: z.string().email('Adresse e-mail invalide.').optional().or(z.literal('')),
  nom_complet: z.string().max(200).optional().or(z.literal('')),
  role_id: z.coerce.number().int().positive().optional(),
  actif: z.boolean().optional(),
  password: strongPassword.optional(),
  location_ids: z.array(z.coerce.number().int().positive()).optional(),
  // Lot 13-C : emplacement par défaut, parmi les emplacements cochés.
  location_defaut_id: z.coerce.number().int().positive().nullable().optional(),
});

// POST /tiers/:id/acomptes-client + /tiers/:id/acomptes-fournisseur
export const recordAcompteSchema = z.object({
  montant: z.coerce.number().positive('Montant doit être positif'),
  methode_paiement: paymentMethodEnum,
  notes: z.string().max(1000).optional().or(z.literal('')),
  magasin_id: z.coerce.number().int().positive().optional(),
  reference_number: z.string().max(100).optional().or(z.literal('')),
  session_caisse_id: z.coerce.number().int().positive().optional(),
  idempotency_key: cleIdempotence().optional(),
});
// Lot 03-B : l'acompte d'un client est en francs entiers.
export const recordAcompteClientSchema = recordAcompteSchema.extend({ montant: montantFrancs() });

// ============================================
// Caisse magasin schemas
// ============================================
export const ouvrirSessionCaisseSchema = z.object({
  magasin_id: z.coerce.number().int().positive('Magasin ID requis'),
  fond_initial: z.coerce.number().int(SANS_CENTIMES).nonnegative('Fond initial doit être positif ou nul'),
  commentaire_ouverture: z.string().max(2000).optional().or(z.literal('')),
  // Lot 08-B : raison d'un fonds compté différent de celui laissé la veille.
  motif_ecart_ouverture: z.string().max(500, 'Motif trop long (500 caractères au plus).').optional().or(z.literal('')),
});

export const cloturerSessionCaisseSchema = z.object({
  fond_final_compte: z.coerce.number().int(SANS_CENTIMES).nonnegative('Fond final compté doit être positif ou nul'),
  commentaire_cloture: z.string().max(2000).optional().or(z.literal('')),
  // Lot 08-B : laissé dans le tiroir pour la session suivante, et à qui le reste est remis.
  fond_laisse: z.coerce.number().int(SANS_CENTIMES).nonnegative('Le fonds laissé doit être positif ou nul.').optional(),
  remis_a: z.string().trim().max(150, 'Nom trop long (150 caractères au plus).').optional().or(z.literal('')),
  // Lot 08-C : dernier mouvement vu à l'écran (null : aucun) et clé de la fenêtre de clôture.
  dernier_mouvement_id: z.union([z.number().int().positive(), z.null()]).optional(),
  cle_cloture: z.string().trim().min(8).max(80).optional(),
});

export const createMouvementDiversSchema = z.object({
  type: z.enum(['encaissement', 'decaissement']),
  categorie: z.enum(['apport', 'retrait_banque', 'autre_entree', 'autre_sortie']),
  montant: montantFrancs(),
  methode_paiement: paymentMethodEnum,
  libelle: z.string().trim().min(3, 'Libellé (motif) obligatoire (au moins 3 caractères)').max(500),
  idempotency_key: cleIdempotence().optional(),
});

// ============================================
// Dépenses (V2) schemas
// ============================================
export const createDepenseSchema = z.object({
  magasin_id: z.coerce.number().int().positive('Magasin ID requis'),
  categorie_id: z.coerce.number().int().positive('Catégorie requise'),
  montant: montantFrancs(),
  methode_paiement: paymentMethodEnum,
  date_depense: z.string().max(40).optional().or(z.literal('')),
  description: z.string().min(1, 'Description requise').max(2000),
  beneficiaire_libre: z.string().max(255).optional().or(z.literal('')),
  fournisseur_id: z.coerce.number().int().positive().nullable().optional(),
  justificatif_url: z.string().max(500).optional().or(z.literal('')),
  // Lot 09-A : clé créée à l'ouverture du formulaire (anti-double envoi).
  cle_saisie: z.string().trim().min(1).max(80).optional(),
});

export const updateDepenseSchema = createDepenseSchema.omit({ magasin_id: true, cle_saisie: true }).partial();


// ============================================
// Comptabilité (pièce comptable) schemas
// ============================================
// ============================================
// Employé schemas
// ============================================
export const createEmployeSchema = z.object({
  utilisateur_id: z.coerce.number().int().positive().optional(),
  matricule: z.string().min(1, 'Matricule requis').max(50),
  nom_complet: z.string().min(1, 'Nom complet requis').max(255),
  poste: z.string().max(100).optional().or(z.literal('')),
  departement: z.string().max(100).optional().or(z.literal('')),
  date_embauche: z.string().min(1, "Date d'embauche requise"),
  date_naissance: z.string().max(40).optional().or(z.literal('')),
  telephone: z.string().max(20).optional().or(z.literal('')),
  email: z.string().email('Adresse e-mail invalide.').max(255).optional().or(z.literal('')),
  adresse: z.string().max(1000).optional().or(z.literal('')),
  salaire_base: z.coerce.number().nonnegative('Salaire invalide').optional(),
  commission_taux: z.coerce.number().nonnegative('Taux de commission invalide').max(100, 'Taux de commission max 100%').optional(),
});

export const updateEmployeSchema = createEmployeSchema
  .omit({ utilisateur_id: true })
  .partial()
  .extend({ actif: z.boolean().optional() });

export const recordEmployeShiftSchema = z.object({
  employe_id: z.coerce.number().int().positive('Employé requis'),
  date_shift: z.string().min(1, 'Date du shift requise'),
  heure_prevue_debut: z.string().max(20).optional().or(z.literal('')),
  heure_prevue_fin: z.string().max(20).optional().or(z.literal('')),
  heure_debut: z.string().max(20).optional().or(z.literal('')),
  heure_fin: z.string().max(20).optional().or(z.literal('')),
  statut: z.enum(['prevu', 'en_cours', 'termine', 'absent']).optional().or(z.literal('')),
  notes: z.string().max(2000).optional().or(z.literal('')),
});

// ============================================
// Demandes de réapprovisionnement
// ============================================

const demandeLigneSchema = z.object({
  produit_id: z.coerce.number().int().positive(),
  quantite_demandee: z.coerce.number().int().positive('Quantité demandée invalide'),
  notes: z.string().max(1000).optional().or(z.literal('')),
});

export const createDemandeSchema = z.object({
  magasin_id: z.coerce.number().int().positive('magasin_id requis'),
  depot_id: z.coerce.number().int().positive('depot_id requis'),
  motif: z.string().max(2000).optional().or(z.literal('')),
  lignes: z.array(demandeLigneSchema).min(1, 'La demande doit contenir au moins une ligne'),
});

export const updateDemandeSchema = z.object({
  motif: z.string().max(2000).optional().or(z.literal('')),
  lignes: z.array(demandeLigneSchema).min(1, 'La demande doit contenir au moins une ligne'),
});

export const decideDemandeSchema = z.object({
  decision: z.enum(['approuvee', 'refusee']),
  raison_refus: z.string().max(2000).optional().or(z.literal('')),
  lignes_decision: z.array(z.object({
    ligne_id: z.coerce.number().int().positive(),
    quantite_approuvee: z.coerce.number().int().nonnegative(),
  })).optional(),
});

// ============================================
// Payroll statutory config (admin)
// ============================================

export const updateCotisationSchema = z.object({
  taux_salarial: z.coerce.number().min(0).max(100).optional(),
  taux_patronal: z.coerce.number().min(0).max(100).optional(),
  plafond: z.number().nonnegative().nullable().optional(),
  actif: z.boolean().optional(),
});

// POST /payroll/config/cotisations (U-11). Rates are FRACTIONS like the stored
// values: 0.063 = 6,3 % (the Paramètres page converts from percent).
const tauxFraction = z.coerce.number()
  .min(0, 'Le taux ne peut pas être négatif.')
  .max(1, 'Le taux est une fraction : 0,063 pour 6,3 %.');

export const createCotisationSchema = z.object({
  code: z.string().trim()
    .min(2, 'Saisissez un code (2 caractères au moins).')
    .max(20, 'Le code fait 20 caractères au plus.')
    .regex(/^[A-Za-z0-9_]+$/, 'Le code ne contient que des lettres, des chiffres et « _ ».')
    .transform((v) => v.toUpperCase()),
  libelle: z.string().trim().min(2, 'Saisissez le libellé de la cotisation.').max(120),
  taux_salarial: tauxFraction,
  taux_patronal: tauxFraction,
  plafond: z.coerce.number().positive('Le plafond doit être supérieur à 0.').nullable().optional(),
  actif: z.boolean().optional(),
});

export const replaceBaremesSchema = z.object({
  baremes: z.array(z.object({
    tranche_min: z.coerce.number().nonnegative(),
    tranche_max: z.number().positive().nullable(),
    taux: z.coerce.number().min(0).max(100),
  })).min(1, 'baremes (array) requis'),
});

// 3-way match tolerance config (admin)
export const updateMatchConfigSchema = z.object({
  qte_tolerance_pct: z.coerce.number().min(0).max(100).optional(),
  prix_tolerance_pct: z.coerce.number().min(0).max(100).optional(),
  bloquer: z.boolean().optional(),
});

export const receivablesReportQuerySchema = z.object({
  search: z.string().trim().max(100, 'Recherche trop longue').optional(),
  min_amount: z.coerce.number().nonnegative('Le solde minimum doit être positif').optional(),
  bucket: z.enum(['all', 'moins_30_jours', 'entre_30_60_jours', 'plus_60_jours']).default('all'),
  location_id: z.coerce.number().int().positive('Emplacement invalide').optional(),
  page: z.coerce.number().int().positive('Page invalide').default(1),
  limit: z.coerce.number().int().min(1).max(100, 'Maximum 100 lignes par page').default(20),
});

/**
 * Lot 23-A : période d'un rapport en jours entiers (`AAAA-MM-JJ`), bornes
 * comprises. Une date invalide partait en 500 (erreur Postgres).
 */
const jourDeRapport = z
  .string({ error: 'Indiquez la date au format AAAA-MM-JJ' })
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Indiquez la date au format AAAA-MM-JJ')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Cette date n’existe pas');

export const periodeRapportQuerySchema = z
  .object({
    date_debut: jourDeRapport,
    date_fin: jourDeRapport,
    limit: z.coerce.number().int().min(1).max(100, 'Maximum 100 lignes').optional(),
  })
  .refine((q) => q.date_debut <= q.date_fin, {
    message: 'La date de fin précède la date de début',
    path: ['date_fin'],
  });

/**
 * Lot 21-A : horizon de la trésorerie prévisionnelle, en jours, jour N compris
 * (défaut 90). « abc » ou 0 répondent 400 au lieu d'un horizon deviné.
 */
export const tresorerieQuerySchema = z.object({
  jours: z.coerce
    .number({ error: 'Horizon : un nombre de jours entre 1 et 366.' })
    .int('Horizon : un nombre entier de jours.')
    .min(1, 'Horizon : au moins 1 jour.')
    .max(366, 'Horizon : 366 jours au plus.')
    .optional(),
});

/** Lots 15-D et 12-F : « Pertes et écarts » d'une période, un emplacement ou tous. */
export const pertesRapportQuerySchema = z
  .object({
    date_debut: jourDeRapport,
    date_fin: jourDeRapport,
    location_id: z.coerce
      .number({ error: 'Emplacement invalide' })
      .int('Emplacement invalide')
      .positive('Emplacement invalide')
      .optional(),
  })
  .refine((q) => q.date_debut <= q.date_fin, {
    message: 'La date de fin précède la date de début',
    path: ['date_fin'],
  });

// Lot/batch (migration 015) and serial-number (migration 016) tracking schemas
// were removed with the batch/serial module (no routes/UI ever wired). The
// backing tables are dropped in migration 085.
