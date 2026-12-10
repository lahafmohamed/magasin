import pool from '../db/connection';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface ChiffresPeriode {
  date_debut: string;
  date_fin: string;
  location_id: number | null;
  /** Ventes nettes des avoirs (vue `ventes_nettes`, lot 05-D). */
  vendu: number;
  /** Factures non annulées de la période. */
  nombre_ventes: number;
  /** Vendu ÷ nombre de ventes ; `null` sans vente. */
  panier_moyen: number | null;
  /**
   * Argent reçu des clients : paiements directs et acomptes reçus, à leur date
   * — ni la déduction d'un avoir, ni l'application d'un acompte, ni une
   * compensation (aucun argent n'entre).
   */
  encaisse: { total: number; par_mode: Array<{ methode_paiement: string; montant: number; nombre: number }> };
  /** Argent rendu aux clients : acomptes et avoirs remboursés. */
  rembourse: { total: number; acomptes: number; avoirs: number };
  /** Argent sorti pour les dépenses. */
  sorti: { depenses: number };
  /** Reste dû, à l'instant, des factures de la période. */
  vendu_a_credit: number;
  /** Coût et marge des ventes nettes ; taux `null` quand le vendu net est ≤ 0. */
  cout: number;
  marge: number;
  taux_marge: number | null;
}

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Lot 23-C : une seule définition par chiffre (fiche 23, tableau « Chiffre ·
 * Définition · Écrans »). L'accueil, la caisse et les rapports lisent ces
 * nombres : vendu (ventes nettes), encaissé par mode (argent reçu, à sa date),
 * remboursé, sorti, vendu à crédit, marge.
 *
 * Boutique d'un encaissement : celle de sa caisse (`magasin_id` du paiement ou
 * de l'acompte) ; une ancienne ligne sans caisse est rangée dans la boutique de
 * sa facture, sinon dans la boutique principale. Une ancienne dépense sans
 * boutique va aussi dans la principale — les boutiques additionnées font
 * toujours le total.
 *
 * Période : jours entiers, bornes comprises (`date_debut` et `date_fin`).
 */
