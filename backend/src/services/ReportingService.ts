import pool from '../db/connection';

export type ReceivableBucket = 'all' | 'moins_30_jours' | 'entre_30_60_jours' | 'plus_60_jours';

export interface ReceivablesAgingOptions {
  search?: string;
  minAmount?: number;
  bucket?: ReceivableBucket;
  locationId?: number;
  page?: number;
  limit?: number;
}

export interface ReceivablesAgingResult {
  data: any[];
  total: number;
  montantTotal: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Mois en cours en plage (index utilisable), jamais en `EXTRACT`. */
const MOIS_EN_COURS = (col: string) =>
  `${col} >= date_trunc('month', CURRENT_DATE) AND ${col} < date_trunc('month', CURRENT_DATE) + INTERVAL '1 month'`;

/**
 * Lot 05-D : chiffre d'affaires et marge se lisent dans la vue
 * `ventes_nettes` (migration 138) — lignes de facture moins lignes d'avoir,
 * chaque avoir daté de son jour, une ligne d'en-tête par pièce pour l'écart
 * total − Σ lignes. `jour` est une date : jours entiers, bornes comprises
 * (lot 23-A : `BETWEEN` sur `date_facture`, une date-heure, oubliait toute la
 * journée de fin).
 */
const PERIODE_VENTES = 'v.jour >= $1::date AND v.jour <= $2::date';
/** Factures comptées (un avoir n'est pas une vente de plus). */
const NOMBRE_FACTURES = `COUNT(DISTINCT v.piece_id) FILTER (WHERE v.origine = 'facture')`;
/** Taux de marge ; sans objet (NULL) quand le chiffre d'affaires net est nul ou négatif. */
const TAUX_MARGE = `CASE WHEN SUM(v.montant) > 0 THEN ROUND(SUM(v.montant - v.cout) / SUM(v.montant) * 100, 2) END`;
/**
 * Catégorie d'une ligne de vente : celle du produit. Un avoir sans article
 * (geste commercial) et l'écart d'en-tête (remise sur le total d'une facture
 * d'avant le lot 03-B) ont la leur : Σ catégories = chiffre d'affaires.
 */
const CATEGORIE_VENTE = `CASE WHEN v.ligne_id IS NULL THEN 'Remises sur le total'
              WHEN v.produit_id IS NULL AND v.origine = 'avoir' THEN 'Avoirs sans article'
              ELSE COALESCE(p.categorie, 'Sans catégorie') END`;

/**
 * Lots 15-D et 12-F : la démarque — ce qui sort du stock ou y entre sans vente
 * ni achat : une perte (casse, vol, périmé, consommation, don, manquant d'un
 * transfert), une correction motivée (erreur, article retrouvé) et un écart
 * d'inventaire (motif `inventaire`). Seule définition, lue par le compte de
 * résultat (« Pertes et écarts », « Marge après pertes ») et par le rapport
 * « Pertes et écarts ». Un ajustement sans motif n'en est pas : stock initial
 * d'un produit, annulation d'un retour approuvé, et les corrections d'avant le
 * lot 12-D/1 (qui n'avaient pas de motif). Valeur : celle du mouvement, figée à
 * son écriture (lot 15-C, signée : négative pour une sortie) ; un mouvement
 * d'avant 15-C n'en a pas (compté à part, `sans_valeur`).
 */
export const DEMARQUE_SQL = `(m.type_mouvement = 'perte' OR (m.type_mouvement = 'ajustement' AND m.motif_code IS NOT NULL))`;
/** Jours entiers, bornes comprises : `date_mouvement` est une date-heure (le piège du lot 23-A). */
const PERIODE_MOUVEMENT = `m.date_mouvement >= $1::date AND m.date_mouvement < $2::date + 1`;

/** Manquants (sorties, négatifs), surplus (entrées) et net d'un groupe de mouvements. */
export interface Demarque {
  mouvements: number;
  manquants: number;
  surplus: number;
  net: number;
}

export interface PertesRapport {
  totaux: Demarque & { quantite_manquante: number; quantite_surplus: number; sans_valeur: number };
  par_motif: Array<Demarque & { motif: string }>;
  par_emplacement: Array<Demarque & { location_id: number | null; emplacement: string }>;
  par_mois: Array<{ mois: string; manquants: number; surplus: number; net: number }>;
  par_produit: Array<
    Demarque & { produit_id: number; produit: string; reference: string | null; quantite_manquante: number; quantite_surplus: number }
  >;
  par_auteur: Array<Demarque & { utilisateur_id: number | null; auteur: string }>;
  plus_grosse_perte: { produit: string; emplacement: string; manquants: number } | null;
  lignes: Array<{
    id: number;
    date: string;
    produit_id: number;
    produit: string;
    reference: string | null;
    location_id: number | null;
    emplacement: string | null;
    type: string;
    motif: string;
    quantite: number;
    cout_unitaire: number | null;
    valeur: number | null;
    piece: string | null;
    raison: string | null;
    auteur: string | null;
    compteurs: string | null;
  }>;
}

const nombreOuNul = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const demarque = <T extends Record<string, unknown>>(row: T) => ({
  ...row,
  mouvements: Number(row.mouvements),
  manquants: Number(row.manquants),
  surplus: Number(row.surplus),
  net: Number(row.net),
});

export class ReportingService {
  /**
   * Profit & Loss summary for a date range
   */
  async getPnL(dateDebut: string, dateFin: string): Promise<any> {
    const { rows } = await pool.query(
      `SELECT
        COALESCE(SUM(v.montant), 0) AS chiffre_affaires,
        COALESCE(SUM(v.cout), 0) AS cout_ventes,
        COALESCE(SUM(v.montant - v.cout), 0) AS marge_brute,
        ${TAUX_MARGE} AS marge_pourcentage,
        ${NOMBRE_FACTURES} AS nombre_factures,
        COALESCE(SUM(v.quantite), 0) AS produits_vendus,
        -- Ce qui fait le net : ventes de la période, avoirs de la période.
        COALESCE(SUM(v.montant) FILTER (WHERE v.origine = 'facture'), 0) AS ventes,
        -COALESCE(SUM(v.montant) FILTER (WHERE v.origine = 'avoir'), 0) AS avoirs,
        COUNT(DISTINCT v.piece_id) FILTER (WHERE v.origine = 'avoir') AS nombre_avoirs,
        -- Lot 15-D : la démarque de la période (négative quand on a perdu) et
        -- la marge qui reste après elle. La marge brute ne bouge pas.
        d.pertes_ecarts,
        COALESCE(SUM(v.montant - v.cout), 0) + d.pertes_ecarts AS marge_apres_pertes
       FROM (SELECT COALESCE(SUM(m.valeur), 0) AS pertes_ecarts
               FROM mouvements_stock m
              WHERE ${DEMARQUE_SQL} AND ${PERIODE_MOUVEMENT}) d
       LEFT JOIN ventes_nettes v ON ${PERIODE_VENTES}
       GROUP BY d.pertes_ecarts`,
      [dateDebut, dateFin]
    );
    return rows[0];
  }

