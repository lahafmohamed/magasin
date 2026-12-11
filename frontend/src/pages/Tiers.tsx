import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Archive, ArchiveRestore, Download, MoreHorizontal, Pencil, Plus, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { tiersService } from '../services/api';
import type { Tiers } from '../types';
import { useAuth } from '@/lib/AuthContext';
import { iconForPath } from '@/config/routeAccess';
import { PageShell } from '@/components/ui/page-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { MoneyInput } from '@/components/ui/money-input';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { SortableHeader, toggleSort, type SortState } from '@/components/ui/sortable-header';
import { Pagination } from '@/components/ui/pagination';
import { ResponsiveTable, DataCard, DataCardRow } from '@/components/ui/responsive-table';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/loading';
import { QueryState } from '@/components/ui/query-state';
import { ChoiceGroup, ToggleChip } from '@/components/ui/choice-chips';
import { Money } from '@/components/ui/money';
import { DocumentCode } from '@/components/ui/document-code';
import { FieldError, fieldErrorProps } from '@/components/ui/field-error';
import { RequiredMark } from '@/components/ui/required-mark';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { TiersRoleBadge, TIERS_ROLE_LABEL } from '@/components/TiersRoleBadge';
import { useExportExcel } from '../hooks/useExportExcel';
import { useSearchParamsPatch } from '@/hooks/useUrlState';
import { getErrorMessage } from '@/utils/errors';
import { formatCurrency, formatDate, formatNumber, toNumber } from '@/utils/format';
import { balanceDirection } from '@/utils/ledger';
import { DESCRIPTION_ARCHIVAGE } from '@/utils/contacts';

type RoleFilter = 'all' | 'client' | 'fournisseur' | 'mixte';
type TiersSortKey = 'code' | 'raison_sociale' | 'solde_client_actuel' | 'solde_fournisseur_actuel';
type ContactFormErrors = Partial<Record<'raison_sociale' | 'email' | 'credit_max' | 'roles', string>>;

/** Plafond maximal accepté par le serveur (`createTiersSchema.credit_max`). */
const CREDIT_MAX_LIMIT = 15_000_000;

/**
 * Lot 06-A : le crédit se donne. `credit_max` vaut 0 (pas de crédit, le
 * défaut), un plafond, ou `null` (sans limite, un choix explicite).
 */
type CreditMode = 'aucun' | 'plafond' | 'sans_limite';
const CREDIT_OPTIONS: ReadonlyArray<{ value: CreditMode; label: string }> = [
  { value: 'aucun', label: 'Pas de crédit' },
  { value: 'plafond', label: 'Plafond' },
  { value: 'sans_limite', label: 'Sans limite' },
];
const CREDIT_HELP: Record<CreditMode, string> = {
  aucun: 'Le client paie comptant : une facture impayée ou un bon de livraison à son nom est refusé',
  plafond: `Une vente à crédit qui ferait dépasser ce montant est refusée. Maximum : ${formatCurrency(CREDIT_MAX_LIMIT)}.`,
  sans_limite: 'Les ventes à crédit ne sont jamais refusées pour leur montant',
};

/** Le mode d'un contact enregistré : `null` est un choix, pas un 0. */
function creditModeOf(creditMax: unknown): CreditMode {
  if (creditMax === null) return 'sans_limite';
  return (toNumber(creditMax as number | string | undefined) ?? 0) > 0 ? 'plafond' : 'aucun';
}

const PAGE_SIZE = 20;
/** L'export parcourt la liste filtrée par pages de 100 (maximum du serveur). */
const EXPORT_PAGE_SIZE = 100;
const EXPORT_MAX_PAGES = 30;
/** Pause de frappe avant que la recherche parte dans l'adresse (et au serveur). */
const SEARCH_DEBOUNCE_MS = 300;

const ROLE_FILTERS: ReadonlyArray<{ value: RoleFilter; label: string }> = [
  { value: 'all', label: 'Tous' },
  { value: 'client', label: 'Clients' },
  { value: 'fournisseur', label: 'Fournisseurs' },
  { value: 'mixte', label: 'Clients et fournisseurs' },
];

