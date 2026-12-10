import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Download, Search } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useRouteAccess } from '@/hooks/useRouteAccess';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { toast } from 'sonner';
import { reportService, stockLocationService, type ChiffresPeriode } from '@/services/api';
import { PageShell } from '@/components/ui/page-shell';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DatePicker } from '@/components/ui/date-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { Tag } from '@/components/ui/tag';
import { StatGrid, StatTile } from '@/components/ui/stat-tile';
import { KeyValue, KeyValueList } from '@/components/ui/key-value';
import { Pagination } from '@/components/ui/pagination';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DataCard, DataCardRow, ResponsiveTable } from '@/components/ui/responsive-table';
import { QueryErrorState, QueryState } from '@/components/ui/query-state';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton, TableSkeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/loading';
import { getErrorMessage } from '@/utils/errors';
import { formatPaymentMethod, paymentMethodHue } from '@/utils/paymentMethod';
import { downloadCsv } from '@/utils/csv';
import { formatCurrency, formatNumber, formatPercent, toNumber } from '@/utils/format';
import { RECEIVABLE_BUCKETS, type ReceivableBucket, type ReceivableRow } from '@/utils/receivables';
import {
  CHART_GRID,
  CHART_PRIMARY,
  CHART_REST,
  CHART_TICK_STYLE,
  CHART_TOOLTIP_STYLE,
  chartMoneyTick,
  chartMoneyTooltip,
  chartPercentTooltip,
  maxIndex,
} from '@/lib/chartColors';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { PertesEcarts } from '@/components/reporting/PertesEcarts';

type Num = number | string | null | undefined;

interface DashboardKpis {
  revenue_mois?: { total?: Num; count?: Num };
  marge_mois?: { marge_brute?: Num; marge_pourcentage?: Num };
  /** Lot 04-A : `total` = dette nette des clients qui doivent, `clients` = leur nombre, `count` = factures impayées. */
  creances?: { total?: Num; clients?: Num; count?: Num };
  valeur_stock?: { valeur?: Num };
  alertes_stock?: Num;
}

interface Pnl {
  chiffre_affaires: Num;
  cout_ventes: Num;
  marge_brute: Num;
  /** NULL quand le chiffre d'affaires net est nul ou négatif (lot 05-D). */
  marge_pourcentage: Num;
  nombre_factures?: Num;
  /** Lot 05-D : ce qui fait le net — ventes de la période, avoirs de la période. */
  ventes?: Num;
  avoirs?: Num;
  /** Lot 15-D : pertes, corrections et écarts d'inventaire (négatif = perdu), et la marge qui reste. */
  pertes_ecarts?: Num;
  marge_apres_pertes?: Num;
}

interface CategorySales {
  categorie: string | null;
  chiffre_affaires: Num;
}

interface ProductPerformance {
  id?: number;
  produit_id?: number;
  nom: string;
  unites_vendues?: Num;
  chiffre_affaires?: Num;
  cout_ventes?: Num;
  marge_brute: Num;
  marge_pourcentage?: Num;
}

interface MarginsReport {
  monthly_trend?: Array<{ mois: string; chiffre_affaires: Num; marge_brute: Num }>;
  top_categories?: Array<{ categorie: string | null; marge_pourcentage: Num }>;
  top_tiers?: Array<{ tiers_id: number; nom: string; prenom?: string | null; chiffre_affaires: Num; marge_brute: Num; marge_pourcentage: Num }>;
  top_products?: ProductPerformance[];
}

interface PeriodData {
  pnl: Pnl | null;
  categories: CategorySales[];
  products: ProductPerformance[];
  margins: MarginsReport | null;
  /** Lot 23-C : l'argent de la période (une seule définition, `GET /reports/chiffres`). */
  chiffres: ChiffresPeriode | null;
  /** Son échec ne cache pas le reste de la période : la carte le dit seule. */
  chiffresError: unknown;
}

interface ReceivableLocation {
  id: number;
  code: string;
  nom: string;
  actif?: boolean;
  /** `magasin`, `depot` ou `defectueux` (lot 05-C/2 : un par boutique, hors de la vente). */
  location_type?: string;
}

const asArray = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const n = (v: Num) => toNumber(v) ?? 0;
/** Taux de marge, « — » quand il est sans objet (chiffre d'affaires net nul ou négatif, lot 05-D). */
const tauxDeMarge = (v: Num) => {
  const t = toNumber(v);
  return t === null ? '—' : formatPercent(t, 1);
};

/** Date locale « AAAA-MM-JJ » (toISOString décalerait vers UTC). */
const isoLocal = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const LEGEND_FORMATTER = (value: string) => <span className="text-xs text-foreground">{value}</span>;

/** Hauteur d'un graphique en barres horizontales : 36 px par barre + axes. */
const barsHeight = (count: number) => Math.max(200, count * 36 + 48);

/**
 * Classement en liste (le second bloc d'une paire, jamais un deuxième
 * graphique de même taille) : nom · valeur · barre fine. Le premier — la
 * valeur la plus forte, la liste est triée — porte l'accent ; les autres
 * restent en graphite. La barre est décorative, la valeur est écrite.
 */
