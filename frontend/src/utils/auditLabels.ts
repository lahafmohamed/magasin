import { formatCurrency, formatDateTime } from './format';
import { ROLE_LABELS } from './roles';

/**
 * Lot 26-C2 : le journal d'audit en français. Un geste se lit « Prix changé ·
 * Souris sans fil » ; un champ « Prix de vente : 5 000 → 4 500 FCFA » ; un
 * code inconnu reste lisible (« Mise a jour » → « Mise a jour »).
 */

/** Ligne de `GET /admin/audit`. */
export interface AuditEntry {
  id: number;
  action: string;
  table_name: string;
  record_id: number | null;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  created_at: string;
  user_id: number | null;
  user_nom: string | null;
  user_nom_complet?: string | null;
  /** Lot 26-A1 : numéro imprimé de la pièce, montant, motif, boutique. */
  document_numero?: string | null;
  montant?: number | string | null;
  motif?: string | null;
  magasin_id?: number | null;
  source?: 'ecran' | 'api' | 'systeme' | null;
  /** Lot 26-C2 : nom du produit, du contact ou du client de la facture. */
  libelle?: string | null;
  magasin_nom?: string | null;
}

/** Nom de chaque type d'élément journalisé. */
export const ELEMENT_LABELS: Record<string, string> = {
  acomptes_clients: 'Acompte client',
  acomptes_fournisseur: 'Acompte fournisseur',
  attachments: 'Pièce jointe',
  bons_livraison: 'Bon de livraison',
  commandes_fournisseur: 'Commande fournisseur',
  company_settings: 'Paramètres de l’entreprise',
  demandes_reapprovisionnement: 'Demande de réapprovisionnement',
  depenses: 'Dépense',
  devis: 'Devis',
  ecritures_comptables: 'Écriture',
  employes: 'Employé',
  factures: 'Facture',
  factures_avoir: 'Avoir',
  factures_fournisseur: 'Facture fournisseur',
  inventaires: 'Inventaire',
  mouvements_caisse: 'Tiroir de caisse',
  paiements: 'Paiement',
  paiements_fournisseur: 'Paiement fournisseur',
  payroll_cotisations: 'Cotisation de paie',
  payroll_runs: 'Cycle de paie',
  payslips: 'Bulletin de paie',
  produits: 'Produit',
  receptions: 'Réception',
  retours: 'Retour',
  sessions_caisse: 'Session de caisse',
  shifts_employes: 'Horaire d’employé',
  stock_locations: 'Emplacement',
  stock_transfers: 'Transfert',
  tiers: 'Contact',
  utilisateurs: 'Utilisateur',
};

/** Le geste, en mots (verbe au participe : « Prix changé »). */
export const ACTION_LABELS: Record<string, string> = {
  create: 'Création',
  update: 'Modification',
  delete: 'Suppression',
  login: 'Connexion',
  update_statut: 'Changement de statut',
  cancel: 'Annulation',
  deactivate: 'Désactivation',
  send: 'Envoi',
  execute: 'Exécution',
  complete: 'Exécution d’un coup',
  close: 'Clôture',
  validate: 'Validation',
  approuvee: 'Approbation',
  partiellement_approuvee: 'Approbation partielle',
  refusee: 'Refus',
  apply_to_facture: 'Imputation sur une facture',
  appliquer: 'Imputation sur une facture',
  convert_to_facture: 'Conversion en facture',
  create_from_retour: 'Création depuis un retour',
  update_assignments: 'Modification des emplacements',
  // Lots 26-A1 et 26-A2
  changer_prix: 'Prix changé',
  corriger_cout: 'Coût corrigé',
  perte: 'Sortie de stock (perte)',
  ajuster_stock: 'Stock ajusté',
  expedier: 'Expédition',
  recevoir: 'Réception',
  retourner: 'Retour au départ',
  rembourser: 'Remboursement',
  compensation: 'Compensation',
  reimputation_paiements: 'Réimputation des paiements',
  changer_role: 'Rôle changé',
  changer_mot_de_passe: 'Mot de passe changé',
  revoquer_sessions: 'Sessions coupées',
  apport: 'Apport dans le tiroir',
  autre_entree: 'Entrée dans le tiroir',
  autre_sortie: 'Sortie d’argent du tiroir',
  retrait_banque: 'Dépôt à la banque',
  // Lot 19-A
  archiver: 'Archivage',
  reactiver: 'Réactivation',
};

/** « Quoi » : catégories du filtre (clés de `CATEGORIES_JOURNAL` côté serveur). */
export const CATEGORIES_JOURNAL: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'argent', label: 'Argent (tiroir, acomptes, remboursements)' },
  { value: 'annulation', label: 'Annulations' },
  { value: 'suppression', label: 'Suppressions et archivages' },
  { value: 'prix', label: 'Prix et coûts' },
  { value: 'stock', label: 'Stock (pertes, ajustements, transferts)' },
  { value: 'droits', label: 'Droits et comptes' },
  { value: 'connexions', label: 'Connexions' },
];

