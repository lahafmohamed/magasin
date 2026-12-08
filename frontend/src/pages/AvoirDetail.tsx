import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { AlertCircle, Banknote, Download, FileMinus, Link2, Lock, Printer } from 'lucide-react';
import { caisseService, creditNoteService, factureService } from '../services/api';
import {
  METHODES_PAIEMENT,
  type AvoirComplete,
  type AvoirImputation,
  type AvoirLigne,
  type AvoirRemboursement,
} from '../types';
import type { CashTillState } from '@/components/PaymentModal';
import type { PageHeaderMenuAction } from '@/components/ui/page-header';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ResponsiveTable, DataCard, DataCardRow } from '@/components/ui/responsive-table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/ui/money-input';
import { FieldError, fieldErrorProps } from '@/components/ui/field-error';
import { Textarea } from '@/components/ui/textarea';
import { ChoiceGroup } from '@/components/ui/choice-chips';
import { DocumentPicker, type DocumentOption } from '@/components/DocumentPicker';
import StatusBadge from '@/components/StatusBadge';
import { PageShell } from '@/components/ui/page-shell';
import { QueryErrorState } from '@/components/ui/query-state';
import { EmptyState } from '@/components/ui/empty-state';
import { DocumentTotals, type DocumentTotalsLine } from '@/components/ui/document-totals';
import { DocumentCode } from '@/components/ui/document-code';
import { KeyValue, KeyValueList } from '@/components/ui/key-value';
import { Money } from '@/components/ui/money';
import { DocumentPrint } from '@/components/ui/print-layout';
import { PrintPreview, usePrintFormat } from '@/components/ui/print-preview';
import { DocumentLifecycle } from '@/components/ui/document-lifecycle';
import { PageLoading, Spinner } from '@/components/ui/loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/lib/AuthContext';
import { useRouteAccess } from '@/hooks/useRouteAccess';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import { formatCurrency, formatDate, formatDateTime, formatNumber, toNumber } from '@/utils/format';
import { formatAvoirType } from '@/utils/avoirTypes';
import { getErrorCode, getErrorMessage, HORS_LIGNE_ECRITURE, issueIncertaine } from '@/utils/errors';
import { verifierApresCoupure } from '@/utils/apresCoupure';
import {
  PAYMENT_METHOD_OPTIONS,
  paymentMethodPhrase,
  type PaymentMethod,
} from '@/utils/paymentMethod';

type AvoirDetailData = AvoirComplete & {
  /** Colonne réelle (`factures_avoir.tiers_id`) ; `client_id` n'existe pas en base. */
  tiers_id?: number | null;
  location_id?: number | null;
  location_nom?: string | null;
  /** Avant le lot 05-B : la facture sur laquelle l'avoir a été imputé. */
  facture_appliquee_id?: number | null;
  /** Dernier remboursement (lu par les écrans d'avant le lot 05-B). */
  remboursement?: AvoirRemboursement | null;
};

interface MagasinCaisse {
  id: number;
  nom?: string | null;
  location_id?: number | null;
}

/** Rôles que l'API laisse déduire et rembourser un avoir (`/avoirs/:id/…`). */
const MANAGER_ROLES = ['admin', 'manager'];

const METHOD_OPTIONS = PAYMENT_METHOD_OPTIONS.map((o) => ({ ...o, icon: METHODES_PAIEMENT[o.value].Icon }));

const REFUND_ERROR = 'Le remboursement n’a pas pu être enregistré. Réessayez ; si le problème persiste, prévenez l’administrateur.';
const APPLY_ERROR = 'L’avoir n’a pas pu être déduit. Réessayez ; si le problème persiste, prévenez l’administrateur.';
const CANCEL_ERROR = 'Impossible d’annuler l’avoir. Réessayez.';

/**
 * Statuts qu'on annule (`TRANSITIONS_AVOIR` du serveur). Un avoir « utilisé »
 * par ses seules déductions s'annule aussi : ses déductions se défont.
 */
const STATUTS_ANNULABLES = ['brouillon', 'valide', 'utilise'];

/** « la facture FAC-1 (10 000 FCFA) » ou « les factures FAC-1 (…) et FAC-2 (…) ». */
function facturesDeduites(imputations: AvoirImputation[]): { texte: string; plusieurs: boolean } {
  const parFacture = new Map<string, number>();
  for (const i of imputations) {
    parFacture.set(i.numero_facture, (parFacture.get(i.numero_facture) ?? 0) + (toNumber(i.montant) ?? 0));
  }
  const morceaux = [...parFacture].map(([numero, montant]) => `${numero} (${formatCurrency(montant)})`);
  if (morceaux.length <= 1) return { texte: `la facture ${morceaux[0] ?? ''}`.trim(), plusieurs: false };
  const derniere = morceaux.pop();
  return { texte: `les factures ${morceaux.join(', ')} et ${derniere}`, plusieurs: true };
}

/** Séparateur de la ligne d'en-tête : l'insécable garde « · » avec ce qui le précède, la ligne ne coupe qu'après. */
const SEP = '\u00A0· ';
/** Lien dans la ligne d'en-tête : souligné en permanence, le bleu seul se distingue mal du gris qui l'entoure (1,6:1). */
const HEADER_LINK_CLASS =
  'rounded-sm text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const APPLY_MONTANT_ID = 'avoir-montant-deduit';
const REFUND_MONTANT_ID = 'refund-montant';

