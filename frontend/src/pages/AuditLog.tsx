import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ScrollText, Search, X } from 'lucide-react';
import { adminUserService, auditService, caisseService } from '../services/api';
import { PageShell } from '@/components/ui/page-shell';
import { DatePicker } from '@/components/ui/date-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Pagination } from '@/components/ui/pagination';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { QueryState } from '@/components/ui/query-state';
import { TableSkeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ResponsiveTable, DataCard, DataCardRow } from '@/components/ui/responsive-table';
import { DocumentCode } from '@/components/ui/document-code';
import { Money } from '@/components/ui/money';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useSearchParamsPatch } from '@/hooks/useUrlState';
import { useRouteAccess } from '@/hooks/useRouteAccess';
import { formatDateTime, formatNumber } from '@/utils/format';
import {
  actionLabel,
  CATEGORIES_JOURNAL,
  cheminPiece,
  elementLabel,
  lignesDetail,
  personne,
  resumeChangement,
  type AuditEntry,
} from '@/utils/auditLabels';

const PAGE_SIZE = 50;
const TOUS = '__tous';

interface Personne { id: number; nom_complet?: string | null; username: string }
interface Boutique { id: number; nom: string }

function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  const data = (value as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? (data as T[]) : [];
}

const SOURCES: Record<string, string> = { ecran: 'à l’écran', api: 'par l’API', systeme: 'par le système' };

/**
 * La pièce : son numéro imprimé (en mono) et ce qu'elle nomme (produit,
 * client) ; à défaut, l'élément et son numéro interne. Lien quand la pièce a
 * une page que ce rôle peut ouvrir.
 */
function Piece({ entry, canOpen }: { entry: AuditEntry; canOpen: (path: string) => boolean }) {
  const chemin = cheminPiece(entry);
  const code = entry.document_numero ? (
    <DocumentCode>{entry.document_numero}</DocumentCode>
  ) : entry.record_id != null ? (
    <>
      {elementLabel(entry.table_name)} n°{' '}
      <DocumentCode>{entry.record_id}</DocumentCode>
    </>
  ) : (
    elementLabel(entry.table_name)
  );
  return (
    <span className="flex min-w-0 flex-col">
      {chemin && canOpen(chemin) ? (
        <Link to={chemin} className="underline-offset-4 hover:underline">
          {code}
        </Link>
      ) : (
        <span>{code}</span>
      )}
      {entry.libelle && <span className="truncate text-sm text-muted-foreground" title={entry.libelle}>{entry.libelle}</span>}
    </span>
  );
}

/** « Prix changé · Produit », le motif et le changement dessous. */
function Geste({ entry }: { entry: AuditEntry }) {
  const resume = resumeChangement(entry);
  return (
    <span className="flex min-w-0 flex-col">
      <span>
        {actionLabel(entry.action)}
        <span className="text-muted-foreground"> · {elementLabel(entry.table_name)}</span>
      </span>
      {entry.motif && <span className="break-words text-sm text-muted-foreground">Motif : {entry.motif}</span>}
      {resume && <span className="break-words text-sm text-muted-foreground">{resume}</span>}
    </span>
  );
}

