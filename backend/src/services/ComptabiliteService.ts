import pool from '../db/connection';
import { roundMoney } from './PricingService';

/** Une ligne de la prévision : une pièce, son jour et ce qu'elle fera bouger. */
export interface LignePrevision {
  type: 'facture' | 'facture_fournisseur' | 'commande' | 'paie';
  document_id: number;
  reference: string;
  tiers_nom: string | null;
  /** Échéance (facture), livraison prévue (commande), fin de période (paie). */
  echeance: string | null;
  /** Jours depuis aujourd'hui ; une pièce en retard ou sans date tombe au jour 0. */
  jour: number;
  en_retard: boolean;
  /** Reste dû de la pièce. */
  montant_brut: number;
  /** Part couverte par les acomptes ou avoirs déjà en main (plus anciennes échéances d'abord). */
  deduit: number;
  /** Ce qui entrera ou sortira vraiment : brut − déduit. */
  montant: number;
}

export class ComptabiliteService {
  // Lot 22-A : la saisie libre d'une pièce (`enregistrerPiece`) et le
  // grand-livre par compte (`getGrandLivre`) sont retirés avec l'écran
  // Comptabilité. Le journal sera recalculé (22-C à 22-E) puis exporté pour le
  // cabinet (22-H).

  // NOTE: the former app-level auto-posting helpers (ecrituresFromFacture/
  // Paiement/Depense) were removed — they had zero callers and duplicated the
  // DB triggers that are the single source of journal entries (see migration 072).

  // ========== TRÉSORERIE PRÉVISIONNELLE ==========

