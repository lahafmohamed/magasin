import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { AlertTriangle, Minus, Plus, Printer, ScanBarcode, X } from 'lucide-react';
import { caisseService, factureService, tiersService, ventesService, type VenteComptoirResult } from '@/services/api';
import { ProductCombobox } from '@/components/ProductCombobox';
import { exactMatch } from '@/components/productMatch';
import { StockAilleurs } from '@/components/StockAilleurs';
import { NumericField } from '@/components/NumericField';
import { TiersPicker, type TiersPickerValue } from '@/components/TiersPicker';
import {
  InlineNotice,
  SalesLocationField,
  SalesProductOption,
  type SalesSearchProduct,
} from '@/components/SalesFormParts';
import { defaultLocationId, useLocationStock, useSalesLocations } from '@/components/useSalesStock';
import { useRouteAccess } from '@/hooks/useRouteAccess';
import { PageShell } from '@/components/ui/page-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ChoiceGroup } from '@/components/ui/choice-chips';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { DocumentCode } from '@/components/ui/document-code';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Money } from '@/components/ui/money';
import { MoneyInput } from '@/components/ui/money-input';
import { Spinner } from '@/components/ui/loading';
import {
  getErrorCode,
  getErrorMessage,
  HORS_LIGNE_ECRITURE,
  issueIncertaine,
  VERIFICATION_EN_COURS,
  VERIFICATION_IMPOSSIBLE,
} from '@/utils/errors';
import { verifierApresCoupure } from '@/utils/apresCoupure';
import { useNetworkStatus } from '@/hooks/useNetworkStatus';
import { bipErreur, useScanner } from '@/hooks/useScanner';
import { signalerSaisieEnCours } from '@/utils/chargementPage';
import { formatCurrency, toNumber } from '@/utils/format';
import {
  formatPaymentMethod,
  MOBILE_MONEY_METHODS,
  PAYMENT_METHOD_OPTIONS,
  paymentMethodPhrase,
  type PaymentMethod,
} from '@/utils/paymentMethod';
import { getValidSalePrice, lineTotal, saleDisabledReason } from '@/utils/salesPrice';
import { insufficientStockMessage, lineFieldLabel, plural } from '@/validation/salesForms';
import { printTicket } from '@/utils/ticket';
import { montantsProposes } from '@/utils/caisseComptoir';

/** Code du client de passage (`GET /tiers/comptoir`). */
const COMPTOIR_CODE = 'PASS';
/** Préférence du poste : l'imprimante est branchée sur ce poste, pas sur un autre. */
const AUTO_PRINT_KEY = 'vente-comptoir:impression-auto';
/**
 * Paiements mobiles : leur numéro de transaction se note à la vente (facultatif)
 * et s'imprime sur le ticket (« Wave · réf. … »).
 */
const MOBILE_MONEY = MOBILE_MONEY_METHODS;
/** Longueur acceptée par l'API (`paiements[].reference`). */
const REFERENCE_MAX = 100;
/**
 * Lot 07-D : des espèces reçues au-delà de 10 fois le total sont presque
 * toujours un code-barres tombé dans le champ ; on demande confirmation.
 */
const RECU_INHABITUEL_FOIS = 10;

const ID = {
  search: 'comptoir-produit-search',
  searchHint: 'comptoir-produit-aide',
  avis: 'comptoir-avis',
  venteTitre: 'comptoir-vente-titre',
  location: 'comptoir-location',
  client: 'comptoir-client',
  recu: 'comptoir-especes-recues',
  reference: 'comptoir-reference',
  referenceHint: 'comptoir-reference-aide',
  quantite: (i: number) => `comptoir-ligne-${i}-quantite`,
};

interface Ligne {
  produit_id: number;
  nom: string;
  reference: string;
  prix: number;
  quantite: number;
}

type CaisseState =
  | { status: 'loading' }
  | { status: 'ouverte' }
  | { status: 'fermee'; magasinNom: string | null }
  | { status: 'inconnue' };

interface Avis {
  ton: 'erreur' | 'alerte';
  texte: string;
}

interface VenteTerminee {
  result: VenteComptoirResult;
  especesRecues: number | null;
}

function newIdempotencyKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return `comptoir-${c.randomUUID()}`;
  return `comptoir-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function readAutoPrint(): boolean {
  try {
    return localStorage.getItem(AUTO_PRINT_KEY) === '1';
  } catch {
    return false;
  }
}

function writeAutoPrint(value: boolean) {
  try {
    localStorage.setItem(AUTO_PRINT_KEY, value ? '1' : '0');
  } catch {
    /* stockage indisponible : la préférence vaut pour la session seulement */
  }
}

function focusScan() {
  window.setTimeout(() => document.getElementById(ID.search)?.focus(), 0);
}

export default function VenteComptoir() {
  const canOpen = useRouteAccess();
  const [lignes, setLignes] = useState<Ligne[]>([]);
  // Lot 29-C : un panier en cours n'est jamais perdu par un rechargement automatique
  // (nouvelle version déployée) : l'écran le propose au lieu de le faire.
  useEffect(() => {
    signalerSaisieEnCours('vente-comptoir', lignes.length > 0);
    return () => signalerSaisieEnCours('vente-comptoir', false);
  }, [lignes.length]);
  const [locationId, setLocationId] = useState<number | null>(null);
  const [client, setClient] = useState<TiersPickerValue | null>(null);
  const [comptoir, setComptoir] = useState<TiersPickerValue | null>(null);
  const [changerClient, setChangerClient] = useState(false);
  const [methode, setMethode] = useState<PaymentMethod>('espece');
  const [recu, setRecu] = useState('');
  const [reference, setReference] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [vente, setVente] = useState<VenteTerminee | null>(null);
  const [printing, setPrinting] = useState(false);
  const [autoPrint, setAutoPrint] = useState(readAutoPrint);
  const [caisse, setCaisse] = useState<CaisseState>({ status: 'loading' });
  const [announce, setAnnounce] = useState('');
  // Lot 07-D : message visible sous le champ de scan (code inconnu, scan
  // refusé, quantité ramenée au stock).
  const [avis, setAvis] = useState<Avis | null>(null);
  const [confirmation, setConfirmation] = useState(false);
  const confirmEnCours = useRef(false);
  const confirm = useConfirm();
  const idempotencyKey = useRef(newIdempotencyKey());
  // Lot 29-B : après une coupure, la vente est vérifiée par sa clé avant que
  // le panier redevienne encaissable.
  const [verification, setVerification] = useState<'en_cours' | 'inconnu' | null>(null);
  const { online } = useNetworkStatus();

  // --- Emplacement, stock, caisse -------------------------------------------
  const sales = useSalesLocations((list) => setLocationId((current) => defaultLocationId(list, current)));
  const stock = useLocationStock(locationId);

  const loadCaisse = useCallback(async () => {
    if (!locationId) return;
    setCaisse({ status: 'loading' });
    try {
      const magasins = await caisseService.getMagasins();
      const magasin = magasins.find((m) => Number(m.location_id) === locationId);
      if (!magasin) {
        setCaisse({ status: 'inconnue' });
        return;
      }
      const session = await caisseService.getSessionActive(magasin.id);
      setCaisse(session ? { status: 'ouverte' } : { status: 'fermee', magasinNom: magasin.nom ?? null });
    } catch {
      // Inconnue : le serveur tranchera (409 si la caisse est fermée).
      setCaisse({ status: 'inconnue' });
    }
  }, [locationId]);

  useEffect(() => {
    void loadCaisse();
  }, [loadCaisse]);

  // --- Client comptoir par défaut -------------------------------------------
  useEffect(() => {
    let cancelled = false;
    tiersService
      .getComptoir()
      .then((c) => {
        if (cancelled || !c) return;
        setComptoir(c);
        setClient((current) => current ?? c);
      })
      .catch(() => {
        /* pas de client comptoir : le caissier choisit le client */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    focusScan();
  }, []);

  // --- Lignes ------------------------------------------------------------------
  const searchProducts = useCallback(
    async (q: string): Promise<SalesSearchProduct[]> => {
      const rows = await ventesService.searchFuzzy(q, 20, locationId ?? undefined);
      return Array.isArray(rows) ? (rows as SalesSearchProduct[]) : [];
    },
    [locationId]
  );

  // Lot 07-D : pendant l'encaissement (requête, vérification après coupure,
  // confirmation du montant reçu), le panier envoyé est figé — un article
  // ajouté maintenant serait affiché sans être facturé.
  const fige = submitting || verification !== null || confirmation;
  const figeRef = useRef(fige);
  figeRef.current = fige;

  const refuser = (texte: string) => {
    setAvis({ ton: 'erreur', texte });
    bipErreur();
  };

  const addProduit = (p: SalesSearchProduct) => {
    if (figeRef.current) {
      refuser(`${p.nom} n’a pas été ajouté : encaissement en cours. Scannez-le de nouveau une fois la vente terminée.`);
      return;
    }
    const prix = getValidSalePrice(p.prix_vente);
    if (prix === null) return;
    // Le panneau « Vente enregistrée » s'efface au premier article suivant.
    setVente(null);
    setAvis(null);
    setLignes((current) => {
      const index = current.findIndex((l) => l.produit_id === p.id);
      if (index >= 0) {
        return current.map((l, i) => (i === index ? { ...l, quantite: l.quantite + 1 } : l));
      }
      return [...current, { produit_id: p.id, nom: p.nom, reference: p.reference ?? '', prix, quantite: 1 }];
    });
  };

  const setQuantite = (index: number, quantite: number) =>
    setLignes((current) => current.map((l, i) => (i === index ? { ...l, quantite } : l)));

  const codeInconnu = (code: string) =>
    refuser(`Aucun article pour « ${code} » dans ce magasin : rien n’a été ajouté.`);

  /**
   * Lot 07-D : une rafale de douchette tombée hors du champ de scan (après
   * « + », dans la quantité, dans « Espèces reçues »). Le champ a déjà
   * retrouvé sa valeur ; on cherche le code exact (code-barres ou référence),
   * jamais « le seul résultat approchant ».
   */
  const scanHorsChamp = async (code: string) => {
    if (figeRef.current) {
      refuser(`Code « ${code} » non ajouté : encaissement en cours. Scannez-le de nouveau une fois la vente terminée.`);
      return;
    }
    const cleAvant = idempotencyKey.current;
    let rows: SalesSearchProduct[];
    try {
      rows = await searchProducts(code);
    } catch (err) {
      refuser(getErrorMessage(err, `La recherche du code « ${code} » a échoué : rien n’a été ajouté. Scannez de nouveau.`));
      focusScan();
      return;
    }
    // La vente a pu partir pendant la recherche : l'article n'entre pas
    // dans le panier suivant sans un nouveau scan.
    if (figeRef.current || idempotencyKey.current !== cleAvant) {
      refuser(`Code « ${code} » non ajouté : la vente est partie pendant la recherche. Scannez-le de nouveau.`);
      focusScan();
      return;
    }
    const produit = exactMatch(rows, code);
    if (!produit) {
      codeInconnu(code);
    } else {
      const raison = saleDisabledReason(produit);
      if (raison) refuser(`${produit.nom} : ${raison}`);
      else {
        addProduit(produit);
        if (!figeRef.current) setAnnounce(`${produit.nom} ajouté.`);
      }
    }
    focusScan();
  };

  useScanner((code) => void scanHorsChamp(code), {
    ignorer: (target) => target.id === ID.search,
  });

  const plafondAtteint = (l: Ligne, dispo: number) =>
    setAvis({ ton: 'alerte', texte: `Quantité de ${l.nom} ramenée à ${dispo} : c’est le stock de ce magasin.` });

  const retirer = (index: number) => {
    const nom = lignes[index]?.nom;
    setLignes((current) => current.filter((_, i) => i !== index));
    if (nom) setAnnounce(`${nom} retiré de la vente.`);
    focusScan();
  };

  // Lot 03-B : chaque ligne au franc, comme le serveur — le total affiché est
  // le montant que l'API attend à l'encaissement, jamais un demi-franc.
  const total = useMemo(
    () => lignes.reduce((acc, l) => acc + lineTotal({ quantite: l.quantite, prix_unitaire: l.prix }), 0),
    [lignes]
  );
  const articles = lignes.reduce((acc, l) => acc + (Number.isFinite(l.quantite) ? l.quantite : 0), 0);
  const quantitesValides = lignes.every((l) => Number.isInteger(l.quantite) && l.quantite > 0);
  const surStock = lignes.some((l) => stock.state === 'ready' && l.quantite > stock.stockOf(l.produit_id, null));

  const recuNum = recu ? toNumber(recu) ?? 0 : null;
  const especesRecues = methode === 'espece' ? recuNum ?? total : null;
  const monnaie = methode === 'espece' && especesRecues !== null ? especesRecues - total : 0;
  const recuInsuffisant = methode === 'espece' && recuNum !== null && recuNum < total;
  // Lot 07-F : tout argent passe par la caisse ouverte, quel que soit le mode
  // (le serveur refuse un Wave caisse fermée comme des espèces).
  const caisseFermee = caisse.status === 'fermee';
  const paiementMobile = MOBILE_MONEY.has(methode);
  // Envoyée seulement pour un paiement mobile, et jamais vide (schéma strict).
  const referencePaiement = paiementMobile ? reference.trim() : '';

  // Lot 07-C : une quantité au-delà du stock du magasin bloque l'encaissement
  // (l'API refuserait). Pendant le rechargement du stock (changement de
  // magasin), on attend : le panier est recontrôlé avant d'encaisser.
  const peutEncaisser =
    lignes.length > 0 &&
    quantitesValides &&
    total > 0 &&
    !recuInsuffisant &&
    !caisseFermee &&
    !surStock &&
    stock.state !== 'loading' &&
    online &&
    verification === null &&
    !submitting;

  // --- Encaissement ------------------------------------------------------------
  /**
   * Vente enregistrée : le panier repart à vide avec une nouvelle clé, une
   * seule fois, au moment où la vente est confirmée. Le panneau « Vente
   * enregistrée » reste affiché jusqu'au premier article suivant (lot 07-D) :
   * le curseur est déjà dans le champ de scan.
   */
  const terminerVente = (terminee: VenteTerminee) => {
    setVente(terminee);
    setLignes([]);
    setRecu('');
    setReference('');
    setMethode('espece');
    setClient(comptoir);
    setChangerClient(false);
    setAvis(null);
    idempotencyKey.current = newIdempotencyKey();
    void stock.reload();
    focusScan();
  };

  const nouvelleVente = () => {
    setVente(null);
    focusScan();
  };

  const imprimer = async (v: VenteTerminee) => {
    setPrinting(true);
    try {
      await printTicket(v.result.facture_id, {
        especesRecues: v.especesRecues,
        monnaieRendue: v.especesRecues !== null ? v.result.monnaie_rendue : null,
      });
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’imprimer le ticket. Vous pouvez le réimprimer depuis la facture.'));
    } finally {
      setPrinting(false);
    }
  };

  /**
   * Lot 29-B : la connexion a coupé pendant l'encaissement. La clé est gardée :
   * la vente est relue par elle (`GET /factures/comptoir/:cle`). Enregistrée →
   * on l'affiche comme une vente normale ; absente → « Réessayez », et le
   * nouvel « Encaisser » repart avec la même clé (aucun doublon possible) ;
   * réseau toujours coupé → on revérifie à son retour.
   */
  const verifierVente = async () => {
    setVerification('en_cours');
    setAnnounce(VERIFICATION_EN_COURS);
    try {
      const verdict = await verifierApresCoupure(async () => {
        try {
          return await factureService.getVenteComptoir(idempotencyKey.current);
        } catch (e) {
          if (getErrorCode(e) === 'VENTE_ABSENTE') return null;
          throw e;
        }
      });
      if (verdict.etat === 'fait') {
        setVerification(null);
        const terminee: VenteTerminee = { result: verdict.valeur, especesRecues: verdict.valeur.especes_recues };
        terminerVente(terminee);
        setAnnounce(`Vente bien enregistrée malgré la coupure. ${verdict.valeur.message}`);
        toast.success('Vente bien enregistrée malgré la coupure.');
        if (autoPrint) void imprimer(terminee);
      } else if (verdict.etat === 'pas_fait') {
        setVerification(null);
        setAnnounce('');
        toast.error('Vente pas enregistrée : la connexion a coupé avant. Le panier est gardé, encaissez de nouveau.');
      } else {
        setVerification('inconnu');
        setAnnounce(VERIFICATION_IMPOSSIBLE);
      }
    } catch (e) {
      setVerification(null);
      setAnnounce('');
      toast.error(getErrorMessage(e, 'Impossible de vérifier la vente. Ouvrez la liste des factures avant de réessayer.'));
    }
  };

  // Réseau revenu alors que la vérification n'avait pas pu conclure : on reprend.
  const verifierVenteRef = useRef(verifierVente);
  verifierVenteRef.current = verifierVente;
  useEffect(() => {
    if (online && verification === 'inconnu') void verifierVenteRef.current();
  }, [online, verification]);

  const encaisser = async () => {
    if (confirmEnCours.current) return;
    if (!peutEncaisser) {
      if (lignes.length === 0) {
        toast.error('Scannez au moins un article avant d’encaisser.');
        focusScan();
      }
      return;
    }
    // Lot 07-D : un montant reçu démesuré (un code-barres tombé dans le champ)
    // ne part jamais sans que le caissier l'ait relu.
    if (methode === 'espece' && recuNum !== null && recuNum > RECU_INHABITUEL_FOIS * total) {
      confirmEnCours.current = true;
      setConfirmation(true);
      let ok = false;
      try {
        ok = await confirm({
          title: 'Montant reçu inhabituel',
          description: `Espèces reçues : ${formatCurrency(recuNum)} pour un total de ${formatCurrency(total)}. Monnaie à rendre : ${formatCurrency(monnaie)}. Vérifiez le montant avant d’encaisser.`,
          confirmLabel: `Encaisser et rendre ${formatCurrency(monnaie)}`,
          cancelLabel: 'Corriger le montant reçu',
          // Focus sur « Corriger » : l'Entrée d'un scan suivant ne doit pas
          // valider un montant reçu absurde.
          destructive: true,
        });
      } finally {
        confirmEnCours.current = false;
        setConfirmation(false);
      }
      if (!ok) {
        window.setTimeout(() => {
          const champ = document.getElementById(ID.recu);
          if (champ instanceof HTMLInputElement) {
            champ.focus();
            champ.select();
          }
        }, 0);
        return;
      }
    }
    setSubmitting(true);
    try {
      const result = await factureService.createVenteComptoir({
        tiers_id: client && client.code !== COMPTOIR_CODE ? client.id : undefined,
        location_id: locationId ?? undefined,
        lignes: lignes.map((l) => ({ produit_id: l.produit_id, quantite: l.quantite, prix_unitaire: l.prix })),
        paiements: [
          { methode_paiement: methode, ...(referencePaiement ? { reference: referencePaiement } : {}) },
        ],
        especes_recues: methode === 'espece' ? especesRecues ?? undefined : undefined,
        idempotency_key: idempotencyKey.current,
      });
      // Lot 29-A : pas de « Vente enregistrée » sans le numéro de la facture
      // écrite. La clé d'idempotence est gardée : un nouvel « Encaisser »
      // retrouve la vente si le serveur l'avait enregistrée entre-temps.
      if (typeof result?.facture_id !== 'number') {
        toast.error('Le serveur n’a pas confirmé la vente. Vérifiez la connexion puis réessayez.');
        return;
      }
      // Lot 07-A : un renvoi de la même vente rend celle qui est enregistrée.
      // Les espèces reçues n'entrent pas dans l'empreinte du panier : celles
      // retapées depuis la coupure ne sont pas celles de la vente, dont la
      // monnaie est calculée sur les espèces enregistrées.
      const especesVente =
        result.idempotent && result.especes_recues != null
          ? result.especes_recues
          : methode === 'espece'
            ? especesRecues
            : null;
      const terminee: VenteTerminee = { result, especesRecues: especesVente };
      terminerVente(terminee);
      setAnnounce(result.message);
      // Lot 07-F : la même référence a déjà payé dans les dernières 24 heures.
      for (const avertissement of result.avertissements ?? []) toast.warning(avertissement);
      if (autoPrint) void imprimer(terminee);
    } catch (err) {
      // Lot 07-A : cette clé a déjà enregistré une vente (le panier a changé
      // depuis, par exemple après une coupure). On montre la vente enregistrée
      // comme une vente terminée (panier vidé, nouvelle clé) : la clé n'est
      // jamais renouvelée sans que cette vente soit montrée.
      if (getErrorCode(err) === 'VENTE_CLE_AUTRE_PANIER') {
        toast.error(getErrorMessage(err, 'Une vente est déjà enregistrée sous ce ticket.'));
        try {
          const enregistree = await factureService.getVenteComptoir(idempotencyKey.current);
          terminerVente({ result: enregistree, especesRecues: enregistree.especes_recues });
          setAnnounce(enregistree.message);
        } catch {
          /* la vente enregistrée n'a pas pu être relue : le message suffit */
        }
        return;
      }
      // Lot 29-B : pas de réponse ne veut pas dire « pas enregistrée » — le
      // serveur a pu écrire la vente avant la coupure. On relit par la clé.
      if (issueIncertaine(err)) {
        void verifierVente();
        return;
      }
      toast.error(getErrorMessage(err, 'La vente n’a pas été enregistrée. Vérifiez les articles puis réessayez.'));
      // Caisse peut-être fermée entre-temps : l'état affiché se met à jour.
      void loadCaisse();
    } finally {
      setSubmitting(false);
    }
  };

  // --- Rendu -------------------------------------------------------------------
  const estComptoir = client?.code === COMPTOIR_CODE;
  const caisseHref = canOpen('/caisse') ? '/caisse' : null;

  return (
    // Pas de description sous le titre : sur un portable de caisse (1366 × 768)
    // chaque ligne repousse « Encaisser » sous le pli.
    <PageShell title="Vente comptoir" width="wide">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
        {/* Articles */}
        <Card>
          <CardHeader>
            <CardTitle>Articles</CardTitle>
            <CardDescription id={ID.searchHint}>
              Scannez un code-barres ou tapez le nom, puis Entrée. Facture, stock et caisse sont mis à jour à
              l’encaissement
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={ID.search}>Ajouter un article</Label>
              <ProductCombobox<SalesSearchProduct>
                id={ID.search}
                search={searchProducts}
                searchKey={locationId}
                onSelect={addProduit}
                describedBy={ID.searchHint}
                getDisabledReason={saleDisabledReason}
                addedMessage={(p) => `${p.nom} ajouté.`}
                onNoMatch={codeInconnu}
                noResultsHint="Seuls les produits en stock dans ce magasin sont proposés. Vérifiez le code-barres."
                renderOption={(p, { disabledReason }) => (
                  <SalesProductOption product={p} stock={stock.stockOf(p.id, p.stock)} disabledReason={disabledReason} />
                )}
              />
              {/* Lot 07-D : on scanne sans regarder l'écran, mais ce qui n'est pas
                  entré se lit ici (et s'entend : bip). Toujours rendu, pour que
                  la région vivante existe avant son premier message. */}
              <p
                id={ID.avis}
                role="status"
                className={
                  avis
                    ? `flex items-start gap-1 text-sm ${avis.ton === 'erreur' ? 'text-danger-700' : 'text-warning-700'}`
                    : 'sr-only'
                }
              >
                {avis && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
                {avis?.texte}
              </p>
            </div>

            <SalesLocationField
              id={ID.location}
              label="Magasin"
              locations={sales.locations}
              state={sales.state}
              error={sales.error}
              onRetry={() => void sales.reload()}
              value={locationId}
              onChange={setLocationId}
            />

            <p role="status" className="sr-only">
              {announce}
            </p>

            {lignes.length === 0 ? (
              <div className="rounded-md bg-muted/40">
                <EmptyState compact icon={ScanBarcode} title="Aucun article scanné" />
              </div>
            ) : (
              <ul aria-label="Articles de la vente" className="divide-y rounded-md border">
                {lignes.map((l, i) => {
                  const dispo = stock.state === 'ready' ? stock.stockOf(l.produit_id, null) : null;
                  const manque = dispo !== null && l.quantite > dispo;
                  return (
                    <li key={l.produit_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
                      <div className="min-w-0 flex-1 basis-40">
                        <p className="font-medium">{l.nom}</p>
                        <p className="text-xs text-muted-foreground">
                          {l.reference && <DocumentCode>{l.reference}</DocumentCode>}
                          {l.reference && ' · '}
                          <Money value={l.prix} /> l’unité
                        </p>
                        {manque && (
                          <p className="mt-1 flex items-start gap-1 text-xs text-warning-700">
                            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                            <span>
                              {dispo === 0 ? 'Rupture ici.' : insufficientStockMessage(dispo ?? 0)}{' '}
                              <StockAilleurs produitId={l.produit_id} ici={locationId} />
                            </span>
                          </p>
                        )}
                      </div>
                      {/* Cibles tactiles de 44 px sous 640 px (`icon-touch`), 36 px au-delà ;
                          le champ suit la même hauteur pour que la ligne reste alignée. */}
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-touch"
                          aria-label={lineFieldLabel('Diminuer la quantité', l.nom)}
                          disabled={fige || !(l.quantite > 1)}
                          onClick={() => {
                            setQuantite(i, Math.max(1, l.quantite - 1));
                            focusScan();
                          }}
                        >
                          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                        <NumericField
                          id={ID.quantite(i)}
                          mode="integer"
                          value={l.quantite}
                          onValueChange={(v) => setQuantite(i, v)}
                          disabled={fige}
                          // Lot 07-D : une saisie au-delà du stock du magasin est
                          // ramenée au stock (plus de 32 000 000 000 022 pièces).
                          plafond={dispo !== null && dispo > 0 ? dispo : undefined}
                          onPlafond={() => {
                            if (dispo !== null) plafondAtteint(l, dispo);
                          }}
                          aria-label={lineFieldLabel('Quantité', l.nom)}
                          aria-invalid={!(Number.isInteger(l.quantite) && l.quantite > 0) ? true : undefined}
                          className="h-11 w-14 px-2 text-center sm:h-9"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-touch"
                          aria-label={lineFieldLabel('Augmenter la quantité', l.nom)}
                          disabled={fige}
                          onClick={() => {
                            setQuantite(i, (Number.isFinite(l.quantite) ? l.quantite : 0) + 1);
                            focusScan();
                          }}
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                      <Money
                        value={lineTotal({ quantite: l.quantite, prix_unitaire: l.prix })}
                        className="w-28 text-right font-medium"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-touch"
                        className="text-muted-foreground hover:bg-danger-50 hover:text-danger-700"
                        aria-label={`Retirer ${l.nom} de la vente`}
                        title="Retirer de la vente"
                        disabled={fige}
                        onClick={() => retirer(i)}
                      >
                        <X className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* Encaissement */}
        {vente ? (
          // Lot 07-D : la vente enregistrée s'affiche dans la colonne, pas dans
          // une fenêtre modale qui avalait l'article scanné suivant. Le panneau
          // s'efface au premier article ajouté.
          <Card className="lg:sticky lg:top-4" role="region" aria-labelledby={ID.venteTitre}>
            <CardContent inset="standalone" className="space-y-5">
              <div>
                <h2 id={ID.venteTitre} className="text-lg font-medium">
                  Vente enregistrée
                </h2>
                <p className="text-sm text-muted-foreground">
                  Ticket <DocumentCode>{vente.result.numero_facture}</DocumentCode> ·{' '}
                  <Money value={vente.result.total} />
                </p>
              </div>
              {vente.especesRecues !== null && (
                <div className="rounded-md bg-muted/50 p-4 text-center">
                  <p className="text-sm text-muted-foreground">Monnaie à rendre</p>
                  <Money value={vente.result.monnaie_rendue} emphasis className="block text-4xl" />
                  <p className="mt-1 text-sm text-muted-foreground">
                    sur <Money value={vente.especesRecues} /> reçus
                  </p>
                </div>
              )}
              <p className="text-sm text-muted-foreground">Scannez l’article suivant pour commencer la vente suivante</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="touch"
                  className="gap-2"
                  disabled={printing}
                  onClick={() => void imprimer(vente)}
                >
                  {printing ? <Spinner /> : <Printer className="h-4 w-4" aria-hidden="true" />}
                  Imprimer le ticket
                </Button>
                {canOpen(`/factures/${vente.result.facture_id}`) && (
                  <Link
                    to={`/factures/${vente.result.facture_id}`}
                    className={buttonVariants({ variant: 'ghost', size: 'touch' })}
                  >
                    Voir la facture
                  </Link>
                )}
                <Button type="button" size="touch" className="ms-auto" onClick={nouvelleVente}>
                  Nouvelle vente
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          /* Sans en-tête : le total EST le titre de cette colonne, et chaque ligne
             gagnée garde « Encaisser » au-dessus du pli sur un portable 1366 × 768. */
          <Card className="lg:sticky lg:top-4" aria-labelledby="comptoir-encaissement-titre">
            <CardContent inset="standalone" className="space-y-5">
              <div>
                <h2 id="comptoir-encaissement-titre" className="flex justify-between gap-2 text-sm text-muted-foreground">
                  <span>Total à payer</span>
                  <span>
                    {lignes.length === 0
                      ? 'Aucun article'
                      : `${plural(lignes.length, 'ligne', 'lignes')} · ${plural(articles, 'article', 'articles')}`}
                  </span>
                </h2>
                <Money value={total} emphasis className="block text-4xl" aria-live="polite" />
              </div>

              <div className="space-y-2">
                {changerClient || !client ? (
                  <>
                    <p className="text-sm font-medium" id={`${ID.client}-label`}>
                      Client
                    </p>
                    <TiersPicker
                      id={ID.client}
                      role="client"
                      value={client}
                      onChange={(t) => {
                        setClient(t ?? comptoir);
                        if (t) setChangerClient(false);
                      }}
                      aria-labelledby={`${ID.client}-label`}
                    />
                  </>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm">
                      <span className="text-muted-foreground">Client : </span>
                      {client.raison_sociale}
                      {client.prenom ? ` ${client.prenom}` : ''}
                    </p>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setChangerClient(true)}>
                      {estComptoir ? 'Nommer le client' : 'Changer de client'}
                    </Button>
                  </div>
                )}
              </div>

              <ChoiceGroup<PaymentMethod>
                label="Mode de paiement"
                value={methode}
                onValueChange={(m) => {
                  setMethode(m);
                  if (m !== 'espece') setRecu('');
                  // Gardée d'un mode mobile à l'autre (le caissier corrige l'opérateur),
                  // effacée ailleurs : un champ caché n'envoie rien.
                  if (!MOBILE_MONEY.has(m)) setReference('');
                  focusScan();
                }}
                options={PAYMENT_METHOD_OPTIONS.filter((o) => o.value !== 'cheque' && o.value !== 'virement')}
                layout="grid-2"
                shape="tile"
                size="touch"
              />

              {paiementMobile && (
                <div className="space-y-2">
                  <Label htmlFor={ID.reference}>
                    Référence <span className="font-normal text-muted-foreground">(facultatif)</span>
                  </Label>
                  <Input
                    id={ID.reference}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    maxLength={REFERENCE_MAX}
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby={ID.referenceHint}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void encaisser();
                      }
                    }}
                    className="h-11"
                  />
                  <p id={ID.referenceHint} className="text-xs text-muted-foreground">
                    Numéro de la transaction {formatPaymentMethod(methode)}, imprimé sur le ticket
                  </p>
                </div>
              )}

              {caisseFermee && (
                <InlineNotice tone="warning">
                  <span>
                    La caisse{caisse.status === 'fermee' && caisse.magasinNom ? ` de ${caisse.magasinNom}` : ''} est fermée :
                    ouvrez-la pour encaisser {paymentMethodPhrase(methode)}.
                    {caisseHref && (
                      <>
                        {' '}
                        <Link to={caisseHref} className="font-medium underline underline-offset-4">
                          Ouvrir la caisse
                        </Link>
                      </>
                    )}
                  </span>
                </InlineNotice>
              )}

              {methode === 'espece' && (
                <div className="space-y-2">
                  <Label htmlFor={ID.recu}>Espèces reçues</Label>
                  <MoneyInput
                    id={ID.recu}
                    value={recu}
                    onChange={setRecu}
                    placeholder={total > 0 ? formatCurrency(total).replace(/\s?FCFA$/, '') : ''}
                    aria-invalid={recuInsuffisant ? true : undefined}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void encaisser();
                      }
                    }}
                    className="h-11 text-lg"
                  />
                  {total > 0 && (
                    <div className="flex flex-wrap gap-2" aria-label="Montants reçus courants" role="group">
                      {montantsProposes(total).map((m) => (
                        <Button
                          key={m}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setRecu(String(m));
                            focusScan();
                          }}
                        >
                          <Money value={m} />
                        </Button>
                      ))}
                    </div>
                  )}
                  <div className="flex items-baseline justify-between border-t pt-3">
                    <span className="text-sm">{recuInsuffisant ? 'Il manque' : 'Monnaie à rendre'}</span>
                    <Money
                      value={Math.abs(monnaie)}
                      className={recuInsuffisant ? 'text-2xl text-danger-700' : 'text-2xl'}
                    />
                  </div>
                </div>
              )}

              {surStock && (
                <p className="flex items-start gap-1 text-xs text-warning-700">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                  Une quantité dépasse le stock du magasin : réduisez-la ou retirez l’article pour encaisser.
                </p>
              )}

              {verification !== null ? (
                <p className="text-sm text-warning-700">
                  {verification === 'en_cours' ? VERIFICATION_EN_COURS : VERIFICATION_IMPOSSIBLE}
                </p>
              ) : (
                !online && <p className="text-sm text-warning-700">{HORS_LIGNE_ECRITURE}</p>
              )}

              <Button
                type="button"
                size="touch"
                className="w-full gap-2 text-base"
                disabled={!peutEncaisser}
                onClick={() => void encaisser()}
              >
                {submitting || verification === 'en_cours' ? <Spinner /> : null}
                {verification === 'en_cours'
                  ? 'Vérification…'
                  : submitting
                    ? 'Encaissement…'
                    : total > 0
                      ? `Encaisser ${formatCurrency(total)}`
                      : 'Encaisser'}
              </Button>

              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={autoPrint}
                  onChange={(e) => {
                    setAutoPrint(e.target.checked);
                    writeAutoPrint(e.target.checked);
                  }}
                  className="h-4 w-4 accent-primary"
                />
                Imprimer le ticket après chaque vente sur ce poste
              </label>
            </CardContent>
          </Card>
        )}
      </div>
    </PageShell>
  );
}