interface FactureCandidate {
  id: number;
  numero_facture: string;
  tiers_id?: number | null;
  client_id?: number | null;
  client_nom?: string | null;
  client_prenom?: string | null;
  remaining_due?: number | string | null;
  total?: number | string | null;
  date_facture?: string | null;
  statut?: string | null;
}

const quantiteOf = (l: AvoirLigne) => toNumber(l.quantite) ?? 0;

/** Montant saisi en francs entiers (`MoneyInput` ne garde que les chiffres). */
const francsSaisis = (raw: string): number => (raw ? Number.parseInt(raw, 10) : Number.NaN);

/**
 * Lot 05-B : ce que l'avoir vaut, ce qui en a servi, ce qui reste et ce qui se
 * rembourse — lus du serveur (`reste`, `remboursable`), recalculés seulement
 * si une ancienne réponse ne les porte pas.
 */
function montantsDe(avoir: AvoirDetailData) {
  const total = toNumber(avoir.total) ?? 0;
  const impute = toNumber(avoir.montant_impute) ?? 0;
  const rembourse = toNumber(avoir.montant_rembourse) ?? 0;
  const reste = toNumber(avoir.reste) ?? Math.max(0, total - impute - rembourse);
  const remboursable = toNumber(avoir.remboursable) ?? 0;
  const argentRecu = toNumber(avoir.argent_recu_vente) ?? 0;
  const dejaRendu = toNumber(avoir.deja_rembourse_vente) ?? 0;
  return { total, impute, rembourse, reste, remboursable, argentRecu, dejaRendu };
}

const dateValue = (d?: string | null) => {
  const t = d ? new Date(d).getTime() : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
};

type Evenement =
  | { kind: 'deduction'; key: string; date: string | null; imputation: AvoirImputation }
  | { kind: 'remboursement'; key: string; date: string | null; remboursement: AvoirRemboursement };