/** Nom de chaque champ d'un avant/après. */
export const FIELD_LABELS: Record<string, string> = {
  prix_vente: 'Prix de vente',
  prix_achat: 'Prix d’achat',
  prix_catalogue: 'Prix catalogue',
  prix_vendu: 'Prix vendu',
  reference: 'Référence',
  nom: 'Nom',
  code_barre: 'Code-barres',
  description: 'Description',
  categorie: 'Catégorie',
  stock: 'Stock',
  stock_min: 'Stock minimum',
  stock_initial: 'Stock initial',
  quantite: 'Quantité',
  fixer_a: 'Fixé à',
  emplacement: 'Emplacement',
  location_id: 'Emplacement (n°)',
  fournisseur_id: 'Fournisseur (n°)',
  motif_code: 'Motif',
  mouvement_id: 'Mouvement (n°)',
  statut: 'Statut',
  total: 'Total',
  sous_total: 'Sous-total',
  montant: 'Montant',
  montant_paye: 'Déjà payé',
  reste_du: 'Reste dû',
  remise: 'Remise',
  remise_globale: 'Remise globale',
  remise_globale_pct: 'Remise globale (%)',
  remise_lignes: 'Remises sur les lignes',
  lignes: 'Lignes',
  client: 'Client',
  tiers_id: 'Contact (n°)',
  date_facture: 'Date de la facture',
  role: 'Rôle',
  actif: 'Compte actif',
  email: 'E-mail',
  nom_complet: 'Nom complet',
  username: 'Identifiant',
  emplacements: 'Emplacements',
  emplacement_defaut: 'Emplacement par défaut',
  mot_de_passe_remis: 'Mot de passe remis',
  mot_de_passe_change: 'Mot de passe changé',
  sessions_revoquees: 'Sessions coupées',
  autres_sessions_revoquees: 'Autres sessions coupées',
  credit_max: 'Plafond de crédit',
  credit_bloque: 'Crédit bloqué',
  credit_bloque_motif: 'Motif du blocage',
  credit_bloque_le: 'Bloqué le',
  delai_paiement: 'Délai de paiement',
  raison_sociale: 'Nom',
  prenom: 'Prénom',
  est_client: 'Client',
  est_fournisseur: 'Fournisseur',
  archive_le: 'Archivé le',
  deleted_at: 'Supprimé le',
  telephone: 'Téléphone',
  adresse: 'Adresse',
  methode_paiement: 'Mode de paiement',
  solde_apres: 'Solde du tiroir après',
  valeur_stock: 'Valeur du stock',
  piece: 'Pièce',
  piece_id: 'Pièce (n°)',
  fichier: 'Fichier',
  type: 'Type',
  taille: 'Taille',
  manquants: 'Manquants',
  stock_restaure: 'Stock remis',
  logo_change: 'Logo changé',
};

/** Champs dont la valeur est un montant (affiché « 4 500 FCFA »). */
const CHAMPS_MONTANT = new Set([
  'prix_vente', 'prix_achat', 'prix_catalogue', 'prix_vendu', 'total', 'sous_total', 'montant', 'montant_paye',
  'reste_du', 'remise', 'remise_globale', 'remise_lignes', 'credit_max', 'solde_apres', 'valeur_stock',
]);

/** Champs dont la valeur est une date (affichée « 6 déc. 2026 à 10:00 »). */
const CHAMPS_DATE = new Set(['date_facture', 'credit_bloque_le', 'archive_le', 'deleted_at']);

const MOTIFS: Record<string, string> = {
  casse: 'Casse', vol: 'Vol', perime: 'Périmé', erreur: 'Erreur de saisie', consommation: 'Consommation',
  don: 'Don', trouve: 'Trouvé', inventaire: 'Inventaire', manquant_transfert: 'Manquant au transfert',
};

const STATUTS: Record<string, string> = {
  en_attente: 'En attente', payee: 'Payée', partielle: 'Partielle', annulee: 'Annulée', valide: 'Validé',
  utilise: 'Utilisé', en_preparation: 'En préparation', en_cours: 'En route', livre: 'Reçu', annule: 'Annulé',
  retourne: 'Revenu au départ',
};

function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  const readable = code.replace(/_/g, ' ').trim().toLocaleLowerCase('fr-FR');
  return readable ? readable.charAt(0).toLocaleUpperCase('fr-FR') + readable.slice(1) : '—';
}

export const elementLabel = (table: string | null | undefined) =>
  table ? ELEMENT_LABELS[table] ?? humanize(table) : '—';

export const actionLabel = (action: string | null | undefined) =>
  action ? ACTION_LABELS[action.toLowerCase()] ?? humanize(action) : '—';

export const fieldLabel = (field: string) => FIELD_LABELS[field] ?? humanize(field);

