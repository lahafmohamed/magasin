import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { reportService, type PertesRapport } from '@/services/api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Money } from '@/components/ui/money';
import { StatGrid, StatTile } from '@/components/ui/stat-tile';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DataCard, DataCardRow, ResponsiveTable } from '@/components/ui/responsive-table';
import { QueryState } from '@/components/ui/query-state';
import { Skeleton } from '@/components/ui/skeleton';
import { downloadCsv } from '@/utils/csv';
import { getErrorMessage } from '@/utils/errors';
import { formatDate, formatDateNumeric, formatMonthYear, formatNumber } from '@/utils/format';
import { motifStockLabel } from '@/utils/motifsStock';

/** Produits montrés à l'écran ; l'export CSV donne chaque mouvement. */
const PRODUITS_A_L_ECRAN = 10;
const MOUVEMENTS_A_L_ECRAN = 20;

interface Emplacement {
  id: number;
  nom: string;
}

interface PertesEcartsProps {
  dateDebut: string;
  dateFin: string;
  /** Emplacements actifs, pour le filtre (masqué s'il n'y en a qu'un). */
  emplacements: Emplacement[];
}

const unites = (n: number) => `${formatNumber(n)} ${n > 1 ? 'unités' : 'unité'}`;

/** Un tableau à trois chiffres (manquants, surplus, net), et sa version carte sous 768 px. */
function TableauDemarque<T extends { manquants: number; surplus: number; net: number }>({
  label,
  colonne,
  lignes,
  cle,
  nom,
  mouvements,
}: {
  label: string;
  colonne: string;
  lignes: T[];
  cle: (l: T) => string | number;
  nom: (l: T) => string;
  mouvements?: (l: T) => number;
}) {
  return (
    <ResponsiveTable
      table={
        <Table aria-label={label}>
          <TableHeader>
            <TableRow>
              <TableHead>{colonne}</TableHead>
              {mouvements && <TableHead numeric>Mouvements</TableHead>}
              <TableHead numeric>Manquants</TableHead>
              <TableHead numeric>Surplus</TableHead>
              <TableHead numeric>Net</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {lignes.map((l) => (
              <TableRow key={cle(l)}>
                <TableCell className="font-medium">{nom(l)}</TableCell>
                {mouvements && <TableCell numeric>{formatNumber(mouvements(l))}</TableCell>}
                <TableCell numeric>
                  <Money value={l.manquants} tone="auto" />
                </TableCell>
                <TableCell numeric>
                  <Money value={l.surplus} />
                </TableCell>
                <TableCell numeric>
                  <Money value={l.net} tone="auto" />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      }
      cards={lignes.map((l) => (
        <DataCard key={cle(l)} title={nom(l)}>
          {mouvements && <DataCardRow label="Mouvements" value={formatNumber(mouvements(l))} numeric />}
          <DataCardRow label="Manquants" value={<Money value={l.manquants} tone="auto" />} numeric />
          <DataCardRow label="Surplus" value={<Money value={l.surplus} />} numeric />
          <DataCardRow label="Net" value={<Money value={l.net} tone="auto" />} numeric />
        </DataCard>
      ))}
    />
  );
}

/**
 * Lots 15-D et 12-F : « combien j'ai perdu ce mois-ci ». Pertes (casse, vol,
 * périmé, consommation, don, manquant d'un transfert), corrections motivées et
 * écarts d'inventaire de la période, à la valeur figée du mouvement —
 * manquants et surplus séparés, par motif, produit, emplacement, mois et
 * personne. Son propre chargement : une erreur ici ne vide pas le reste des
 * Rapports.
 */
export function PertesEcarts({ dateDebut, dateFin, emplacements }: PertesEcartsProps) {
  const [locationId, setLocationId] = useState('all');
  const [data, setData] = useState<PertesRapport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const req = useRef(0);

  const load = useCallback(async () => {
    const n = ++req.current;
    setLoading(true);
    setError(null);
    try {
      const res = await reportService.getPertes({
        date_debut: dateDebut,
        date_fin: dateFin,
        ...(locationId !== 'all' ? { location_id: Number(locationId) } : {}),
      });
      if (n !== req.current) return;
      setData(res);
    } catch (err) {
      if (n !== req.current) return;
      setData(null);
      setError(err);
    } finally {
      if (n === req.current) setLoading(false);
    }
  }, [dateDebut, dateFin, locationId]);

  useEffect(() => {
    void load();
  }, [load]);

  const exporter = () => {
    if (!data) return;
    try {
      downloadCsv(
        `pertes-ecarts_${dateDebut}_${dateFin}.csv`,
        [
          'Date',
          'Produit',
          'Référence',
          'Emplacement',
          'Motif',
          'Quantité',
          'Coût unitaire',
          'Valeur',
          'Pièce',
          'Enregistré par',
          'Compté par',
          'Précision',
        ],
        data.lignes.map((l) => [
          formatDateNumeric(l.date),
          l.produit,
          l.reference ?? '',
          l.emplacement ?? '',
          motifStockLabel(l.motif),
          l.quantite,
          l.cout_unitaire ?? '',
          l.valeur ?? '',
          l.piece ?? '',
          l.auteur ?? '',
          l.compteurs ?? '',
          l.raison ?? '',
        ])
      );
      toast.success('Fichier CSV téléchargé');
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’exporter en CSV. Réessayez.'));
    }
  };

  const t = data?.totaux;
  const vide = !!data && data.totaux.mouvements === 0;
  const tousLesSites = locationId === 'all';

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        {emplacements.length > 1 ? (
          <div className="flex min-w-0 flex-col gap-1.5 sm:w-64">
            <Label htmlFor="pertes-emplacement">Emplacement</Label>
            <Select value={locationId} onValueChange={setLocationId}>
              <SelectTrigger id="pertes-emplacement">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tous les emplacements</SelectItem>
                {emplacements.map((e) => (
                  <SelectItem key={e.id} value={String(e.id)}>
                    {e.nom}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <span />
        )}
        <Button variant="outline" onClick={exporter} disabled={!data || vide} className="gap-2">
          <Download className="h-4 w-4" aria-hidden="true" /> Exporter en CSV
        </Button>
      </div>

      <QueryState
        loading={loading && !data}
        error={error}
        onRetry={() => void load()}
        errorTitle="Impossible de charger les pertes et écarts"
        isEmpty={vide}
        emptyTitle="Aucune perte ni aucun écart sur la période"
        emptyDescription="Les pertes, les corrections de stock et les écarts d’inventaire validés apparaîtront ici, au coût"
        skeleton={
          <div className="space-y-4">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        }
      >
        {data && t && (
          <div className="space-y-4 sm:space-y-6" aria-busy={loading || undefined}>
            <section aria-label="Pertes et écarts de la période" className="space-y-2">
              <StatGrid>
                <StatTile
                  label="Manquants"
                  format="money"
                  value={t.manquants}
                  tone={t.manquants < 0 ? 'danger' : undefined}
                  hint={unites(t.quantite_manquante)}
                />
                <StatTile label="Surplus" format="money" value={t.surplus} hint={unites(t.quantite_surplus)} />
                <StatTile
                  label="Écart net"
                  format="money"
                  value={t.net}
                  tone={t.net < 0 ? 'danger' : undefined}
                  hint={`${formatNumber(t.mouvements)} ${t.mouvements > 1 ? 'mouvements' : 'mouvement'}`}
                />
              </StatGrid>
              {data.plus_grosse_perte && (
                <p className="text-sm text-muted-foreground">
                  Plus grosse perte : {data.plus_grosse_perte.produit} à {data.plus_grosse_perte.emplacement},{' '}
                  <Money value={data.plus_grosse_perte.manquants} className="text-foreground" />
                </p>
              )}
              {t.sans_valeur > 0 && (
                <p className="text-sm text-warning-700">
                  {formatNumber(t.sans_valeur)}{' '}
                  {t.sans_valeur > 1 ? 'mouvements n’ont pas de valeur' : 'mouvement n’a pas de valeur'} (écrits avant le
                  chiffrage des mouvements) : ils sont comptés en unités, pas en francs.
                </p>
              )}
            </section>

            {/* L'un sous l'autre : cinq colonnes de montants ne tiennent pas dans
                une demi-carte, même à 1440 px (la colonne Net était coupée). */}
            <div className="space-y-4 sm:space-y-6">
              <Card className="min-w-0">
                <CardHeader>
                  <CardTitle>Par motif</CardTitle>
                  <CardDescription>Casse, vol, périmé, inventaire… de la plus forte perte au surplus</CardDescription>
                </CardHeader>
                <CardContent>
                  <TableauDemarque
                    label="Pertes et écarts par motif"
                    colonne="Motif"
                    lignes={data.par_motif}
                    cle={(l) => l.motif}
                    nom={(l) => motifStockLabel(l.motif)}
                    mouvements={(l) => l.mouvements}
                  />
                </CardContent>
              </Card>

              <Card className="min-w-0">
                <CardHeader>
                  <CardTitle>Par personne</CardTitle>
                  <CardDescription>
                    Qui a enregistré la perte, la correction ou validé l’inventaire ; qui a compté est dans l’export
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <TableauDemarque
                    label="Pertes et écarts par personne"
                    colonne="Enregistré par"
                    lignes={data.par_auteur}
                    cle={(l) => l.utilisateur_id ?? 'inconnu'}
                    nom={(l) => l.auteur}
                    mouvements={(l) => l.mouvements}
                  />
                </CardContent>
              </Card>

              {tousLesSites && data.par_emplacement.length > 1 && (
                <Card className="min-w-0">
                  <CardHeader>
                    <CardTitle>Par emplacement</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <TableauDemarque
                      label="Pertes et écarts par emplacement"
                      colonne="Emplacement"
                      lignes={data.par_emplacement}
                      cle={(l) => l.location_id ?? 'inconnu'}
                      nom={(l) => l.emplacement}
                    />
                  </CardContent>
                </Card>
              )}

              {data.par_mois.length > 1 && (
                <Card className="min-w-0">
                  <CardHeader>
                    <CardTitle>Par mois</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <TableauDemarque
                      label="Pertes et écarts par mois"
                      colonne="Mois"
                      lignes={data.par_mois}
                      cle={(l) => l.mois}
                      nom={(l) => formatMonthYear(l.mois)}
                    />
                  </CardContent>
                </Card>
              )}
            </div>

            <Card className="min-w-0">
              <CardHeader>
                <CardTitle>Par produit</CardTitle>
                <CardDescription>
                  {data.par_produit.length > PRODUITS_A_L_ECRAN
                    ? `Les ${PRODUITS_A_L_ECRAN} plus fortes pertes sur ${formatNumber(data.par_produit.length)} produits ; l’export donne tout`
                    : 'De la plus forte perte au surplus'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ResponsiveTable
                  table={
                    <Table aria-label="Pertes et écarts par produit">
                      <TableHeader>
                        <TableRow>
                          <TableHead>Produit</TableHead>
                          <TableHead numeric>Unités manquantes</TableHead>
                          <TableHead numeric>Unités en trop</TableHead>
                          <TableHead numeric>Manquants</TableHead>
                          <TableHead numeric>Surplus</TableHead>
                          <TableHead numeric>Net</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.par_produit.slice(0, PRODUITS_A_L_ECRAN).map((p) => (
                          <TableRow key={p.produit_id}>
                            <TableCell className="max-w-[16rem] truncate font-medium" title={p.produit}>
                              {p.produit}
                            </TableCell>
                            <TableCell numeric>{formatNumber(p.quantite_manquante)}</TableCell>
                            <TableCell numeric>{formatNumber(p.quantite_surplus)}</TableCell>
                            <TableCell numeric>
                              <Money value={p.manquants} tone="auto" />
                            </TableCell>
                            <TableCell numeric>
                              <Money value={p.surplus} />
                            </TableCell>
                            <TableCell numeric>
                              <Money value={p.net} tone="auto" />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  }
                  cards={data.par_produit.slice(0, PRODUITS_A_L_ECRAN).map((p) => (
                    <DataCard key={p.produit_id} title={p.produit}>
                      <DataCardRow label="Unités manquantes" value={formatNumber(p.quantite_manquante)} numeric />
                      <DataCardRow label="Unités en trop" value={formatNumber(p.quantite_surplus)} numeric />
                      <DataCardRow label="Net" value={<Money value={p.net} tone="auto" />} numeric />
                    </DataCard>
                  ))}
                />
              </CardContent>
            </Card>

            <Card className="min-w-0">
              <CardHeader>
                <CardTitle>Derniers mouvements</CardTitle>
                <CardDescription>
                  {data.lignes.length > MOUVEMENTS_A_L_ECRAN
                    ? `Les ${MOUVEMENTS_A_L_ECRAN} plus récents sur ${formatNumber(data.lignes.length)} ; l’export donne tout`
                    : 'Chaque perte, correction et écart d’inventaire de la période'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ResponsiveTable
                  table={
                    <Table aria-label="Derniers mouvements de pertes et écarts">
                      <TableHeader>
                        <TableRow>
                          <TableHead>Date</TableHead>
                          <TableHead>Produit</TableHead>
                          <TableHead>Motif</TableHead>
                          <TableHead numeric>Qté</TableHead>
                          <TableHead numeric>Valeur</TableHead>
                          <TableHead>Qui</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.lignes.slice(0, MOUVEMENTS_A_L_ECRAN).map((l) => (
                          <TableRow key={l.id}>
                            <TableCell className="whitespace-nowrap">{formatDate(l.date)}</TableCell>
                            <TableCell className="max-w-[14rem]">
                              <span className="block truncate font-medium" title={l.produit}>
                                {l.produit}
                              </span>
                              {tousLesSites && l.emplacement && (
                                <span className="block truncate text-xs text-muted-foreground" title={l.emplacement}>
                                  {l.emplacement}
                                </span>
                              )}
                            </TableCell>
                            <TableCell>
                              {motifStockLabel(l.motif)}
                              {l.piece && <span className="block font-mono text-xs text-muted-foreground">{l.piece}</span>}
                            </TableCell>
                            <TableCell numeric>{formatNumber(l.quantite)}</TableCell>
                            <TableCell numeric>
                              <Money value={l.valeur} tone="auto" />
                            </TableCell>
                            <TableCell className="max-w-[12rem]">
                              <span className="block truncate" title={l.auteur ?? undefined}>
                                {l.auteur ?? '—'}
                              </span>
                              {l.compteurs && (
                                <span className="block truncate text-xs text-muted-foreground" title={l.compteurs}>
                                  Compté par {l.compteurs}
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  }
                  cards={data.lignes.slice(0, MOUVEMENTS_A_L_ECRAN).map((l) => (
                    <DataCard key={l.id} title={l.produit}>
                      <DataCardRow label="Date" value={formatDate(l.date)} />
                      <DataCardRow label="Motif" value={motifStockLabel(l.motif)} />
                      <DataCardRow label="Quantité" value={formatNumber(l.quantite)} numeric />
                      <DataCardRow label="Valeur" value={<Money value={l.valeur} tone="auto" />} numeric />
                      <DataCardRow label="Qui" value={l.compteurs ? `${l.auteur ?? '—'} · compté par ${l.compteurs}` : (l.auteur ?? '—')} />
                    </DataCard>
                  ))}
                />
              </CardContent>
            </Card>
          </div>
        )}
      </QueryState>
    </div>
  );
}