  /**
   * Lots 15-D et 12-F : « Pertes et écarts » d'une période (un emplacement ou
   * tous) — manquants et surplus séparés, par motif, emplacement, mois,
   * produit et auteur du mouvement, la plus grosse perte (produit à un
   * emplacement), puis chaque mouvement (export), avec qui a compté la ligne
   * quand il vient d'un inventaire. Valeur au coût figé du mouvement (15-C).
   */
  async getPertes(dateDebut: string, dateFin: string, locationId: number | null): Promise<PertesRapport> {
    const base = `
      WITH d AS (
        SELECT m.id, m.date_mouvement, m.produit_id, m.location_id, m.type_mouvement, m.motif_code,
               m.quantite, m.cout_unitaire, m.valeur, m.reference_liee, m.raison, m.utilisateur_id,
               CASE WHEN m.quantite < 0 THEN m.valeur END AS v_manquant,
               CASE WHEN m.quantite > 0 THEN m.valeur END AS v_surplus
          FROM mouvements_stock m
         WHERE ${DEMARQUE_SQL} AND ${PERIODE_MOUVEMENT}
           AND ($3::int IS NULL OR m.location_id = $3::int)
      )`;
    const agregats = `
      COUNT(*)::int AS mouvements,
      COALESCE(SUM(d.v_manquant), 0) AS manquants,
      COALESCE(SUM(d.v_surplus), 0) AS surplus,
      COALESCE(SUM(d.valeur), 0) AS net`;
    const quantites = `
      COALESCE(SUM(-d.quantite) FILTER (WHERE d.quantite < 0), 0)::int AS quantite_manquante,
      COALESCE(SUM(d.quantite) FILTER (WHERE d.quantite > 0), 0)::int AS quantite_surplus`;
    const params = [dateDebut, dateFin, locationId];

    const [totaux, parMotif, parEmplacement, parMois, parProduit, parAuteur, plusGrosse, lignes] = await Promise.all([
      pool.query(
        `${base} SELECT ${agregats}, ${quantites}, COUNT(*) FILTER (WHERE d.valeur IS NULL)::int AS sans_valeur FROM d`,
        params
      ),
      pool.query(
        `${base} SELECT COALESCE(d.motif_code, 'sans_motif') AS motif, ${agregats}
           FROM d GROUP BY 1 ORDER BY net, motif`,
        params
      ),
      pool.query(
        `${base} SELECT d.location_id, COALESCE(sl.nom, 'Emplacement inconnu') AS emplacement, ${agregats}
           FROM d LEFT JOIN stock_locations sl ON sl.id = d.location_id
          GROUP BY d.location_id, sl.nom ORDER BY net, emplacement`,
        params
      ),
      pool.query(
        `${base} SELECT to_char(date_trunc('month', d.date_mouvement), 'YYYY-MM') AS mois, ${agregats}
           FROM d GROUP BY 1 ORDER BY 1`,
        params
      ),
      pool.query(
        `${base} SELECT d.produit_id, p.nom AS produit, p.reference, ${quantites}, ${agregats}
           FROM d JOIN produits p ON p.id = d.produit_id
          GROUP BY d.produit_id, p.nom, p.reference ORDER BY net, produit`,
        params
      ),
      pool.query(
        `${base} SELECT d.utilisateur_id, COALESCE(u.nom_complet, u.username, 'Non renseigné') AS auteur, ${agregats}
           FROM d LEFT JOIN utilisateurs u ON u.id = d.utilisateur_id
          GROUP BY d.utilisateur_id, u.nom_complet, u.username ORDER BY net, auteur`,
        params
      ),
      pool.query(
        `${base} SELECT p.nom AS produit, COALESCE(sl.nom, 'Emplacement inconnu') AS emplacement, SUM(d.v_manquant) AS manquants
           FROM d JOIN produits p ON p.id = d.produit_id
           LEFT JOIN stock_locations sl ON sl.id = d.location_id
          WHERE d.v_manquant < 0
          GROUP BY d.produit_id, p.nom, d.location_id, sl.nom
          ORDER BY manquants, produit LIMIT 1`,
        params
      ),
      pool.query(
        `${base} SELECT d.id, d.date_mouvement AS date, d.produit_id, p.nom AS produit, p.reference,
                d.location_id, sl.nom AS emplacement, d.type_mouvement AS type,
                COALESCE(d.motif_code, 'sans_motif') AS motif, d.quantite, d.cout_unitaire, d.valeur,
                d.reference_liee AS piece, d.raison, COALESCE(u.nom_complet, u.username) AS auteur,
                (SELECT string_agg(DISTINCT COALESCE(cu.nom_complet, cu.username, 'Compte supprimé'), ', ')
                   FROM inventaire_lignes il
                   JOIN inventaire_comptages c ON c.ligne_id = il.id
                   LEFT JOIN utilisateurs cu ON cu.id = c.utilisateur_id
                  WHERE il.mouvement_id = d.id) AS compteurs
           FROM d
           JOIN produits p ON p.id = d.produit_id
           LEFT JOIN stock_locations sl ON sl.id = d.location_id
           LEFT JOIN utilisateurs u ON u.id = d.utilisateur_id
          ORDER BY d.date_mouvement DESC, d.id DESC`,
        params
      ),
    ]);

    const t = totaux.rows[0];
    const grosse = plusGrosse.rows[0];
    return {
      totaux: {
        ...demarque(t),
        quantite_manquante: Number(t.quantite_manquante),
        quantite_surplus: Number(t.quantite_surplus),
        sans_valeur: Number(t.sans_valeur),
      },
      par_motif: parMotif.rows.map(demarque),
      par_emplacement: parEmplacement.rows.map(demarque),
      par_mois: parMois.rows.map((r) => ({
        mois: r.mois,
        manquants: Number(r.manquants),
        surplus: Number(r.surplus),
        net: Number(r.net),
      })),
      par_produit: parProduit.rows.map((r) => ({
        ...demarque(r),
        quantite_manquante: Number(r.quantite_manquante),
        quantite_surplus: Number(r.quantite_surplus),
      })),
      par_auteur: parAuteur.rows.map(demarque),
      plus_grosse_perte: grosse ? { produit: grosse.produit, emplacement: grosse.emplacement, manquants: Number(grosse.manquants) } : null,
      lignes: lignes.rows.map((r) => ({
        ...r,
        quantite: Number(r.quantite),
        cout_unitaire: nombreOuNul(r.cout_unitaire),
        valeur: nombreOuNul(r.valeur),
      })),
    };
  }