  /**
   * Lot 21-A — les prévisions disent vrai. Sur `jours` jours à partir
   * d'aujourd'hui, **jour N compris** (« 30 jours » contient l'échéance J+30) :
   *
   * À encaisser : chaque facture client vivante qui reste due. Une facture en
   * retard (échéance passée, ou sans échéance et facturée avant aujourd'hui)
   * tombe au jour 0 et porte `en_retard`. Les acomptes et avoirs que le client
   * a déjà en main (`soldes_clients`) sont déduits de ses échéances, plus
   * anciennes d'abord : avec un horizon qui couvre toutes ses factures, le
   * total est le « Reste à encaisser » de l'accueil et de « Crédit clients ».
   *
   * À payer : factures fournisseur vivantes qui restent dues (même règle),
   * commandes envoyées ou reçues en partie qui n'ont encore aucune facture
   * (lot 16-A : une commande n'est pas une dette, mais elle en annonce une —
   * comptée une fois, par sa facture dès qu'elle existe), paies validées pas
   * encore payées (à la fin de leur période). Les acomptes fournisseur
   * disponibles sont déduits, plus anciennes échéances d'abord. Une commande
   * en brouillon n'est pas comptée.
   *
   * Les dépenses n'y sont plus (lot 09-D absorbé) : une dépense est saisie le
   * jour où l'argent sort, elle n'est jamais « prévue ».
   *
   * `echeancier` : semaines de 7 jours à partir d'aujourd'hui (la dernière
   * peut être plus courte) ; elles somment exactement aux totaux. Les jours
   * viennent de PostgreSQL (CURRENT_DATE) : le fuseau du serveur ne déplace
   * pas une pièce d'une semaine à l'autre.
   */
  async getTresoreriePrevisionnelle(jours: number = 90): Promise<{
    horizon: number;
    aujourd_hui: string;
    echeancier: {
      debut: string; fin: string; date_debut: string; date_fin: string;
      encaissements: number; decaissements: number; solde: number;
    }[];
    encaissements: LignePrevision[];
    decaissements: LignePrevision[];
    total_encaissements: number;
    total_decaissements: number;
    retard_encaissements: number;
    retard_decaissements: number;
    a_deduire_encaissements: number;
    a_deduire_decaissements: number;
  }> {
    const horizon = Math.min(366, Math.max(1, Math.trunc(Number(jours) || 90)));

    const { rows: [{ today }] } = await pool.query(
      `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today`
    );

    // Déduction des avances, plus anciennes échéances d'abord, par contact :
    // part couverte = min(reste, max(avance − déjà couvert avant, 0)).
    const DEDUCTION = `
      LEAST(p.brut, GREATEST(p.avance - p.avant, 0))`;

    const { rows: encRows } = await pool.query(
      `WITH dues AS (
         SELECT f.id, f.numero_facture AS reference, f.tiers_id, t.raison_sociale AS tiers_nom,
                f.date_echeance AS echeance, f.date_facture,
                f.remaining_due::numeric AS brut,
                COALESCE(f.date_echeance, f.date_facture::date) < CURRENT_DATE AS en_retard,
                GREATEST(COALESCE(f.date_echeance, f.date_facture::date) - CURRENT_DATE, 0) AS jour,
                -- R2-04 : l'avance couvre d'abord l'échéance réelle la plus ancienne
                -- (deux factures en retard tombent toutes deux au jour 0).
                COALESCE(f.date_echeance, f.date_facture::date) AS date_effet
           FROM factures f
           LEFT JOIN tiers t ON t.id = f.tiers_id
          WHERE f.statut <> 'annulee'
            AND f.deleted_at IS NULL
            AND f.remaining_due > 0
            AND COALESCE(f.date_echeance, f.date_facture::date) <= CURRENT_DATE + $1::int
       ),
       p AS (
         SELECT d.*,
                COALESCE(SUM(d.brut) OVER (
                  PARTITION BY d.tiers_id ORDER BY d.date_effet, d.date_facture, d.id
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS avant,
                GREATEST(COALESCE(s.acomptes_disponibles, 0) + COALESCE(s.avoirs_disponibles, 0), 0) AS avance
           FROM dues d
           LEFT JOIN soldes_clients s ON s.tiers_id = d.tiers_id
       )
       SELECT 'facture' AS type, p.id AS document_id, p.reference, p.tiers_nom,
              to_char(p.echeance, 'YYYY-MM-DD') AS echeance, p.jour::int AS jour, p.en_retard,
              p.brut AS montant_brut, ${DEDUCTION} AS deduit, p.brut - ${DEDUCTION} AS montant
         FROM p
        ORDER BY p.jour, p.date_effet, p.date_facture, p.id`,
      [horizon]
    );

    const { rows: decRows } = await pool.query(
      `WITH items AS (
         SELECT 'facture_fournisseur'::text AS type, ff.id AS document_id,
                ff.numero_facture_interne AS reference, ff.tiers_id, t.raison_sociale AS tiers_nom,
                ff.date_echeance AS echeance,
                GREATEST(ff.total - COALESCE(ff.montant_paye, 0), 0)::numeric AS brut,
                COALESCE(ff.date_echeance, ff.date_facture) < CURRENT_DATE AS en_retard,
                GREATEST(COALESCE(ff.date_echeance, ff.date_facture) - CURRENT_DATE, 0) AS jour,
                COALESCE(ff.date_echeance, ff.date_facture) AS date_effet,
                ff.date_facture::timestamp AS ordre
           FROM factures_fournisseur ff
           LEFT JOIN tiers t ON t.id = ff.tiers_id
          WHERE ff.statut <> 'annulee'
            AND ff.total - COALESCE(ff.montant_paye, 0) > 0
            AND COALESCE(ff.date_echeance, ff.date_facture) <= CURRENT_DATE + $1::int
         UNION ALL
         SELECT 'commande', c.id, c.numero_commande, c.tiers_id, t.raison_sociale,
                c.date_livraison_prevue,
                COALESCE(c.sous_total, 0)::numeric,
                COALESCE(c.date_livraison_prevue < CURRENT_DATE, false),
                GREATEST(COALESCE(c.date_livraison_prevue - CURRENT_DATE, 0), 0),
                COALESCE(c.date_livraison_prevue, CURRENT_DATE),
                c.date_commande
           FROM commandes_fournisseur c
           LEFT JOIN tiers t ON t.id = c.tiers_id
          WHERE c.statut IN ('envoyee', 'recue_partiel')
            AND c.deleted_at IS NULL
            AND COALESCE(c.sous_total, 0) > 0
            AND NOT EXISTS (SELECT 1 FROM factures_fournisseur ff
                             WHERE ff.commande_id = c.id AND ff.statut <> 'annulee')
            AND COALESCE(c.date_livraison_prevue, CURRENT_DATE) <= CURRENT_DATE + $1::int
         UNION ALL
         SELECT 'paie', pr.id, pr.numero, NULL::int, 'Paie ' || pr.periode,
                pr.date_fin, COALESCE(pr.total_net, 0)::numeric,
                pr.date_fin < CURRENT_DATE,
                GREATEST(pr.date_fin - CURRENT_DATE, 0),
                pr.date_fin,
                pr.date_fin::timestamp
           FROM payroll_runs pr
          WHERE pr.statut = 'valide'
            AND COALESCE(pr.total_net, 0) > 0
            AND pr.date_fin <= CURRENT_DATE + $1::int
       ),
       avances AS (
         SELECT af.tiers_id, SUM(af.montant_restant) AS avance
           FROM acomptes_fournisseur af
          WHERE af.statut IN ('disponible', 'partiellement_utilise')
            AND af.deleted_at IS NULL
            AND af.montant_restant > 0
          GROUP BY af.tiers_id
       ),
       p AS (
         SELECT i.*,
                CASE WHEN i.tiers_id IS NULL THEN 0 ELSE COALESCE(SUM(i.brut) OVER (
                  PARTITION BY i.tiers_id ORDER BY i.date_effet, i.ordre, i.type, i.document_id
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) END AS avant,
                CASE WHEN i.tiers_id IS NULL THEN 0 ELSE COALESCE(a.avance, 0) END AS avance
           FROM items i
           LEFT JOIN avances a ON a.tiers_id = i.tiers_id
       )
       SELECT p.type, p.document_id, p.reference, p.tiers_nom,
              to_char(p.echeance, 'YYYY-MM-DD') AS echeance, p.jour::int AS jour, p.en_retard,
              p.brut AS montant_brut, ${DEDUCTION} AS deduit, p.brut - ${DEDUCTION} AS montant
         FROM p
        ORDER BY p.jour, p.date_effet, p.ordre, p.type, p.document_id`,
      [horizon]
    );

    const versLigne = (r: any): LignePrevision => ({
      type: r.type,
      document_id: Number(r.document_id),
      reference: r.reference,
      tiers_nom: r.tiers_nom ?? null,
      echeance: r.echeance ?? null,
      jour: Number(r.jour),
      en_retard: r.en_retard === true,
      montant_brut: roundMoney(Number(r.montant_brut)),
      deduit: roundMoney(Number(r.deduit)),
      montant: roundMoney(Number(r.montant)),
    });
    const toutesEnc = encRows.map(versLigne);
    const toutesDec = decRows.map(versLigne);
    // Une pièce que les avances couvrent en entier n'apporte ni ne coûte
    // d'argent : elle ne figure que dans « à déduire ».
    const encaissements = toutesEnc.filter((l) => l.montant > 0);
    const decaissements = toutesDec.filter((l) => l.montant > 0);

    // Semaines de 7 jours, jours 0 à horizon compris.
    const nbJours = horizon + 1;
    const weeks = Math.ceil(nbJours / 7);
    const enc = new Array<number>(weeks).fill(0);
    const dec = new Array<number>(weeks).fill(0);
    const weekOf = (l: LignePrevision) => Math.min(weeks - 1, Math.floor(l.jour / 7));
    for (const l of encaissements) enc[weekOf(l)] += l.montant;
    for (const l of decaissements) dec[weekOf(l)] += l.montant;

    const [y, m, d] = String(today).split('-').map(Number);
    const dayUtc = (offset: number) => new Date(Date.UTC(y, m - 1, d + offset));
    const iso = (date: Date) => date.toISOString().slice(0, 10);
    const label = (date: Date) => date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });

    const echeancier = [];
    for (let w = 0; w < weeks; w++) {
      const debut = dayUtc(w * 7);
      const fin = dayUtc(Math.min(w * 7 + 6, horizon));
      const e = roundMoney(enc[w]);
      const s = roundMoney(dec[w]);
      echeancier.push({
        debut: label(debut),
        fin: label(fin),
        date_debut: iso(debut),
        date_fin: iso(fin),
        encaissements: e,
        decaissements: s,
        solde: roundMoney(e - s),
      });
    }

    const somme = (rows: LignePrevision[], key: 'montant' | 'deduit') =>
      roundMoney(rows.reduce((t, r) => t + r[key], 0));

    return {
      horizon,
      aujourd_hui: String(today),
      echeancier,
      encaissements,
      decaissements,
      total_encaissements: somme(encaissements, 'montant'),
      total_decaissements: somme(decaissements, 'montant'),
      retard_encaissements: somme(encaissements.filter((l) => l.en_retard), 'montant'),
      retard_decaissements: somme(decaissements.filter((l) => l.en_retard), 'montant'),
      a_deduire_encaissements: somme(toutesEnc, 'deduit'),
      a_deduire_decaissements: somme(toutesDec, 'deduit'),
    };
  }
}

export const comptabiliteService = new ComptabiliteService();