function RankedBars({
  items,
  label,
  renderValue,
}: {
  items: Array<{ key: string; name: string; value: number }>;
  label: string;
  renderValue: (value: number) => ReactNode;
}) {
  const max = Math.max(0, ...items.map((i) => i.value));
  return (
    <ol className="space-y-3" aria-label={label}>
      {items.map((item, i) => {
        const width = max > 0 ? (Math.max(0, item.value) / max) * 100 : 0;
        return (
          <li
            key={item.key}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-sm md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto]"
          >
            <span className="min-w-0 truncate" title={item.name}>
              {item.name}
            </span>
            <span className="text-right md:col-start-3 md:row-start-1">{renderValue(item.value)}</span>
            <span
              aria-hidden="true"
              className="col-span-2 h-1.5 overflow-hidden rounded-full bg-muted md:col-span-1 md:col-start-2 md:row-start-1"
            >
              <span
                className={i === 0 ? 'block h-full rounded-full bg-chart-1' : 'block h-full rounded-full bg-chart-rest'}
                style={{ width: `${width}%` }}
              />
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Tranche d'ancienneté vide : cellule blanche (le lecteur d'écran entend « 0 FCFA »), pas une colonne de « 0 FCFA ». */
function AgingAmount({ value, tone }: { value: Num; tone: 'neutral' | 'warning' | 'danger' }) {
  if (n(value) === 0) return <span className="sr-only">0 FCFA</span>;
  return <Money value={value} tone={tone} />;
}

/** Même tranche vide sur une carte mobile : un tiret estompé, l'étiquette ne reste pas orpheline. */
function AgingCardAmount({ value, tone }: { value: Num; tone: 'neutral' | 'warning' | 'danger' }) {
  if (n(value) === 0) {
    return (
      <span className="text-muted-foreground">
        <span aria-hidden="true">—</span>
        <span className="sr-only">0 FCFA</span>
      </span>
    );
  }
  return <Money value={value} tone={tone} />;
}

export default function Reporting() {
  const reduceMotion = useReducedMotion();
  const canOpen = useRouteAccess();
  const [activeTab, setActiveTab] = useState<'general' | 'margins' | 'pertes'>('general');

  // Indicateurs du mois en cours (indépendants de la période choisie)
  const [kpis, setKpis] = useState<DashboardKpis | null>(null);
  const [kpisLoading, setKpisLoading] = useState(true);
  const [kpisError, setKpisError] = useState<unknown>(null);

  // Données de la période
  const today = new Date();
  const [dateDebut, setDateDebut] = useState(() => isoLocal(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [dateFin, setDateFin] = useState(() => isoLocal(today));
  const [period, setPeriod] = useState<PeriodData | null>(null);
  const [periodLoading, setPeriodLoading] = useState(true);
  const [periodError, setPeriodError] = useState<unknown>(null);
  const periodReq = useRef(0);

  // Créances clients (situation actuelle)
  const [receivables, setReceivables] = useState<ReceivableRow[]>([]);
  const [receivableSearch, setReceivableSearch] = useState('');
  const [receivableMinAmount, setReceivableMinAmount] = useState('');
  const [receivableBucket, setReceivableBucket] = useState<ReceivableBucket>('all');
  const [receivableLocationId, setReceivableLocationId] = useState('all');
  const [receivablePage, setReceivablePage] = useState(1);
  const [receivableLimit, setReceivableLimit] = useState(20);
  const [receivableTotal, setReceivableTotal] = useState(0);
  const [receivableTotalPages, setReceivableTotalPages] = useState(1);
  const [receivableTotalAmount, setReceivableTotalAmount] = useState<number | null>(null);
  /** Emplacements actifs, « Défectueux » compris : chaque onglet garde ceux qui le concernent. */
  const [activeLocations, setActiveLocations] = useState<ReceivableLocation[]>([]);
  // Une créance naît d'une vente : seules les boutiques vendent — ni un dépôt,
  // ni le « Défectueux » d'une boutique (lot 05-C/2).
  const receivableLocations = useMemo(
    () => activeLocations.filter((l) => l.location_type === 'magasin'),
    [activeLocations]
  );
  // Pertes et écarts : un article défectueux sort de son « Défectueux » par une
  // perte (casse, don…) — l'emplacement doit pouvoir s'isoler dans le filtre.
  const lossLocations = useMemo(
    () => activeLocations.map((l) => ({ id: l.id, nom: l.nom })),
    [activeLocations]
  );
  const [receivablesLoading, setReceivablesLoading] = useState(true);
  const [receivablesError, setReceivablesError] = useState<unknown>(null);
  const [exportingReceivables, setExportingReceivables] = useState(false);
  const receivablesReq = useRef(0);

  const loadKpis = useCallback(async () => {
    setKpisLoading(true);
    setKpisError(null);
    try {
      setKpis((await reportService.getDashboard()) as DashboardKpis | null);
    } catch (err) {
      setKpis(null);
      setKpisError(err);
    } finally {
      setKpisLoading(false);
    }
  }, []);

  const loadPeriod = useCallback(async () => {
    const req = ++periodReq.current;
    setPeriodLoading(true);
    setPeriodError(null);
    const params = { date_debut: dateDebut, date_fin: dateFin };
    try {
      const [pnl, categories, products, margins, chiffres] = await Promise.all([
        reportService.getPnl(params),
        reportService.getSalesByCategory(params),
        reportService.getProductPerformance({ ...params, limit: 10 }),
        reportService.getMargins(params),
        reportService.getChiffres(params).then(
          (data) => ({ data, error: null as unknown }),
          (error: unknown) => ({ data: null, error })
        ),
      ]);
      if (req !== periodReq.current) return; // dates modifiées entre-temps
      setPeriod({
        pnl: (pnl ?? null) as Pnl | null,
        categories: asArray<CategorySales>(categories),
        products: asArray<ProductPerformance>(products),
        margins: (margins ?? null) as MarginsReport | null,
        chiffres: chiffres.data,
        chiffresError: chiffres.error,
      });
    } catch (err) {
      if (req !== periodReq.current) return;
      setPeriod(null);
      setPeriodError(err);
    } finally {
      if (req === periodReq.current) setPeriodLoading(false);
    }
  }, [dateDebut, dateFin]);

  useEffect(() => {
    void loadKpis();
  }, [loadKpis]);

  useEffect(() => {
    void loadPeriod();
  }, [loadPeriod]);

  useEffect(() => {
    stockLocationService
      .getAll({ inclureDefectueux: true })
      .then((data: unknown) =>
        setActiveLocations(asArray<ReceivableLocation>(data).filter((l) => l.actif !== false))
      )
      .catch(() => setActiveLocations([]));
  }, []);

  useEffect(() => {
    setReceivablePage(1);
  }, [receivableSearch, receivableMinAmount, receivableBucket, receivableLocationId, receivableLimit]);

  useEffect(() => {
    if (receivablePage > receivableTotalPages) setReceivablePage(receivableTotalPages);
  }, [receivablePage, receivableTotalPages]);

  const receivableQueryParams = useCallback(
    (includePage = true) => {
      const params: {
        search: string;
        min_amount: number;
        bucket: string;
        location_id?: number;
        page?: number;
        limit?: number;
      } = {
        search: receivableSearch.trim(),
        min_amount: Math.max(0, Number(receivableMinAmount) || 0),
        bucket: receivableBucket,
      };
      if (receivableLocationId !== 'all') params.location_id = Number(receivableLocationId);
      if (includePage) {
        params.page = receivablePage;
        params.limit = receivableLimit;
      }
      return params;
    },
    [receivableSearch, receivableMinAmount, receivableBucket, receivableLocationId, receivablePage, receivableLimit]
  );

  const fetchReceivables = useCallback(async () => {
    const req = ++receivablesReq.current;
    setReceivablesLoading(true);
    setReceivablesError(null);
    try {
      const page = await reportService.getReceivables(receivableQueryParams());
      if (req !== receivablesReq.current) return;
      setReceivables(asArray<ReceivableRow>(page?.data));
      setReceivableTotal(Number(page?.pagination?.total || 0));
      setReceivableTotalPages(Math.max(1, Number(page?.pagination?.totalPages || 1)));
      setReceivableTotalAmount(toNumber(page?.summary?.montant_total ?? null));
    } catch (err) {
      if (req !== receivablesReq.current) return;
      setReceivablesError(err);
      setReceivables([]);
      setReceivableTotal(0);
      setReceivableTotalPages(1);
      setReceivableTotalAmount(null);
    } finally {
      if (req === receivablesReq.current) setReceivablesLoading(false);
    }
  }, [receivableQueryParams]);

  useEffect(() => {
    const debounceMs = receivableSearch.trim() ? 300 : 0;
    const timeoutId = window.setTimeout(() => {
      void fetchReceivables();
    }, debounceMs);
    return () => window.clearTimeout(timeoutId);
  }, [fetchReceivables, receivableSearch]);

  const exportReceivables = async () => {
    setExportingReceivables(true);
    try {
      // `truncated` signale un export plafonné par le serveur.
      const body = await reportService.exportReceivables(receivableQueryParams(false));
      const rows = asArray<ReceivableRow>(body.data);
      downloadCsv(
        `creances_clients_${isoLocal(new Date())}.csv`,
        ['Client', 'Moins de 30 jours', '30 à 60 jours', 'Plus de 60 jours', 'Factures dues', 'À déduire', 'Total dû'],
        rows.map((client) => [
          `${client.nom || ''} ${client.prenom || ''}`.trim(),
          Number(client.moins_30_jours),
          Number(client.entre_30_60_jours),
          Number(client.plus_60_jours),
          Number(client.factures_dues ?? client.total_du),
          Number(client.a_deduire ?? 0),
          Number(client.total_du),
        ])
      );
      if (body.truncated) {
        toast.warning(`Export limité aux ${formatNumber(rows.length)} premières créances : affinez les filtres pour tout exporter.`);
      } else {
        toast.success(`Fichier CSV téléchargé : ${formatNumber(rows.length)} ${rows.length > 1 ? 'créances' : 'créance'}`);
      }
    } catch (exportError) {
      toast.error(getErrorMessage(exportError, 'Impossible d’exporter les créances. Réessayez.'));
    } finally {
      setExportingReceivables(false);
    }
  };

  // ===== Données des graphiques =====
  const categoryData = useMemo(
    () =>
      (period?.categories ?? [])
        .map((c) => ({ name: c.categorie || 'Sans catégorie', value: n(c.chiffre_affaires) }))
        .sort((a, b) => b.value - a.value),
    [period]
  );

  const topProductData = useMemo(
    () =>
      (period?.products ?? [])
        .map((p, i) => ({
          key: String(p.produit_id ?? p.id ?? `${p.nom}-${i}`),
          name: p.nom,
          value: n(p.marge_brute),
        }))
        .sort((a, b) => b.value - a.value),
    [period]
  );

  const monthlyData = useMemo(
    () =>
      (period?.margins?.monthly_trend ?? []).map((m) => ({
        mois: new Date(m.mois).toLocaleDateString('fr-FR', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
        ca: n(m.chiffre_affaires),
        marge: n(m.marge_brute),
      })),
    [period]
  );

  const categoryMarginData = useMemo(
    () =>
      (period?.margins?.top_categories ?? [])
        .filter((c) => toNumber(c.marge_pourcentage) !== null)
        .map((c) => ({ name: c.categorie || 'Sans catégorie', value: n(c.marge_pourcentage) }))
        .sort((a, b) => b.value - a.value),
    [period]
  );

  // ===== Rendu =====
  const kpisUnavailable = !kpisLoading && !!kpisError;
  const factures = n(kpis?.revenue_mois?.count);
  const impayees = n(kpis?.creances?.count);
  const clientsDebiteurs = kpis?.creances?.clients == null ? null : n(kpis.creances.clients);
  const tauxMarge = toNumber(kpis?.marge_mois?.marge_pourcentage);

  const periodBlock = (content: () => ReactNode) => {
    if (periodLoading && !period) {
      return (
        // Même empilement que le contenu : un graphique pleine largeur, puis une liste.
        <div className="space-y-4 sm:space-y-6" aria-busy="true">
          <Skeleton className="h-72 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      );
    }
    if (periodError) {
      return (
        <Card>
          <QueryErrorState
            error={periodError}
            title="Impossible de charger les rapports de la période"
            onRetry={() => void loadPeriod()}
          />
        </Card>
      );
    }
    return content();
  };

  /** Barres horizontales : graphite, la plus forte à l'encre (une seule valeur mise en avant). */
  const horizontalBars = (
    data: Array<{ name: string; value: number; full?: string }>,
    options: { label: string; percent?: boolean }
  ) => {
    const best = maxIndex(data, (d) => d.value);
    return (
      <div style={{ height: barsHeight(data.length) }} className="w-full">
        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 1, height: 1 }}>
          <BarChart accessibilityLayer layout="vertical" data={data} margin={{ top: 4, right: 16, left: 0, bottom: 4 }}>
            <CartesianGrid horizontal={false} stroke={CHART_GRID} />
            <XAxis
              type="number"
              tick={CHART_TICK_STYLE}
              tickLine={false}
              axisLine={false}
              tickFormatter={options.percent ? (v: number) => formatPercent(v) : chartMoneyTick}
            />
            <YAxis type="category" dataKey="name" width={150} tick={CHART_TICK_STYLE} tickLine={false} axisLine={false} />
            <Tooltip
              contentStyle={CHART_TOOLTIP_STYLE}
              cursor={{ fill: CHART_GRID, fillOpacity: 0.4 }}
              labelFormatter={(label, payload) => {
                const full = (payload?.[0]?.payload as { full?: string } | undefined)?.full;
                return full ?? String(label);
              }}
              formatter={(value) => [
                options.percent ? chartPercentTooltip(value) : chartMoneyTooltip(value),
                options.label,
              ]}
            />
            <Bar
              dataKey="value"
              name={options.label}
              fill={CHART_REST}
              maxBarSize={24}
              radius={[0, 4, 4, 0]}
              isAnimationActive={!reduceMotion}
            >
              {data.map((d, i) => (
                <Cell key={d.full ?? d.name} fill={i === best ? CHART_PRIMARY : CHART_REST} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  };

  const receivableTableBody = () => {
    if (receivablesLoading) return <TableSkeleton rows={5} columns={5} />;
    if (receivablesError) {
      return (
        <QueryErrorState
          error={receivablesError}
          title="Impossible de charger les créances"
          onRetry={() => void fetchReceivables()}
        />
      );
    }
    if (receivables.length === 0) {
      return (
        <EmptyState
          title="Aucune créance client"
          description="Aucun client débiteur ne correspond aux filtres appliqués"
        />
      );
    }
    const clientName = (c: ReceivableRow) => `${c.nom ?? ''} ${c.prenom ?? ''}`.trim() || '—';
    return (
      <>
        <ResponsiveTable
          table={
            <Table aria-label="Créances clients par ancienneté">
              <TableHeader>
                <TableRow>
                  <TableHead>Client</TableHead>
                  {/* Lot 04-A : les factures dues par âge, l'avance du client, puis ce qu'il doit. */}
                  <TableHead numeric>Moins de 30 jours</TableHead>
                  <TableHead numeric>30 à 60 jours</TableHead>
                  <TableHead numeric>Plus de 60 jours</TableHead>
                  <TableHead numeric>À déduire</TableHead>
                  <TableHead numeric>Total dû</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {receivables.map((client) => (
                  <TableRow key={client.client_id}>
                    <TableCell className="font-medium">{clientName(client)}</TableCell>
                    <TableCell numeric>
                      <AgingAmount value={client.moins_30_jours} tone="neutral" />
                    </TableCell>
                    <TableCell numeric>
                      <AgingAmount value={client.entre_30_60_jours} tone="warning" />
                    </TableCell>
                    <TableCell numeric>
                      <AgingAmount value={client.plus_60_jours} tone="danger" />
                    </TableCell>
                    <TableCell numeric>
                      <AgingAmount value={client.a_deduire ?? 0} tone="neutral" />
                    </TableCell>
                    <TableCell numeric>
                      <Money value={client.total_du} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          }
          cards={receivables.map((client) => (
            <DataCard key={client.client_id} title={clientName(client)} badge={<Money value={client.total_du} />}>
              <DataCardRow
                label="Moins de 30 jours"
                value={<AgingCardAmount value={client.moins_30_jours} tone="neutral" />}
                numeric
              />
              <DataCardRow
                label="30 à 60 jours"
                value={<AgingCardAmount value={client.entre_30_60_jours} tone="warning" />}
                numeric
              />
              <DataCardRow
                label="Plus de 60 jours"
                value={<AgingCardAmount value={client.plus_60_jours} tone="danger" />}
                numeric
              />
              {(toNumber(client.a_deduire) ?? 0) > 0 && (
                <DataCardRow
                  label="À déduire"
                  value={<AgingCardAmount value={client.a_deduire ?? 0} tone="neutral" />}
                  numeric
                />
              )}
            </DataCard>
          ))}
        />
        <Pagination
          page={receivablePage}
          totalPages={receivableTotalPages}
          total={receivableTotal}
          limit={receivableLimit}
          onPageChange={setReceivablePage}
          onLimitChange={setReceivableLimit}
        />
      </>
    );
  };

  return (
    <PageShell
      title="Rapports et analyses"
      description="Chiffre d’affaires, marges, créances clients et stock"
    >
      <section aria-labelledby="rapports-mois" className="space-y-2">
        <h2 id="rapports-mois" className="text-sm font-medium text-muted-foreground">
          Mois en cours
        </h2>
        <StatGrid>
          <StatTile
            label="Chiffre d’affaires"
            format="money"
            value={toNumber(kpis?.revenue_mois?.total ?? null) ?? undefined}
            loading={kpisLoading}
            unavailable={kpisUnavailable}
            hint={`${formatNumber(factures)} ${factures > 1 ? 'factures' : 'facture'}`}
          />
          <StatTile
            label="Marge brute"
            format="money"
            value={toNumber(kpis?.marge_mois?.marge_brute ?? null) ?? undefined}
            loading={kpisLoading}
            unavailable={kpisUnavailable}
            hint={tauxMarge !== null ? `Taux de marge : ${formatPercent(tauxMarge, 1)}` : undefined}
          />
          <StatTile
            label="Créances clients"
            format="money"
            value={toNumber(kpis?.creances?.total ?? null) ?? undefined}
            loading={kpisLoading}
            unavailable={kpisUnavailable}
            hint={
              // Lot 04-A : la dette nette des clients qui doivent (acomptes et avoirs déduits).
              (clientsDebiteurs !== null
                ? `${formatNumber(clientsDebiteurs)} ${clientsDebiteurs > 1 ? 'clients' : 'client'}, `
                : '') + `${formatNumber(impayees)} ${impayees > 1 ? 'factures impayées' : 'facture impayée'}`
            }
          />
          {/* Lot 15-A : la même valeur que la page « Valorisation du stock »
              (coût moyen de chaque site), et le lien pour le détail. */}
          <StatTile
            label="Valeur du stock (au coût)"
            format="money"
            value={toNumber(kpis?.valeur_stock?.valeur ?? null) ?? undefined}
            loading={kpisLoading}
            unavailable={kpisUnavailable}
            footer={
              canOpen('/stock-valuation') ? (
                <Link
                  to="/stock-valuation"
                  className="inline-block min-h-6 rounded-sm py-1 text-xs font-medium leading-4 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Voir la{' '}
                  <span className="whitespace-nowrap">
                    valorisation
                    <ChevronRight className="ms-0.5 inline-block h-3.5 w-3.5 align-[-3px]" aria-hidden="true" />
                  </span>
                </Link>
              ) : undefined
            }
          />
          <StatTile
            label="Produits en stock bas"
            value={toNumber(kpis?.alertes_stock ?? null) ?? undefined}
            tone="warning"
            loading={kpisLoading}
            unavailable={kpisUnavailable}
            hint="Sous leur stock minimum"
          />
        </StatGrid>
      </section>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as 'general' | 'margins' | 'pertes')}>
        {/* La période vit dans la rangée des onglets qu'elle délimite (onglets à
            gauche, dates à droite ; dessous sur téléphone) : plus de carte posée
            au-dessus. Ce qu'elle délimite reste dit au lecteur d'écran. */}
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between md:gap-4 md:border-b">
          <TabsList className="md:border-b-0">
            <TabsTrigger value="general">Vue générale</TabsTrigger>
            <TabsTrigger value="margins">Marges et rentabilité</TabsTrigger>
            <TabsTrigger value="pertes">Pertes et écarts</TabsTrigger>
          </TabsList>
          <div
            role="group"
            aria-label="Période du compte de résultat, des ventes, des marges et des pertes"
            className="grid grid-cols-2 gap-3 md:flex md:items-center md:gap-4 md:pb-1"
          >
            <div className="flex min-w-0 flex-col gap-1.5 md:flex-row md:items-center md:gap-2">
              <Label htmlFor="rapport-du">Du</Label>
              <DatePicker id="rapport-du" value={dateDebut} onChange={setDateDebut} className="w-full md:w-40" />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5 md:flex-row md:items-center md:gap-2">
              <Label htmlFor="rapport-au">Au</Label>
              <DatePicker id="rapport-au" value={dateFin} onChange={setDateFin} className="w-full md:w-40" />
            </div>
          </div>
        </div>

        <TabsContent value="general" className="mt-4 space-y-4 sm:space-y-6">
          {periodBlock(() => (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>Compte de résultat</CardTitle>
                  <CardDescription>Ventes de la période, avoirs de la période déduits</CardDescription>
                </CardHeader>
                <CardContent>
                  {period?.pnl ? (
                    <KeyValueList columns={2} className="lg:grid-cols-3">
                      <KeyValue label="Chiffre d’affaires" numeric>
                        <Money value={period.pnl.chiffre_affaires} emphasis />
                        {n(period.pnl.avoirs) !== 0 && (
                          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                            Ventes <Money value={period.pnl.ventes} /> moins <Money value={period.pnl.avoirs} /> d’avoirs
                          </span>
                        )}
                      </KeyValue>
                      <KeyValue label="Coût des ventes" numeric>
                        <Money value={period.pnl.cout_ventes} emphasis />
                      </KeyValue>
                      <KeyValue label="Marge brute" numeric>
                        <Money value={period.pnl.marge_brute} tone="auto" emphasis />
                      </KeyValue>
                      <KeyValue label="Taux de marge" numeric>
                        {tauxDeMarge(period.pnl.marge_pourcentage)}
                      </KeyValue>
                      {/* Lot 15-D : la marchandise perdue ou retrouvée, au coût, puis ce qui reste de la marge. */}
                      <KeyValue label="Pertes et écarts" numeric>
                        <Money value={period.pnl.pertes_ecarts ?? null} tone="auto" emphasis />
                      </KeyValue>
                      {n(period.pnl.pertes_ecarts) !== 0 && (
                        <KeyValue label="Marge après pertes" numeric>
                          <Money value={period.pnl.marge_apres_pertes ?? null} tone="auto" emphasis />
                        </KeyValue>
                      )}
                    </KeyValueList>
                  ) : (
                    <EmptyState compact title="Compte de résultat indisponible" description="Aucune donnée pour cette période" />
                  )}
                </CardContent>
              </Card>

              {/* Lot 23-C : l'argent de la période, avec les définitions de l'accueil
                  et de la caisse (reçu des clients à sa date, sans les acomptes
                  appliqués, les avoirs déduits ni les compensations). */}
              <Card>
                <CardHeader>
                  <CardTitle>Argent de la période</CardTitle>
                  <CardDescription>Reçu des clients à sa date, rendu, dépensé, et ce qui reste dû sur les ventes</CardDescription>
                </CardHeader>
                <CardContent>
                  {period?.chiffresError ? (
                    <QueryErrorState
                      error={period.chiffresError}
                      title="Impossible de charger l’argent de la période"
                      onRetry={() => void loadPeriod()}
                      className="py-4"
                    />
                  ) : period?.chiffres ? (
                    <div className="space-y-4">
                      <KeyValueList columns={2} className="lg:grid-cols-4">
                        <KeyValue label="Encaissé" numeric>
                          <Money value={period.chiffres.encaisse.total} emphasis />
                        </KeyValue>
                        <KeyValue label="Remboursé aux clients" numeric>
                          <Money value={period.chiffres.rembourse.total} emphasis />
                          {period.chiffres.rembourse.acomptes > 0 && period.chiffres.rembourse.avoirs > 0 && (
                            <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                              Acomptes <Money value={period.chiffres.rembourse.acomptes} />, avoirs{' '}
                              <Money value={period.chiffres.rembourse.avoirs} />
                            </span>
                          )}
                        </KeyValue>
                        <KeyValue label="Dépenses payées" numeric>
                          <Money value={period.chiffres.sorti.depenses} emphasis />
                        </KeyValue>
                        <KeyValue label="Vendu à crédit" numeric>
                          <Money value={period.chiffres.vendu_a_credit} emphasis />
                          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                            Reste dû aujourd’hui sur les ventes de la période
                          </span>
                        </KeyValue>
                      </KeyValueList>
                      {period.chiffres.encaisse.par_mode.length > 0 ? (
                        <ul className="space-y-1.5 border-t pt-3" aria-label="Encaissé par mode de paiement">
                          {period.chiffres.encaisse.par_mode.map((m) => (
                            <li key={m.methode_paiement} className="flex items-center justify-between gap-3 text-sm">
                              <span className="inline-flex flex-wrap items-center gap-x-2">
                                <Tag hue={paymentMethodHue(m.methode_paiement)}>{formatPaymentMethod(m.methode_paiement)}</Tag>
                                <span className="text-xs text-muted-foreground">
                                  {formatNumber(m.nombre)} {m.nombre > 1 ? 'encaissements' : 'encaissement'}
                                </span>
                              </span>
                              <Money value={m.montant} />
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="border-t pt-3 text-sm text-muted-foreground">Aucun encaissement sur la période</p>
                      )}
                    </div>
                  ) : (
                    <EmptyState compact title="Argent de la période indisponible" description="Aucune donnée pour cette période" />
                  )}
                </CardContent>
              </Card>

              {/* Un graphique principal pleine largeur ; le classement des produits
                  devient une liste, jamais deux graphiques de même taille côte à côte. */}
              <Card className="min-w-0">
                <CardHeader>
                  <CardTitle>Ventes par catégorie</CardTitle>
                  <CardDescription>
                    Chiffre d’affaires de la période, de la plus forte à la plus faible
                    {categoryData.length > 0 && categoryData[0].value > 0 ? ` · en tête : ${categoryData[0].name}` : ''}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {categoryData.length > 0 ? (
                    horizontalBars(categoryData, { label: 'Chiffre d’affaires' })
                  ) : (
                    <EmptyState
                      compact
                      title="Aucune vente sur la période"
                      description="Aucune catégorie n’a enregistré de vente entre ces deux dates"
                    />
                  )}
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeader>
                  <CardTitle>Produits les plus rentables</CardTitle>
                  <CardDescription>Les 10 produits à la plus forte marge brute sur la période</CardDescription>
                </CardHeader>
                <CardContent>
                  {topProductData.length > 0 ? (
                    <RankedBars
                      label="Produits les plus rentables, par marge brute"
                      items={topProductData}
                      renderValue={(v) => <Money value={v} tone="auto" />}
                    />
                  ) : (
                    <EmptyState
                      compact
                      title="Aucun produit vendu sur la période"
                      description="Aucune marge produit à classer entre ces deux dates"
                    />
                  )}
                </CardContent>
              </Card>
            </>
          ))}

          <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
            <CardHeader className="max-md:px-0">
              <CardTitle>Créances clients par ancienneté</CardTitle>
              <CardDescription>
                Situation actuelle, du solde le plus élevé au plus faible
                {!receivablesLoading && !receivablesError && receivableTotalAmount !== null
                  ? ` · ${formatNumber(receivableTotal)} ${receivableTotal > 1 ? 'clients' : 'client'} · ${formatCurrency(receivableTotalAmount)}`
                  : ''}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 max-md:p-0">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[minmax(12rem,1fr)_10rem_12rem_15rem_auto] xl:items-end">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="creances-recherche">Client</Label>
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      id="creances-recherche"
                      type="search"
                      value={receivableSearch}
                      onChange={(event) => setReceivableSearch(event.target.value)}
                      placeholder="Rechercher un client"
                      className="pl-9"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="creances-min">Solde minimum (FCFA)</Label>
                  <Input
                    id="creances-min"
                    type="text"
                    inputMode="numeric"
                    value={receivableMinAmount}
                    onChange={(event) => setReceivableMinAmount(event.target.value.replace(/\D/g, ''))}
                    placeholder="0"
                    className="text-right tabular-nums"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="creances-anciennete">Ancienneté</Label>
                  <Select value={receivableBucket} onValueChange={(value) => setReceivableBucket(value as ReceivableBucket)}>
                    <SelectTrigger id="creances-anciennete">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RECEIVABLE_BUCKETS.map((b) => (
                        <SelectItem key={b.value} value={b.value}>
                          {b.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="creances-emplacement">Emplacement</Label>
                  <Select value={receivableLocationId} onValueChange={setReceivableLocationId}>
                    <SelectTrigger id="creances-emplacement">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Tous les emplacements</SelectItem>
                      {receivableLocations.map((location) => (
                        <SelectItem key={location.id} value={String(location.id)}>
                          {location.nom} ({location.code})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  variant="outline"
                  onClick={() => void exportReceivables()}
                  disabled={receivableTotal === 0 || exportingReceivables}
                >
                  {exportingReceivables ? <Spinner className="mr-2" /> : <Download className="mr-2 h-4 w-4" aria-hidden="true" />}
                  Exporter en CSV
                </Button>
              </div>
              {receivableTableBody()}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="pertes" className="mt-4">
          <PertesEcarts
            dateDebut={dateDebut}
            dateFin={dateFin}
            emplacements={lossLocations}
          />
        </TabsContent>

        <TabsContent value="margins" className="mt-4 space-y-4 sm:space-y-6">
          {periodBlock(() => {
            const margins = period?.margins;
            const topTiers = (margins?.top_tiers ?? []).slice(0, 5);
            const topProducts = margins?.top_products ?? [];
            return (
              <>
                {/* Le graphique mensuel pleine largeur ; les taux par catégorie en
                    liste classée en dessous. La marge est la série à l'encre, le
                    chiffre d'affaires sert de repère en graphite. */}
                <Card className="min-w-0">
                  <CardHeader>
                    <CardTitle>Évolution mensuelle des marges</CardTitle>
                    <CardDescription>Chiffre d’affaires et marge brute par mois de la période</CardDescription>
                  </CardHeader>
                  <CardContent>
                    {monthlyData.length > 0 ? (
                      <div className="h-[300px] w-full">
                        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 1, height: 1 }}>
                          <BarChart
                            accessibilityLayer
                            data={monthlyData}
                            margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                            // Peu de mois : largeur fixe, les deux barres d'un mois restent côte
                            // à côte (avec `maxBarSize` seul, un mois unique les écartait d'un
                            // bord à l'autre). Au-delà, la largeur suit la place disponible.
                            barSize={monthlyData.length <= 3 ? 24 : undefined}
                            barGap={4}
                          >
                            <CartesianGrid vertical={false} stroke={CHART_GRID} />
                            <XAxis dataKey="mois" tick={CHART_TICK_STYLE} tickLine={false} axisLine={{ stroke: CHART_GRID }} />
                            <YAxis tick={CHART_TICK_STYLE} tickLine={false} axisLine={false} tickFormatter={chartMoneyTick} width={56} />
                            <Tooltip
                              contentStyle={CHART_TOOLTIP_STYLE}
                              cursor={{ fill: CHART_GRID, fillOpacity: 0.4 }}
                              formatter={(value, name) => [chartMoneyTooltip(value), String(name)]}
                            />
                            <Legend verticalAlign="top" height={32} iconSize={10} formatter={LEGEND_FORMATTER} />
                            <Bar
                              dataKey="ca"
                              name="Chiffre d’affaires"
                              fill={CHART_REST}
                              maxBarSize={24}
                              radius={[4, 4, 0, 0]}
                              isAnimationActive={!reduceMotion}
                            />
                            <Bar
                              dataKey="marge"
                              name="Marge brute"
                              fill={CHART_PRIMARY}
                              maxBarSize={24}
                              radius={[4, 4, 0, 0]}
                              isAnimationActive={!reduceMotion}
                            />
                          </BarChart>
                        </ResponsiveContainer>
                      </div>
                    ) : (
                      <EmptyState
                        compact
                        title="Aucune marge mensuelle"
                        description="Aucune vente enregistrée sur les mois de la période"
                      />
                    )}
                  </CardContent>
                </Card>

                <Card className="min-w-0">
                  <CardHeader>
                    <CardTitle>Taux de marge par catégorie</CardTitle>
                    <CardDescription>Marge brute rapportée au chiffre d’affaires de chaque catégorie</CardDescription>
                  </CardHeader>
                  <CardContent>
                    {categoryMarginData.length > 0 ? (
                      <RankedBars
                        label="Taux de marge par catégorie"
                        items={categoryMarginData.map((c, i) => ({ key: `${c.name}-${i}`, name: c.name, value: c.value }))}
                        renderValue={(v) => <span className="tabular-nums">{formatPercent(v, 1)}</span>}
                      />
                    ) : (
                      <EmptyState
                        compact
                        title="Aucune catégorie vendue"
                        description="Aucun taux de marge calculable sur la période"
                      />
                    )}
                  </CardContent>
                </Card>

                {/* Le tableau de rentabilité prend toute la largeur sous 1536 px : sur deux
                    tiers de colonne, il débordait à 1366 et 1440 px et cachait le taux de
                    marge (GV-05). */}
                <div className="grid gap-4 sm:gap-6 2xl:grid-cols-3">
                  <Card className="min-w-0 2xl:col-span-1">
                    <CardHeader>
                      <CardTitle>Clients les plus rentables</CardTitle>
                      <CardDescription>Les 5 plus fortes marges brutes de la période</CardDescription>
                    </CardHeader>
                    <CardContent>
                      {topTiers.length > 0 ? (
                        <ol className="divide-y">
                          {topTiers.map((t) => (
                            <li key={t.tiers_id} className="flex items-start justify-between gap-3 py-2.5">
                              <div className="min-w-0">
                                <p className="break-words text-sm font-medium">
                                  {t.nom} {t.prenom || ''}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  Chiffre d’affaires : <Money value={t.chiffre_affaires} />
                                </p>
                              </div>
                              <div className="shrink-0 text-right">
                                <p className="text-sm">
                                  <Money value={t.marge_brute} />
                                </p>
                                <p className="text-xs text-muted-foreground tabular-nums">
                                  Marge : {tauxDeMarge(t.marge_pourcentage)}
                                </p>
                              </div>
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <EmptyState
                          compact
                          title="Aucun client facturé"
                          description="Aucun client n’a généré de marge sur la période"
                        />
                      )}
                    </CardContent>
                  </Card>

                  <Card className="min-w-0 max-md:border-0 max-md:bg-transparent max-md:shadow-none 2xl:col-span-2">
                    <CardHeader className="max-md:px-0">
                      <CardTitle>Rentabilité par produit</CardTitle>
                    </CardHeader>
                    <CardContent className="max-md:p-0">
                      <QueryState
                        loading={false}
                        isEmpty={topProducts.length === 0}
                        skeleton={null}
                        emptyTitle="Aucun produit vendu sur la période"
                        emptyDescription="Aucune rentabilité produit à afficher entre ces deux dates"
                      >
                        <ResponsiveTable
                          table={
                            // Le coût se déduit du chiffre d'affaires et de la marge : il
                            // cède sa place sous 1280 px pour que la marge et son taux
                            // restent visibles.
                            <Table aria-label="Rentabilité par produit">
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Produit</TableHead>
                                  <TableHead numeric>Qté</TableHead>
                                  <TableHead numeric>Chiffre d’affaires</TableHead>
                                  <TableHead numeric className="hidden xl:table-cell">
                                    Coût
                                  </TableHead>
                                  <TableHead numeric>Marge</TableHead>
                                  <TableHead numeric>Taux de marge</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {topProducts.map((p) => (
                                  <TableRow key={p.produit_id ?? p.id ?? p.nom}>
                                    <TableCell
                                      className="max-w-[12rem] truncate font-medium xl:max-w-[16rem]"
                                      title={p.nom}
                                    >
                                      {p.nom}
                                    </TableCell>
                                    <TableCell numeric>{formatNumber(n(p.unites_vendues))}</TableCell>
                                    <TableCell numeric>
                                      <Money value={p.chiffre_affaires} />
                                    </TableCell>
                                    <TableCell numeric className="hidden xl:table-cell">
                                      <Money value={p.cout_ventes} />
                                    </TableCell>
                                    <TableCell numeric>
                                      <Money value={p.marge_brute} tone="auto" />
                                    </TableCell>
                                    <TableCell numeric>{tauxDeMarge(p.marge_pourcentage)}</TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          }
                          cards={topProducts.map((p) => (
                            <DataCard key={p.produit_id ?? p.id ?? p.nom} title={p.nom}>
                              <DataCardRow label="Quantité vendue" value={formatNumber(n(p.unites_vendues))} numeric />
                              <DataCardRow label="Chiffre d’affaires" value={<Money value={p.chiffre_affaires} />} numeric />
                              <DataCardRow
                                label="Marge"
                                value={<Money value={p.marge_brute} tone="auto" />}
                                numeric
                              />
                              <DataCardRow
                                label="Taux de marge"
                                value={tauxDeMarge(p.marge_pourcentage)}
                                numeric
                              />
                            </DataCard>
                          ))}
                        />
                      </QueryState>
                    </CardContent>
                  </Card>
                </div>
              </>
            );
          })}
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
