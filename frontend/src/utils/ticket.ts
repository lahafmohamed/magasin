import { companySettingsService, factureService } from '@/services/api';
import { formatCurrency, formatDateTime, formatNumber, formatPercent, toNumber } from '@/utils/format';
import { formatPaymentMethod } from '@/utils/paymentMethod';
import { printHtml } from '@/utils/print';


/**
 * Ticket de caisse 80 mm (lot 2).
 *
 * Imprimé par le navigateur (`window.print()` dans un cadre caché) : ça marche
 * avec n'importe quelle imprimante thermique installée sous Windows, sans
 * logiciel à poser chez le client. Le tiroir-caisse s'ouvre par le réglage
 * « ouvrir le tiroir à l'impression » du pilote de l'imprimante.
 *
 * Le ticket est un document HTML autonome (styles en ligne) : la feuille de
 * style de l'application, ses couleurs et son thème sombre n'y entrent pas.
 */

export interface TicketLigne {
  nom: string;
  quantite: number;
  prixUnitaire: number;
  /** Montant de la ligne tel qu'enregistré (remise comprise). */
  total: number;
  /** Lot 27-A : remise de la ligne (quantité × prix − total), et son taux s'il y en a un. */
  remise?: number;
  remisePct?: number;
}

export interface TicketPaiement {
  methode: string;
  montant: number;
  /** Lot 27-A : référence du paiement (Wave, virement…), imprimée à côté du mode. */
  reference?: string | null;
}

export interface TicketData {
  entreprise: {
    nom: string;
    adresse?: string | null;
    telephone?: string | null;
    nif?: string | null;
    rc?: string | null;
    logoUrl?: string | null;
  };
  numero: string;
  date: string | Date;
  caissier?: string | null;
  /** Rien pour le client comptoir : le ticket ne nomme qu'un vrai client. */
  client?: string | null;
  lignes: TicketLigne[];
  /** Avant toute remise : total + remises de ligne + remise sur le total. */
  sousTotal: number;
  /** Toutes les remises (lignes et total). */
  remise: number;
  /** Lot 27-A : détail des remises, quand il est connu. */
  remisesLignes?: number;
  remiseGlobale?: number;
  total: number;
  paiements: TicketPaiement[];
  /** Lot 27-A : ce qui est payé et ce qui reste dû, tels qu'enregistrés sur la facture. */
  paye?: number | null;
  resteDu?: number | null;
  /** Facture annulée : le ticket le dit en tête, il ne se paie pas. */
  annulee?: boolean;
  /** Espèces remises et monnaie rendue : connues seulement au moment de la vente. */
  especesRecues?: number | null;
  monnaieRendue?: number | null;
  message?: string | null;
  /**
   * Libellé de devise des paramètres de l'entreprise, imprimé après chaque
   * montant ; absent → « FCFA » (« XOF » s'écrit aussi « FCFA », brief §4).
   */
  devise?: string | null;
}

/** Code du client de passage : le ticket ne l'imprime pas. */
const COMPTOIR_CODE = 'PASS';
const LOGO_PAR_DEFAUT = '/logo.png';

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(value: number, devise?: string | null): string {
  return escapeHtml(formatCurrency(value, devise));
}

function row(label: string, value: string, strong = false): string {
  const tag = strong ? 'strong' : 'span';
  return `<div class="row${strong ? ' total' : ''}"><${tag}>${label}</${tag}><${tag} class="num">${value}</${tag}></div>`;
}