export class ChiffresService {
  async chiffres(dateDebut: string, dateFin: string, locationId: number | null = null, q: Queryable = pool): Promise<ChiffresPeriode> {
    const params = [dateDebut, dateFin, locationId];

    const [ventes, nombre, encaisse, rembourse, depenses, credit] = await Promise.all([
      q.query(
        `SELECT COALESCE(SUM(v.montant), 0) AS vendu, COALESCE(SUM(v.cout), 0) AS cout
           FROM ventes_nettes v
          WHERE v.jour BETWEEN $1::date AND $2::date
            AND ($3::int IS NULL OR v.location_id = $3)`,
        params
      ),
      q.query(
        `SELECT COUNT(*)::int AS n
           FROM factures f
          WHERE f.statut <> 'annulee' AND f.deleted_at IS NULL
            AND f.date_facture >= $1::date AND f.date_facture < $2::date + 1
            AND ($3::int IS NULL OR f.location_id = $3)`,
        params
      ),
      q.query(
        `WITH principale AS (
           SELECT id FROM stock_locations WHERE est_principal = true ORDER BY actif DESC, id LIMIT 1
         ),
         argent AS (
           SELECT p.methode_paiement, p.montant,
                  COALESCE(m.location_id, f.location_id, (SELECT id FROM principale)) AS location_id
             FROM paiements p
             JOIN factures f ON f.id = p.facture_id
             LEFT JOIN magasins m ON m.id = p.magasin_id
            WHERE p.source = 'direct' AND p.avoir_id IS NULL AND p.deleted_at IS NULL
              AND f.deleted_at IS NULL
              AND p.date_paiement >= $1::date AND p.date_paiement < $2::date + 1
           UNION ALL
           SELECT a.methode_paiement, a.montant,
                  COALESCE(m.location_id, (SELECT id FROM principale)) AS location_id
             FROM acomptes_clients a
             LEFT JOIN magasins m ON m.id = a.magasin_id
            WHERE a.deleted_at IS NULL AND a.avoir_id IS NULL
              AND a.methode_paiement <> 'compensation'
              AND a.date_acompte >= $1::date AND a.date_acompte < $2::date + 1
         )
         SELECT methode_paiement, COALESCE(SUM(montant), 0) AS montant, COUNT(*)::int AS nombre
           FROM argent
          WHERE $3::int IS NULL OR location_id = $3
          GROUP BY methode_paiement
          ORDER BY SUM(montant) DESC, methode_paiement`,
        params
      ),
      q.query(
        `WITH principale AS (
           SELECT id FROM stock_locations WHERE est_principal = true ORDER BY actif DESC, id LIMIT 1
         )
         SELECT COALESCE(SUM(l.montant_debit) FILTER (WHERE l.document_numero LIKE 'REMB-ACO-%'), 0) AS acomptes,
                COALESCE(SUM(l.montant_debit) FILTER (WHERE l.document_numero NOT LIKE 'REMB-ACO-%'), 0) AS avoirs
           FROM compte_client_lignes l
           LEFT JOIN acomptes_clients a ON l.document_numero LIKE 'REMB-ACO-%' AND a.id = l.document_id
           LEFT JOIN magasins m ON m.id = a.magasin_id
           LEFT JOIN factures_avoir fa ON l.document_numero NOT LIKE 'REMB-ACO-%' AND fa.id = l.document_id
          WHERE l.document_numero LIKE 'REMB-%' AND l.document_numero NOT LIKE 'REMB-ACOF-%'
            AND l.montant_debit > 0
            AND l.date_operation >= $1::date AND l.date_operation < $2::date + 1
            AND ($3::int IS NULL
                 OR COALESCE(m.location_id, fa.location_id, (SELECT id FROM principale)) = $3)`,
        params
      ),
      q.query(
        `WITH principale AS (
           SELECT id FROM stock_locations WHERE est_principal = true ORDER BY actif DESC, id LIMIT 1
         )
         SELECT COALESCE(SUM(d.montant), 0) AS depenses
           FROM depenses d
           LEFT JOIN magasins m ON m.id = d.magasin_id
          WHERE d.deleted_at IS NULL
            AND d.date_depense >= $1::date AND d.date_depense < $2::date + 1
            AND ($3::int IS NULL OR COALESCE(m.location_id, (SELECT id FROM principale)) = $3)`,
        params
      ),
      q.query(
        `SELECT COALESCE(SUM(GREATEST(f.total - f.montant_paye, 0)), 0) AS du
           FROM factures f
          WHERE f.statut <> 'annulee' AND f.deleted_at IS NULL
            AND f.date_facture >= $1::date AND f.date_facture < $2::date + 1
            AND ($3::int IS NULL OR f.location_id = $3)`,
        params
      ),
    ]);

    const vendu = round2(num(ventes.rows[0].vendu));
    const cout = round2(num(ventes.rows[0].cout));
    const nombreVentes = num(nombre.rows[0].n);
    const parMode = encaisse.rows.map((r) => ({
      methode_paiement: r.methode_paiement as string,
      montant: round2(num(r.montant)),
      nombre: num(r.nombre),
    }));
    const acomptesRembourses = round2(num(rembourse.rows[0].acomptes));
    const avoirsRembourses = round2(num(rembourse.rows[0].avoirs));
    const marge = round2(vendu - cout);

    return {
      date_debut: dateDebut,
      date_fin: dateFin,
      location_id: locationId,
      vendu,
      nombre_ventes: nombreVentes,
      panier_moyen: nombreVentes > 0 ? round2(vendu / nombreVentes) : null,
      encaisse: { total: round2(parMode.reduce((s, m) => s + m.montant, 0)), par_mode: parMode },
      rembourse: { total: round2(acomptesRembourses + avoirsRembourses), acomptes: acomptesRembourses, avoirs: avoirsRembourses },
      sorti: { depenses: round2(num(depenses.rows[0].depenses)) },
      vendu_a_credit: round2(num(credit.rows[0].du)),
      cout,
      marge,
      taux_marge: vendu > 0 ? round2((marge / vendu) * 100) : null,
    };
  }
}

export const chiffresService = new ChiffresService();