const SORT_KEYS: ReadonlyArray<TiersSortKey> = ['code', 'raison_sociale', 'solde_client_actuel', 'solde_fournisseur_actuel'];
/** Tri par défaut (absent de l'adresse) : par nom, de A à Z. */
const DEFAULT_SORT: SortState<TiersSortKey> = { key: 'raison_sociale', dir: 'asc' };

/*
 * Lot 4 : recherche, type, archivés, tri et page vivent dans l'adresse
 * (`q`, `role`, `archives`, `sort`, `order`, `page`) — revenir d'une fiche
 * contact par « Précédent » retrouve la liste telle qu'on l'a laissée. Une
 * adresse saisie à la main n'envoie jamais n'importe quoi au serveur.
 */
function roleFromUrl(raw: string | null): RoleFilter {
  return raw === 'client' || raw === 'fournisseur' || raw === 'mixte' ? raw : 'all';
}
function sortKeyFromUrl(raw: string | null): TiersSortKey {
  return SORT_KEYS.find((k) => k === raw) ?? DEFAULT_SORT.key;
}
/** Entier ≥ 1 lu dans l'adresse (`?page=abc`, `?page=0` → 1). */
function pageFromUrl(raw: string | null): number {
  const n = Number(raw);
  return raw !== null && Number.isInteger(n) && n >= 1 ? n : 1;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type ContactRow = Tiers & {
  solde_client_live?: number | string | null;
  solde_fournisseur_live?: number | string | null;
  solde_net?: number | string | null;
};

interface ContactsPage {
  data?: ContactRow[];
  pagination?: { total?: number; totalPages?: number };
}

const BLANK_FORM = {
  raison_sociale: '',
  prenom: '',
  telephone: '',
  email: '',
  adresse: '',
  nif: '',
  rccm: '',
  est_client: true,
  est_fournisseur: false,
  credit_mode: 'aucun' as CreditMode,
  credit_max: '',
  delai_livraison: 7,
  notes: '',
};

function soldeClientOf(t: ContactRow): number {
  return toNumber(t.solde_client_live ?? t.solde_client_actuel) ?? 0;
}
function soldeFournOf(t: ContactRow): number {
  return toNumber(t.solde_fournisseur_live ?? t.solde_fournisseur_actuel) ?? 0;
}
function soldeNetOf(t: ContactRow): number {
  return toNumber(t.solde_net) ?? soldeClientOf(t) - soldeFournOf(t);
}
function contactName(t: ContactRow): string {
  return `${t.raison_sociale}${t.prenom ? ` ${t.prenom}` : ''}`;
}
function roleText(t: ContactRow): string {
  if (t.est_client && t.est_fournisseur) return TIERS_ROLE_LABEL.mixte;
  if (t.est_fournisseur) return TIERS_ROLE_LABEL.fournisseur;
  return TIERS_ROLE_LABEL.client;
}

/** Solde net en mots : montant sans signe + « Il vous doit » / « Vous lui devez » / « Compte soldé ». */
function NetBalance({ t, align = 'end' }: { t: ContactRow; align?: 'end' | 'inline' }) {
  if (!t.est_client && !t.est_fournisseur) return <span className="text-muted-foreground">—</span>;
  const d = balanceDirection(soldeNetOf(t), 'net');
  if (align === 'inline') {
    return (
      <span>
        <Money value={d.amount} /> <span className="text-muted-foreground">· {d.label}</span>
      </span>
    );
  }
  return (
    <span className="flex flex-col items-end">
      <Money value={d.amount} className="font-medium" />
      <span className="text-xs text-muted-foreground">{d.label}</span>
    </span>
  );
}

function RoleTags({ t }: { t: ContactRow }) {
  return (
    <span className="flex flex-wrap gap-1">
      {t.est_client && <TiersRoleBadge role="client" />}
      {t.est_fournisseur && <TiersRoleBadge role="fournisseur" />}
    </span>
  );
}

export default function TiersPage() {
  const confirm = useConfirm();
  const { hasRole } = useAuth();
  // Lot 19-A : un contact ne se supprime plus depuis la liste, il s'archive
  // (gérant et admin : l'API refuse les autres rôles).
  const canArchive = hasRole('admin', 'manager');
  const { exportToExcel } = useExportExcel();

  // Lot 4 : l'adresse porte la vue. Une action = UNE écriture (`patchParams`),
  // qui revient en page 1 quand elle change ce que la liste contient.
  const [params] = useSearchParams();
  const patchParams = useSearchParamsPatch();
  const committedSearch = (params.get('q') ?? '').trim();
  const role = roleFromUrl(params.get('role'));
  const archives = params.get('archives') === '1';
  const page = pageFromUrl(params.get('page'));
  const sortKey = sortKeyFromUrl(params.get('sort'));
  const sortDir: SortState['dir'] = params.get('order') === 'desc' ? 'desc' : 'asc';
  const sort = useMemo<SortState<TiersSortKey>>(() => ({ key: sortKey, dir: sortDir }), [sortKey, sortDir]);

  const [tiers, setTiers] = useState<ContactRow[]>([]);
  // Texte du champ : validé dans l'adresse après une pause de frappe.
  const [search, setSearch] = useState(committedSearch);
  // Dernière recherche écrite par ce champ : distingue notre propre écriture
  // d'un changement venu d'ailleurs (retour arrière, lien), à refléter dans le
  // champ — et évite de ramener en page 1 au montage (`?page=3` gardé).
  const ownSearch = useRef(committedSearch);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [exporting, setExporting] = useState(false);
  const requestSeq = useRef(0);

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ContactRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [formErrors, setFormErrors] = useState<ContactFormErrors>({});
  const [formData, setFormData] = useState(BLANK_FORM);

  // Recherche changée ailleurs (retour arrière, lien) : le champ la reprend.
  useEffect(() => {
    if (committedSearch === ownSearch.current) return;
    ownSearch.current = committedSearch;
    setSearch(committedSearch);
  }, [committedSearch]);

  // Recherche débouncée : écrite dans l'adresse avec le retour en page 1.
  useEffect(() => {
    const t = setTimeout(() => {
      const next = search.trim();
      if (next === ownSearch.current) return;
      ownSearch.current = next;
      patchParams({ q: next, page: null });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search, patchParams]);

  const setPage = useCallback((next: number) => patchParams({ page: next > 1 ? next : null }), [patchParams]);

  const loadTiers = useCallback(async () => {
    const seq = ++requestSeq.current;
    let pageRemplacee = false;
    setLoading(true);
    setError(null);
    try {
      const res = (await tiersService.getAll({
        search: committedSearch,
        role,
        archives,
        page,
        limit: PAGE_SIZE,
        sort: sortKey,
        order: sortDir,
      })) as ContactsPage | ContactRow[];
      if (seq !== requestSeq.current) return;
      const rows = Array.isArray(res) ? res : res?.data ?? [];
      const pages = Array.isArray(res) ? 1 : res?.pagination?.totalPages ?? 1;
      // Une page qui n'existe plus (lien ancien, contacts archivés depuis) : la
      // dernière page plutôt qu'une liste vide qui dirait « aucun contact ».
      if (page > 1 && page > pages) {
        pageRemplacee = true;
        setPage(pages);
        return;
      }
      setTiers(rows);
      setTotal(Array.isArray(res) ? rows.length : res?.pagination?.total ?? rows.length);
      setTotalPages(pages);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      // Erreur gardée en état : la page dit « Impossible de charger » + « Réessayer »,
      // jamais une liste vide qui ressemblerait à « 0 contact ».
      setError(err);
      setTiers([]);
    } finally {
      // Page remplacée : le chargement suivant (nouvelle page) garde l'indicateur.
      if (seq === requestSeq.current && !pageRemplacee) setLoading(false);
    }
  }, [committedSearch, role, archives, page, sortKey, sortDir, setPage]);

  useEffect(() => {
    void loadTiers();
  }, [loadTiers]);

  const changeRole = (value: RoleFilter) => patchParams({ role: value === 'all' ? null : value, page: null });

  const changeArchives = (value: boolean) => patchParams({ archives: value ? '1' : null, page: null });

  /** Recherche, type, archivés et page remis à zéro en une écriture ; le tri reste. */
  const clearFilters = () => {
    setSearch('');
    ownSearch.current = '';
    patchParams({ q: null, role: null, archives: null, page: null });
  };

  const handleSort = (key: TiersSortKey) => {
    const next = toggleSort(sort, key);
    const isDefault = next.key === DEFAULT_SORT.key && next.dir === DEFAULT_SORT.dir;
    patchParams({ sort: isDefault ? null : next.key, order: isDefault ? null : next.dir, page: null });
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const all: ContactRow[] = [];
      let totalServeur: number | null = null;
      for (let p = 1; p <= EXPORT_MAX_PAGES; p++) {
        const res = (await tiersService.getAll({
          search: committedSearch,
          role,
          archives,
          page: p,
          limit: EXPORT_PAGE_SIZE,
          sort: sortKey,
          order: sortDir,
        })) as ContactsPage | ContactRow[];
        const rows = Array.isArray(res) ? res : res?.data ?? [];
        all.push(...rows);
        const serveur = Array.isArray(res) ? undefined : res?.pagination?.total;
        if (typeof serveur === 'number') totalServeur = serveur;
        const pages = Array.isArray(res) ? 1 : res?.pagination?.totalPages ?? 1;
        if (p >= pages || rows.length === 0) break;
      }
      await exportToExcel(
        all.map((t) => ({
          code: t.code,
          raison_sociale: t.raison_sociale,
          prenom: t.prenom ?? '',
          type: roleText(t),
          telephone: t.telephone ?? '',
          email: t.email ?? '',
          adresse: t.adresse ?? '',
          solde_client: t.est_client ? Math.round(soldeClientOf(t)) : '',
          solde_fournisseur: t.est_fournisseur ? Math.round(soldeFournOf(t)) : '',
          solde_net: Math.round(soldeNetOf(t)),
        })),
        [
          { key: 'code', label: 'Code' },
          { key: 'raison_sociale', label: 'Nom ou raison sociale' },
          { key: 'prenom', label: 'Prénom ou personne à contacter' },
          { key: 'type', label: 'Type' },
          { key: 'telephone', label: 'Téléphone' },
          { key: 'email', label: 'Adresse e-mail' },
          { key: 'adresse', label: 'Adresse' },
          { key: 'solde_client', label: 'Solde client (FCFA)' },
          { key: 'solde_fournisseur', label: 'Solde fournisseur (FCFA)' },
          { key: 'solde_net', label: 'Solde net (FCFA)' },
        ],
        'contacts'
      );
      // Lot 4 : au-delà du plafond, le fichier s'arrête — le dire plutôt que
      // laisser croire qu'il contient tous les contacts de la liste.
      const totalListe = Math.max(totalServeur ?? all.length, all.length);
      if (all.length > 0 && all.length < totalListe) {
        toast.warning(
          `Export limité à ${formatNumber(all.length)} contacts sur ${formatNumber(totalListe)} : ` +
            'affinez la recherche ou le type de contact pour exporter le reste.'
        );
      }
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’exporter les contacts. Réessayez.'));
    } finally {
      setExporting(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setFormData(BLANK_FORM);
    setFormErrors({});
    setShowForm(true);
  };

  const openEdit = (t: ContactRow) => {
    setEditing(t);
    setFormErrors({});
    setFormData({
      raison_sociale: t.raison_sociale,
      prenom: t.prenom || '',
      telephone: t.telephone || '',
      email: t.email || '',
      adresse: t.adresse || '',
      nif: t.nif || '',
      rccm: t.rccm || '',
      est_client: t.est_client,
      est_fournisseur: t.est_fournisseur,
      credit_mode: creditModeOf(t.credit_max),
      credit_max: creditModeOf(t.credit_max) === 'plafond' ? String(Math.round(toNumber(t.credit_max) ?? 0)) : '',
      delai_livraison: t.delai_livraison || 7,
      notes: t.notes || '',
    });
    setShowForm(true);
  };

  /** Le client comptoir (code PASS) n'achète jamais à crédit : pas de choix. */
  const estComptoir = editing?.code === 'PASS';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const creditMax = Number.parseInt(formData.credit_max || '0', 10) || 0;
    const nextErrors: ContactFormErrors = {};
    if (!formData.raison_sociale.trim()) {
      nextErrors.raison_sociale = 'Saisissez le nom ou la raison sociale du contact.';
    }
    if (formData.email.trim() && !EMAIL_RE.test(formData.email.trim())) {
      nextErrors.email = 'Saisissez une adresse e-mail valide (ex. : nom@entreprise.ci).';
    }
    if (
      formData.est_client &&
      !estComptoir &&
      formData.credit_mode === 'plafond' &&
      (creditMax <= 0 || creditMax > CREDIT_MAX_LIMIT)
    ) {
      nextErrors.credit_max = `Saisissez un plafond entre 1 FCFA et ${formatCurrency(CREDIT_MAX_LIMIT)}.`;
    }
    if (!formData.est_client && !formData.est_fournisseur) {
      nextErrors.roles = 'Cochez au moins un type : client ou fournisseur.';
    }

    setFormErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      const firstInvalidId = nextErrors.raison_sociale
        ? 'tiers-raison-sociale'
        : nextErrors.email
          ? 'tiers-email'
          : nextErrors.credit_max
            ? 'tiers-credit-max'
            : 'tiers-role-client';
      requestAnimationFrame(() => document.getElementById(firstInvalidId)?.focus());
      return;
    }

    // Lot 06-A : « sans limite » part en `null` — un 0 couperait le crédit.
    const { credit_mode: creditMode, ...champs } = formData;
    const payload = {
      ...champs,
      raison_sociale: formData.raison_sociale.trim(),
      email: formData.email.trim(),
      credit_max:
        !formData.est_client || estComptoir
          ? 0
          : creditMode === 'sans_limite'
            ? null
            : creditMode === 'plafond'
              ? creditMax
              : 0,
    };

    setSaving(true);
    try {
      if (editing) await tiersService.update(editing.id, payload);
      else await tiersService.create(payload);
      toast.success(editing ? 'Contact modifié' : 'Contact créé');
      setShowForm(false);
      void loadTiers();
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’enregistrer le contact. Réessayez.'));
    } finally {
      setSaving(false);
    }
  };

  // Lot 19-A : archiver garde le contact, ses pièces et sa dette ; seul son
  // nom sort des listes et des recherches.
  const handleArchive = async (t: ContactRow) => {
    if (
      !(await confirm({
        title: `Archiver le contact «\u00A0${contactName(t)}\u00A0» ?`,
        description: DESCRIPTION_ARCHIVAGE,
        confirmLabel: 'Archiver le contact',
      }))
    )
      return;
    try {
      await tiersService.archiver(t.id);
      toast.success('Contact archivé : il n’apparaît plus dans les listes ni les recherches');
      void loadTiers();
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’archiver ce contact. Réessayez.'));
    }
  };

  const handleReactivate = async (t: ContactRow) => {
    try {
      await tiersService.reactiver(t.id);
      toast.success(`«\u00A0${contactName(t)}\u00A0» revient dans les listes et les recherches`);
      void loadTiers();
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible de réactiver ce contact. Réessayez.'));
    }
  };

  const hasFilters = !!committedSearch || role !== 'all' || archives;
  const unite = (n: number) => `${n > 1 ? 'contacts' : 'contact'}${archives ? (n > 1 ? ' archivés' : ' archivé') : ''}`;
  const status = loading || error ? '' : total === 0 ? `Aucun ${unite(1)}` : `${formatNumber(total)} ${unite(total)}`;

  const rowActions = (t: ContactRow, touch: boolean) => (
    <>
      <Button
        variant={touch ? 'outline' : 'ghost'}
        size={touch ? 'icon-touch' : 'icon'}
        onClick={() => openEdit(t)}
        aria-label={`Modifier le contact ${contactName(t)}`}
        title="Modifier"
      >
        <Pencil className="h-4 w-4" aria-hidden="true" />
      </Button>
      {canArchive && t.code !== 'PASS' && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant={touch ? 'outline' : 'ghost'}
              size={touch ? 'icon-touch' : 'icon'}
              aria-label={`Plus d’actions pour ${contactName(t)}`}
              title="Plus d’actions"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {t.archive_le ? (
              <DropdownMenuItem className={touch ? 'min-h-11 gap-2' : 'gap-2'} onSelect={() => void handleReactivate(t)}>
                <ArchiveRestore className="h-4 w-4" aria-hidden="true" />
                Réactiver le contact
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem className={touch ? 'min-h-11 gap-2' : 'gap-2'} onSelect={() => void handleArchive(t)}>
                <Archive className="h-4 w-4" aria-hidden="true" />
                Archiver le contact
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );

  const emptyTitle = committedSearch
    ? `Aucun ${unite(1)} ne correspond à «\u00A0${committedSearch}\u00A0»`
    : archives
      ? 'Aucun contact archivé'
      : role !== 'all'
        ? 'Aucun contact de ce type'
        : 'Aucun contact pour le moment';
  const emptyDescription = committedSearch
    ? 'Cherchez par nom, téléphone, NIF ou code'
    : archives
      ? 'Un contact archivé sort des listes et des recherches : il se retrouve ici'
      : role !== 'all'
        ? 'Aucun contact ne correspond au type choisi'
        : 'Ajoutez vos clients et fournisseurs pour les facturer et suivre leur solde';
  const emptyAction = hasFilters ? (
    <Button variant="outline" onClick={clearFilters} className="gap-1.5">
      <X className="h-4 w-4" aria-hidden="true" /> {committedSearch ? 'Effacer la recherche' : 'Afficher tous les contacts'}
    </Button>
  ) : (
    <Button onClick={openCreate} className="gap-1.5">
      <Plus className="h-4 w-4" aria-hidden="true" /> Nouveau contact
    </Button>
  );

  return (
    <PageShell
      title="Contacts"
      description="Vos clients et fournisseurs, leurs coordonnées et leur solde"
      actions={
        <Button variant="outline" size="touch" className="gap-2" onClick={() => void handleExport()} disabled={exporting}>
          {exporting ? <Spinner /> : <Download className="h-4 w-4" aria-hidden="true" />}
          Exporter en Excel
        </Button>
      }
      primaryAction={
        <Button size="touch" onClick={openCreate} className="gap-2">
          <Plus className="h-4 w-4" aria-hidden="true" /> Nouveau contact
        </Button>
      }
    >
      <p role="status" className="sr-only">
        {status}
      </p>

      {/* Recherche et type — une seule ligne dès 1024 px : les puces suivent la
          recherche au lieu de laisser une demi-carte vide. */}
      <Card>
        <CardContent inset="standalone" className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="relative min-w-0 sm:max-w-md lg:flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              enterKeyHint="search"
              aria-label="Rechercher un contact"
              placeholder="Nom, téléphone, NIF, code…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-10"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Filtrer par type de contact">
              {ROLE_FILTERS.map((f) => (
                <ToggleChip key={f.value} pressed={role === f.value} onPressedChange={() => changeRole(f.value)}>
                  {f.label}
                </ToggleChip>
              ))}
            </div>
            <ToggleChip pressed={archives} onPressedChange={changeArchives}>
              Archivés
            </ToggleChip>
          </div>
          {hasFilters && (
            <Button variant="ghost" onClick={clearFilters} className="gap-1.5 self-start text-muted-foreground lg:ms-auto lg:self-auto">
              <X className="h-4 w-4" aria-hidden="true" /> Effacer les filtres
            </Button>
          )}
        </CardContent>
      </Card>

      {/* Liste — sous 768 px la carte s'efface : les cartes de ligne portent la surface. */}
      <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
        <CardContent inset="flush">
          <QueryState
            loading={loading}
            error={error}
            isEmpty={tiers.length === 0}
            onRetry={() => void loadTiers()}
            skeleton={<ListSkeleton items={6} />}
            errorTitle="Impossible de charger les contacts"
            emptyIcon={iconForPath('/tiers')}
            emptyTitle={emptyTitle}
            emptyDescription={emptyDescription}
            emptyAction={emptyAction}
          >
            <ResponsiveTable
              table={
                <Table aria-label="Liste des contacts">
                  <TableHeader>
                    <TableRow>
                      <SortableHeader columnKey="code" sort={sort} onSort={handleSort}>
                        Code
                      </SortableHeader>
                      <SortableHeader columnKey="raison_sociale" sort={sort} onSort={handleSort}>
                        Nom
                      </SortableHeader>
                      <TableHead>Coordonnées</TableHead>
                      <TableHead>Type</TableHead>
                      <SortableHeader columnKey="solde_client_actuel" sort={sort} onSort={handleSort} numeric>
                        Solde client
                      </SortableHeader>
                      <SortableHeader columnKey="solde_fournisseur_actuel" sort={sort} onSort={handleSort} numeric>
                        Solde fournisseur
                      </SortableHeader>
                      <TableHead numeric>Solde net</TableHead>
                      <TableHead>
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tiers.map((t) => (
                      <TableRow key={t.id}>
                        <TableCell className="text-xs text-muted-foreground">
                          <DocumentCode>{t.code}</DocumentCode>
                        </TableCell>
                        <TableCell>
                          <Link
                            to={`/tiers/${t.id}`}
                            className="rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {t.raison_sociale}
                          </Link>
                          {t.prenom && <div className="text-xs text-muted-foreground">{t.prenom}</div>}
                          {t.archive_le && (
                            <div className="text-xs text-muted-foreground">Archivé le {formatDate(t.archive_le)}</div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="whitespace-nowrap">{t.telephone || '—'}</div>
                          {t.email && (
                            <div className="max-w-[12rem] truncate text-xs text-muted-foreground" title={t.email}>
                              {t.email}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <RoleTags t={t} />
                        </TableCell>
                        <TableCell numeric>
                          {t.est_client ? <Money value={soldeClientOf(t)} /> : <span className="text-muted-foreground">—</span>}
                        </TableCell>
                        <TableCell numeric>
                          {t.est_fournisseur ? <Money value={soldeFournOf(t)} /> : <span className="text-muted-foreground">—</span>}
                        </TableCell>
                        <TableCell numeric>
                          <NetBalance t={t} />
                        </TableCell>
                        <TableCell className="w-px whitespace-nowrap text-right">
                          <div className="flex justify-end gap-1">{rowActions(t, false)}</div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              }
              cards={tiers.map((t) => (
                <DataCard
                  key={t.id}
                  href={`/tiers/${t.id}`}
                  linkLabel={`Ouvrir la fiche de ${contactName(t)}`}
                  title={contactName(t)}
                  badge={<RoleTags t={t} />}
                  actions={rowActions(t, true)}
                >
                  <DataCardRow label="Code" value={<DocumentCode className="text-xs">{t.code}</DocumentCode>} />
                  <DataCardRow label="Coordonnées" value={t.telephone || t.email || '—'} />
                  <DataCardRow label="Solde net" value={<NetBalance t={t} align="inline" />} numeric />
                  {t.archive_le && <DataCardRow label="Archivé le" value={formatDate(t.archive_le)} />}
                </DataCard>
              ))}
            />
          </QueryState>
        </CardContent>
      </Card>

      {!loading && !error && total > 0 && (
        <Pagination
          page={page}
          totalPages={totalPages}
          total={total}
          limit={PAGE_SIZE}
          announce={false}
          onPageChange={setPage}
        />
      )}

      {/* Création / modification */}
      <Dialog open={showForm} onOpenChange={setShowForm}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? 'Modifier le contact' : 'Nouveau contact'}</DialogTitle>
            <DialogDescription>Les champs marqués d’un * sont obligatoires</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            {estComptoir && (
              <p className="text-sm text-muted-foreground">
                Le client comptoir sert aux ventes de passage : il garde son nom, reste client et paie toujours comptant
              </p>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="tiers-raison-sociale">
                Nom ou raison sociale <RequiredMark />
              </Label>
              <Input
                id="tiers-raison-sociale"
                value={formData.raison_sociale}
                onChange={(e) => {
                  setFormData((p) => ({ ...p, raison_sociale: e.target.value }));
                  setFormErrors((p) => ({ ...p, raison_sociale: undefined }));
                }}
                autoComplete="organization"
                disabled={estComptoir}
                {...fieldErrorProps('tiers-raison-sociale', formErrors.raison_sociale)}
              />
              <FieldError id="tiers-raison-sociale">{formErrors.raison_sociale}</FieldError>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="tiers-prenom">Prénom ou personne à contacter</Label>
                <Input
                  id="tiers-prenom"
                  disabled={estComptoir}
                  value={formData.prenom}
                  onChange={(e) => setFormData((p) => ({ ...p, prenom: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tiers-telephone">Téléphone</Label>
                <Input
                  id="tiers-telephone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  value={formData.telephone}
                  onChange={(e) => setFormData((p) => ({ ...p, telephone: e.target.value }))}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tiers-email">Adresse e-mail</Label>
              <Input
                id="tiers-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                value={formData.email}
                onChange={(e) => {
                  setFormData((p) => ({ ...p, email: e.target.value }));
                  setFormErrors((p) => ({ ...p, email: undefined }));
                }}
                {...fieldErrorProps('tiers-email', formErrors.email)}
              />
              <FieldError id="tiers-email">{formErrors.email}</FieldError>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tiers-adresse">Adresse</Label>
              <Input
                id="tiers-adresse"
                value={formData.adresse}
                onChange={(e) => setFormData((p) => ({ ...p, adresse: e.target.value }))}
              />
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="tiers-nif">NIF</Label>
                <Input id="tiers-nif" value={formData.nif} onChange={(e) => setFormData((p) => ({ ...p, nif: e.target.value }))} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tiers-rccm">RCCM</Label>
                <Input id="tiers-rccm" value={formData.rccm} onChange={(e) => setFormData((p) => ({ ...p, rccm: e.target.value }))} />
              </div>
            </div>

            <fieldset className="space-y-2" aria-describedby={formErrors.roles ? 'tiers-roles-error' : undefined}>
              <legend className="text-sm font-medium">
                Type de contact <RequiredMark />
              </legend>
              <div className="flex flex-wrap gap-x-6 gap-y-2">
                <label htmlFor="tiers-role-client" className="flex min-h-9 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    id="tiers-role-client"
                    disabled={estComptoir}
                    checked={formData.est_client}
                    onChange={(e) => {
                      setFormData((p) => ({ ...p, est_client: e.target.checked }));
                      setFormErrors((p) => ({ ...p, roles: undefined }));
                    }}
                    aria-invalid={formErrors.roles ? true : undefined}
                  />
                  Client
                </label>
                <label htmlFor="tiers-role-fournisseur" className="flex min-h-9 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    id="tiers-role-fournisseur"
                    disabled={estComptoir}
                    checked={formData.est_fournisseur}
                    onChange={(e) => {
                      setFormData((p) => ({ ...p, est_fournisseur: e.target.checked }));
                      setFormErrors((p) => ({ ...p, roles: undefined }));
                    }}
                    aria-invalid={formErrors.roles ? true : undefined}
                  />
                  Fournisseur
                </label>
              </div>
              <FieldError id="tiers-roles">{formErrors.roles}</FieldError>
            </fieldset>

            {formData.est_client && !estComptoir && (
              <div className="space-y-3">
                <ChoiceGroup<CreditMode>
                  label="Crédit"
                  value={formData.credit_mode}
                  onValueChange={(mode) => {
                    setFormData((p) => ({ ...p, credit_mode: mode }));
                    setFormErrors((p) => ({ ...p, credit_max: undefined }));
                  }}
                  options={CREDIT_OPTIONS}
                  aria-describedby="tiers-credit-help"
                />
                {formData.credit_mode === 'plafond' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="tiers-credit-max">
                      Plafond de crédit (FCFA) <RequiredMark />
                    </Label>
                    <MoneyInput
                      id="tiers-credit-max"
                      value={formData.credit_max}
                      onChange={(v) => {
                        setFormData((p) => ({ ...p, credit_max: v }));
                        setFormErrors((p) => ({ ...p, credit_max: undefined }));
                      }}
                      placeholder="500 000"
                      aria-invalid={formErrors.credit_max ? true : undefined}
                      aria-describedby={
                        formErrors.credit_max ? 'tiers-credit-help tiers-credit-max-error' : 'tiers-credit-help'
                      }
                    />
                    <FieldError id="tiers-credit-max">{formErrors.credit_max}</FieldError>
                  </div>
                )}
                <p id="tiers-credit-help" className="text-xs text-muted-foreground">
                  {CREDIT_HELP[formData.credit_mode]}
                </p>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="tiers-notes">Notes</Label>
              <Textarea
                id="tiers-notes"
                value={formData.notes}
                onChange={(e) => setFormData((p) => ({ ...p, notes: e.target.value }))}
                rows={2}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setShowForm(false)}>
                Annuler
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? 'Enregistrement…' : editing ? 'Enregistrer les modifications' : 'Créer le contact'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