/** Document HTML complet du ticket, prêt à imprimer. */
export function buildTicketHtml(data: TicketData): string {
  const e = data.entreprise;
  // Chaque montant porte la devise des paramètres, pas un « FCFA » figé.
  const montant = (value: number) => money(value, data.devise);
  const entete = [
    e.logoUrl ? `<img class="logo" src="${escapeHtml(e.logoUrl)}" alt="" />` : '',
    `<p class="nom">${escapeHtml(e.nom)}</p>`,
    e.adresse ? `<p>${escapeHtml(e.adresse).replace(/\n/g, '<br />')}</p>` : '',
    e.telephone ? `<p>Tél. ${escapeHtml(e.telephone)}</p>` : '',
    e.nif || e.rc
      ? `<p>${[e.nif ? `NIF ${escapeHtml(e.nif)}` : '', e.rc ? `RCCM ${escapeHtml(e.rc)}` : ''].filter(Boolean).join(' · ')}</p>`
      : '',
  ].join('');

  const infos = [
    row('Ticket', escapeHtml(data.numero)),
    row('Date', escapeHtml(formatDateTime(data.date))),
    data.caissier ? row('Caissier', escapeHtml(data.caissier)) : '',
    data.client ? row('Client', escapeHtml(data.client)) : '',
  ].join('');

  // Lot 27-A : une ligne remisée se lit comme un reçu — quantité × prix, puis
  // la remise ; sans remise, le montant de la ligne directement.
  const lignes = data.lignes
    .map((l) => {
      const remise = l.remise ?? 0;
      const libelleRemise = l.remisePct && l.remisePct > 0 ? `Remise ${escapeHtml(formatPercent(l.remisePct, 2))}` : 'Remise';
      return (
        `<div class="ligne"><p>${escapeHtml(l.nom)}</p>` +
        row(`${escapeHtml(formatNumber(l.quantite))} × ${montant(l.prixUnitaire)}`, montant(remise > 0 ? l.total + remise : l.total)) +
        (remise > 0 ? row(libelleRemise, `−${montant(remise)}`) : '') +
        `</div>`
      );
    })
    .join('');

  const articles = data.lignes.reduce((n, l) => n + l.quantite, 0);
  const detailConnu = data.remisesLignes != null || data.remiseGlobale != null;
  const remisesLignes = data.remisesLignes ?? 0;
  const remiseGlobale = data.remiseGlobale ?? 0;
  const totaux = [
    data.remise > 0.005 ? row('Sous-total', montant(data.sousTotal)) : '',
    data.remise > 0.005 && !detailConnu ? row('Remise', `−${montant(data.remise)}`) : '',
    detailConnu && remisesLignes > 0.005 ? row('Remises', `−${montant(remisesLignes)}`) : '',
    detailConnu && remiseGlobale > 0.005 ? row('Remise sur le total', `−${montant(remiseGlobale)}`) : '',
    row('Total', montant(data.total), true),
    row('Articles', escapeHtml(formatNumber(articles))),
  ].join('');

  const reste = data.annulee ? 0 : data.resteDu ?? 0;
  const reglement = [
    ...data.paiements.map((p) =>
      row(
        escapeHtml(formatPaymentMethod(p.methode)) + (p.reference ? ` · réf. ${escapeHtml(p.reference)}` : ''),
        montant(p.montant)
      )
    ),
    data.especesRecues != null && data.especesRecues > 0 ? row('Espèces reçues', montant(data.especesRecues)) : '',
    data.monnaieRendue != null && data.especesRecues != null ? row('Monnaie rendue', montant(data.monnaieRendue), true) : '',
    // Lot 27-A : une facture payée en partie le dit (avant : total et paiements, sans reste).
    reste > 0.005 && data.paye != null && data.paye > 0 ? row('Déjà payé', montant(data.paye)) : '',
    reste > 0.005 ? row('Reste dû', montant(reste), true) : '',
  ].join('');

  const bandeau = data.annulee ? '<p class="annulee">FACTURE ANNULÉE – NE PAS PAYER</p>' : '';

  const message = data.message?.trim()
    ? `<p class="message">${escapeHtml(data.message.trim()).replace(/\n/g, '<br />')}</p>`
    : '';

  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<title>Ticket ${escapeHtml(data.numero)}</title>
<style>
  @page { size: 80mm auto; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { width: 80mm; padding: 4mm 4mm 8mm; font: 12px/1.35 "Segoe UI", Arial, sans-serif; }
  p { margin: 0; }
  .entete { text-align: center; margin-bottom: 3mm; }
  .entete p { font-size: 11px; }
  .entete .nom { font-size: 15px; font-weight: 700; margin-bottom: 1mm; }
  .logo { display: block; max-width: 40mm; max-height: 18mm; margin: 0 auto 2mm; object-fit: contain; }
  .sep { border: 0; border-top: 1px dashed #000; margin: 2.5mm 0; }
  .row { display: flex; justify-content: space-between; gap: 3mm; }
  .num { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .ligne { margin-bottom: 1.5mm; }
  .ligne .row { color: #222; }
  .total { font-size: 15px; margin: 1mm 0; }
  .message { text-align: center; margin-top: 3mm; font-size: 11px; }
  .annulee { border: 2px solid #000; text-align: center; font-weight: 700; font-size: 13px; padding: 1.5mm; margin-bottom: 3mm; }
</style>
</head>
<body>
  <div class="entete">${entete}</div>
  ${bandeau}
  ${infos}
  <hr class="sep" />
  ${lignes}
  <hr class="sep" />
  ${totaux}
  <hr class="sep" />
  ${reglement}
  ${message}
</body>
</html>`;
}

/**
 * Données du ticket d'une facture : la facture enregistrée et l'identité de
 * l'entreprise. `extra` porte ce que seule la vente connaît (espèces reçues,
 * monnaie rendue).
 */
export async function loadTicketData(
  factureId: number,
  extra: Pick<TicketData, 'especesRecues' | 'monnaieRendue'> = {}
): Promise<TicketData> {
  const [facture, settings] = await Promise.all([factureService.getById(factureId), companySettingsService.get()]);
  // La réponse de l'API porte plus de champs que le type partagé (vendeur, code client).
  const f = facture as typeof facture & Record<string, unknown>;
  const lignes: TicketLigne[] = (facture.lignes ?? []).map((l) => {
    const ligne = l as unknown as Record<string, unknown>;
    const quantite = toNumber(ligne.quantite as number | string) ?? 0;
    const prixUnitaire = toNumber(ligne.prix_unitaire as number | string) ?? 0;
    const brut = Math.round(quantite * prixUnitaire);
    const total = toNumber(ligne.total_ligne as number | string) ?? brut;
    // Lot 27-A : la remise de la ligne est ce qui sépare le brut du montant enregistré.
    const remise = brut - total >= 0.5 ? brut - total : 0;
    const pct = toNumber(ligne.remise_pct as number | string) ?? 0;
    return {
      nom: String(ligne.produit_nom ?? ligne.designation ?? 'Article'),
      quantite,
      prixUnitaire,
      total,
      remise,
      remisePct: remise > 0 && pct > 0 ? pct : undefined,
    };
  });
  // Lot 27-A : totaux enregistrés. Une facture d'avant 03-B garde sa remise
  // sur le total (`remise_globale`) ; depuis 03-B elle est dans les lignes.
  const total = toNumber(f.total as number | string) ?? 0;
  const remisesLignes = lignes.reduce((s, l) => s + (l.remise ?? 0), 0);
  const sousTotalEnregistre = toNumber(f.sous_total as number | string) ?? total;
  const remiseGlobale = Math.max(0, toNumber(f.remise_globale as number | string) ?? sousTotalEnregistre - total);
  const sousTotal = total + remisesLignes + remiseGlobale;
  const clientCode = typeof f.client_code === 'string' ? f.client_code : null;
  const clientNom = [f.client_nom, f.client_prenom].filter(Boolean).join(' ').trim();
  const estComptoir = clientCode === COMPTOIR_CODE || /^client (comptoir|passager)$/i.test(clientNom);
  const logo = settings?.logo_url?.trim() || null;

  return {
    entreprise: {
      nom: settings?.nom?.trim() || 'Ticket de caisse',
      adresse: settings?.adresse,
      telephone: settings?.telephone,
      nif: settings?.nif,
      rc: settings?.rc,
      logoUrl: logo && logo !== LOGO_PAR_DEFAUT ? logo : null,
    },
    numero: String(f.numero_facture ?? ''),
    date: (f.date_facture as string) ?? new Date(),
    caissier: typeof f.cree_par_nom === 'string' ? f.cree_par_nom : null,
    client: estComptoir || !clientNom ? null : clientNom,
    lignes,
    sousTotal,
    remise: remisesLignes + remiseGlobale,
    remisesLignes,
    remiseGlobale,
    total,
    paiements: (facture.paiements ?? []).map((p) => {
      const paiement = p as unknown as Record<string, unknown>;
      const reference = typeof paiement.reference === 'string' && paiement.reference.trim() ? paiement.reference.trim() : null;
      return {
        methode: String(paiement.methode_paiement ?? ''),
        montant: toNumber(paiement.montant as number | string) ?? 0,
        ...(reference ? { reference } : {}),
      };
    }),
    paye: toNumber(f.montant_paye as number | string) ?? null,
    resteDu: toNumber(f.remaining_due as number | string) ?? null,
    annulee: f.statut === 'annulee',
    especesRecues: extra.especesRecues ?? null,
    monnaieRendue: extra.monnaieRendue ?? null,
    message: settings?.ticket_message ?? null,
    devise: settings?.devise ?? null,
  };
}

/** Charge et imprime le ticket d'une facture. */
export async function printTicket(
  factureId: number,
  extra: Pick<TicketData, 'especesRecues' | 'monnaieRendue'> = {}
): Promise<void> {
  const data = await loadTicketData(factureId, extra);
  await printHtml(buildTicketHtml(data));
}