/** La personne : nom complet, l'identifiant en repli, « Système » sans auteur. */
export const personne = (e: Pick<AuditEntry, 'user_nom' | 'user_nom_complet' | 'user_id'>) =>
  e.user_nom_complet || e.user_nom || (e.user_id == null ? 'Système' : `Compte n° ${e.user_id}`);

/** Une ligne de vente : « 2 × REF-1 à 4 000 (catalogue 4 500, remise 1 000) ». */
function ligneVente(l: Record<string, unknown>): string {
  const ref = (l.reference as string) || `produit n° ${l.produit_id}`;
  const vendu = l.prix_vendu != null ? ` à ${formatCurrency(Number(l.prix_vendu))}` : '';
  const remise = Number(l.remise ?? 0) > 0
    ? ` (catalogue ${formatCurrency(Number(l.prix_catalogue))}, remise ${formatCurrency(Number(l.remise))})`
    : '';
  return `${l.quantite ?? '?'} × ${ref}${vendu}${remise}`;
}

/** Valeur d'un champ, en mots : montant, rôle, motif, statut, oui/non, liste. */
export function formatValeur(field: string, value: unknown): string {
  // Lot 06-A : un plafond NULL est « sans limite », un plafond 0 « pas de crédit ».
  if (field === 'credit_max' && value === null) return 'Sans limite';
  if (field === 'credit_max' && value !== undefined && value !== '' && Number(value) === 0) return 'Pas de crédit';
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Oui' : 'Non';
  if (CHAMPS_MONTANT.has(field) && !Number.isNaN(Number(value))) return formatCurrency(Number(value));
  if (field === 'role' && typeof value === 'string') return ROLE_LABELS[value] ?? value;
  if (field === 'motif_code' && typeof value === 'string') return MOTIFS[value] ?? humanize(value);
  if (field === 'statut' && typeof value === 'string') return STATUTS[value] ?? humanize(value);
  if (CHAMPS_DATE.has(field) && typeof value === 'string') return formatDateTime(value);
  if (field === 'lignes' && Array.isArray(value)) {
    return value.map((l) => (l && typeof l === 'object' ? ligneVente(l as Record<string, unknown>) : String(l))).join(' ; ');
  }
  if (field === 'manquants' && Array.isArray(value)) {
    return value
      .map((m: Record<string, unknown>) => `${m.quantite} × ${m.nom ?? m.reference ?? `produit n° ${m.produit_id}`}`)
      .join(' ; ');
  }
  if (Array.isArray(value)) return value.length ? value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', ') : '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Lignes Champ · Avant · Après, en français ; une modification ne montre que ce qui a changé. */
export function lignesDetail(e: Pick<AuditEntry, 'old_values' | 'new_values'>): Array<{ field: string; label: string; before: string; after: string }> {
  const before = e.old_values ?? {};
  const after = e.new_values ?? {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  const rows = keys.map((field) => ({
    field,
    label: fieldLabel(field),
    before: field in before ? formatValeur(field, before[field]) : '—',
    after: field in after ? formatValeur(field, after[field]) : '—',
  }));
  const changed = rows.filter((r) => r.before !== r.after);
  return e.old_values && e.new_values && changed.length > 0 ? changed : rows;
}

/**
 * Le changement en une phrase, pour la carte : « Prix de vente : 5 000 FCFA →
 * 4 500 FCFA ». Seulement quand un seul champ a changé ; sinon rien.
 */
export function resumeChangement(e: Pick<AuditEntry, 'old_values' | 'new_values'>): string | null {
  if (!e.old_values || !e.new_values) return null;
  const changes = lignesDetail(e).filter((l) => l.before !== '—' || l.after !== '—');
  // Un vrai « avant → après » d'abord : « mot de passe remis » ou « sessions
  // coupées » accompagnent un changement de rôle, ils ne le cachent pas.
  const pleins = changes.filter((l) => l.before !== '—' && l.after !== '—');
  const retenues = pleins.length > 0 ? pleins : changes;
  if (retenues.length !== 1) return null;
  const [l] = retenues;
  return `${l.label} : ${l.before} → ${l.after}`;
}

/** Page de la pièce, si elle en a une (le lien n'est montré que si le rôle peut l'ouvrir). */
export function cheminPiece(e: Pick<AuditEntry, 'table_name' | 'record_id' | 'action'>): string | null {
  if (e.record_id == null || e.action === 'delete') return null;
  const id = e.record_id;
  switch (e.table_name) {
    case 'factures': return `/factures/${id}`;
    case 'devis': return `/devis/${id}`;
    case 'bons_livraison': return `/bons-livraison/${id}`;
    case 'factures_avoir': return `/avoirs/${id}`;
    case 'tiers': return `/tiers/${id}`;
    case 'commandes_fournisseur': return `/commandes/${id}`;
    case 'inventaires': return `/inventaire-physique/${id}`;
    default: return null;
  }
}