  /**
   * « Crédit clients » (Relances) : qui doit quoi.
   *
   * Lot 04-A : le montant dû est le solde du client (`soldes_clients`) :
   * factures dues moins ses acomptes et avoirs pas encore utilisés
   * (`a_deduire`). Un client que son avance couvre n'apparaît pas ; le
   * montant minimum porte sur ce net. Les tranches d'ancienneté restent celles
   * des factures dues (brutes : c'est l'âge d'une facture qui décide d'une
   * relance). Une boutique choisie : ses factures dues, sans déduction (une
   * avance vaut pour toutes les boutiques).
   */
  async getReceivablesAging(options: ReceivablesAgingOptions = {}): Promise<ReceivablesAgingResult> {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.max(1, options.limit ?? 20);
    const search = options.search?.trim() || null;
    const minAmount = Math.max(0, options.minAmount ?? 0);
    const bucket = options.bucket ?? 'all';
    const locationId = options.locationId ?? null;
    const offset = (page - 1) * limit;

    const { rows } = await pool.query(
      `WITH dues AS (
         SELECT
           c.id AS client_id,
           c.raison_sociale AS nom,
           c.prenom,
           c.telephone,
           c.email,
           -- Date de la plus ancienne facture encore due : c'est l'ancienneté
           -- de la créance qui décide d'une relance, pas son montant.
           MIN(f.date_facture) FILTER (WHERE f.remaining_due > 0) AS plus_ancienne_facture,
           SUM(f.remaining_due) AS factures_dues,
           -- Lot 04-A : acomptes et avoirs à utiliser, déduits du total (toutes
           -- boutiques seulement : une avance n'appartient à aucune).
           CASE WHEN $4::int IS NULL THEN MAX(s.acomptes_disponibles + s.avoirs_disponibles) ELSE 0 END AS a_deduire,
           COALESCE(SUM(f.remaining_due) FILTER (
             WHERE f.date_facture >= CURRENT_DATE - INTERVAL '30 days'
           ), 0) AS moins_30_jours,
           COALESCE(SUM(f.remaining_due) FILTER (
             WHERE f.date_facture >= CURRENT_DATE - INTERVAL '60 days'
               AND f.date_facture < CURRENT_DATE - INTERVAL '30 days'
           ), 0) AS entre_30_60_jours,
           COALESCE(SUM(f.remaining_due) FILTER (
             WHERE f.date_facture < CURRENT_DATE - INTERVAL '60 days'
           ), 0) AS plus_60_jours
         FROM tiers c
         JOIN factures f
           ON f.tiers_id = c.id
          AND f.statut <> 'annulee'
          AND f.deleted_at IS NULL
          AND f.remaining_due <> 0
          AND (
            $4::int IS NULL
            OR COALESCE(
              f.location_id,
              (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1)
            ) = $4
          )
         JOIN soldes_clients s ON s.tiers_id = c.id
         -- Lot 19-A (D1) : les factures ouvertes décident seules. Un contact
         -- archivé, supprimé avant le lot ou qui n'est plus client reste ici
         -- tant qu'il doit : le total est celui de l'accueil.
         WHERE (
             $1::text IS NULL
             OR CONCAT_WS(' ', c.raison_sociale, c.prenom, c.code) ILIKE '%' || $1 || '%'
           )
         GROUP BY c.id, c.raison_sociale, c.prenom, c.telephone, c.email
       ),
       receivables AS (
         SELECT dues.*, dues.factures_dues - dues.a_deduire AS total_du
           FROM dues
       ),
       filtered AS (
         SELECT *
         FROM receivables
         WHERE total_du > 0
           AND total_du >= $2
           AND CASE $3::text
             WHEN 'moins_30_jours' THEN moins_30_jours > 0
             WHEN 'entre_30_60_jours' THEN entre_30_60_jours > 0
             WHEN 'plus_60_jours' THEN plus_60_jours > 0
             ELSE true
           END
       ),
       stats AS (
         SELECT
           COUNT(*)::int AS total,
           COALESCE(SUM(total_du), 0) AS montant_total
         FROM filtered
       ),
       page_rows AS (
         SELECT *
         FROM filtered
         ORDER BY total_du DESC, client_id ASC
         LIMIT $5 OFFSET $6
       )
       SELECT
         stats.total,
         stats.montant_total,
         COALESCE(
           jsonb_agg(to_jsonb(page_rows) ORDER BY page_rows.total_du DESC, page_rows.client_id ASC)
             FILTER (WHERE page_rows.client_id IS NOT NULL),
           '[]'::jsonb
         ) AS data
       FROM stats
       LEFT JOIN page_rows ON true
       GROUP BY stats.total, stats.montant_total`,
      [search, minAmount, bucket, locationId, limit, offset]
    );

    const total = Number(rows[0]?.total ?? 0);
    return {
      data: rows[0]?.data ?? [],
      total,
      montantTotal: Number(rows[0]?.montant_total ?? 0),
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Sales by category
   */
  async getSalesByCategory(dateDebut: string, dateFin: string): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT
        ${CATEGORIE_VENTE} AS categorie,
        ${NOMBRE_FACTURES} AS nombre_factures,
        COALESCE(SUM(v.quantite), 0) AS unites_vendues,
        SUM(v.montant) AS chiffre_affaires,
        SUM(v.cout) AS cout_ventes,
        SUM(v.montant - v.cout) AS marge_brute
       FROM ventes_nettes v
       LEFT JOIN produits p ON p.id = v.produit_id
       WHERE ${PERIODE_VENTES}
         AND (v.ligne_id IS NOT NULL OR v.montant <> 0)
       GROUP BY 1
       ORDER BY chiffre_affaires DESC`,
      [dateDebut, dateFin]
    );
    return rows;
  }

  /**
   * Product performance report
   */
  async getProductPerformance(dateDebut: string, dateFin: string, limit: number = 20): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT
        p.id,
        p.reference,
        p.nom,
        p.categorie,
        p.stock as stock_actuel,
        p.prix_achat,
        p.prix_vente,
        SUM(v.quantite) as unites_vendues,
        SUM(v.montant) as chiffre_affaires,
        SUM(v.cout) as cout_ventes,
        SUM(v.montant - v.cout) as marge_brute,
        ${TAUX_MARGE} as marge_pourcentage
       FROM ventes_nettes v
       JOIN produits p ON p.id = v.produit_id
       WHERE ${PERIODE_VENTES}
         AND p.deleted_at IS NULL
       GROUP BY p.id, p.reference, p.nom, p.categorie, p.stock, p.prix_achat, p.prix_vente
       ORDER BY marge_brute DESC
       LIMIT $3`,
      [dateDebut, dateFin, limit]
    );
    return rows;
  }

