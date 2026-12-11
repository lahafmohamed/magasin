import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Download, FileCheck, FilePlus, FileText, Printer, Truck } from 'lucide-react';
import { devisService, type PrixChangeDevis, type ResultatStatutDevis } from '@/services/api';
import { formatDate, formatNumber, formatPercent, toNumber } from '@/utils/format';
import { arrondiFranc, lineGross } from '@/utils/salesPrice';
import { getErrorCode, getErrorMessage, HORS_LIGNE_ECRITURE } from '@/utils/errors';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import { annoncerConfirmation, prixChangesDeLErreur, prixChangesDesLignes } from '@/utils/devisConfirmation';
import { ProlongerDevisDialog } from '@/components/ProlongerDevisDialog';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import StatusBadge from '@/components/StatusBadge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ResponsiveTable, DataCard, DataCardRow } from '@/components/ui/responsive-table';
import { PageShell } from '@/components/ui/page-shell';
import type { PageHeaderMenuAction } from '@/components/ui/page-header';
import { QueryErrorState } from '@/components/ui/query-state';
import { EmptyState } from '@/components/ui/empty-state';
import { DocumentTotals } from '@/components/ui/document-totals';
import { DocumentCode } from '@/components/ui/document-code';
import { Money } from '@/components/ui/money';
import { Tag } from '@/components/ui/tag';
import { DocumentPrint } from '@/components/ui/print-layout';
import { PrintPreview, usePrintFormat } from '@/components/ui/print-preview';
import { DocumentLifecycle } from '@/components/ui/document-lifecycle';
import { PageLoading } from '@/components/ui/loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/lib/AuthContext';
import { useRouteAccess } from '@/hooks/useRouteAccess';

interface DevisLigne {
  id?: number;
  produit_id?: number | null;
  produit_nom?: string | null;
  produit_reference?: string | null;
  description?: string | null;
  quantite: number | string;
  prix_unitaire: number | string;
  /** Lot 01-A : prix du catalogue aujourd'hui (le devis garde le sien). */
  prix_catalogue?: number | string | null;
  total_ligne?: number | string | null;
  remise_pct?: number | string | null;
  remise_montant?: number | string | null;
  is_depot_only_history?: boolean;
  /** Lot 02-A : sur des bons vivants (à livrer compris), sorti (bons livrés ou facturés), reste. */
  deja_livre?: number | string | null;
  livre?: number | string | null;
  reste?: number | string | null;
}

/** Lot 02-A : état de livraison dérivé des bons (`GET /devis/:id`). */
interface LivraisonDevis {
  etat: 'aucune' | 'a_livrer' | 'partielle' | 'complete';
  quantite: number;
  sur_bons: number;
  livre: number;
  reste: number;
}

interface DevisDetailData {
  id: number;
  numero_devis?: string | null;
  statut: string;
  /** Lot 01-A : validité dépassée d'un brouillon ou d'un envoyé (calculé par l'API). */
  expire?: boolean;
  tiers_id?: number | null;
  client_nom?: string | null;
  client_prenom?: string | null;
  date_devis?: string | null;
  date_validite?: string | null;
  location_nom?: string | null;
  notes?: string | null;
  sous_total?: number | string | null;
  remise_globale?: number | string | null;
  total?: number | string | null;
  cree_par_nom?: string | null;
  bl_id?: number | null;
  bl_numero?: string | null;
  facture_id?: number | null;
  facture_numero?: string | null;
  avoir_id?: number | null;
  numero_avoir?: string | null;
  lignes?: DevisLigne[];
  livraison?: LivraisonDevis | null;
}

/** Séparateur de la ligne d'en-tête : l'insécable garde « · » avec ce qui le précède, la ligne ne coupe qu'après. */
const SEP = '\u00A0· ';
/** Lien dans la ligne d'en-tête : souligné en permanence, le bleu seul se distingue mal du gris qui l'entoure (1,6:1). */
const HEADER_LINK_CLASS =
  'rounded-sm text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const isEditable = (statut: string) => statut === 'brouillon' || statut === 'envoye';
const isDeletable = (statut: string) => ['brouillon', 'envoye', 'refuse', 'annule'].includes(statut);