export default function AuditLog() {
  const [searchParams] = useSearchParams();
  const patchParams = useSearchParamsPatch();
  const canOpen = useRouteAccess();

  // Filtres dans l'URL (lot 26-C2) : un lien partagé rouvre la même recherche.
  const q = searchParams.get('q') ?? '';
  const qui = searchParams.get('qui') ?? '';
  const quoi = searchParams.get('quoi') ?? '';
  const boutique = searchParams.get('boutique') ?? '';
  const du = searchParams.get('du') ?? '';
  const au = searchParams.get('au') ?? '';
  const page = Math.max(1, Number(searchParams.get('page')) || 1);

  const [saisie, setSaisie] = useState(q);
  const [logs, setLogs] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [detail, setDetail] = useState<AuditEntry | null>(null);
  const [personnes, setPersonnes] = useState<Personne[]>([]);
  const [boutiques, setBoutiques] = useState<Boutique[]>([]);
  const requestSeq = useRef(0);

  // La recherche tapée part 300 ms après la dernière touche, en une écriture.
  useEffect(() => setSaisie(q), [q]);
  useEffect(() => {
    if (saisie.trim() === q) return;
    const t = window.setTimeout(() => patchParams({ q: saisie.trim(), page: null }), 300);
    return () => window.clearTimeout(t);
  }, [saisie, q, patchParams]);

  // Listes des filtres : un échec laisse le filtre vide, jamais la page en erreur.
  useEffect(() => {
    adminUserService.getAll(1, 200).then((r) => setPersonnes(asArray<Personne>(r))).catch(() => setPersonnes([]));
    caisseService.getMagasins().then((r) => setBoutiques(asArray<Boutique>(r))).catch(() => setBoutiques([]));
  }, []);

  const loadLogs = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const result = await auditService.getLogs({
        q: q || undefined,
        user_id: qui ? Number(qui) : undefined,
        categorie: quoi || undefined,
        magasin_id: boutique ? Number(boutique) : undefined,
        date_from: du || undefined,
        date_to: au || undefined,
        page,
        limit: PAGE_SIZE,
      });
      if (seq !== requestSeq.current) return;
      setLogs(result.data as AuditEntry[]);
      setTotal(result.total);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      // Erreur gardée en état : « Réessayer » au lieu d'un journal vide.
      setError(err);
      setLogs([]);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [q, qui, quoi, boutique, du, au, page]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const hasFilters = !!(q || qui || quoi || boutique || du || au);
  const clearFilters = () => {
    setSaisie('');
    patchParams({ q: null, qui: null, quoi: null, boutique: null, du: null, au: null, page: null });
  };
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const rows = detail ? lignesDetail(detail) : [];

  const detailButton = (l: AuditEntry, touch: boolean) => (
    <Button
      variant={touch ? 'outline' : 'ghost'}
      size={touch ? 'touch' : 'default'}
      onClick={() => setDetail(l)}
      aria-label={`Voir le détail : ${actionLabel(l.action).toLowerCase()}, ${l.document_numero ?? elementLabel(l.table_name).toLowerCase()}`}
    >
      Voir le détail
    </Button>
  );

  return (
    <PageShell title="Journal d’audit" description="Qui a fait quoi, quand, et sur quelle pièce">
      <Card>
        <CardContent inset="standalone">
          <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[minmax(0,20rem)_repeat(5,auto)] xl:justify-start">
            <div className="flex flex-col gap-1.5 sm:col-span-2 lg:col-span-3 xl:col-span-1">
              <Label htmlFor="audit-q">Chercher</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input
                  id="audit-q"
                  type="search"
                  value={saisie}
                  onChange={(e) => setSaisie(e.target.value)}
                  placeholder="Numéro, produit, client, personne"
                  className="ps-9"
                  autoComplete="off"
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-qui">Qui</Label>
              <Select value={qui || TOUS} onValueChange={(v) => patchParams({ qui: v === TOUS ? null : v, page: null })}>
                <SelectTrigger id="audit-qui" className="w-full xl:w-44">
                  <SelectValue placeholder="Tout le monde" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={TOUS}>Tout le monde</SelectItem>
                  {personnes.map((p) => (
                    <SelectItem key={p.id} value={String(p.id)}>
                      {p.nom_complet || p.username}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-quoi">Quoi</Label>
              <Select value={quoi || TOUS} onValueChange={(v) => patchParams({ quoi: v === TOUS ? null : v, page: null })}>
                <SelectTrigger id="audit-quoi" className="w-full xl:w-52">
                  <SelectValue placeholder="Tous les gestes" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={TOUS}>Tous les gestes</SelectItem>
                  {CATEGORIES_JOURNAL.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {boutiques.length > 1 && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="audit-boutique">Boutique</Label>
                <Select value={boutique || TOUS} onValueChange={(v) => patchParams({ boutique: v === TOUS ? null : v, page: null })}>
                  <SelectTrigger id="audit-boutique" className="w-full xl:w-44">
                    <SelectValue placeholder="Toutes les boutiques" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={TOUS}>Toutes les boutiques</SelectItem>
                    {boutiques.map((b) => (
                      <SelectItem key={b.id} value={String(b.id)}>
                        {b.nom}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-date-from">Du</Label>
              <DatePicker
                id="audit-date-from"
                value={du}
                onChange={(v) => patchParams({ du: v || null, page: null })}
                className="w-full xl:w-40"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-date-to">Au</Label>
              <DatePicker
                id="audit-date-to"
                value={au}
                onChange={(v) => patchParams({ au: v || null, page: null })}
                className="w-full xl:w-40"
              />
            </div>
            {hasFilters && (
              <Button variant="ghost" onClick={clearFilters} className="gap-1.5 justify-self-start text-muted-foreground">
                <X className="h-4 w-4" aria-hidden="true" /> Effacer les filtres
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
        <CardHeader className="max-md:px-0">
          <CardTitle>Activité</CardTitle>
          <CardDescription role="status">
            {loading
              ? 'Chargement…'
              : error
                ? 'Journal indisponible'
                : total > 0
                  ? `${formatNumber(total)} ${total > 1 ? 'gestes' : 'geste'}${quoi === 'connexions' ? '' : ', connexions à part'}`
                  : 'Aucun geste'}
          </CardDescription>
        </CardHeader>
        <CardContent inset="flush">
          <QueryState
            loading={loading}
            error={error}
            isEmpty={logs.length === 0}
            onRetry={() => void loadLogs()}
            skeleton={<TableSkeleton rows={8} columns={5} />}
            errorTitle="Impossible de charger le journal d’audit"
            emptyIcon={ScrollText}
            emptyTitle={hasFilters ? 'Aucun geste trouvé' : 'Aucun geste enregistré'}
            emptyDescription={
              hasFilters
                ? 'Essayez un bout du numéro (« 203 ») ou un autre mot, ou retirez un filtre'
                : 'Ventes, annulations, sorties d’argent, prix et droits apparaîtront ici'
            }
            emptyAction={
              hasFilters ? (
                <Button variant="outline" className="gap-1.5" onClick={clearFilters}>
                  <X className="h-4 w-4" aria-hidden="true" /> Effacer les filtres
                </Button>
              ) : undefined
            }
          >
            <ResponsiveTable
              table={
                <Table aria-label="Gestes enregistrés">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Quand</TableHead>
                      <TableHead>Geste</TableHead>
                      <TableHead>Pièce</TableHead>
                      <TableHead numeric>Montant</TableHead>
                      <TableHead>Par</TableHead>
                      <TableHead>
                        <span className="sr-only">Détail</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {logs.map((log) => (
                      <TableRow key={log.id}>
                        <TableCell className="whitespace-nowrap align-top">{formatDateTime(log.created_at)}</TableCell>
                        <TableCell className="align-top">
                          <Geste entry={log} />
                        </TableCell>
                        <TableCell className="max-w-56 align-top">
                          <Piece entry={log} canOpen={canOpen} />
                        </TableCell>
                        <TableCell numeric className="align-top">
                          {log.montant != null ? <Money value={log.montant} /> : <span className="text-muted-foreground">—</span>}
                        </TableCell>
                        <TableCell className="align-top">
                          {personne(log)}
                          {log.magasin_nom && <span className="block text-sm text-muted-foreground">{log.magasin_nom}</span>}
                        </TableCell>
                        <TableCell className="w-px whitespace-nowrap text-right align-top">{detailButton(log, false)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              }
              cards={logs.map((log) => (
                <DataCard key={log.id} title={<Geste entry={log} />} actions={detailButton(log, true)}>
                  <DataCardRow label="Pièce" value={<Piece entry={log} canOpen={canOpen} />} />
                  {log.montant != null && <DataCardRow label="Montant" numeric value={<Money value={log.montant} />} />}
                  <DataCardRow label="Par" value={`${personne(log)}${log.magasin_nom ? ` · ${log.magasin_nom}` : ''}`} />
                  <DataCardRow label="Quand" value={formatDateTime(log.created_at)} />
                </DataCard>
              ))}
            />
          </QueryState>
        </CardContent>
      </Card>

      {!loading && !error && total > PAGE_SIZE && (
        <Pagination
          page={page}
          totalPages={totalPages}
          total={total}
          limit={PAGE_SIZE}
          onPageChange={(p) => patchParams({ page: p > 1 ? p : null })}
        />
      )}

      {/* Détail d'un geste : champ par champ, en français. */}
      <Sheet open={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
          {detail && (
            <>
              <SheetHeader className="space-y-1.5 border-b p-4 pr-12 sm:p-6 sm:pr-14">
                <SheetTitle>
                  {actionLabel(detail.action)} · {detail.document_numero ?? elementLabel(detail.table_name)}
                </SheetTitle>
                <SheetDescription>
                  {formatDateTime(detail.created_at)} par {personne(detail)}
                  {detail.magasin_nom ? `, ${detail.magasin_nom}` : ''}
                  {detail.source && SOURCES[detail.source] ? `, ${SOURCES[detail.source]}` : ''}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 p-4 sm:p-6">
                {(detail.libelle || detail.montant != null || detail.motif) && (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                    {detail.libelle && (
                      <>
                        <dt className="text-muted-foreground">{elementLabel(detail.table_name)}</dt>
                        <dd className="break-words">{detail.libelle}</dd>
                      </>
                    )}
                    {detail.montant != null && (
                      <>
                        <dt className="text-muted-foreground">Montant</dt>
                        <dd>
                          <Money value={detail.montant} />
                        </dd>
                      </>
                    )}
                    {detail.motif && (
                      <>
                        <dt className="text-muted-foreground">Motif</dt>
                        <dd className="break-words">{detail.motif}</dd>
                      </>
                    )}
                  </dl>
                )}
                {rows.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Aucune valeur enregistrée pour ce geste</p>
                ) : (
                  <Table aria-label="Valeurs avant et après" className="table-fixed">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-1/3">Champ</TableHead>
                        <TableHead>Avant</TableHead>
                        <TableHead>Après</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((r) => (
                        <TableRow key={r.field}>
                          <TableCell className="break-words align-top">{r.label}</TableCell>
                          <TableCell className="break-words align-top text-muted-foreground">{r.before}</TableCell>
                          <TableCell className="break-words align-top">{r.after}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </PageShell>
  );
}