  /**
   * Dashboard KPIs
   */
  async getDashboardKPIs(): Promise<any> {
    const [
      revenueResult,
      receivablesResult,
      inventoryResult,
      lowStockResult,
      pendingOrdersResult,
    ] = await Promise.all([
      // Chiffre d'affaires et marge du mois (lot 05-D : nets des avoirs du mois).
      pool.query(
        `SELECT COALESCE(SUM(v.montant), 0) AS total,
                ${NOMBRE_FACTURES} AS count,
                COALESCE(SUM(v.montant - v.cout), 0) AS profit
           FROM ventes_nettes v
          WHERE ${MOIS_EN_COURS('v.jour')}`
      ),
      // Créances clients (lot 04-A) : la dette nette, comme « Crédit clients »
      // (soldes positifs de soldes_clients) ; `count` reste le nombre de
      // factures impayées, `clients` le nombre de clients qui doivent.
      pool.query(
        `SELECT
           (SELECT COALESCE(SUM(s.solde), 0) FROM soldes_clients s WHERE s.solde > 0) AS total,
           (SELECT COUNT(*) FROM soldes_clients s WHERE s.solde > 0)::int AS clients,
           (SELECT COUNT(*) FROM factures
             WHERE statut IN ('en_attente', 'partielle') AND deleted_at IS NULL) AS count`
      ),
      // Valeur du stock au coût (lot 15-A) : la même fonction que la page
      // « Valorisation du stock » et l'accueil consolidé. L'ancien calcul
      // (stock total × prix d'achat du dernier site modifié) donnait 42 954,57
      // là où la page disait 41 250,02. Le « taux de rotation » (quantités
      // vendues / stock moyen par produit, sans unité) n'était lu par aucun
      // écran : retiré.
      pool.query(`SELECT valeur_stock_au_cout() AS valeur`),
      // Low stock alerts
      pool.query(
        `SELECT COUNT(*) as count
         FROM produits
         WHERE stock <= stock_min AND deleted_at IS NULL`
      ),
      // Pending orders — lot 16-B : pas encore terminées (brouillon, envoyée,
      // reçue en partie).
      pool.query(
        `SELECT COUNT(*) as count
         FROM commandes_fournisseur
         WHERE statut IN ('brouillon', 'envoyee', 'recue_partiel') AND deleted_at IS NULL`
      ),
    ]);

    const { total, count, profit } = revenueResult.rows[0];
    const revenueMois = { total, count };
    const chiffreMois = parseFloat(total);
    const margeMois = parseFloat(profit);
    // Sans objet quand le chiffre d'affaires net du mois est nul ou négatif.
    const marginMoisPct = chiffreMois > 0 ? parseFloat(((margeMois / chiffreMois) * 100).toFixed(2)) : null;

    return {
      revenue_mois: revenueMois,
      creances: receivablesResult.rows[0],
      valeur_stock: inventoryResult.rows[0],
      alertes_stock: parseInt(lowStockResult.rows[0].count),
      commandes_en_cours: parseInt(pendingOrdersResult.rows[0].count),
      marge_mois: {
        marge_brute: margeMois,
        marge_pourcentage: marginMoisPct,
      }
    };
  }