/** Statuts qu'un geste de la fiche peut demander (`TRANSITIONS_DEVIS` du serveur). */
type StatutDemande = 'brouillon' | 'envoye' | 'accepte' | 'refuse' | 'annule';

const quantiteOf = (l: DevisLigne) => toNumber(l.quantite) ?? 0;
const livreOf = (l: DevisLigne) => toNumber(l.livre) ?? 0;
/** Unités sur un bon pas encore livré. */
const prevuOf = (l: DevisLigne) => Math.max(0, (toNumber(l.deja_livre) ?? 0) - livreOf(l));
const resteOf = (l: DevisLigne) => toNumber(l.reste) ?? 0;
/** « 1 livré en trop », « 3 livrés en trop » (le pluriel français commence à 2). */
const livreEnTrop = (n: number) => `${formatNumber(n)} ${n >= 2 ? 'livrés' : 'livré'} en trop`;
/** Chemin de « Livrer » : le formulaire du bon, devis choisi. */
const LIVRER_PATH = '/bons-livraison/nouveau';
const totalLigne = (l: DevisLigne) => toNumber(l.total_ligne) ?? quantiteOf(l) * (toNumber(l.prix_unitaire) ?? 0);

/**
 * Lot 03-A (01-D, étape 1) : remise d'une ligne = quantité × prix (au franc)
 * − total de la ligne, quand une remise y est enregistrée.
 */
function remiseDeLigne(l: DevisLigne): number {
  const pct = toNumber(l.remise_pct) ?? 0;
  const montant = toNumber(l.remise_montant) ?? 0;
  if (pct <= 0 && montant <= 0) return 0;
  return Math.max(0, lineGross({ quantite: quantiteOf(l), prix_unitaire: toNumber(l.prix_unitaire) ?? 0 }) - totalLigne(l));
}

