import PDFDocument from 'pdfkit';
import pool from '../db/connection';
import { businessError } from '../utils/errors';

/**
 * Formate un nombre à la française pour un PDF.
 *
 * `toLocaleString('fr-FR')` sépare les milliers avec une ESPACE FINE INSÉCABLE
 * (U+202F) depuis les ICU récents (Node 20+). Les polices standard de pdfkit
 * (Helvetica & co) sont encodées en WinAnsi, qui ne possède pas ce glyphe :
 * chaque séparateur sortait imprimé en « / » — « 3 650 000 » devenait
 * « 3 /650 /000 » sur TOUS les montants de TOUS les PDF (facture, devis, BL,
 * avoir, relevé, bon de commande, reçu). On repasse donc en espace ordinaire,
 * qui, elle, existe en WinAnsi.
 *
 * Ne pas remplacer par `toLocaleString` sans re-tester un PDF imprimé.
 */
export function formatNombrePdf(value: unknown): string {
  const n = Number(value ?? 0);
  // U+202F espace fine insécable · U+00A0 espace insécable · U+2009 espace fine.
  // Échappements explicites : ces caractères sont invisibles en source, un
  // éditeur qui les normaliserait ferait silencieusement revenir le bug.
  const SEPARATEURS_UNICODE = /[\u202F\u00A0\u2009]/g;
  return (Number.isFinite(n) ? n : 0).toLocaleString('fr-FR').replace(SEPARATEURS_UNICODE, ' ');
}

const SEPARATEURS_PDF = /[\u202F\u00A0\u2009]/g;

type DocumentVente = 'facture' | 'devis' | 'bl' | 'avoir' | 'commande';

/** Bandeau d'un document annulé : il ne doit jamais être payé ni livré tel quel (lot 27-A). */
const BANDEAU_ANNULE: Record<DocumentVente, { statuts: string[]; texte: string }> = {
  facture: { statuts: ['annulee'], texte: 'FACTURE ANNULÉE – NE PAS PAYER' },
  devis: { statuts: ['annule'], texte: 'DEVIS ANNULÉ' },
  bl: { statuts: ['annule'], texte: 'BON DE LIVRAISON ANNULÉ – NE PAS LIVRER' },
  avoir: { statuts: ['annule'], texte: 'AVOIR ANNULÉ' },
  commande: { statuts: ['annulee'], texte: 'COMMANDE ANNULÉE' },
};

const nombre = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Lot 27-A : une ligne telle qu'elle est enregistrée. La quantité d'un bon de
 * livraison est la quantité **livrée** (D6) ; le montant est `total_ligne`
 * (remises comprises), jamais quantité × prix ; la remise est ce qui sépare
 * les deux (au franc près).
 */
export function lignePourPdf(ligne: any, type: DocumentVente) {
  const quantite =
    type === 'bl'
      ? nombre(ligne.quantite_livree ?? ligne.quantite)
      : type === 'commande'
        ? nombre(ligne.quantite_recue || ligne.quantite)
        : nombre(ligne.quantite);
  const prix = nombre(ligne.cout_unitaire || ligne.prix_unitaire);
  const brut = Math.round(quantite * prix * 100) / 100;
  const montant = ligne.total_ligne != null ? nombre(ligne.total_ligne) : brut;
  const pct = nombre(ligne.remise_pct);
  const remise = type !== 'commande' && brut - montant >= 0.5 ? brut - montant : 0;
  return { quantite, prix, montant, remise, pct: remise > 0 ? pct : 0 };
}

/**
 * Lot 27-A : les totaux imprimés sont ceux **enregistrés** sur le document
 * (`total`, `remise_globale`, `montant_paye`, `remaining_due`). Le sous-total
 * est reconstitué pour que les lignes s'additionnent : sous-total − remises −
 * remise sur le total = total enregistré. Avant : le PDF additionnait ses
 * lignes (devis à 1 176 000 imprimé 1 181 000, remise globale perdue) et une
 * facture payée en partie n'avait ni déjà payé ni reste dû.
 */
export function totauxPourPdf(header: any, lignes: Array<{ remise: number; montant: number }>, type: DocumentVente) {
  const enregistre = header.total ?? header.sous_total;
  const total = enregistre != null ? nombre(enregistre) : lignes.reduce((s, l) => s + l.montant, 0);
  const remisesLignes = lignes.reduce((s, l) => s + l.remise, 0);
  const remiseGlobale = type === 'facture' || type === 'devis' ? Math.max(0, nombre(header.remise_globale)) : 0;
  const pctGlobal = nombre(header.remise_globale_pct);
  const lignesTotaux: Array<{ libelle: string; valeur: number; fort?: boolean }> = [];
  if (remisesLignes > 0 || remiseGlobale > 0) {
    lignesTotaux.push({ libelle: 'Sous-total', valeur: total + remiseGlobale + remisesLignes });
    if (remisesLignes > 0) lignesTotaux.push({ libelle: 'Remises', valeur: -remisesLignes });
    if (remiseGlobale > 0) {
      lignesTotaux.push({
        libelle: pctGlobal > 0 ? `Remise sur le total (${formatNombrePdf(pctGlobal)} %)` : 'Remise sur le total',
        valeur: -remiseGlobale,
      });
    }
  }
  const annule = BANDEAU_ANNULE[type].statuts.includes(String(header.statut ?? ''));
  const paye = type === 'facture' && !annule ? nombre(header.montant_paye) : 0;
  if (paye > 0) {
    lignesTotaux.push({ libelle: 'Total de la facture', valeur: total });
    lignesTotaux.push({ libelle: 'Déjà payé', valeur: paye });
    lignesTotaux.push({ libelle: 'Reste dû', valeur: nombre(header.remaining_due), fort: true });
  } else {
    lignesTotaux.push({ libelle: type === 'avoir' ? 'Montant de l’avoir' : 'Total', valeur: total, fort: true });
  }
  return { lignes: lignesTotaux, annule, bandeau: annule ? BANDEAU_ANNULE[type].texte : null };
}