  /**
   * Detailed margins report
   */
  async getMarginsReport(dateDebut: string, dateFin: string): Promise<any> {
    const [monthlyTrend, topTiers, topCategories, topProducts] = await Promise.all([
      // Margin trend by month
      pool.query(
        `SELECT
          DATE_TRUNC('month', v.jour)::date as mois,
          SUM(v.montant) as chiffre_affaires,
          SUM(v.cout) as cout_ventes,
          SUM(v.montant - v.cout) as marge_brute,
          ${TAUX_MARGE} as marge_pourcentage
         FROM ventes_nettes v
         WHERE ${PERIODE_VENTES}
         GROUP BY DATE_TRUNC('month', v.jour)
         ORDER BY mois ASC`,
        [dateDebut, dateFin]
      ),
      // Margins by client (top 10)
      pool.query(
        `SELECT
          t.id as tiers_id,
          t.raison_sociale as nom,
          SUM(v.montant) as chiffre_affaires,
          SUM(v.cout) as cout_ventes,
          SUM(v.montant - v.cout) as marge_brute,
          ${TAUX_MARGE} as marge_pourcentage
         FROM ventes_nettes v
         JOIN tiers t ON t.id = v.tiers_id
         WHERE ${PERIODE_VENTES}
         GROUP BY t.id, t.raison_sociale
         ORDER BY marge_brute DESC
         LIMIT 10`,
        [dateDebut, dateFin]
      ),
      // Margins by product category
      pool.query(
        `SELECT
          COALESCE(p.categorie, 'Sans catégorie') as categorie,
          SUM(v.montant) as chiffre_affaires,
          SUM(v.cout) as cout_ventes,
          SUM(v.montant - v.cout) as marge_brute,
          ${TAUX_MARGE} as marge_pourcentage
         FROM ventes_nettes v
         JOIN produits p ON p.id = v.produit_id
         WHERE ${PERIODE_VENTES}
         GROUP BY p.categorie
         ORDER BY marge_brute DESC`,
        [dateDebut, dateFin]
      ),
      // Margins by product (top 15)
      pool.query(
        `SELECT
          p.id as produit_id,
          p.nom,
          p.reference,
          SUM(v.quantite) as unites_vendues,
          SUM(v.montant) as chiffre_affaires,
          SUM(v.cout) as cout_ventes,
          SUM(v.montant - v.cout) as marge_brute,
          ${TAUX_MARGE} as marge_pourcentage
         FROM ventes_nettes v
         JOIN produits p ON p.id = v.produit_id
         WHERE ${PERIODE_VENTES}
           AND p.deleted_at IS NULL
         GROUP BY p.id, p.nom, p.reference
         ORDER BY marge_brute DESC
         LIMIT 15`,
        [dateDebut, dateFin]
      ),
    ]);

    return {
      monthly_trend: monthlyTrend.rows,
      top_tiers: topTiers.rows,
      top_categories: topCategories.rows,
      top_products: topProducts.rows,
    };
  }