export default function DevisDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const { user } = useAuth();
  const canOpen = useRouteAccess();
  const isAdmin = user?.role === 'admin';
  const { online } = useNetworkStatus();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [devis, setDevis] = useState<DevisDetailData | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [showPrint, setShowPrint] = useState(false);
  const [printFormat, setPrintFormat] = usePrintFormat();
  // Lot 01-A : fenêtre « Prolonger » d'un devis expiré, avec les prix changés.
  const [prolongation, setProlongation] = useState<{ prixChanges: PrixChangeDevis[] } | null>(null);

  const fetchDevis = useCallback(async (): Promise<DevisDetailData | null> => {
    const data = (await devisService.getById(Number(id))) as DevisDetailData | { data?: DevisDetailData } | null;
    if (data && 'data' in data && data.data) return data.data;
    return (data as DevisDetailData | null) ?? null;
  }, [id]);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      setDevis(await fetchDevis());
    } catch (err) {
      setDevis(null);
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id, fetchDevis]);

  useEffect(() => {
    void load();
  }, [load]);

  const recharger = async () => {
    const refreshed = await fetchDevis().catch(() => null);
    if (refreshed) setDevis(refreshed);
    else await load();
  };

  const changeStatut = async (statut: StatutDemande, success: (resultat: ResultatStatutDevis) => void) => {
    if (!devis) return;
    // Lot 2 : hors ligne, rien ne part (les boutons sont déjà grisés).
    if (!online) {
      toast.error(HORS_LIGNE_ECRITURE);
      return;
    }
    setActionLoading(true);
    try {
      const resultat = await devisService.updateStatut(devis.id, statut);
      await recharger();
      success(resultat);
    } catch (err) {
      if (statut === 'accepte' && getErrorCode(err) === 'DEVIS_EXPIRE') {
        // Expiré depuis l'ouverture de la fiche (minuit passé) : on propose de le prolonger.
        setProlongation({ prixChanges: prixChangesDeLErreur(err) ?? prixChangesDesLignes(devis.lignes) });
        void recharger();
      } else {
        // Lot 2 : un refus du serveur (409 `DEVIS_BL_LIVRE`, `DEVIS_BL_FACTURE`,
        // `DEVIS_AVEC_BL`, `DEVIS_EXPIRE`…) dit pourquoi, tel quel ; la fiche
        // est relue, car le devis ou ses bons ont changé depuis son ouverture.
        toast.error(getErrorMessage(err, 'Impossible de mettre à jour le devis. Réessayez.'));
        if ((err as { response?: { status?: number } } | null)?.response?.status === 409) void recharger();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const numero = devis?.numero_devis || (devis ? `n° ${devis.id}` : '');
  const clientNom = devis ? `${devis.client_nom ?? ''} ${devis.client_prenom ?? ''}`.trim() || '—' : '—';

  /** « Livrer » dans le message de confirmation, quand le rôle peut ouvrir le bon. */
  const livrerVers = (devisId: number) =>
    canOpen(LIVRER_PATH) ? () => navigate(`${LIVRER_PATH}?devis=${devisId}`) : undefined;

  const handleConfirm = async () => {
    if (!devis) return;
    // Lot 01-A : un devis expiré se confirme en le prolongeant.
    if (devis.expire) {
      setProlongation({ prixChanges: prixChangesDesLignes(devis.lignes) });
      return;
    }
    const ok = await confirm({
      title: `Confirmer le devis ${numero} ?`,
      description: `Le devis ne pourra plus être modifié. Vous livrerez ${clientNom} ensuite par « Livrer », en une ou plusieurs fois.`,
      confirmLabel: 'Confirmer le devis',
    });
    if (!ok) return;
    const devisId = devis.id;
    // Lot 02-A : la confirmation ne crée plus de bon ; « Livrer » devient l'action de la fiche.
    // Lot 01-A : un avertissement de crédit remplace « Livrer » (le bon serait refusé).
    await changeStatut('accepte', (resultat) => annoncerConfirmation(numero, resultat, livrerVers(devisId)));
  };

  /**
   * Lot 2 : un devis confirmé peut avoir des bons à livrer (rien n'est sorti) ;
   * le refuser ou l'annuler les annule avec lui — la confirmation le dit.
   * Marchandise déjà sortie : la confirmation n'annonce rien sur le stock, le
   * serveur refuse (409) et dit quoi faire (annuler le bon, retour client).
   */
  const marchandiseSortie = (devis?.livraison?.livre ?? 0) > 0;
  const bonsALivrer = !marchandiseSortie && (devis?.livraison?.sur_bons ?? 0) > 0;
  const suiteBons = marchandiseSortie
    ? ''
    : bonsALivrer
      ? ' Ses bons de livraison à livrer seront annulés avec lui ; rien n’est sorti du stock.'
      : ' Aucun stock n’est concerné.';

  const handleRefuse = async () => {
    if (!devis) return;
    const ok = await confirm({
      title: `Le client a refusé le devis ${numero} ?`,
      description: `Le devis passera au statut Refusé et ne pourra plus être confirmé ni modifié.${bonsALivrer ? suiteBons : ''}`,
      confirmLabel: 'Marquer comme refusé',
    });
    if (!ok) return;
    await changeStatut('refuse', () => toast.success(`Devis ${numero} marqué comme refusé`));
  };

  const handleCancel = async () => {
    if (!devis) return;
    const ok = await confirm({
      title: `Annuler le devis ${numero} ?`,
      description: `Le devis passera au statut Annulé et ne pourra plus être confirmé ni modifié.${suiteBons}`,
      confirmLabel: 'Annuler le devis',
      cancelLabel: 'Garder le devis',
      destructive: true,
    });
    if (!ok) return;
    await changeStatut('annule', () => toast.success(`Devis ${numero} annulé`));
  };

  /** Lot 2 : brouillon → envoyé (réversible, sans confirmation). */
  const handleMarkSent = async () => {
    if (!devis) return;
    await changeStatut('envoye', () => toast.success(`Devis ${numero} marqué comme envoyé`));
  };

  /**
   * Lot 2 : remettre en brouillon. Depuis « Envoyé », sans conséquence ; depuis
   * « Confirmé » (sans bon), le devis redevient modifiable et devra être
   * confirmé de nouveau : on le demande d'abord.
   */
  const handleBackToDraft = async () => {
    if (!devis) return;
    if (devis.statut === 'accepte') {
      const ok = await confirm({
        title: `Remettre le devis ${numero} en brouillon ?`,
        description:
          'Le devis redevient modifiable. Il devra être confirmé de nouveau avant d’être livré.',
        confirmLabel: 'Remettre en brouillon',
        cancelLabel: 'Garder le devis confirmé',
      });
      if (!ok) return;
    }
    await changeStatut('brouillon', () => toast.success(`Devis ${numero} remis en brouillon`));
  };

  const handleDelete = async () => {
    if (!devis) return;
    if (!online) {
      toast.error(HORS_LIGNE_ECRITURE);
      return;
    }
    const ok = await confirm({
      title: `Supprimer le devis ${numero} ?`,
      description: 'Le devis sera supprimé définitivement. Aucun stock ni paiement n’est concerné.',
      confirmLabel: 'Supprimer le devis',
      destructive: true,
    });
    if (!ok) return;
    setActionLoading(true);
    try {
      await devisService.delete(devis.id);
      toast.success(`Devis ${numero} supprimé`);
      navigate('/devis');
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible de supprimer le devis. Réessayez.'));
    } finally {
      setActionLoading(false);
    }
  };

  if (loading && !devis) {
    return (
      <PageShell title="Devis" backTo="/devis" width="wide">
        <PageLoading message="Chargement du devis…" />
      </PageShell>
    );
  }

  if (error) {
    return (
      <PageShell title="Devis" backTo="/devis" width="wide">
        <Card>
          <QueryErrorState error={error} title="Impossible de charger le devis" onRetry={() => void load()} />
        </Card>
      </PageShell>
    );
  }

  if (!devis) {
    return (
      <PageShell title="Devis introuvable" backTo="/devis" width="wide">
        <Card>
          <EmptyState
            icon={FilePlus}
            title="Devis introuvable"
            description="Il a peut-être été supprimé"
            action={
              <Link to="/devis" className={buttonVariants({ variant: 'outline' })}>
                Retour aux devis
              </Link>
            }
          />
        </Card>
      </PageShell>
    );
  }

  const lignes = Array.isArray(devis.lignes) ? devis.lignes : [];
  // Lot 03-A (01-D, étape 1) : le total est celui du devis — remise sur le
  // total comprise —, celui que le bon de livraison et la facture reprennent.
  // Avant : la somme des lignes, sans la remise sur le total.
  const sousTotal = lignes.reduce((sum, l) => sum + totalLigne(l), 0);
  const total = toNumber(devis.total) ?? sousTotal;
  const remisesLignes = lignes.map(remiseDeLigne);
  const totalRemisesLignes = remisesLignes.reduce((sum, r) => sum + r, 0);
  const aDesRemises = totalRemisesLignes > 0;
  const remiseSurTotal = Math.max(0, arrondiFranc(sousTotal) - arrondiFranc(total));
  const totalRows = [
    ...(aDesRemises || remiseSurTotal > 0
      ? [{ label: 'Sous-total', value: arrondiFranc(sousTotal) + totalRemisesLignes }]
      : []),
    ...(aDesRemises ? [{ label: 'Remises', value: -totalRemisesLignes }] : []),
    ...(remiseSurTotal > 0 ? [{ label: 'Remise sur le total', value: -remiseSurTotal }] : []),
  ];
  const editable = isEditable(devis.statut);
  // Lot 02-A : livré et reste par ligne dès que le devis est confirmé.
  const livraison = devis.livraison ?? null;
  const suiviLivraison = ['accepte', 'converti'].includes(devis.statut) && lignes.some((l) => l.reste != null);
  const resteALivrer = devis.statut === 'accepte' && (livraison?.reste ?? 0) > 0;

  // Client, date, validité et emplacement tiennent sur la ligne d'en-tête :
  // plus de carte « Informations » qui la répétait.
  const headerLine = (
    <>
      {devis.tiers_id && canOpen(`/tiers/${devis.tiers_id}`) ? (
        <Link to={`/tiers/${devis.tiers_id}`} className={HEADER_LINK_CLASS}>
          {clientNom}
        </Link>
      ) : (
        clientNom
      )}
      {SEP}
      <span className="whitespace-nowrap">{formatDate(devis.date_devis)}</span>
      {devis.date_validite && (
        <>
          {SEP}
          <span className="whitespace-nowrap">valable jusqu’au {formatDate(devis.date_validite)}</span>
        </>
      )}
      {devis.location_nom && (
        <>
          {SEP}
          <span className="sr-only">Emplacement{'\u00A0'}: </span>
          {devis.location_nom}
        </>
      )}
    </>
  );

  // Une seule action principale : confirmer tant que c'est possible, livrer
  // tant qu'il reste à livrer (lot 02-A), puis ouvrir le document suivant de
  // la chaîne (U-25).
  let primaryAction: ReactNode = undefined;
  if (editable) {
    primaryAction = (
      <Button size="touch" onClick={() => void handleConfirm()} disabled={actionLoading || !online} className="gap-2">
        <FileCheck className="h-4 w-4" aria-hidden="true" />
        Confirmer le devis
      </Button>
    );
  } else if (resteALivrer && canOpen(LIVRER_PATH)) {
    primaryAction = (
      <Link to={`${LIVRER_PATH}?devis=${devis.id}`} className={buttonVariants({ size: 'touch', className: 'gap-2' })}>
        <Truck className="h-4 w-4" aria-hidden="true" />
        Livrer
      </Link>
    );
  } else if (devis.facture_id && canOpen(`/factures/${devis.facture_id}`)) {
    // Devis facturé : plus rien à faire ici, le lien vers la facture n'est pas
    // une action à mettre en avant (bouton encadré, comme sur le bon de livraison).
    primaryAction = (
      <Link
        to={`/factures/${devis.facture_id}`}
        className={buttonVariants({ variant: 'outline', size: 'touch', className: 'gap-2' })}
      >
        <FileText className="h-4 w-4" aria-hidden="true" />
        Ouvrir la facture
      </Link>
    );
  } else if (devis.bl_id && canOpen(`/bons-livraison/${devis.bl_id}`)) {
    primaryAction = (
      <Link to={`/bons-livraison/${devis.bl_id}`} className={buttonVariants({ size: 'touch', className: 'gap-2' })}>
        <Truck className="h-4 w-4" aria-hidden="true" />
        Ouvrir le bon de livraison
      </Link>
    );
  }

  const downloadPdf = async () => {
    try {
      await devisService.downloadPdf(devis.id, devis.numero_devis || undefined);
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible de télécharger le PDF du devis. Réessayez.'));
    }
  };

  // Lot 2 : les transitions de `TRANSITIONS_DEVIS` que la fiche n'offrait pas.
  // Un devis confirmé se refuse ou s'annule ; si de la marchandise est sortie,
  // le serveur refuse (409 `DEVIS_BL_LIVRE` / `DEVIS_BL_FACTURE`) en disant
  // quoi faire, et son message s'affiche tel quel. Il ne redevient brouillon
  // que sans aucun bon (sinon 409 `DEVIS_AVEC_BL`) : l'entrée n'est pas offerte.
  const confirme = devis.statut === 'accepte';
  const sansBon = (livraison?.sur_bons ?? 0) === 0;
  const peutEnvoyer = devis.statut === 'brouillon' && !devis.expire;
  const peutRemettreEnBrouillon = devis.statut === 'envoye' || (confirme && sansBon);
  const peutRefuserOuAnnuler = editable || confirme;
  const ecritureBloquee = actionLoading || !online;
  const aDesGestes = editable || peutRemettreEnBrouillon || peutRefuserOuAnnuler || (isAdmin && isDeletable(devis.statut));

  const moreActions: Array<PageHeaderMenuAction | false> = [
    editable && { label: 'Modifier le devis', to: `/devis/${devis.id}/edit` },
    { label: 'Télécharger le PDF', icon: Download, onSelect: () => void downloadPdf() },
    peutEnvoyer && { label: 'Marquer comme envoyé', onSelect: () => void handleMarkSent(), disabled: ecritureBloquee },
    peutRemettreEnBrouillon && {
      label: 'Remettre en brouillon',
      onSelect: () => void handleBackToDraft(),
      disabled: ecritureBloquee,
    },
    peutRefuserOuAnnuler && {
      label: 'Marquer comme refusé par le client',
      onSelect: () => void handleRefuse(),
      disabled: ecritureBloquee,
    },
    peutRefuserOuAnnuler && {
      label: 'Annuler le devis',
      destructive: true,
      onSelect: () => void handleCancel(),
      disabled: ecritureBloquee,
    },
    isAdmin &&
      isDeletable(devis.statut) && {
        label: 'Supprimer le devis',
        destructive: true,
        onSelect: () => void handleDelete(),
        disabled: ecritureBloquee,
      },
  ];

  const table = (
    <Table aria-label={`Produits du devis ${numero}`}>
      <TableHeader>
        <TableRow>
          <TableHead>Produit</TableHead>
          <TableHead numeric>Quantité</TableHead>
          {suiviLivraison && (
            <>
              <TableHead numeric>Livré</TableHead>
              <TableHead numeric>Reste</TableHead>
            </>
          )}
          <TableHead numeric>Prix unitaire</TableHead>
          {aDesRemises && <TableHead numeric>Remise</TableHead>}
          <TableHead numeric>{aDesRemises ? 'Net' : 'Total'}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {lignes.map((ligne, idx) => (
          <TableRow key={ligne.id ?? idx}>
            <TableCell className="font-medium">
              {ligne.produit_nom || ligne.description || `Produit n° ${ligne.produit_id ?? '—'}`}
              {ligne.produit_reference && (
                <DocumentCode className="block text-xs font-normal text-muted-foreground">
                  {ligne.produit_reference}
                </DocumentCode>
              )}
              {ligne.is_depot_only_history && (
                <Tag className="mt-1" title="Ce produit n’a plus de stock en magasin : il était disponible au dépôt lors du devis.">
                  Stock du dépôt
                </Tag>
              )}
            </TableCell>
            <TableCell numeric>{formatNumber(quantiteOf(ligne))}</TableCell>
            {suiviLivraison && (
              <>
                <TableCell numeric>
                  {formatNumber(livreOf(ligne))}
                  {prevuOf(ligne) > 0 && (
                    <span className="block text-xs text-muted-foreground">
                      + {formatNumber(prevuOf(ligne))} sur un bon à livrer
                    </span>
                  )}
                </TableCell>
                <TableCell numeric>
                  {resteOf(ligne) < 0 ? (
                    <span className="text-warning-700">{livreEnTrop(-resteOf(ligne))}</span>
                  ) : (
                    formatNumber(resteOf(ligne))
                  )}
                </TableCell>
              </>
            )}
            <TableCell numeric>
              <Money value={ligne.prix_unitaire} />
            </TableCell>
            {aDesRemises && (
              <TableCell numeric>
                {remisesLignes[idx] > 0 ? (
                  <>
                    <Money value={-remisesLignes[idx]} />
                    {(toNumber(ligne.remise_pct) ?? 0) > 0 && (
                      <span className="block text-xs text-muted-foreground">
                        {formatPercent(toNumber(ligne.remise_pct) ?? 0, 2)}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
            )}
            <TableCell numeric className="font-medium">
              <Money value={totalLigne(ligne)} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );

  const cards = lignes.map((ligne, idx) => (
    <DataCard
      key={ligne.id ?? idx}
      title={ligne.produit_nom || ligne.description || `Produit n° ${ligne.produit_id ?? '—'}`}
      wrapTitle
      titleAs="h3"
    >
      {ligne.produit_reference && (
        <DataCardRow label="Référence" value={<DocumentCode>{ligne.produit_reference}</DocumentCode>} />
      )}
      <DataCardRow label="Quantité" value={formatNumber(quantiteOf(ligne))} numeric />
      {suiviLivraison && (
        <>
          {/* Deux rangées plutôt qu'une valeur longue : une rangée de carte tronque au-delà de sa largeur. */}
          <DataCardRow label="Livré" value={formatNumber(livreOf(ligne))} numeric />
          {prevuOf(ligne) > 0 && (
            <DataCardRow label="Sur un bon à livrer" value={formatNumber(prevuOf(ligne))} numeric />
          )}
          <DataCardRow
            label="Reste"
            value={
              resteOf(ligne) < 0 ? (
                <span className="text-warning-700">{livreEnTrop(-resteOf(ligne))}</span>
              ) : (
                formatNumber(resteOf(ligne))
              )
            }
            numeric
          />
        </>
      )}
      <DataCardRow label="Prix unitaire" value={<Money value={ligne.prix_unitaire} />} numeric />
      {remisesLignes[idx] > 0 && (
        <DataCardRow
          label={
            (toNumber(ligne.remise_pct) ?? 0) > 0
              ? `Remise (${formatPercent(toNumber(ligne.remise_pct) ?? 0, 2)})`
              : 'Remise'
          }
          value={<Money value={-remisesLignes[idx]} />}
          numeric
        />
      )}
      <DataCardRow
        label={aDesRemises ? 'Net' : 'Total'}
        value={<Money value={totalLigne(ligne)} className="font-medium" />}
        numeric
      />
    </DataCard>
  ));

  return (
    <PageShell
      title={`Devis ${numero}`}
      backTo="/devis"
      width="wide"
      meta={
        <>
          <StatusBadge type="devis" statut={devis.expire ? 'expire' : devis.statut} size="md" />
          {livraison && livraison.etat !== 'aucune' && (
            <StatusBadge type="livraison_devis" statut={livraison.etat} size="md" />
          )}
        </>
      }
      description={headerLine}
      actions={
        <Button variant="outline" size="touch" onClick={() => setShowPrint(true)} className="gap-2">
          <Printer className="h-4 w-4" aria-hidden="true" />
          Imprimer
        </Button>
      }
      primaryAction={primaryAction}
      moreActions={moreActions}
    >
      {/* Lot 2 : pourquoi les gestes sont grisés, en texte visible. */}
      {!online && aDesGestes && <p className="text-sm text-warning-700">{HORS_LIGNE_ECRITURE}</p>}

      <DocumentLifecycle
        steps={[
          { label: 'Devis', numero, current: true },
          {
            label: 'Bon de livraison',
            numero: devis.bl_numero ?? null,
            to: devis.bl_id ? `/bons-livraison/${devis.bl_id}` : null,
          },
          {
            label: 'Facture',
            numero: devis.facture_numero ?? null,
            to: devis.facture_id ? `/factures/${devis.facture_id}` : null,
          },
          {
            label: 'Avoir',
            numero: devis.numero_avoir ?? null,
            to: devis.avoir_id ? `/avoirs/${devis.avoir_id}` : null,
          },
        ]}
      />

      <Card>
        <CardHeader>
          <CardTitle>Produits</CardTitle>
          <CardDescription>
            {lignes.length} {lignes.length > 1 ? 'produits' : 'produit'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {lignes.length === 0 ? (
            <EmptyState compact icon={FilePlus} title="Ce devis ne contient aucun produit" />
          ) : (
            <ResponsiveTable table={table} cards={cards} />
          )}
          <DocumentTotals aria-label="Total du devis" rows={totalRows} total={{ label: 'Total', value: total }} />
        </CardContent>
      </Card>

      {devis.notes && (
        <Card>
          <CardHeader>
            <CardTitle>Notes</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="whitespace-pre-wrap text-sm text-muted-foreground">{devis.notes}</p>
          </CardContent>
        </Card>
      )}

      {prolongation && (
        <ProlongerDevisDialog
          devis={{ id: devis.id, numero, date_validite: devis.date_validite }}
          prixChanges={prolongation.prixChanges}
          onClose={() => setProlongation(null)}
          onDone={(resultat) => {
            setProlongation(null);
            void recharger();
            annoncerConfirmation(numero, resultat, livrerVers(devis.id));
          }}
        />
      )}

      <PrintPreview open={showPrint} onOpenChange={setShowPrint} format={printFormat} onFormatChange={setPrintFormat}>
        <DocumentPrint
          format={printFormat}
          docType="devis"
          numero={devis.numero_devis || `S${String(devis.id).padStart(5, '0')}`}
          dateDoc={devis.date_devis}
          dateEcheance={devis.date_validite}
          vendeur={devis.cree_par_nom ?? undefined}
          clientNom={devis.client_nom ?? undefined}
          clientPrenom={devis.client_prenom ?? undefined}
          lignes={lignes.map((l) => ({
            produit_nom: l.produit_nom ?? undefined,
            produit_reference: l.produit_reference ?? undefined,
            description: l.description ?? undefined,
            quantite: l.quantite,
            prix_unitaire: l.prix_unitaire,
            total_ligne: l.total_ligne,
            remise_pct: l.remise_pct,
          }))}
          total={devis.total}
          remiseGlobale={devis.remise_globale}
          annule={devis.statut === 'annule'}
        />
      </PrintPreview>
    </PageShell>
  );
}