/** `Date` d'une valeur d'API ; une date seule (« 2026-10-01 ») est lue en heure locale, jamais la veille. */
function toPdfDate(value: string | Date): Date {
  if (value instanceof Date) return value;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(value);
}

/**
 * Date imprimée, au format de l'interface (CPG2-04) : « 1er oct. 2026 »,
 * « 31 oct. 2026 » — jamais l'ISO « 2026-10-01 ». Encodable en WinAnsi.
 */
export function formatDatePdf(value: string | Date | null | undefined): string {
  if (!value) return '';
  const d = toPdfDate(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const texte = d
    .toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' })
    .replace(SEPARATEURS_PDF, ' ');
  return d.getDate() === 1 ? texte.replace(/^1 /, '1er ') : texte;
}

/**
 * « Période : du 1er oct. 2026 au 31 oct. 2026 » ; une seule borne →
 * « Période : depuis le … » / « Période : jusqu’au … » ; aucune → chaîne vide.
 */
export function formatPeriodePdf(debut?: string | null, fin?: string | null): string {
  if (debut && fin) return `Période : du ${formatDatePdf(debut)} au ${formatDatePdf(fin)}`;
  if (debut) return `Période : depuis le ${formatDatePdf(debut)}`;
  if (fin) return `Période : jusqu’au ${formatDatePdf(fin)}`;
  return '';
}

/**
 * Mentions légales de l'en-tête des documents : uniquement les champs
 * renseignés, joints par « · ». L'ancien en-tête imprimait
 * « NIF : x · RCCM : - · AI : - » dès que le NIF existait — des tirets
 * parasites sur les documents remis au client. Chaîne vide = rien à imprimer.
 */
export function formatMentionsLegalesPdf(
  settings?: { nif?: string | null; rc?: string | null; ai?: string | null } | null
): string {
  const parts: string[] = [];
  const nif = settings?.nif?.trim();
  const rc = settings?.rc?.trim();
  const ai = settings?.ai?.trim();
  if (nif) parts.push(`NIF : ${nif}`);
  if (rc) parts.push(`RCCM : ${rc}`);
  if (ai) parts.push(`AI : ${ai}`);
  return parts.join(' · ');
}

/** Mois de paie « 2026-10 » → « octobre 2026 » ; valeur illisible rendue telle quelle. */
export function formatMoisPdf(periode: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})$/.exec(periode ?? '');
  if (!m) return periode ?? '';
  return new Date(Number(m[1]), Number(m[2]) - 1, 1)
    .toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })
    .replace(SEPARATEURS_PDF, ' ');
}

async function getSettings() {
  const { rows } = await pool.query(
    'SELECT devise, taux_conversion, nom, adresse, telephone, nif, rc, ai, cb, logo_url FROM company_settings WHERE id = 1'
  );
  return rows[0] || { devise: 'FCFA', taux_conversion: 1, nom: '' };
}

/**
 * Raison sociale imprimée en tête des documents : celle des paramètres de
 * l'entreprise, jamais une marque codée en dur (CPG-08 — chaque client a son
 * instance). Vide tant qu'elle n'est pas renseignée : la ligne reste vide.
 */
export function companyName(settings: { nom?: string | null } | null | undefined): string {
  return settings?.nom?.trim() || '';
}

/** Lot 27-B1 : les réglages de la boutique que lit le relevé. */
export interface ReglagesReleve {
  devise?: string | null;
  nom?: string | null;
  adresse?: string | null;
  telephone?: string | null;
  nif?: string | null;
  rc?: string | null;
  ai?: string | null;
  logo_url?: string | null;
}

/** Montant signé à la française, avec le signe moins ASCII (WinAnsi n'a pas U+2212). */
function montantSignePdf(v: unknown): string {
  const n = Number(v ?? 0);
  return (n < -0.004 ? '-' : '') + formatNombrePdf(Math.abs(n));
}

/**
 * Lot 27-B1 — relevé de compte client, A4 paysage.
 *
 * Mêmes mouvements et même solde que l'écran (`TiersService.getReleveDetaille`,
 * lu sur `mouvements_client`). En-tête : la boutique à gauche (logo, adresse,
 * téléphone, mentions légales), le client à droite ; période et date d'édition
 * dessous. Dates à la française, colonnes Débit / Crédit comme à l'écran (un
 * avoir n'est pas un versement). La hauteur de chaque ligne suit son texte le
 * plus long ; une page pleine continue sur la suivante avec l'en-tête du
 * tableau ; la dernière ligne ne se sépare pas des totaux. Chaque page porte
 * « Page i / N ». Sans accès à la base : testable sur un relevé fictif.
 */