export default function AvoirDetail() {
  const { id } = useParams<{ id: string }>();
  const canOpen = useRouteAccess();
  const confirm = useConfirm();
  const { online } = useNetworkStatus();
  const { user } = useAuth();
  const canManage = MANAGER_ROLES.includes(user?.role ?? '');
  const [avoir, setAvoir] = useState<AvoirDetailData | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [showPrintLayout, setShowPrintLayout] = useState(false);
  const [printFormat, setPrintFormat] = usePrintFormat();

  // « Déduire d’une facture » (lot 05-B : au montant choisi)
  const [applyOpen, setApplyOpen] = useState(false);
  const [targetFacture, setTargetFacture] = useState<DocumentOption | null>(null);
  const [applyMontant, setApplyMontant] = useState('');
  const [applyMontantError, setApplyMontantError] = useState<string | undefined>();
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  // « Rembourser l’avoir » (E3, partiel depuis le lot 05-B)
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundMethode, setRefundMethode] = useState<PaymentMethod>('espece');
  const [refundMontant, setRefundMontant] = useState('');
  const [refundMontantError, setRefundMontantError] = useState<string | undefined>();
  const [refundReference, setRefundReference] = useState('');
  const [refundNotes, setRefundNotes] = useState('');
  const [refunding, setRefunding] = useState(false);
  const [refundError, setRefundError] = useState<string | null>(null);
  const [refundTill, setRefundTill] = useState<CashTillState>('unknown');
  const [refundTillName, setRefundTillName] = useState<string | null>(null);
  const [refundClosedByServer, setRefundClosedByServer] = useState(false);
  const refundTillNoteRef = useRef<HTMLDivElement>(null);

  const loadAvoir = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      setAvoir(((await creditNoteService.getById(Number(id))) as AvoirDetailData | null) ?? null);
    } catch (err) {
      setAvoir(null);
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadAvoir();
  }, [loadAvoir]);

  const clientId = avoir?.tiers_id ?? avoir?.client_id ?? null;

  /**
   * Factures proposées : celles du client de l'avoir qui doivent encore
   * quelque chose (en attente ou payées en partie). Une facture soldée ne
   * reçoit plus rien (409 `FACTURE_SOLDEE`) : l'avoir garde son reste.
   */
  const searchFacturesClient = useCallback(
    async (query: string): Promise<DocumentOption[]> => {
      const nomClient = `${avoir?.client_nom ?? ''} ${avoir?.client_prenom ?? ''}`.trim();
      const res = (await factureService.getAll(query || nomClient, 'en_attente,partielle', 1, 20)) as
        | { data?: FactureCandidate[] }
        | FactureCandidate[]
        | null;
      const rows: FactureCandidate[] = Array.isArray(res) ? res : res?.data ?? [];
      return rows
        .filter((f) => clientId !== null && Number(f.tiers_id ?? f.client_id) === Number(clientId))
        .filter((f) => f.statut !== 'annulee' && (toNumber(f.remaining_due) ?? 0) > 0)
        .map((f) => ({
          id: f.id,
          numero: f.numero_facture,
          tiers_nom: `${f.client_nom ?? ''} ${f.client_prenom ?? ''}`.trim() || null,
          montant: toNumber(f.remaining_due),
          date: f.date_facture ?? null,
          statut: f.statut ?? null,
        }));
    },
    [avoir?.client_nom, avoir?.client_prenom, clientId]
  );

  // ===== Déduction sur une facture (lot 05-B) =====
  const openApply = () => {
    setTargetFacture(null);
    setApplyMontant('');
    setApplyMontantError(undefined);
    setApplyError(null);
    setApplyOpen(true);
  };

  /** Au choix d'une facture, le montant proposé est tout ce qui peut s'en déduire. */
  const chooseFacture = (facture: DocumentOption | null) => {
    setTargetFacture(facture);
    setApplyError(null);
    setApplyMontantError(undefined);
    if (!facture || !avoir) {
      setApplyMontant('');
      return;
    }
    const { reste } = montantsDe(avoir);
    const resteDu = toNumber(facture.montant) ?? reste;
    setApplyMontant(String(Math.max(0, Math.floor(Math.min(reste, resteDu)))));
  };

  const submitApply = async (e: FormEvent) => {
    e.preventDefault();
    if (!avoir || !targetFacture || applying) return;
    const { reste } = montantsDe(avoir);
    const resteDu = toNumber(targetFacture.montant) ?? reste;
    const maximum = Math.floor(Math.min(reste, resteDu));
    const montant = francsSaisis(applyMontant);
    if (!(montant > 0) || montant > maximum) {
      setApplyMontantError(
        maximum > 0 ? `Saisissez un montant entre 1 et ${formatCurrency(maximum)}.` : 'Rien ne se déduit de cette facture.'
      );
      requestAnimationFrame(() => document.getElementById(APPLY_MONTANT_ID)?.focus());
      return;
    }
    setApplyMontantError(undefined);
    setApplyError(null);
    setApplying(true);
    try {
      const result = await creditNoteService.applyToFacture(avoir.id, targetFacture.id, {
        montant,
        reste_lu: reste,
      });
      // La phrase du serveur nomme la facture, dit ce qui reste dû et ce que
      // l'avoir garde.
      toast.success(
        result?.message ||
          `Avoir ${avoir.numero_avoir} déduit de la facture ${targetFacture.numero} : ${formatCurrency(montant)}.`
      );
      setApplyOpen(false);
      setTargetFacture(null);
      void loadAvoir();
    } catch (err) {
      setApplyError(getErrorMessage(err, APPLY_ERROR));
      // Une autre déduction ou un remboursement est passé entre-temps : le
      // reste affiché se relit.
      if (getErrorCode(err) === 'AVOIR_MODIFIE') void loadAvoir();
    } finally {
      setApplying(false);
    }
  };

  // ===== Remboursement (E3, partiel depuis le lot 05-B) =====
  const openRefund = () => {
    setRefundMethode('espece');
    setRefundMontant(avoir ? String(Math.max(0, Math.floor(montantsDe(avoir).remboursable))) : '');
    setRefundMontantError(undefined);
    setRefundReference('');
    setRefundNotes('');
    setRefundError(null);
    setRefundClosedByServer(false);
    setRefundOpen(true);
  };

  // Caisse du magasin de l'avoir : vérifiée à l'ouverture, pour prévenir avant
  // l'envoi qu'un remboursement en espèces est impossible caisse fermée.
  const avoirLocationId = avoir?.location_id ?? null;
  useEffect(() => {
    if (!refundOpen) return;
    setRefundTill('unknown');
    setRefundTillName(null);
    if (!avoirLocationId) return;
    let cancelled = false;
    (async () => {
      try {
        const magasins = (await caisseService.getMagasins()) as MagasinCaisse[];
        const magasin = magasins.find((m) => Number(m.location_id) === Number(avoirLocationId));
        if (!magasin) return; // magasin non affecté : le serveur tranchera
        if (!cancelled) setRefundTillName(magasin.nom ?? null);
        const session = await caisseService.getSessionActive(magasin.id);
        if (!cancelled) setRefundTill(session ? 'open' : 'closed');
      } catch {
        if (!cancelled) setRefundTill('unknown');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refundOpen, avoirLocationId]);

  const submitRefund = async (e: FormEvent) => {
    e.preventDefault();
    if (!avoir || refunding) return;
    const { reste, remboursable } = montantsDe(avoir);
    const maximum = Math.floor(remboursable);
    const montant = francsSaisis(refundMontant);
    if (!(montant > 0) || montant > maximum) {
      setRefundMontantError(
        maximum > 0 ? `Saisissez un montant entre 1 et ${formatCurrency(maximum)}.` : 'Cet avoir ne se rembourse pas.'
      );
      requestAnimationFrame(() => document.getElementById(REFUND_MONTANT_ID)?.focus());
      return;
    }
    setRefundMontantError(undefined);
    setRefundError(null);
    setRefunding(true);
    try {
      const result = await creditNoteService.refund(avoir.id, {
        methode_paiement: refundMethode,
        montant,
        reste_lu: reste,
        reference: refundReference.trim() || undefined,
        notes: refundNotes.trim() || undefined,
      });
      toast.success(
        result?.message ||
          `Avoir ${avoir.numero_avoir} remboursé : ${formatCurrency(montant)} ${paymentMethodPhrase(refundMethode)}.`
      );
      setRefundOpen(false);
      void loadAvoir();
    } catch (err) {
      if (getErrorCode(err) === 'CAISSE_FERMEE') {
        // Le refus nomme le magasin dont la caisse est fermée (`magasin_nom`).
        const magasinNom = (err as { response?: { data?: { magasin_nom?: unknown } } } | null)?.response?.data
          ?.magasin_nom;
        if (typeof magasinNom === 'string' && magasinNom.trim()) setRefundTillName(magasinNom.trim());
        setRefundClosedByServer(true);
        requestAnimationFrame(() => refundTillNoteRef.current?.focus());
      } else {
        setRefundError(getErrorMessage(err, REFUND_ERROR));
        if (getErrorCode(err) === 'AVOIR_MODIFIE') void loadAvoir();
      }
    } finally {
      setRefunding(false);
    }
  };

  // ===== Annulation (gérant, administrateur) =====
  /**
   * Annule l'avoir : définitif. Ses déductions se défont dans la même
   * transaction (les factures redeviennent dues). Le serveur refuse un avoir
   * remboursé, même en partie (l'action n'est alors pas proposée), ou imputé
   * avant le lot 05-B : son message s'affiche tel quel.
   */
  const handleCancel = async () => {
    if (!avoir || cancelling) return;
    if (!online) {
      toast.error(HORS_LIGNE_ECRITURE);
      return;
    }
    const numeroAvoir = avoir.numero_avoir || `n° ${avoir.id}`;
    const nomClient = `${avoir.client_nom ?? ''} ${avoir.client_prenom ?? ''}`.trim() || 'Le client';
    const { total: montant, reste: restant } = montantsDe(avoir);
    const deductions = (avoir.imputations ?? []).filter((i) => !i.ancienne);
    const deduites = deductions.length > 0 ? facturesDeduites(deductions) : null;
    let consequence: string;
    if (avoir.statut === 'brouillon') {
      consequence = `L’avoir de ${formatCurrency(montant)} ne sera jamais validé : ${nomClient} ne pourra pas s’en servir.`;
    } else if (deduites) {
      consequence = `Ses déductions sont défaites : ${deduites.texte} ${deduites.plusieurs ? 'redeviennent dues' : 'redevient due'}. ${nomClient} ne pourra plus utiliser cet avoir.`;
    } else {
      consequence = `${nomClient} ne pourra plus utiliser les ${formatCurrency(restant)} de cet avoir.`;
    }
    const ok = await confirm({
      title: `Annuler l’avoir ${numeroAvoir} ?`,
      description: `${consequence} L’annulation est définitive.`,
      confirmLabel: 'Annuler l’avoir',
      cancelLabel: 'Garder l’avoir',
      destructive: true,
    });
    if (!ok) return;
    const succes = deduites
      ? `Avoir ${numeroAvoir} annulé : ${deduites.texte} ${deduites.plusieurs ? 'redeviennent dues' : 'redevient due'}`
      : `Avoir ${numeroAvoir} annulé`;
    setCancelling(true);
    try {
      await creditNoteService.updateStatut(avoir.id, 'annule');
      toast.success(succes);
      void loadAvoir();
    } catch (err) {
      if (!issueIncertaine(err)) {
        // Refus du serveur (remboursé, ancienne imputation, période close…) : sa phrase.
        toast.error(getErrorMessage(err, CANCEL_ERROR));
        if (getErrorCode(err) === 'AVOIR_REMBOURSE') void loadAvoir();
        return;
      }
      // Pas de réponse : l'avoir est relu avant de conclure.
      try {
        const verdict = await verifierApresCoupure(async () => {
          const relu = (await creditNoteService.getById(avoir.id)) as AvoirDetailData | null;
          return relu?.statut === 'annule' ? relu : null;
        });
        if (verdict.etat === 'fait') {
          setAvoir(verdict.valeur);
          toast.success(`Avoir ${numeroAvoir} bien annulé malgré la coupure`);
        } else if (verdict.etat === 'pas_fait') {
          toast.error('L’avoir n’a pas été annulé : la connexion a coupé avant. Réessayez.');
        } else {
          toast.error(
            'La connexion est toujours coupée : impossible de savoir si l’avoir est annulé. Rechargez la page au retour du réseau avant de réessayer.'
          );
        }
      } catch (e) {
        toast.error(getErrorMessage(e, 'Impossible de vérifier l’avoir. Rechargez la page avant de réessayer.'));
      }
    } finally {
      setCancelling(false);
    }
  };

  if (loading && !avoir) {
    return (
      <PageShell title="Avoir" backTo="/avoirs" width="wide">
        <PageLoading message="Chargement de l’avoir…" />
      </PageShell>
    );
  }

  if (error) {
    return (
      <PageShell title="Avoir" backTo="/avoirs" width="wide">
        <Card>
          <QueryErrorState error={error} title="Impossible de charger l’avoir" onRetry={() => void loadAvoir()} />
        </Card>
      </PageShell>
    );
  }

  if (!avoir) {
    return (
      <PageShell title="Avoir introuvable" backTo="/avoirs" width="wide">
        <Card>
          <EmptyState
            icon={FileMinus}
            title="Avoir introuvable"
            description="Il a peut-être été supprimé"
            action={
              <Link to="/avoirs" className={buttonVariants({ variant: 'outline' })}>
                Retour aux avoirs
              </Link>
            }
          />
        </Card>
      </PageShell>
    );
  }

  const { total, impute, rembourse, reste, remboursable, argentRecu, dejaRendu } = montantsDe(avoir);
  const lignes = avoir.lignes || [];
  const numero = avoir.numero_avoir || `n° ${avoir.id}`;
  const clientNom = `${avoir.client_nom ?? ''} ${avoir.client_prenom ?? ''}`.trim() || '—';
  const libelle = (l: AvoirLigne) => l.produit_nom || l.description || 'Produit';
  const factureOrigine = avoir.facture_origine_numero ?? null;

  const imputations = avoir.imputations ?? [];
  const remboursements = avoir.remboursements ?? (avoir.remboursement ? [avoir.remboursement] : []);
  const evenements: Evenement[] = [
    ...imputations.map(
      (imputation, i): Evenement => ({
        kind: 'deduction',
        key: `deduction-${imputation.paiement_id ?? i}-${imputation.facture_id}`,
        date: imputation.date ?? null,
        imputation,
      })
    ),
    ...remboursements.map(
      (remboursement, i): Evenement => ({
        kind: 'remboursement',
        key: `remboursement-${i}`,
        date: remboursement.date ?? null,
        remboursement,
      })
    ),
  ].sort((a, b) => dateValue(a.date) - dateValue(b.date));

  // Référence sous le nom du produit, comme sur le devis et le bon de livraison.
  const table = (
    <Table aria-label={`Produits de l’avoir ${numero}`}>
      <TableHeader>
        <TableRow>
          <TableHead>Produit</TableHead>
          <TableHead numeric>Quantité</TableHead>
          <TableHead numeric>Prix unitaire</TableHead>
          <TableHead numeric>Total</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {lignes.map((ligne) => (
          <TableRow key={ligne.id}>
            <TableCell className="font-medium">
              {libelle(ligne)}
              {ligne.produit_reference && (
                <DocumentCode className="block text-xs font-normal text-muted-foreground">
                  {ligne.produit_reference}
                </DocumentCode>
              )}
            </TableCell>
            <TableCell numeric>{formatNumber(quantiteOf(ligne))}</TableCell>
            <TableCell numeric>
              <Money value={ligne.prix_unitaire} />
            </TableCell>
            <TableCell numeric className="font-medium">
              <Money value={ligne.total_ligne} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );

  const cards = lignes.map((ligne) => (
    <DataCard key={ligne.id} title={libelle(ligne)} wrapTitle titleAs="h3">
      {ligne.produit_reference && (
        <DataCardRow label="Référence" value={<DocumentCode>{ligne.produit_reference}</DocumentCode>} />
      )}
      <DataCardRow label="Quantité" value={formatNumber(quantiteOf(ligne))} numeric />
      <DataCardRow label="Prix unitaire" value={<Money value={ligne.prix_unitaire} />} numeric />
      <DataCardRow label="Total" value={<Money value={ligne.total_ligne} className="font-medium" />} numeric />
    </DataCard>
  ));

  const downloadPdf = async () => {
    try {
      await creditNoteService.downloadPdf(avoir.id, avoir.numero_avoir || undefined);
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible de télécharger le PDF de l’avoir. Réessayez.'));
    }
  };

  // Lot 05-B : un avoir validé sert tant qu'il lui reste quelque chose ; il ne
  // se rembourse que dans la limite de l'argent reçu pour sa vente.
  const usable = canManage && avoir.statut === 'valide' && reste > 0;
  const canRefund = usable && remboursable > 0;
  const utilise = impute > 0 || rembourse > 0;
  // Avant le lot 05-B, l'imputation passait par un acompte : sans déduction
  // listée, l'ancienne facture d'imputation reste citée.
  const ancienneImputation = imputations.length === 0 ? avoir.facture_appliquee_id ?? null : null;
  // Ce que ni l'en-tête (client, date) ni le cycle du document (facture
  // d'origine) ne disent déjà.
  const hasDetails = !!(avoir.avoir_type || avoir.numero_retour || ancienneImputation);
  const refundTillClosed = refundTill === 'closed' || refundClosedByServer;
  const showRefundTillWarning = refundMethode === 'espece' && refundTillClosed;
  const caisseHref = canOpen('/caisse') ? '/caisse' : null;

  const factureLink = (factureId: number, numeroFacture: string) =>
    canOpen(`/factures/${factureId}`) ? (
      <Link to={`/factures/${factureId}`} className="text-primary underline-offset-4 hover:underline">
        <DocumentCode>{numeroFacture}</DocumentCode>
      </Link>
    ) : (
      <DocumentCode>{numeroFacture}</DocumentCode>
    );

  /** Ce qu'on peut encore faire du reste, et pourquoi il ne se rembourse pas (tout ou partie). */
  const noteUtilisation = (() => {
    if (!usable) return null;
    const restants = `Les ${formatCurrency(reste)} restants`;
    if (remboursable >= reste) return `${restants} se déduisent d’une facture du client ou se remboursent.`;
    const recu = `la facture ${factureOrigine ?? ''} a reçu ${formatCurrency(argentRecu)}${
      dejaRendu > 0 ? `, dont ${formatCurrency(dejaRendu)} déjà rendus` : ''
    }`;
    if (remboursable > 0) {
      return `${restants} se déduisent d’une facture du client ; ${formatCurrency(remboursable)} au plus se remboursent : ${recu}.`;
    }
    if (!avoir.facture_origine_id) {
      return `${restants} se déduisent d’une facture du client : sans facture d’origine, l’avoir ne se rembourse pas.`;
    }
    if (argentRecu <= 0) {
      return `${restants} se déduisent d’une facture du client : la facture ${factureOrigine ?? ''} n’a reçu aucun paiement, l’avoir ne se rembourse pas.`;
    }
    return `${restants} se déduisent d’une facture du client : l’argent reçu pour la facture ${factureOrigine ?? ''} (${formatCurrency(argentRecu)}) a déjà été rendu.`;
  })();

  const totalsAfter: DocumentTotalsLine[] = [];
  if (impute > 0) totalsAfter.push({ label: 'Déduit des factures', value: impute });
  if (rembourse > 0) totalsAfter.push({ label: 'Remboursé au client', value: rembourse });
  if (utilise && avoir.statut !== 'annule') totalsAfter.push({ label: 'Reste sur l’avoir', value: reste, emphasis: true });

  // Fenêtre « Déduire » : ce que la facture choisie doit encore.
  const resteDuCible = targetFacture ? toNumber(targetFacture.montant) : null;
  const applyMontantSaisi = francsSaisis(applyMontant);
  const applySubmitLabel =
    applyMontantSaisi > 0 ? `Déduire ${formatCurrency(applyMontantSaisi)}` : 'Déduire de la facture';

  // Fenêtre « Rembourser » : le libellé nomme le montant et le mode.
  const refundMontantSaisi = francsSaisis(refundMontant);
  const refundSubmitLabel = `Rembourser ${refundMontantSaisi > 0 ? `${formatCurrency(refundMontantSaisi)} ` : ''}${paymentMethodPhrase(refundMethode)}`;
  const refundDescription =
    remboursable < reste
      ? `Au plus ${formatCurrency(remboursable)} : la facture ${factureOrigine ?? ''} a reçu ${formatCurrency(argentRecu)}${
          dejaRendu > 0 ? `, dont ${formatCurrency(dejaRendu)} déjà rendus` : ''
        }. Ce qui n’est pas remboursé reste sur l’avoir, à déduire d’une facture.`
      : `${clientNom} peut récupérer jusqu’à ${formatCurrency(reste)}, en une ou plusieurs fois. Ce qui n’est pas remboursé reste sur l’avoir.`;

  // Une action principale (déduire), « Imprimer » à côté ; le remboursement,
  // plus rare, rejoint le PDF dans « Plus d’actions ». Il n'est proposé que
  // si l'avoir se rembourse (l'API refuse sinon).
  // Lot 05-B : un avoir remboursé, même en partie, ne s'annule plus (409
  // AVOIR_REMBOURSE), ni un avoir imputé avant le lot — ses déductions ne sont
  // pas toutes des paiements « avoir », le serveur compare leur somme au
  // montant imputé (409 AVOIR_DEJA_UTILISE). L'action n'est alors pas
  // proposée. Hors ligne, grisée : le bandeau « Hors ligne » dit pourquoi.
  const sommeDeductions = imputations
    .filter((i) => !i.ancienne)
    .reduce((somme, i) => somme + (toNumber(i.montant) ?? 0), 0);
  const imputeAvantLot = Math.abs(sommeDeductions - impute) >= 0.01;
  const canCancel =
    canManage && STATUTS_ANNULABLES.includes(avoir.statut) && rembourse <= 0 && !imputeAvantLot;
  const moreActions: Array<PageHeaderMenuAction | false> = [
    { label: 'Télécharger le PDF', icon: Download, onSelect: () => void downloadPdf() },
    canRefund && { label: 'Rembourser l’avoir', icon: Banknote, onSelect: openRefund },
    canCancel && {
      label: 'Annuler l’avoir',
      destructive: true,
      disabled: cancelling || !online,
      onSelect: () => void handleCancel(),
    },
  ];

  return (
    <PageShell
      title={`Avoir ${numero}`}
      backTo="/avoirs"
      width="wide"
      meta={<StatusBadge type="avoir" statut={avoir.statut} size="md" />}
      description={
        <>
          {clientId && canOpen(`/tiers/${clientId}`) ? (
            <Link to={`/tiers/${clientId}`} className={HEADER_LINK_CLASS}>
              {clientNom}
            </Link>
          ) : (
            clientNom
          )}
          {SEP}
          <span className="whitespace-nowrap">{formatDate(avoir.date_avoir)}</span>
        </>
      }
      actions={
        <Button variant="outline" size="touch" onClick={() => setShowPrintLayout(true)} className="gap-2">
          <Printer className="h-4 w-4" aria-hidden="true" />
          Imprimer
        </Button>
      }
      primaryAction={
        usable ? (
          <Button size="touch" onClick={openApply} className="gap-2">
            <Link2 className="h-4 w-4" aria-hidden="true" />
            Déduire d’une facture
          </Button>
        ) : undefined
      }
      moreActions={moreActions}
    >
      <DocumentLifecycle
        steps={[
          { label: 'Devis', numero: null },
          { label: 'Bon de livraison', numero: null },
          {
            label: 'Facture',
            numero: factureOrigine,
            to: avoir.facture_origine_id ? `/factures/${avoir.facture_origine_id}` : null,
          },
          { label: 'Avoir', numero, current: true },
        ]}
      />

      {/* Client et date sont dans l'en-tête, la facture d'origine dans le cycle
          ci-dessus : la carte ne garde que le reste, sans titre. */}
      {hasDetails && (
        <Card>
          <CardContent inset="standalone">
            <KeyValueList columns={3}>
              {avoir.avoir_type && <KeyValue label="Type">{formatAvoirType(avoir.avoir_type)}</KeyValue>}
              {avoir.numero_retour && (
                <KeyValue label="Retour client">
                  <DocumentCode>{avoir.numero_retour}</DocumentCode>
                </KeyValue>
              )}
              {ancienneImputation && (
                <KeyValue label="Imputé sur">
                  <Link to={`/factures/${ancienneImputation}`} className="text-primary underline-offset-4 hover:underline">
                    Voir la facture
                  </Link>
                </KeyValue>
              )}
            </KeyValueList>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Produits</CardTitle>
          <CardDescription>
            {lignes.length} {lignes.length > 1 ? 'lignes' : 'ligne'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {lignes.length === 0 ? (
            <EmptyState compact icon={FileMinus} title="Cet avoir ne contient aucune ligne" />
          ) : (
            <ResponsiveTable table={table} cards={cards} />
          )}
          <DocumentTotals
            aria-label="Montant de l’avoir"
            total={{ label: 'Montant de l’avoir', value: total }}
            after={totalsAfter}
          />
        </CardContent>
      </Card>

      {/* Lot 05-B : chaque déduction et chaque remboursement, dans l'ordre. */}
      {(evenements.length > 0 || noteUtilisation) && (
        <Card>
          <CardHeader>
            <CardTitle>Utilisation de l’avoir</CardTitle>
          </CardHeader>
          <CardContent>
            {evenements.length > 0 && (
              <ul aria-label={`Utilisation de l’avoir ${numero}`} className="divide-y">
                {evenements.map((ev) => (
                  <li
                    key={ev.key}
                    className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="min-w-0">
                      {ev.kind === 'deduction' ? (
                        <span className="block">
                          Déduit de la facture {factureLink(ev.imputation.facture_id, ev.imputation.numero_facture)}
                        </span>
                      ) : (
                        <span className="block">Remboursé {paymentMethodPhrase(ev.remboursement.methode_paiement)}</span>
                      )}
                      <span className="block text-xs text-muted-foreground">
                        {[
                          ev.date ? formatDateTime(ev.date) : null,
                          ev.kind === 'remboursement' && ev.remboursement.rembourse_par_nom
                            ? `par ${ev.remboursement.rembourse_par_nom}`
                            : null,
                          ev.kind === 'remboursement' && ev.remboursement.reference
                            ? `réf. ${ev.remboursement.reference}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    <Money
                      value={ev.kind === 'deduction' ? ev.imputation.montant : ev.remboursement.montant}
                      className="font-medium"
                    />
                  </li>
                ))}
              </ul>
            )}
            {noteUtilisation && (
              <p className={evenements.length > 0 ? 'mt-3 border-t pt-3 text-sm text-muted-foreground' : 'text-sm text-muted-foreground'}>
                {noteUtilisation}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {avoir.notes && (
        <Card>
          <CardHeader>
            <CardTitle>Notes</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="whitespace-pre-wrap text-sm text-muted-foreground">{avoir.notes}</p>
          </CardContent>
        </Card>
      )}

      {/* Déduction de l'avoir sur une facture du même client (lot 05-B) : le
          formulaire et son bouton, qui nomme le montant, valent confirmation. */}
      <Dialog
        open={applyOpen}
        onOpenChange={(open) => {
          if (!applying) setApplyOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <form onSubmit={submitApply} noValidate className="grid grid-cols-[minmax(0,1fr)] gap-4">
            <DialogHeader>
              <DialogTitle>
                Déduire l’avoir <span className="whitespace-nowrap">{numero}</span>
              </DialogTitle>
              <DialogDescription>
                Le montant choisi baisse ce que doit la facture. Ce qui n’est pas déduit reste sur l’avoir. Seules les
                factures encore dues de {clientNom} sont proposées.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-1.5">
              <Label htmlFor="avoir-facture-cible">Facture</Label>
              <DocumentPicker
                inputId="avoir-facture-cible"
                value={targetFacture}
                onChange={chooseFacture}
                search={searchFacturesClient}
                placeholder="Rechercher une facture (numéro ou client)…"
                disabled={applying}
              />
            </div>

            <KeyValueList columns={2} className="rounded-md border bg-muted/40 p-3">
              <KeyValue label="Reste sur l’avoir" numeric>
                <Money value={reste} />
              </KeyValue>
              {targetFacture && (
                <KeyValue label="Reste dû de la facture" numeric>
                  <Money value={resteDuCible} />
                </KeyValue>
              )}
            </KeyValueList>

            {targetFacture && (
              <div className="space-y-1.5">
                <Label htmlFor={APPLY_MONTANT_ID}>Montant à déduire</Label>
                <MoneyInput
                  id={APPLY_MONTANT_ID}
                  value={applyMontant}
                  onChange={(v) => {
                    setApplyMontant(v);
                    setApplyMontantError(undefined);
                  }}
                  disabled={applying}
                  {...fieldErrorProps(APPLY_MONTANT_ID, applyMontantError)}
                />
                <FieldError id={APPLY_MONTANT_ID}>{applyMontantError}</FieldError>
              </div>
            )}

            {applyError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-danger-200 bg-danger-50 p-3 text-sm text-danger-800"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{applyError}</span>
              </div>
            )}

            <DialogFooter className="gap-2 sm:gap-0">
              <Button type="button" variant="outline" size="touch" onClick={() => setApplyOpen(false)} disabled={applying}>
                Annuler
              </Button>
              <Button
                type="submit"
                size="touch"
                disabled={!targetFacture || applying}
                aria-busy={applying || undefined}
                className="gap-2"
              >
                {applying && <Spinner />}
                {applySubmitLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Remboursement de l'avoir (E3) : le formulaire et son bouton, qui nomment
          le montant et le mode, valent confirmation. */}
      <Dialog
        open={refundOpen}
        onOpenChange={(open) => {
          if (!refunding) setRefundOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <form onSubmit={submitRefund} noValidate className="grid grid-cols-[minmax(0,1fr)] gap-4">
            <DialogHeader>
              <DialogTitle>
                Rembourser l’avoir <span className="whitespace-nowrap">{numero}</span>
              </DialogTitle>
              <DialogDescription>{refundDescription}</DialogDescription>
            </DialogHeader>

            <KeyValueList columns={2} className="rounded-md border bg-muted/40 p-3">
              <KeyValue label="Reste sur l’avoir" numeric>
                <Money value={reste} />
              </KeyValue>
              <KeyValue label="Remboursable" numeric>
                <Money value={remboursable} emphasis />
              </KeyValue>
            </KeyValueList>

            <div className="space-y-1.5">
              <Label htmlFor={REFUND_MONTANT_ID}>Montant à rembourser</Label>
              <MoneyInput
                id={REFUND_MONTANT_ID}
                value={refundMontant}
                onChange={(v) => {
                  setRefundMontant(v);
                  setRefundMontantError(undefined);
                }}
                disabled={refunding}
                {...fieldErrorProps(REFUND_MONTANT_ID, refundMontantError)}
              />
              <FieldError id={REFUND_MONTANT_ID}>{refundMontantError}</FieldError>
            </div>

            <ChoiceGroup
              label="Mode de remboursement"
              value={refundMethode}
              onValueChange={(value) => {
                setRefundMethode(value);
                setRefundError(null);
              }}
              options={METHOD_OPTIONS}
              layout="grid-2"
              shape="tile"
              size="touch"
              // Sous 360 px, une colonne : « Orange Money » ne devient pas « Orange … ».
              className="max-[359px]:[&_[role=radiogroup]]:grid-cols-1"
              aria-describedby={showRefundTillWarning ? 'refund-till-closed' : undefined}
            />

            {showRefundTillWarning ? (
              <div
                id="refund-till-closed"
                ref={refundTillNoteRef}
                tabIndex={-1}
                role={refundClosedByServer ? 'alert' : 'status'}
                className="flex items-start gap-2 rounded-md border border-warning-200 bg-warning-50 p-3 text-sm text-warning-800 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="space-y-1">
                  <p>
                    La caisse {refundTillName ? `de ${refundTillName} ` : ''}est fermée : ouvrez-la pour rembourser en
                    espèces, ou choisissez un autre mode.
                  </p>
                  {caisseHref && (
                    <Link
                      to={caisseHref}
                      className="inline-flex min-h-6 items-center font-medium underline underline-offset-4 hover:text-warning-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Ouvrir la caisse
                    </Link>
                  )}
                </div>
              </div>
            ) : (
              refundMethode === 'espece' &&
              refundTill === 'open' && (
                <p className="text-sm text-muted-foreground">
                  Les espèces sortent de la caisse ouverte{refundTillName ? ` de ${refundTillName}` : ''}
                </p>
              )
            )}

            <div className="space-y-1.5">
              <Label htmlFor="refund-reference">
                Référence <span className="font-normal text-muted-foreground">(facultatif)</span>
              </Label>
              <Input
                id="refund-reference"
                value={refundReference}
                onChange={(e) => setRefundReference(e.target.value)}
                placeholder={
                  refundMethode === 'cheque'
                    ? 'Ex. : 0012345'
                    : refundMethode === 'virement'
                      ? 'Ex. : VIR-2026-118'
                      : ''
                }
                maxLength={100}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="refund-notes">
                Notes <span className="font-normal text-muted-foreground">(facultatif)</span>
              </Label>
              <Textarea
                id="refund-notes"
                value={refundNotes}
                onChange={(e) => setRefundNotes(e.target.value)}
                rows={2}
                maxLength={500}
              />
            </div>

            {refundError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-danger-200 bg-danger-50 p-3 text-sm text-danger-800"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{refundError}</span>
              </div>
            )}

            <DialogFooter sticky className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="outline"
                size="touch"
                onClick={() => setRefundOpen(false)}
                disabled={refunding}
              >
                Annuler
              </Button>
              {/* Le libellé nomme le montant et le mode : il peut passer sur deux lignes au téléphone. */}
              <Button
                type="submit"
                size="touch"
                disabled={refunding}
                aria-busy={refunding || undefined}
                className="h-auto min-h-11 gap-2 whitespace-normal py-2 text-center sm:min-h-10"
              >
                {refunding && <Spinner />}
                {refundSubmitLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <PrintPreview
        open={showPrintLayout}
        onOpenChange={setShowPrintLayout}
        format={printFormat}
        onFormatChange={setPrintFormat}
      >
        <DocumentPrint
          format={printFormat}
          docType="avoir"
          numero={avoir.numero_avoir || `AV${String(avoir.id).padStart(5, '0')}`}
          dateDoc={avoir.date_avoir}
          clientNom={avoir.client_nom}
          clientPrenom={avoir.client_prenom ?? undefined}
          lignes={lignes.map((l) => ({
            produit_nom: l.produit_nom ?? undefined,
            produit_reference: l.produit_reference ?? undefined,
            description: l.description ?? undefined,
            quantite: l.quantite,
            prix_unitaire: l.prix_unitaire,
            total_ligne: l.total_ligne,
          }))}
          total={avoir.total}
          annule={avoir.statut === 'annule'}
        />
      </PrintPreview>
    </PageShell>
  );
}