  /**
   * Tendances de revenus par mois pour N derniers mois
   */
  async getRevenueTrends(months: number = 12): Promise<any[]> {
    // Lot 05-D : chiffre d'affaires net des avoirs ; les impayés restent ceux
    // des factures du mois.
    const { rows } = await pool.query(
      `WITH ventes AS (
         SELECT date_trunc('month', v.jour) AS m,
                SUM(v.montant) AS chiffre_affaires,
                ${NOMBRE_FACTURES} AS nombre_factures
           FROM ventes_nettes v
          WHERE v.jour >= CURRENT_DATE - ($1 || ' months')::INTERVAL
          GROUP BY 1
       ),
       impayes AS (
         SELECT date_trunc('month', f.date_facture) AS m, SUM(f.remaining_due) AS impayes
           FROM factures f
          WHERE f.date_facture >= CURRENT_DATE - ($1 || ' months')::INTERVAL
            AND f.statut != 'annulee'
            AND f.deleted_at IS NULL
          GROUP BY 1
       )
       SELECT TO_CHAR(COALESCE(v.m, i.m), 'YYYY-MM') AS mois,
              COALESCE(v.chiffre_affaires, 0) AS chiffre_affaires,
              COALESCE(v.nombre_factures, 0) AS nombre_factures,
              COALESCE(i.impayes, 0) AS impayes
         FROM ventes v
         FULL JOIN impayes i ON i.m = v.m
        ORDER BY mois ASC`,
      [months]
    );
    return rows;
  }