export function relevePdf(releve: any, settings: ReglagesReleve, options: { edition?: Date } = {}): Promise<Buffer> {
  const devise = settings.devise || 'FCFA';
  const edition = options.edition ?? new Date();
  const fmt = (v: unknown) => (v == null || v === '' ? '' : formatNombrePdf(v));
  const tiers = releve.tiers ?? {};
  const nomClient: string = tiers.raison_sociale || '';
  const lignes: any[] = releve.lignes ?? [];

  return new Promise((resolve, reject) => {
    const MARGE = 30;
    const doc = new PDFDocument({ margin: MARGE, size: 'A4', layout: 'landscape', bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const largeur = doc.page.width - 2 * MARGE;
    // Sous cette ligne : le pied de page. Rien du tableau n'y descend.
    const BAS = doc.page.height - MARGE - 18;
    const largeurBloc = 360;

    // En-tête, à gauche : la boutique.
    let yGauche = MARGE;
    const logoUrl = settings.logo_url;
    if (logoUrl && logoUrl.startsWith('data:image/')) {
      try {
        const base64Data = logoUrl.split(';base64,').pop();
        if (base64Data) {
          doc.image(Buffer.from(base64Data, 'base64'), MARGE, MARGE, { fit: [120, 50] });
          yGauche = MARGE + 56;
        }
      } catch (err) {
        console.error('Erreur lors du décodage du logo PDF:', err);
      }
    }
    const nomBoutique = companyName(settings);
    doc.fillColor('#111');
    if (nomBoutique) {
      doc.font('Helvetica-Bold').fontSize(13).text(nomBoutique, MARGE, yGauche, { width: largeurBloc });
      yGauche = doc.y;
    }
    doc.font('Helvetica').fontSize(9);
    if (settings.adresse) {
      doc.text(settings.adresse, MARGE, yGauche, { width: largeurBloc });
      yGauche = doc.y;
    }
    if (settings.telephone) {
      doc.text(`Tél. : ${settings.telephone}`, MARGE, yGauche, { width: largeurBloc });
      yGauche = doc.y;
    }
    const mentions = formatMentionsLegalesPdf(settings);
    if (mentions) {
      doc.fontSize(7).fillColor('#444').text(mentions, MARGE, yGauche, { width: largeurBloc });
      yGauche = doc.y;
    }

    // En-tête, à droite : le titre et le client.
    const xDroite = MARGE + largeur - largeurBloc;
    doc.fillColor('#111').font('Helvetica-Bold').fontSize(15);
    doc.text('Relevé de compte client', xDroite, MARGE, { width: largeurBloc, align: 'right' });
    let yDroite = doc.y + 4;
    doc.fontSize(11).text(nomClient, xDroite, yDroite, { width: largeurBloc, align: 'right' });
    yDroite = doc.y;
    doc.font('Helvetica').fontSize(9);
    for (const detail of [
      tiers.code ? `Code client : ${tiers.code}` : null,
      tiers.adresse || null,
      tiers.telephone ? `Tél. : ${tiers.telephone}` : null,
    ]) {
      if (!detail) continue;
      doc.text(detail, xDroite, yDroite, { width: largeurBloc, align: 'right' });
      yDroite = doc.y;
    }

    // Période et date d'édition, sous un filet.
    let y = Math.max(yGauche, yDroite) + 10;
    doc.moveTo(MARGE, y).lineTo(MARGE + largeur, y).lineWidth(0.5).strokeColor('#999').stroke();
    y += 6;
    doc.fillColor('#111').font('Helvetica').fontSize(9);
    doc.text(formatPeriodePdf(releve.from, releve.to) || 'Toutes opérations', MARGE, y, { width: largeur / 2, lineBreak: false });
    doc.text(`Édité le ${formatDatePdf(edition)}`, MARGE + largeur / 2, y, { width: largeur / 2, align: 'right', lineBreak: false });
    y += 20;

    const cols: Array<{ k: string; label: string; w: number; align: 'left' | 'right' }> = [
      { k: 'date', label: 'Date', w: 62, align: 'left' },
      { k: 'facture', label: 'Pièce', w: 112, align: 'left' },
      { k: 'designation', label: 'Désignation', w: 236, align: 'left' },
      { k: 'quantite', label: 'Qté', w: 36, align: 'right' },
      { k: 'prix_unitaire', label: 'Prix unit.', w: 81, align: 'right' },
      { k: 'montant', label: 'Débit', w: 84, align: 'right' },
      { k: 'versement', label: 'Crédit', w: 84, align: 'right' },
      { k: 'solde', label: 'Solde', w: 86, align: 'right' },
    ];
    const totalW = cols.reduce((a, c) => a + c.w, 0);

    const enTeteTableau = (yy: number) => {
      doc.rect(MARGE, yy, totalW, 16).fill('#222');
      doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8);
      let x = MARGE;
      for (const c of cols) {
        doc.text(c.label, x + 3, yy + 4, { width: c.w - 6, align: c.align, lineBreak: false });
        x += c.w;
      }
      doc.fillColor('#111').font('Helvetica').fontSize(8);
      return yy + 16;
    };

    // Ce que la ligne imprime ; une imputation (mention) cite son montant sans toucher au solde.
    const valeurs = (l: any): Record<string, string> => ({
      date: formatDatePdf(l.date),
      facture: l.facture ?? '',
      designation: l.ouverture
        ? `Solde au ${formatDatePdf(l.date)}`
        : l.mention != null
          ? `${l.designation ?? ''} (${fmt(l.mention)} ${devise})`
          : (l.designation ?? ''),
      quantite: fmt(l.quantite),
      prix_unitaire: fmt(l.prix_unitaire),
      montant: l.montant ? fmt(l.montant) : '',
      versement: l.versement ? fmt(l.versement) : '',
      solde: montantSignePdf(l.solde),
    });
    const hauteurLigne = (v: Record<string, string>) => {
      let h = 0;
      for (const c of cols) {
        if (v[c.k]) h = Math.max(h, doc.heightOfString(v[c.k], { width: c.w - 6, align: c.align }));
      }
      return Math.max(14, Math.ceil(h) + 6);
    };

    // Totaux : débit, crédit, puis ce que le client doit — ou ce que la boutique lui doit.
    const fin = formatDatePdf(releve.to || edition);
    const solde = Number(releve.solde_final) || 0;
    const totaux: Array<[string, string]> = [];
    if (releve.solde_ouverture != null) {
      const veille = lignes[0]?.ouverture ? formatDatePdf(lignes[0].date) : '';
      totaux.push([`Solde au ${veille}`, `${montantSignePdf(releve.solde_ouverture)} ${devise}`]);
    }
    totaux.push(['Total débit', `${fmt(releve.total_facture)} ${devise}`]);
    totaux.push(['Total crédit', `${fmt(releve.total_versement)} ${devise}`]);
    totaux.push(
      solde < 0
        ? [`En faveur du client au ${fin}`, `${fmt(-solde)} ${devise}`]
        : [`Solde dû au ${fin}`, `${fmt(solde)} ${devise}`]
    );
    const hauteurTotaux = 10 + totaux.length * 15;

    y = enTeteTableau(y);
    if (lignes.length === 0) {
      doc.fillColor('#666').text('Aucun mouvement sur la période', MARGE + 3, y + 4, { width: totalW - 6 });
      y += 20;
    }
    lignes.forEach((l, i) => {
      doc.font('Helvetica').fontSize(8);
      const v = valeurs(l);
      const h = hauteurLigne(v);
      const besoin = i === lignes.length - 1 ? h + hauteurTotaux : h;
      if (y + besoin > BAS) {
        doc.addPage();
        y = enTeteTableau(MARGE);
      }
      if (i % 2 === 1) doc.rect(MARGE, y, totalW, h).fill('#f4f4f5');
      doc.fillColor(l.mention != null ? '#666' : '#111');
      let x = MARGE;
      for (const c of cols) {
        if (v[c.k]) doc.text(v[c.k], x + 3, y + 3, { width: c.w - 6, align: c.align });
        x += c.w;
      }
      y += h;
    });

    y += 10;
    const largeurTotaux = 330;
    const xTotaux = MARGE + totalW - largeurTotaux;
    totaux.forEach(([libelle, montant], i) => {
      const dernier = i === totaux.length - 1;
      if (dernier) {
        doc.moveTo(xTotaux, y - 2).lineTo(xTotaux + largeurTotaux, y - 2).lineWidth(0.5).strokeColor('#111').stroke();
      }
      doc.fillColor('#111').font(dernier ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
      doc.text(libelle, xTotaux, y + 1, { width: largeurTotaux - 120, lineBreak: false });
      doc.text(montant, xTotaux + largeurTotaux - 120, y + 1, { width: 120, align: 'right', lineBreak: false });
      y += 15;
    });

    // Pied de chaque page. La marge basse est levée le temps de l'écrire :
    // sinon pdfkit ouvrirait une page de plus.
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i);
      const marge = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const yPied = doc.page.height - MARGE - 10;
      doc.font('Helvetica').fontSize(7).fillColor('#666');
      doc.text(`Relevé de compte client · ${nomClient}`, MARGE, yPied, { width: largeur / 2, lineBreak: false });
      doc.text(`Page ${i + 1} / ${pages.count}`, MARGE + largeur / 2, yPied, {
        width: largeur / 2,
        align: 'right',
        lineBreak: false,
      });
      doc.page.margins.bottom = marge;
    }
    doc.end();
  });
}