  /**
   * Comparaison année sur année (YoY)
   * Compare les N derniers mois de l'année courante avec la même période l'année précédente
   */
  async getYoYComparison(months: number = 6): Promise<{
    current_year: any[];
    previous_year: any[];
    variation_pct: number;
  }> {
    // Lot 05-D : chiffre d'affaires net des avoirs, chaque avoir à son mois.
    const [currentResult, previousResult] = await Promise.all([
      pool.query(
        `SELECT
           TO_CHAR(date_trunc('month', v.jour), 'MM') as mois_num,
           TO_CHAR(date_trunc('month', v.jour), 'Month') as mois_nom,
           SUM(v.montant) as chiffre_affaires,
           ${NOMBRE_FACTURES} as nombre_factures
         FROM ventes_nettes v
         WHERE v.jour >= date_trunc('month', CURRENT_DATE) - ($1 || ' months')::INTERVAL
           AND v.jour < date_trunc('month', CURRENT_DATE)
         GROUP BY date_trunc('month', v.jour)
         ORDER BY mois_num ASC`,
        [months]
      ),
      pool.query(
        `SELECT
           TO_CHAR(date_trunc('month', v.jour), 'MM') as mois_num,
           TO_CHAR(date_trunc('month', v.jour), 'Month') as mois_nom,
           SUM(v.montant) as chiffre_affaires,
           ${NOMBRE_FACTURES} as nombre_factures
         FROM ventes_nettes v
         WHERE v.jour >= date_trunc('month', CURRENT_DATE - INTERVAL '1 year') - ($1 || ' months')::INTERVAL
           AND v.jour < date_trunc('month', CURRENT_DATE - INTERVAL '1 year')
         GROUP BY date_trunc('month', v.jour)
         ORDER BY mois_num ASC`,
        [months]
      ),
    ]);

    const currentTotal = currentResult.rows.reduce((s: number, r: any) => s + parseFloat(r.chiffre_affaires || '0'), 0);
    const previousTotal = previousResult.rows.reduce((s: number, r: any) => s + parseFloat(r.chiffre_affaires || '0'), 0);
    const variation_pct = previousTotal > 0 ? ((currentTotal - previousTotal) / previousTotal) * 100 : 0;

    return {
      current_year: currentResult.rows,
      previous_year: previousResult.rows,
      variation_pct: Math.round(variation_pct * 100) / 100,
    };
  }

  /**
   * Prévisions de revenus simple (moyenne mobile sur 3 mois).
   *
   * Lot 23-A (fiche 23, B4) : seuls les mois **complets** entrent dans la
   * moyenne. Le mois en cours y entrait partiel : le 3 du mois, un mois de
   * trois jours tirait la prévision vers le bas. Il est rendu à part
   * (`en_cours`) pour le graphique, jamais compté.
   */
  async getRevenueForecast(): Promise<{
    forecast: { mois: string; prevision: number; min: number; max: number };
    historique: any[];
    en_cours: { mois: string; chiffre_affaires: string };
  }> {
    // Lot 05-D : chiffre d'affaires net des avoirs, chaque avoir à son mois.
    const [{ rows: historique }, { rows: [courant] }] = await Promise.all([
      pool.query(
        `SELECT
           TO_CHAR(date_trunc('month', v.jour), 'YYYY-MM') as mois,
           SUM(v.montant) as chiffre_affaires
         FROM ventes_nettes v
         WHERE v.jour < date_trunc('month', CURRENT_DATE)
         GROUP BY date_trunc('month', v.jour)
         ORDER BY mois DESC
         LIMIT 6`
      ),
      pool.query(
        `SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS mois,
                TO_CHAR(date_trunc('month', CURRENT_DATE) + INTERVAL '1 month', 'YYYY-MM') AS prochain,
                COALESCE((SELECT SUM(v.montant) FROM ventes_nettes v WHERE ${MOIS_EN_COURS('v.jour')}), 0) AS chiffre_affaires`
      ),
    ]);

    const values = historique.map(r => parseFloat(r.chiffre_affaires) || 0);
    const moyenneMobile = values.length >= 3
      ? values.slice(0, 3).reduce((a, b) => a + b, 0) / 3
      : values.reduce((a, b) => a + b, 0) / Math.max(values.length, 1);

    const ecartType = values.length >= 2
      ? Math.sqrt(values.reduce((sum, v) => sum + Math.pow(v - moyenneMobile, 2), 0) / values.length)
      : moyenneMobile * 0.2;

    return {
      historique: historique.reverse(),
      en_cours: { mois: courant.mois, chiffre_affaires: courant.chiffre_affaires },
      forecast: {
        // Le mois prochain du calendrier, quel que soit le dernier mois vendu.
        mois: courant.prochain,
        prevision: Math.round(moyenneMobile),
        min: Math.round(Math.max(0, moyenneMobile - ecartType * 1.5)),
        max: Math.round(moyenneMobile + ecartType * 1.5),
      },
    };
  }