export class PDFService {
  /**
   * Lignes d'un document de vente.
   *
   * Les quatre documents (facture / devis / BL / avoir) partagent la table
   * unifiée `document_lignes` (043_unified_tiers) discriminée par
   * `document_type`. Les anciennes tables par document (`facture_lignes`,
   * `avoir_lignes`) n'existent plus, et `devis_lignes` /
   * `bon_livraison_lignes` survivent vides — les interroger produisait soit une
   * erreur SQL, soit un PDF sans aucune ligne et un total à 0.
   */
  private async getDocumentLignes(
    documentType: 'facture' | 'devis' | 'bl' | 'avoir',
    documentId: number
  ): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT dl.*, p.nom AS produit_nom, p.reference AS produit_reference
       FROM document_lignes dl
       LEFT JOIN produits p ON dl.produit_id = p.id
       WHERE dl.document_type = $1 AND dl.document_id = $2
       ORDER BY dl.id`,
      [documentType, documentId]
    );
    return rows;
  }

  async generateInvoicePDF(factureId: number): Promise<Buffer> {
    const { rows } = await pool.query(
      `SELECT f.*, t.raison_sociale as client_nom, t.adresse as client_adresse, t.telephone as client_telephone
       FROM factures f LEFT JOIN tiers t ON f.tiers_id = t.id WHERE f.id = $1 AND f.deleted_at IS NULL`,
      [factureId]
    );
    if (!rows[0]) throw businessError(404, 'Facture introuvable');
    const facture = rows[0];

    const lignes = await this.getDocumentLignes('facture', factureId);

    return this.buildDocumentPDF(facture, lignes, 'FACTURE', facture.numero_facture || facture.numero, { type: 'facture' });
  }

  async generateDevisPDF(devisId: number): Promise<Buffer> {
    const { rows } = await pool.query(
      `SELECT d.*, t.raison_sociale as client_nom, t.adresse as client_adresse, t.telephone as client_telephone
       FROM devis d LEFT JOIN tiers t ON d.tiers_id = t.id WHERE d.id = $1 AND d.deleted_at IS NULL`,
      [devisId]
    );
    if (!rows[0]) throw businessError(404, 'Devis introuvable');
    const doc = rows[0];

    const lignes = await this.getDocumentLignes('devis', devisId);

    return this.buildDocumentPDF(doc, lignes, 'DEVIS', doc.numero_devis || doc.numero, { type: 'devis' });
  }

  async generateBLPDF(blId: number): Promise<Buffer> {
    const { rows } = await pool.query(
      `SELECT bl.*, t.raison_sociale as client_nom, t.adresse as client_adresse, t.telephone as client_telephone
       FROM bons_livraison bl LEFT JOIN tiers t ON bl.tiers_id = t.id WHERE bl.id = $1 AND bl.deleted_at IS NULL`,
      [blId]
    );
    if (!rows[0]) throw businessError(404, 'Bon de livraison introuvable');
    const doc = rows[0];

    const lignes = await this.getDocumentLignes('bl', blId);

    return this.buildDocumentPDF(doc, lignes, 'BON DE LIVRAISON', doc.numero_bl || doc.numero, { type: 'bl' });
  }

  async generateAvoirPDF(avoirId: number): Promise<Buffer> {
    const { rows } = await pool.query(
      `SELECT a.*, t.raison_sociale as client_nom, t.adresse as client_adresse, t.telephone as client_telephone
       FROM factures_avoir a LEFT JOIN tiers t ON a.tiers_id = t.id
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [avoirId]
    );
    if (!rows[0]) throw businessError(404, 'Avoir introuvable');
    const doc = rows[0];

    const lignes = await this.getDocumentLignes('avoir', avoirId);

    return this.buildDocumentPDF(doc, lignes, 'AVOIR', doc.numero_avoir || doc.numero, { type: 'avoir' });
  }

  /**
   * Bon de commande fournisseur — le seul document que l'on **envoie** à un
   * fournisseur. Réutilise le gabarit document standard, avec l'en-tête tiers
   * libellé « Fournisseur » et le rappel de la date de livraison prévue.
   */
  async generateCommandePDF(commandeId: number): Promise<Buffer> {
    const { rows } = await pool.query(
      `SELECT c.*, t.raison_sociale AS client_nom, t.adresse AS client_adresse, t.telephone AS client_telephone
       FROM commandes_fournisseur c LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE c.id = $1 AND c.deleted_at IS NULL`,
      [commandeId]
    );
    if (!rows[0]) throw businessError(404, 'Commande introuvable');
    const cmd = rows[0];

    const { rows: lignes } = await pool.query(
      `SELECT cl.*, p.nom AS produit_nom, p.reference AS produit_reference
       FROM commande_lignes cl LEFT JOIN produits p ON cl.produit_id = p.id
       WHERE cl.commande_id = $1 ORDER BY cl.id`,
      [commandeId]
    );

    // Lot 16-B : les six états d'une commande.
    const STATUT_LABELS: Record<string, string> = {
      brouillon: 'Brouillon', envoyee: 'Envoyée', recue_partiel: 'Reçue en partie',
      recue: 'Reçue', soldee: 'Soldée', annulee: 'Annulée',
    };
    const extraInfo: string[] = [
      `Date de commande : ${new Date(cmd.date_commande).toLocaleDateString('fr-FR')}`,
    ];
    if (cmd.date_livraison_prevue) {
      extraInfo.push(
        `Livraison prévue : ${new Date(cmd.date_livraison_prevue).toLocaleDateString('fr-FR')}`
      );
    }
    extraInfo.push(`Statut : ${STATUT_LABELS[cmd.statut] || cmd.statut}`);
    if (cmd.notes) extraInfo.push(`Notes : ${cmd.notes}`);

    return this.buildDocumentPDF(cmd, lignes, 'BON DE COMMANDE', cmd.numero_commande, {
      type: 'commande',
      counterpartyLabel: 'Fournisseur',
      extraInfo,
    });
  }

  /**
   * Reçu de paiement (quittance) — remis au client qui règle une facture.
   * Format compact : un encadré montant + le rappel du solde restant dû.
   */
  async generatePaiementRecuPDF(paiementId: number): Promise<Buffer> {
    const settings = await getSettings();
    const devise = settings.devise || 'FCFA';

    const { rows } = await pool.query(
      `SELECT p.id, p.montant, p.methode_paiement, p.date_paiement, p.reference, p.notes,
              f.numero_facture, f.total AS facture_total, f.montant_paye, f.remaining_due,
              t.raison_sociale AS client_nom, t.adresse AS client_adresse, t.telephone AS client_telephone,
              u.nom_complet AS encaisse_par, u.username AS encaisse_par_username
       FROM paiements p
       JOIN factures f ON f.id = p.facture_id
       LEFT JOIN tiers t ON t.id = f.tiers_id
       LEFT JOIN utilisateurs u ON u.id = p.cree_par
       WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [paiementId]
    );
    if (!rows[0]) throw businessError(404, 'Paiement introuvable');
    const pay = rows[0];

    const METHODE_LABELS: Record<string, string> = {
      espece: 'Espèces', carte: 'Carte bancaire', cheque: 'Chèque', virement: 'Virement',
      mobile_money: 'Mobile Money', orange_money: 'Orange Money', mtn_money: 'MTN Money', wave: 'Wave',
      moov_money: 'Moov Money',
    };
    const fmt = (v: any) => formatNombrePdf(v);

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).font('Helvetica-Bold').text(companyName(settings), { align: 'center' });
      doc.fontSize(9).font('Helvetica');
      if (settings.adresse) doc.text(settings.adresse, { align: 'center' });
      if (settings.telephone) doc.text(`Tél. : ${settings.telephone}`, { align: 'center' });
      // NIF et RCCM chacun s'il est renseigné : le RCCM ne dépend plus du NIF
      // (il disparaissait sans NIF), et plus de « RCCM : - » sans RCCM.
      const identifiants = formatMentionsLegalesPdf({ nif: settings.nif, rc: settings.rc });
      if (identifiants) {
        doc.fontSize(7).text(identifiants, { align: 'center' });
      }
      doc.moveDown(1.5);

      doc.fontSize(14).font('Helvetica-Bold').text('REÇU DE PAIEMENT', { align: 'center' });
      doc.fontSize(9).font('Helvetica').text(`N° ${pay.id}`, { align: 'center' });
      doc.moveDown(1.5);

      doc.fontSize(10).font('Helvetica');
      doc.text(`Reçu de : ${pay.client_nom || '-'}`);
      if (pay.client_adresse) doc.text(`Adresse : ${pay.client_adresse}`);
      if (pay.client_telephone) doc.text(`Tél. : ${pay.client_telephone}`);
      doc.moveDown(1);

      // Encadré montant
      const boxX = 40;
      const boxW = 515;
      let y = doc.y;
      doc.rect(boxX, y, boxW, 44).fill('#f0f0f0');
      doc.fillColor('#111').fontSize(11).font('Helvetica-Bold');
      doc.text('MONTANT REÇU', boxX + 12, y + 8, { width: boxW - 24 });
      doc.fontSize(18);
      doc.text(`${fmt(pay.montant)} ${devise}`, boxX + 12, y + 22, { width: boxW - 24, align: 'right' });
      doc.y = y + 54;

      // Détail
      const rowH = 18;
      const labelW = 200;
      const drawRow = (label: string, value: string, opts?: { bold?: boolean; fill?: string }) => {
        const ry = doc.y;
        if (opts?.fill) { doc.rect(boxX, ry, boxW, rowH).fill(opts.fill); doc.fillColor('#111'); }
        doc.fontSize(9).font(opts?.bold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#111');
        doc.text(label, boxX + 6, ry + 5, { width: labelW });
        doc.text(value, boxX + labelW, ry + 5, { width: boxW - labelW - 12, align: 'right' });
        doc.y = ry + rowH;
      };

      drawRow('Détail du paiement', '', { bold: true, fill: '#f0f0f0' });
      drawRow('Facture payée', pay.numero_facture || '-');
      drawRow('Date du paiement', new Date(pay.date_paiement).toLocaleDateString('fr-FR'), { fill: '#fafafa' });
      drawRow('Mode de paiement', METHODE_LABELS[pay.methode_paiement] || pay.methode_paiement);
      if (pay.reference) drawRow('Référence', pay.reference, { fill: '#fafafa' });
      drawRow('Total de la facture', `${fmt(pay.facture_total)} ${devise}`);
      drawRow('Total payé à ce jour', `${fmt(pay.montant_paye)} ${devise}`, { fill: '#fafafa' });
      drawRow('RESTE À PAYER', `${fmt(pay.remaining_due)} ${devise}`, { bold: true, fill: '#e8f0e8' });

      if (pay.notes) {
        doc.moveDown(1);
        doc.fontSize(9).font('Helvetica').fillColor('#111').text(`Notes : ${pay.notes}`);
      }

      doc.moveDown(2);
      doc.fontSize(9).font('Helvetica').fillColor('#111');
      doc.text(`Encaissé par : ${pay.encaisse_par || pay.encaisse_par_username || '-'}`);

      doc.moveDown(3);
      doc.fontSize(9).text('Signature et cachet', 380, doc.y, { width: 175, align: 'center' });
      doc.moveTo(380, doc.y + 34).lineTo(555, doc.y + 34).stroke('#999');

      doc.fontSize(7).font('Helvetica').fillColor('#666');
      doc.text(`Généré le ${new Date().toLocaleDateString('fr-FR')}`, 40, 780, { align: 'center' });
      doc.end();
    });
  }

  /** Bulletin de paie (payslip) PDF for a single payslip. */
  async generatePayslipPDF(payslipId: number): Promise<Buffer> {
    const settings = await getSettings();
    const devise = settings.devise || 'FCFA';
    const { rows } = await pool.query(
      `SELECT s.*, e.nom_complet, e.matricule, e.poste,
              r.numero AS run_numero, r.periode
       FROM payslips s
       JOIN employes e ON e.id = s.employe_id
       JOIN payroll_runs r ON r.id = s.payroll_run_id
       WHERE s.id = $1`,
      [payslipId]
    );
    if (!rows[0]) throw businessError(404, 'Bulletin introuvable');
    const ps = rows[0];
    const fmt = (v: any) => formatNombrePdf(v);

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Company header
      doc.fontSize(16).font('Helvetica-Bold').text(companyName(settings), { align: 'center' });
      doc.fontSize(9).font('Helvetica');
      if (settings.adresse) doc.text(settings.adresse, { align: 'center' });
      if (settings.telephone) doc.text(`Tél. : ${settings.telephone}`, { align: 'center' });
      doc.moveDown(1);

      doc.fontSize(14).font('Helvetica-Bold').text('BULLETIN DE PAIE', { align: 'center' });
      doc.fontSize(10).font('Helvetica').text(`Période : ${formatMoisPdf(ps.periode)} · Cycle : ${ps.run_numero}`, { align: 'center' });
      doc.moveDown(1);

      // Employee block
      doc.fontSize(9).font('Helvetica');
      doc.text(`Employé : ${ps.nom_complet}`);
      if (ps.matricule) doc.text(`Matricule : ${ps.matricule}`);
      if (ps.poste) doc.text(`Poste : ${ps.poste}`);
      doc.moveDown(1);

      // Detail table
      const startX = 40;
      const labelW = 360;
      const amountW = 115;
      const rowH = 16;
      const drawRow = (label: string, amount: string, opts?: { bold?: boolean; fill?: string }) => {
        let y = doc.y;
        if (y > 740) { doc.addPage(); y = doc.y; }
        if (opts?.fill) { doc.rect(startX, y, labelW + amountW, rowH).fill(opts.fill); doc.fill('#111'); }
        doc.font(opts?.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#111');
        doc.text(label, startX + 4, y + 4, { width: labelW - 8, align: 'left' });
        doc.text(amount, startX + labelW, y + 4, { width: amountW - 4, align: 'right' });
        doc.y = y + rowH;
      };

      drawRow('Désignation', `Montant (${devise})`, { bold: true, fill: '#f0f0f0' });
      drawRow('Salaire de base', fmt(ps.salaire_base));
      drawRow('Commissions', fmt(ps.commissions), { fill: '#fafafa' });
      drawRow('Primes', fmt(ps.primes));
      drawRow('Salaire brut', fmt(ps.salaire_brut), { bold: true, fill: '#f0f0f0' });
      drawRow('Retenue CNPS', `- ${fmt(ps.retenue_cnps)}`, { fill: '#fafafa' });
      drawRow('Retenue ITS', `- ${fmt(ps.retenue_its)}`);
      drawRow('Autres retenues',`- ${fmt(ps.deductions)}`, { fill: '#fafafa' });
      drawRow('NET À PAYER', `${fmt(ps.salaire_net)} ${devise}`, { bold: true, fill: '#e8f0e8' });
      if (Number(ps.cotisations_patronales) > 0) {
        drawRow('Charges patronales (employeur)', fmt(ps.cotisations_patronales));
      }

      doc.moveDown(1.5);
      doc.fontSize(9).font('Helvetica').fillColor('#111');
      const statutLabel = ps.statut === 'paye' ? 'Payé' : 'En attente';
      doc.text(`Statut : ${statutLabel}`);
      if (ps.methode_paiement) doc.text(`Mode de paiement : ${ps.methode_paiement}`);
      if (ps.date_paiement) doc.text(`Date de paiement : ${new Date(ps.date_paiement).toLocaleDateString('fr-FR')}`);

      doc.moveDown(2);
      doc.fontSize(7).font('Helvetica').fillColor('#666');
      doc.text(`Généré le ${new Date().toLocaleDateString('fr-FR')}`, { align: 'center' });
      doc.end();
    });
  }

  // Lot 22-A : PDF du grand livre, de la balance, du plan comptable, du
  // bilan et du compte de résultat retirés avec l'écran Comptabilité.

  /**
   * Relevé de compte client (lot 27-B1) : 404 pour un contact inconnu, 422
   * `RELEVE_SANS_MOUVEMENT_CLIENT` pour un contact qui n'est pas client et n'a
   * aucun mouvement client (un fournisseur seul : son relevé est l'affaire du
   * lot 27-B2) — la fiche contact n'offre le bouton qu'à ceux qui en ont un.
   */
  async generateRelevePDF(tiersId: number, from?: string, to?: string): Promise<Buffer> {
    const { tiersService } = await import('./TiersService');
    const releve = await tiersService.getReleveDetaille(tiersId, { from, to });
    if (!releve) throw businessError(404, 'Contact introuvable');
    // Un client sans mouvement reçoit un relevé vide (« Aucun mouvement ») ; un
    // contact qui n'est pas client et n'a aucun mouvement client n'en a pas.
    if (!releve.a_des_mouvements && !releve.tiers?.est_client) {
      throw businessError(
        422,
        `${releve.tiers?.raison_sociale || 'Ce contact'} n’a aucun mouvement client : il n’y a rien à porter sur un relevé client.`,
        'RELEVE_SANS_MOUVEMENT_CLIENT'
      );
    }
    const settings = await getSettings();
    return relevePdf(releve, settings, { edition: new Date() });
  }

  private async buildDocumentPDF(
    header: any,
    lignes: any[],
    title: string,
    numero: string,
    /**
     * `counterpartyLabel` : « Client » pour les documents de vente, « Fournisseur »
     * pour un bon de commande. `extraInfo` : lignes libres sous le bloc tiers.
     */
    options: { type: DocumentVente; counterpartyLabel?: string; extraInfo?: string[] }
  ): Promise<Buffer> {
    const counterpartyLabel = options.counterpartyLabel || 'Client';
    const type = options.type;
    const lignesPdf = lignes.map((l) => lignePourPdf(l, type));
    const totaux = totauxPourPdf(header, lignesPdf, type);
    const settings = await getSettings();
    const devise = settings.devise || 'FCFA';

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Header
      let logoRendered = false;
      const logoUrl = settings.logo_url;
      if (logoUrl && logoUrl.startsWith('data:image/')) {
        try {
          const base64Data = logoUrl.split(';base64,').pop();
          if (base64Data) {
            const buffer = Buffer.from(base64Data, 'base64');
            doc.image(buffer, 40, 40, { fit: [120, 50] });
            logoRendered = true;
          }
        } catch (err) {
          console.error('Erreur lors du décodage du logo PDF:', err);
        }
      }

      if (logoRendered) {
        doc.fontSize(16).font('Helvetica-Bold').text(companyName(settings), 200, 40, { align: 'right', width: 355 });
        doc.fontSize(9).font('Helvetica');
        let currentY = doc.y;
        if (settings.adresse) {
          doc.text(settings.adresse, 200, currentY, { align: 'right', width: 355 });
          currentY = doc.y;
        }
        if (settings.telephone) {
          doc.text(`Tél. : ${settings.telephone}`, 200, currentY, { align: 'right', width: 355 });
          currentY = doc.y;
        }
        const mentions = formatMentionsLegalesPdf(settings);
        if (mentions) {
          doc.fontSize(7).text(mentions, 200, currentY, { align: 'right', width: 355 });
        }
        doc.y = Math.max(doc.y, 100);
      } else {
        doc.fontSize(18).font('Helvetica-Bold').text(companyName(settings), { align: 'center' });
        doc.fontSize(10).font('Helvetica');
        if (settings.adresse) doc.text(settings.adresse, { align: 'center' });
        if (settings.telephone) doc.text(`Tél. : ${settings.telephone}`, { align: 'center' });
        const mentions = formatMentionsLegalesPdf(settings);
        if (mentions) doc.fontSize(8).text(mentions, { align: 'center' });
      }
      doc.moveDown(1);

      // Title
      doc.fontSize(14).font('Helvetica-Bold').text(`${title} N° ${numero}`, { align: 'center' });
      doc.moveDown(0.5);

      // Lot 27-A : un document annulé le dit en tête, en toutes lettres.
      if (totaux.bandeau) {
        const yBandeau = doc.y;
        doc.rect(40, yBandeau, 515, 22).fill('#b91c1c');
        doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold');
        doc.text(totaux.bandeau, 40, yBandeau + 6, { width: 515, align: 'center' });
        doc.fillColor('#111');
        doc.x = 40;
        doc.y = yBandeau + 30;
      }

      // Bloc tiers (client ou fournisseur selon le document)
      if (header.client_nom) {
        doc.fontSize(9).font('Helvetica');
        doc.text(`${counterpartyLabel} : ${header.client_nom}`, { continued: false });
        if (header.client_adresse) doc.text(`Adresse : ${header.client_adresse}`);
        if (header.client_telephone) doc.text(`Tél. : ${header.client_telephone}`);
        doc.moveDown(0.5);
      }

      if (options.extraInfo?.length) {
        doc.fontSize(9).font('Helvetica');
        options.extraInfo.forEach((line) => doc.text(line));
        doc.moveDown(0.5);
      }

      // Table
      const tableTop = doc.y;
      const colWidths = [30, 200, 60, 70, 70, 70];
      const totalWidth = colWidths.reduce((a, b) => a + b, 0);

      doc.fontSize(8).font('Helvetica-Bold');
      let y = tableTop;
      doc.rect(40, y, totalWidth, 16).fill('#f0f0f0');
      doc.fill('#111');
      ['#', 'Produit', type === 'bl' ? 'Qté livrée' : 'Qté', 'PU', 'Remise', 'Total'].forEach((col, i) => {
        const x = 40 + colWidths.slice(0, i).reduce((a, b) => a + b, 0);
        doc.text(col, x + 2, y + 4, { width: colWidths[i], align: 'left' });
      });
      doc.y = y + 18;

      doc.font('Helvetica').fontSize(8);
      lignes.forEach((ligne, index) => {
        y = doc.y;
        if (y > 740) {
          doc.addPage();
          y = doc.y;
        }
        const l = lignesPdf[index];
        const values = [
          String(index + 1),
          ligne.produit_nom || ligne.description || '-',
          formatNombrePdf(l.quantite),
          formatNombrePdf(l.prix),
          // Lot 27-A : la colonne lisait `ligne.remise`, qui n'existe pas : toujours « - ».
          l.remise > 0 ? `-${formatNombrePdf(l.remise)}${l.pct > 0 ? ` (${formatNombrePdf(l.pct)} %)` : ''}` : '-',
          formatNombrePdf(l.montant),
        ];
        if (index % 2 === 0) {
          doc.rect(40, y, totalWidth, 14).fill('#fafafa');
          doc.fill('#111');
        }
        let x = 40;
        values.forEach((val, i) => {
          doc.text(val, x + 2, y + 3, { width: colWidths[i], align: 'left' });
          x += colWidths[i];
        });
        doc.y = y + 14;
      });

      // Totaux enregistrés (lot 27-A) : libellé à gauche, montant à droite,
      // jamais « Total : 1 181 000 / FCFA » coupé sur deux lignes.
      doc.moveDown(1);
      for (const t of totaux.lignes) {
        if (doc.y > 760) doc.addPage();
        const yTotal = doc.y;
        doc.fontSize(t.fort ? 10 : 9).font(t.fort ? 'Helvetica-Bold' : 'Helvetica');
        doc.text(t.libelle, 260, yTotal, { width: 170, align: 'right' });
        doc.text(`${formatNombrePdf(t.valeur)} ${devise}`, 435, yTotal, { width: 120, align: 'right' });
        doc.x = 40;
        doc.y = yTotal + (t.fort ? 15 : 13);
      }

      // Footer
      doc.moveDown(2);
      doc.fontSize(7).font('Helvetica').fillColor('#666');
      doc.text(`Généré le ${new Date().toLocaleDateString('fr-FR')}`, { align: 'center' });

      doc.end();
    });
  }
}

export const pdfService = new PDFService();