  /**
   * Dashboard consolidé multi-magasins
   */
  async getConsolidatedDashboard(magasinId?: number): Promise<any> {
    const locationFilter = magasinId ? 'AND l.id = $1' : '';
    const locationParams = magasinId ? [magasinId] : [];
    // Lot 15-A : valeur au coût par la fonction commune (sites actifs,
    // produits non supprimés) ; les produits supprimés étaient comptés ici.
    const valeurArg = magasinId ? '$1::int' : 'NULL';

    const [stats, stockValue, recentActivity] = await Promise.all([
      // Lot 05-D : 30 derniers jours, nets des avoirs ; panier moyen = net / factures.
      pool.query(`
        SELECT
          ${NOMBRE_FACTURES} as total_factures,
          COALESCE(SUM(v.montant), 0) as ca_total,
          COALESCE(ROUND(SUM(v.montant) / NULLIF(${NOMBRE_FACTURES}, 0), 2), 0) as panier_moyen,
          COUNT(DISTINCT v.tiers_id) FILTER (WHERE v.origine = 'facture') as clients_actifs
        FROM ventes_nettes v
        WHERE v.jour >= CURRENT_DATE - INTERVAL '30 days'
      `),
      pool.query(`
        SELECT
          COUNT(*) as total_produits,
          COALESCE(SUM(spl.quantite), 0) as stock_total,
          valeur_stock_au_cout(${valeurArg}) as valeur_stock
        FROM stock_par_location spl
        JOIN stock_locations l ON spl.location_id = l.id
        JOIN produits p ON p.id = spl.produit_id AND p.deleted_at IS NULL
        WHERE l.actif = true ${locationFilter}
          -- Lot 05-C/2 : tous sites confondus, le stock vendable (comme
          -- valeur_stock_au_cout(NULL)) ; un site demandé garde le sien.
          ${magasinId ? '' : "AND l.location_type <> 'defectueux'"}
      `, locationParams),
      pool.query(`
        SELECT 'facture' as type, f.numero_facture as reference, f.total, f.date_facture as date,
               t.raison_sociale as tiers_nom
        FROM factures f
        LEFT JOIN tiers t ON f.tiers_id = t.id
        WHERE f.deleted_at IS NULL AND f.statut != 'annulee'
        UNION ALL
        SELECT 'reception' as type, r.numero_reception as reference, rl.total_ligne as total, r.date_reception as date,
               tf.raison_sociale as tiers_nom
        FROM receptions r
        JOIN reception_lignes rl ON r.id = rl.reception_id
        LEFT JOIN commandes_fournisseur c ON r.commande_id = c.id
        LEFT JOIN tiers tf ON c.tiers_id = tf.id
        ORDER BY date DESC LIMIT 10
      `),
    ]);

    return {
      stats: stats.rows[0],
      stock: stockValue.rows[0],
      recent_activity: recentActivity.rows,
    };
  }

  async getAlerts(): Promise<{
    low_stock: any[];
    overdue_invoices: any[];
    pending_orders: any[];
  }> {
    const [lowStock, overdueInvoices, pendingOrders] = await Promise.all([
      pool.query(
        // produits has no location_id: stock is per location in stock_par_location
        // and p.stock is their sum (trg_sync_produits_stock). The old join on
        // p.location_id made the whole endpoint 500 on every canonical schema.
        `SELECT p.id, p.nom, p.reference, p.stock, p.stock_min
         FROM produits p
         WHERE p.stock <= p.stock_min AND p.stock_min > 0
           AND p.deleted_at IS NULL
         ORDER BY (p.stock_min - p.stock) DESC
         LIMIT 20`
      ),
      pool.query(
        `SELECT f.id, f.numero_facture, f.total, f.montant_paye,
                f.date_facture, f.date_echeance,
                COALESCE(t.raison_sociale, 'Client inconnu') as client_nom
         FROM factures f
         LEFT JOIN tiers t ON f.tiers_id = t.id
         WHERE f.statut IN ('en_attente', 'partielle')
           AND f.date_echeance < CURRENT_DATE - INTERVAL '30 days'
           AND f.deleted_at IS NULL
         ORDER BY f.date_echeance ASC
         LIMIT 20`
      ),
      pool.query(
        `SELECT c.id, c.numero_commande, c.date_commande, c.date_livraison_prevue,
                COALESCE(t.raison_sociale, 'Fournisseur inconnu') as fournisseur_nom
         FROM commandes_fournisseur c
         LEFT JOIN tiers t ON c.tiers_id = t.id
         WHERE c.statut IN ('envoyee', 'recue_partiel')
           AND c.deleted_at IS NULL
           AND c.date_livraison_prevue < CURRENT_DATE
         ORDER BY c.date_livraison_prevue ASC
         LIMIT 20`
      ),
    ]);

    return {
      low_stock: lowStock.rows,
      overdue_invoices: overdueInvoices.rows,
      pending_orders: pendingOrders.rows,
    };
  }
}

export const reportingService = new ReportingService();
