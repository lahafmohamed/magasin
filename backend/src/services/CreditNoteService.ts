import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';
import { calculateTotals, roundMoney } from './PricingService';
import { generateDocumentNumber } from './NumberingService';
import { businessError } from '../utils/errors';
import { checkPeriodIsOpen } from './PeriodService';
import { ClientAllocationService } from './ClientAllocationService';
import { caisseMagasinService } from './CaisseMagasinService';
import { formatMontantFcfa } from '../utils/money';
import { mouvementLibelle } from '../utils/caisseLibelle';
import { isPaymentMethod, PaymentMethod, paymentMethodPhrase, toPaiementMethod } from '../utils/paymentMethods';
import { exigerCreditPossible, refuserFactureAnnulee, verrouillerFacturesDuRetour } from './CreditFacture';

/** POST /avoirs/:id/apply-to-facture — ce qui a été déduit de la facture choisie (lot 05-B). */
export interface ApplyAvoirResult {
  avoir_id: number;
  numero_avoir: string;
  facture_id: number;
  numero_facture: string;
  montant_avoir: number;
  /** Déduit de la facture choisie : le montant demandé, au plus min(reste de l'avoir, reste dû). */
  montant_impute: number;
  /** Ce qui reste sur l'avoir : il ne part sur aucune autre facture sans un geste (D5). */
  reste_avoir: number;
  reste_du: number;
  statut_facture: string;
  message: string;
}

export interface ApplyAvoirInput {
  /** Montant à déduire ; par défaut tout ce que la facture et l'avoir permettent. */
  montant?: number | null;
  /** Reste de l'avoir tel que l'écran l'a lu (409 AVOIR_MODIFIE s'il a changé). */
  reste_lu?: number | null;
}

export interface RembourserAvoirInput {
  methode_paiement: PaymentMethod;
  /** Lot 05-B : montant rendu ; par défaut tout ce qui se rembourse. */
  montant?: number | null;
  /**
   * Lot 05-B : le reste de l'avoir tel que l'écran l'a lu. Un renvoi (double
   * clic, réseau) trouve un autre reste et ne rembourse pas deux fois
   * (409 AVOIR_MODIFIE).
   */
  reste_lu: number;
  notes?: string | null;
  reference?: string | null;
  userId: number | null;
  req?: any;
}

export interface RembourserAvoirResult {
  avoir_id: number;
  numero_avoir: string;
  montant: number;
  /** Lot 05-B : ce qui reste sur l'avoir après ce remboursement. */
  reste: number;
  methode_paiement: PaymentMethod;
  /** Till movement written (null for a non-cash refund while the till is closed). */
  mouvement_caisse_id: number | null;
  session_caisse_id: number | null;
  message: string;
}

/** Création d'un avoir (lot 05-B) : ce qui a été déduit d'office de sa facture d'origine. */
export interface AvoirCreeResult {
  avoir_id: number;
  numero_avoir: string;
  /** Déduit de la facture d'origine à la création : son reste dû, au plus l'avoir. */
  montant_impute: number;
  /** Reste de l'avoir : à rembourser (dans la limite de l'argent reçu) ou à déduire d'une autre facture. */
  reste: number;
  message: string;
}

/** Lot 05-B : l'avoir tel qu'un geste le lit (montants arrondis, reste calculé). */
interface AvoirLu {
  id: number;
  numero_avoir: string;
  tiers_id: number;
  statut: string;
  total: number;
  montant_impute: number;
  montant_rembourse: number;
  reste: number;
  facture_origine_id: number | null;
  numero_facture_origine: string | null;
  location_id: number | null;
  magasin_id: number | null;
  client_nom: string | null;
}

const AVOIR_SELECT = `
  SELECT fa.id, fa.numero_avoir, fa.tiers_id, fa.statut, fa.total, fa.montant_impute, fa.montant_rembourse,
         fa.facture_origine_id, fo.numero_facture AS numero_facture_origine,
         COALESCE(fa.location_id, fo.location_id) AS location_id,
         (SELECT m.id FROM magasins m WHERE m.location_id = COALESCE(fa.location_id, fo.location_id) ORDER BY m.id LIMIT 1) AS magasin_id,
         TRIM(CONCAT_WS(' ', t.raison_sociale, NULLIF(t.prenom, ''))) AS client_nom
    FROM factures_avoir fa
    LEFT JOIN factures fo ON fo.id = fa.facture_origine_id
    LEFT JOIN tiers t ON t.id = fa.tiers_id
   WHERE fa.id = $1 AND fa.deleted_at IS NULL`;

async function lireAvoir(db: Pick<PoolClient, 'query'>, id: number, verrouiller: boolean): Promise<AvoirLu | null> {
  const { rows: [a] } = await db.query(`${AVOIR_SELECT}${verrouiller ? ' FOR UPDATE OF fa' : ''}`, [id]);
  if (!a) return null;
  const total = roundMoney(parseFloat(a.total) || 0);
  const impute = roundMoney(parseFloat(a.montant_impute) || 0);
  const rembourse = roundMoney(parseFloat(a.montant_rembourse) || 0);
  return {
    ...a,
    total,
    montant_impute: impute,
    montant_rembourse: rembourse,
    reste: roundMoney(total - impute - rembourse),
  };
}

/**
 * Lot 05-B : les factures du client, verrouillées dans l'ordre du moteur
 * d'imputation (date, id). Tout geste qui déduit un avoir les prend d'abord,
 * puis l'avoir : deux gestes du même client se suivent au lieu de
 * s'interbloquer quand le moteur reprend toutes ses factures.
 */
async function verrouillerFacturesDuClient(client: PoolClient, tiersId: number): Promise<void> {
  await client.query(
    'SELECT id FROM factures WHERE tiers_id = $1 AND deleted_at IS NULL ORDER BY date_facture, id FOR UPDATE',
    [tiersId]
  );
}

/**
 * Lot 05-B : l'argent reçu pour la vente (`argent_recu_facture`, migration
 * 137 : payé − imputations d'avoir − applications d'acomptes nés d'une
 * compensation) et ce que les avoirs de cette facture ont déjà rendu. À lire
 * après les verrous, dans sa propre instruction.
 */
async function argentDeLaVente(
  db: Pick<PoolClient, 'query'>,
  factureId: number
): Promise<{ recu: number; dejaRembourse: number }> {
  const { rows: [r] } = await db.query(
    `SELECT argent_recu_facture($1) AS recu,
            COALESCE((SELECT SUM(fa.montant_rembourse) FROM factures_avoir fa
                       WHERE fa.facture_origine_id = $1 AND fa.deleted_at IS NULL
                         AND fa.statut IN ('valide', 'utilise')), 0) AS deja`,
    [factureId]
  );
  return { recu: roundMoney(parseFloat(r?.recu) || 0), dejaRembourse: roundMoney(parseFloat(r?.deja) || 0) };
}

/** Lot 05-B : ce qui se rembourse d'un avoir = min(son reste, argent reçu pour sa vente − déjà rendu). */
function remboursable(avoir: AvoirLu, vente: { recu: number; dejaRembourse: number } | null): number {
  if (!vente || avoir.statut !== 'valide') return 0;
  return roundMoney(Math.max(0, Math.min(avoir.reste, vente.recu - vente.dejaRembourse)));
}

/**
 * Lot 05-B : déduit `montant` de l'avoir sur la facture — un paiement sans
 * argent (mode et origine « avoir », lié à l'avoir), jamais un encaissement.
 * L'appelant a pris les verrous (factures du client, puis l'avoir). Comme un
 * paiement (`PaiementService.create`) : l'argent d'acompte que les factures
 * comptaient déjà est lu avant l'écriture et seul lui repasse dans le moteur ;
 * le reste de l'avoir n'y entre pas — il ne part sur aucune autre facture (D5).
 */
async function imputerAvoir(
  client: PoolClient,
  avoir: AvoirLu,
  facture: { id: number; numero_facture: string; location_id: number | null },
  montant: number,
  geste: { userId: number | null; req?: any; origine: boolean }
): Promise<void> {
  const counted = await ClientAllocationService.countedAcompteMoney(avoir.tiers_id, client);
  const magasinId = facture.location_id
    ? (await client.query('SELECT id FROM magasins WHERE location_id = $1 ORDER BY id LIMIT 1', [facture.location_id])).rows[0]?.id ?? null
    : null;
  const { rows: [paiement] } = await client.query(
    `INSERT INTO paiements (facture_id, montant, methode_paiement, date_paiement, reference, notes, magasin_id, source, cree_par, avoir_id)
     VALUES ($1, $2, 'avoir', CURRENT_TIMESTAMP, $3, $4, $5, 'avoir', $6, $7)
     RETURNING id`,
    [
      facture.id,
      montant,
      avoir.numero_avoir,
      geste.origine
        ? `Avoir ${avoir.numero_avoir} déduit de sa facture d’origine`
        : `Avoir ${avoir.numero_avoir} déduit de la facture ${facture.numero_facture}`,
      magasinId,
      geste.userId,
      avoir.id,
    ]
  );
  const resteApres = roundMoney(avoir.reste - montant);
  await client.query(
    `UPDATE factures_avoir
        SET montant_impute = montant_impute + $2,
            statut = CASE WHEN $3::numeric <= 0 THEN 'utilise' ELSE statut END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1`,
    [avoir.id, montant, resteApres]
  );
  await ClientAllocationService.recomputeClientAllocations(avoir.tiers_id, {
    transaction: client,
    userId: geste.userId,
    acomptePoolCap: counted,
  });
  await AuditService.trace(client, {
    userId: geste.userId,
    action: 'apply_to_facture',
    table: 'factures_avoir',
    recordId: avoir.id,
    documentNumero: avoir.numero_avoir,
    montant,
    magasinId,
    avant: { reste: avoir.reste },
    apres: {
      facture: facture.numero_facture,
      montant_impute: roundMoney(avoir.montant_impute + montant),
      reste: resteApres,
      paiement_id: paiement.id,
      ...(geste.origine ? { facture_origine: true } : {}),
    },
    req: geste.req,
  });
  avoir.montant_impute = roundMoney(avoir.montant_impute + montant);
  avoir.reste = resteApres;
  if (resteApres <= 0) avoir.statut = 'utilise';
}

/**
 * Lot 05-B (D1) : à la validation, l'avoir se déduit d'office de sa facture
 * d'origine, jusqu'à ce qu'elle doit encore (même vente, pas de choix). Une
 * vente impayée rendue n'est plus due ; seul le surplus reste sur l'avoir.
 */
async function imputerSurOrigine(
  client: PoolClient,
  avoirId: number,
  geste: { userId: number | null; req?: any }
): Promise<{ montant: number; avoir: AvoirLu }> {
  const avoir = await lireAvoir(client, avoirId, true);
  if (!avoir) throw businessError(404, 'Avoir introuvable.');
  if (avoir.statut !== 'valide' || !avoir.facture_origine_id || avoir.reste <= 0) return { montant: 0, avoir };
  const { rows: [facture] } = await client.query(
    `SELECT id, numero_facture, location_id, statut,
            GREATEST(total - COALESCE(montant_paye, 0), 0) AS reste_du
       FROM factures WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [avoir.facture_origine_id]
  );
  if (!facture || facture.statut === 'annulee') return { montant: 0, avoir };
  const montant = roundMoney(Math.min(avoir.reste, parseFloat(facture.reste_du) || 0));
  if (montant <= 0) return { montant: 0, avoir };
  await imputerAvoir(client, avoir, facture, montant, { ...geste, origine: true });
  return { montant, avoir };
}

/** Lot 05-B : la phrase rendue à la création d'un avoir. */
function messageCreation(avoir: AvoirLu, montantImpute: number): string {
  const facture = avoir.numero_facture_origine;
  if (montantImpute > 0 && avoir.reste <= 0) {
    return `Avoir ${avoir.numero_avoir} créé : ${formatMontantFcfa(montantImpute)} déduits de la facture ${facture}.`;
  }
  if (montantImpute > 0) {
    return `Avoir ${avoir.numero_avoir} créé : ${formatMontantFcfa(montantImpute)} déduits de la facture ${facture} ; ` +
      `${formatMontantFcfa(avoir.reste)} restent sur l’avoir.`;
  }
  return `Avoir ${avoir.numero_avoir} créé : ${formatMontantFcfa(avoir.reste)} au crédit du client.`;
}

export interface CreditNoteLigneInput {
  produit_id?: number;
  description?: string;
  quantite: number;
  prix_unitaire: number;
}

export interface CreateCreditNoteInput {
  tiers_id: number;
  client_id?: number;
  facture_origine_id?: number;
  retour_id?: number;
  lignes: CreditNoteLigneInput[];
  avoir_type?: 'retour' | 'echange' | 'remise_commerciale' | 'erreur';
  notes?: string;
  location_id?: number;
  cree_par?: number;
  req?: any;
}

/**
 * Lot 05-A/1 : un avoir validé ne repasse pas en brouillon ; « annulé » est
 * une fin, « utilisé » ne se pose que par l'imputation ou le remboursement.
 * Lot 05-B : un avoir utilisé par ses seules déductions (rien de remboursé)
 * s'annule, et ses déductions se défont avec lui.
 */
const TRANSITIONS_AVOIR: Record<string, string[]> = {
  brouillon: ['valide', 'annule'],
  valide: ['annule'],
  utilise: ['annule'],
};

export class CreditNoteService {
  /**
   * Get paginated credit notes with optional filters
   */
  async getAll(
    search?: string,
    statut?: string,
    client_id?: number,
    page: number = 1,
    limit: number = 20,
    sort: string = 'date_avoir',
    order: string = 'DESC',
    avoir_type?: string
  ): Promise<any> {
    const sortColumn = CreditNoteService.SORT_COLUMNS[sort] ?? 'fa.date_avoir';
    const sortOrder = order.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const offset = (page - 1) * limit;

    const { where, params } = CreditNoteService.buildFilters({ search, statut, client_id, avoir_type });

    // La recherche porte sur `tiers`, donc le COUNT doit faire la même jointure
    // que le SELECT — sans elle, tout appel avec `search` échoue en 42P01.
    const from = `
      FROM factures_avoir fa
      LEFT JOIN tiers t ON fa.tiers_id = t.id
    `;

    const { rows } = await pool.query(
      `SELECT fa.*, t.raison_sociale as client_nom, t.prenom as client_prenom,
              sl.nom as location_nom, f.numero_facture as facture_origine_numero,
              r.numero_retour
       ${from}
       LEFT JOIN stock_locations sl ON fa.location_id = sl.id
       LEFT JOIN factures f ON fa.facture_origine_id = f.id
       LEFT JOIN retours r ON fa.retour_id = r.id
       ${where}
       ORDER BY ${sortColumn} ${sortOrder}, fa.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*) ${from} ${where}`,
      params
    );
    const total = parseInt(countRows[0].count);

    return {
      data: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Totaux par statut sur l'ensemble du jeu filtré — alimente les tuiles KPI
   * sans que le client ait à rapatrier toutes les pages.
   */
  async getStats(client_id?: number): Promise<any> {
    const { where, params } = CreditNoteService.buildFilters({ client_id });
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE fa.statut = 'brouillon')                    AS brouillon_count,
         COALESCE(SUM(fa.total) FILTER (WHERE fa.statut = 'brouillon'), 0)  AS brouillon_total,
         COUNT(*) FILTER (WHERE fa.statut = 'valide')                       AS valide_count,
         -- Lot 05-B : ce qui reste à utiliser (un avoir validé peut être entamé).
         COALESCE(SUM(fa.total - fa.montant_impute - fa.montant_rembourse) FILTER (WHERE fa.statut = 'valide'), 0) AS valide_total,
         COUNT(*) FILTER (
           WHERE fa.statut = 'utilise'
             AND fa.date_avoir >= date_trunc('month', CURRENT_DATE)
         ) AS utilise_mois_count,
         COALESCE(SUM(fa.total) FILTER (
           WHERE fa.statut = 'utilise'
             AND fa.date_avoir >= date_trunc('month', CURRENT_DATE)
         ), 0) AS utilise_mois_total,
         COUNT(*) FILTER (WHERE fa.date_avoir >= date_trunc('month', CURRENT_DATE))                   AS mois_count,
         COALESCE(SUM(fa.total) FILTER (WHERE fa.date_avoir >= date_trunc('month', CURRENT_DATE)), 0) AS mois_total
       FROM factures_avoir fa
       LEFT JOIN tiers t ON fa.tiers_id = t.id
       ${where}`,
      params
    );
    const r = rows[0];
    return {
      brouillonCount: parseInt(r.brouillon_count),
      brouillonTotal: parseFloat(r.brouillon_total),
      valideCount: parseInt(r.valide_count),
      valideTotal: parseFloat(r.valide_total),
      utiliseMoisCount: parseInt(r.utilise_mois_count),
      utiliseMoisTotal: parseFloat(r.utilise_mois_total),
      moisCount: parseInt(r.mois_count),
      moisTotal: parseFloat(r.mois_total),
    };
  }

  /** Clés de tri exposées → colonnes qualifiées (allow-list). */
  private static readonly SORT_COLUMNS: Record<string, string> = {
    numero_avoir: 'fa.numero_avoir',
    date_avoir: 'fa.date_avoir',
    total: 'fa.total',
    statut: 'fa.statut',
    avoir_type: 'fa.avoir_type',
    // `client_nom` est un alias de projection : trier sur `fa.client_nom` échouerait.
    client_nom: 't.raison_sociale',
  };

  /** Clause WHERE + paramètres partagés par le SELECT, le COUNT et les stats. */
  private static buildFilters(filters: {
    search?: string;
    statut?: string;
    client_id?: number;
    avoir_type?: string;
  }): { where: string; params: any[] } {
    const clauses = ['fa.deleted_at IS NULL'];
    const params: any[] = [];

    if (filters.search) {
      params.push(`%${filters.search}%`);
      clauses.push(
        `(fa.numero_avoir ILIKE $${params.length} OR t.raison_sociale ILIKE $${params.length})`
      );
    }
    if (filters.statut) {
      params.push(filters.statut);
      clauses.push(`fa.statut = $${params.length}`);
    }
    if (filters.client_id) {
      params.push(filters.client_id);
      clauses.push(`fa.tiers_id = $${params.length}`);
    }
    if (filters.avoir_type) {
      params.push(filters.avoir_type);
      clauses.push(`fa.avoir_type = $${params.length}`);
    }

    return { where: `WHERE ${clauses.join(' AND ')}`, params };
  }

  /**
   * Get credit note by ID with lines
   */
  async getById(id: number): Promise<any> {
    const { rows: avoirRows } = await pool.query(
      `SELECT fa.*, t.raison_sociale as client_nom, t.prenom as client_prenom, t.email, t.telephone, t.adresse, t.nif,
              sl.nom as location_nom,
              f.numero_facture as facture_origine_numero,
              r.numero_retour
       FROM factures_avoir fa
       LEFT JOIN tiers t ON fa.tiers_id = t.id
       LEFT JOIN stock_locations sl ON fa.location_id = sl.id
       LEFT JOIN factures f ON fa.facture_origine_id = f.id
       LEFT JOIN retours r ON fa.retour_id = r.id
       WHERE fa.id = $1`,
      [id]
    );

    if (avoirRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT dl.*, p.nom as produit_nom, p.reference as produit_reference
       FROM document_lignes dl
       LEFT JOIN produits p ON dl.produit_id = p.id
       WHERE dl.document_type = 'avoir' AND dl.document_id = $1
       ORDER BY dl.id`,
      [id]
    );

    // Each refund (E3, partial since lot 05-B) is a 'rembourser' audit row
    // written in the same transaction as the money leaving.
    const { rows: remboursementRows } = await pool.query(
      `SELECT a.created_at AS date,
              (a.new_values->>'montant')::numeric AS montant,
              a.new_values->>'methode_paiement' AS methode_paiement,
              NULLIF(a.new_values->>'reference', '') AS reference,
              NULLIF(a.new_values->>'mouvement_caisse_id', '')::int AS mouvement_caisse_id,
              COALESCE(u.nom_complet, u.username) AS rembourse_par_nom
       FROM audit_log a
       LEFT JOIN utilisateurs u ON u.id = a.user_id
       WHERE a.table_name = 'factures_avoir' AND a.action = 'rembourser' AND a.record_id = $1
       ORDER BY a.id`,
      [id]
    );
    const remboursements = remboursementRows.map((r: any) => ({ ...r, montant: parseFloat(r.montant) || 0 }));

    // Lot 05-B : chaque déduction de l'avoir (paiement d'origine « avoir ») ;
    // une ancienne imputation passait par un acompte né de l'avoir (lot 04-A).
    const { rows: imputationRows } = await pool.query(
      `SELECT p.id AS paiement_id, p.facture_id, f.numero_facture, p.montant, p.date_paiement AS date, false AS ancienne
         FROM paiements p JOIN factures f ON f.id = p.facture_id
        WHERE p.avoir_id = $1
       UNION ALL
       SELECT aa.paiement_id, aa.facture_id, f.numero_facture, aa.montant, aa.date_application, true
         FROM acompte_applications aa
         JOIN acomptes_clients a ON a.id = aa.acompte_id
         JOIN factures f ON f.id = aa.facture_id
        WHERE a.avoir_id = $1
       ORDER BY date, paiement_id`,
      [id]
    );
    const imputations = imputationRows.map((r: any) => ({ ...r, montant: parseFloat(r.montant) || 0 }));

    const avoir = avoirRows[0];
    const total = roundMoney(parseFloat(avoir.total) || 0);
    const reste = roundMoney(total - (parseFloat(avoir.montant_impute) || 0) - (parseFloat(avoir.montant_rembourse) || 0));
    // Ce qui se rembourse : lu sans verrou (le geste le relit sous verrou).
    const vente = avoir.facture_origine_id ? await argentDeLaVente(pool, avoir.facture_origine_id) : null;
    const rembourse = remboursable({ ...avoir, reste } as AvoirLu, vente);

    return {
      ...avoir,
      reste,
      remboursable: rembourse,
      argent_recu_vente: vente?.recu ?? null,
      deja_rembourse_vente: vente?.dejaRembourse ?? null,
      lignes: lignesRows,
      imputations,
      remboursements,
      // The latest refund (screens before lot 05-B read a single one).
      remboursement: remboursements.length ? remboursements[remboursements.length - 1] : null,
    };
  }

  /**
   * Create the credit note of an approved return (DB function
   * `create_avoir_from_retour`, migration 106): one active avoir per return,
   * lines copied from the return, credit on the client statement. The
   * function raises French messages with SQLSTATE HK404/HK409/HK422, mapped
   * here to business errors (HTTP status = the last three digits).
   */
  async createFromRetour(retour_id: number, userId: number, req?: any): Promise<AvoirCreeResult> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await checkPeriodIsOpen(new Date(), client);

      // Lot 05-B : l'avoir se déduit d'office de sa facture d'origine — les
      // factures du client d'abord, dans l'ordre du moteur d'imputation.
      const { rows: [proprietaire] } = await client.query('SELECT tiers_id FROM retours WHERE id = $1', [retour_id]);
      if (proprietaire?.tiers_id) await verrouillerFacturesDuClient(client, proprietaire.tiers_id);

      // Lot 05-A/1 : la facture d'abord, puis le retour (la fonction le
      // reverrouille), puis l'avoir. Un retour créé depuis le lot est déjà
      // contrôlé ; ceci arrête les données d'avant : facture annulée après le
      // retour (D2), ou déjà créditée au-delà de son total (D3).
      const factures = await verrouillerFacturesDuRetour(client, retour_id);
      const { rows: [retour] } = await client.query(
        `SELECT r.id, r.statut,
                EXISTS (SELECT 1 FROM factures_avoir fa
                         WHERE fa.retour_id = r.id AND fa.deleted_at IS NULL
                           AND fa.statut IS DISTINCT FROM 'annule') AS a_son_avoir
           FROM retours r WHERE r.id = $1 FOR UPDATE`,
        [retour_id]
      );
      // Retour introuvable, non approuvé ou déjà crédité : la fonction répond
      // (404, 409) avec ses propres messages.
      if (retour?.statut === 'traite' && !retour.a_son_avoir) {
        for (const f of factures) {
          refuserFactureAnnulee(f, 'avoir');
          await exigerCreditPossible(client, f.id, f.part_retour, { exclureRetourId: retour_id, piece: 'avoir' });
        }
      }

      // Call database function
      const { rows } = await client.query(
        'SELECT create_avoir_from_retour($1, $2) as avoir_id',
        [retour_id, userId]
      ).catch((err: any) => {
        const match = typeof err?.code === 'string' ? /^HK(\d{3})$/.exec(err.code) : null;
        throw match ? businessError(Number(match[1]), err.message) : err;
      });

      const avoirId = rows[0].avoir_id;

      // Lot 05-B (D1) : déduit d'office de la facture d'origine.
      const { montant: montantImpute, avoir } = await imputerSurOrigine(client, avoirId, { userId, req });

      // Trace dans la transaction : un ROLLBACK l'efface avec l'avoir.
      if (userId) {
        await AuditService.trace(client, {
          userId: userId,
          action: 'create_from_retour',
          table: 'factures_avoir',
          recordId: avoirId,
          documentNumero: avoir.numero_avoir,
          montant: avoir.total,
          magasinId: avoir.magasin_id != null ? Number(avoir.magasin_id) : null,
          req,
          apres: { retour_id, numero_avoir: avoir.numero_avoir, total: avoir.total, montant_impute: montantImpute },
        });
      }

      await client.query('COMMIT');

      logger.info({ avoirId, retour_id, montantImpute }, 'Credit note created from return');
      return {
        avoir_id: avoirId,
        numero_avoir: avoir.numero_avoir,
        montant_impute: montantImpute,
        reste: avoir.reste,
        message: messageCreation(avoir, montantImpute),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating credit note from return');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Create manual credit note
   */
  async createManual(input: CreateCreditNoteInput): Promise<AvoirCreeResult> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await checkPeriodIsOpen(new Date(), client);

      const tiers_id = input.tiers_id ?? input.client_id!;
      const { facture_origine_id, retour_id, lignes, avoir_type, notes, location_id, cree_par, req } = input;

      if (!lignes || lignes.length === 0) {
        throw businessError(422, 'Un avoir doit comporter au moins une ligne');
      }

      if (!facture_origine_id) {
        throw businessError(422, 'Un avoir doit être rattaché à une facture validée');
      }

      // Lot 05-A/1 (D3) : « Retour marchandise » était le motif par défaut d'un
      // avoir libre — un avoir sans retour ni stock rendu, sous le nom d'un
      // retour. Ce motif est réservé à l'avoir d'un retour.
      if (avoir_type === 'retour' && !retour_id) {
        throw businessError(
          422,
          'Le motif « Retour marchandise » est réservé à l’avoir d’un retour : enregistrez le retour, puis créez son avoir depuis le retour.',
          'AVOIR_RETOUR_SANS_RETOUR'
        );
      }

      // Lot 05-B : l'avoir se déduit d'office de sa facture — les factures du
      // client d'abord, dans l'ordre du moteur d'imputation.
      await verrouillerFacturesDuClient(client, tiers_id);

      // Verrouillée d'abord : deux avoirs simultanés sur la même facture se
      // suivent, le second voit le premier dans le plafond.
      const { rows: factureRows } = await client.query(
        `SELECT id, tiers_id, statut, numero_facture
         FROM factures
         WHERE id = $1
           AND deleted_at IS NULL
         FOR UPDATE`,
        [facture_origine_id]
      );

      if (factureRows.length === 0) {
        throw businessError(404, 'Facture d\'origine introuvable');
      }

      const facture = factureRows[0];

      if (Number(facture.tiers_id) !== Number(tiers_id)) {
        throw businessError(422, 'L’avoir doit être au nom du client de la facture d’origine.');
      }

      // An invoice must be validated (not cancelled) to allow credit note creation
      refuserFactureAnnulee(facture, 'avoir');

      // Linked to a return: same rules as POST /avoirs/from-retour — an
      // approved return of this client, and one active avoir per return.
      let lieuAvoir: number | null = location_id || null;
      if (retour_id) {
        const { rows: retourRows } = await client.query(
          'SELECT id, numero_retour, tiers_id, statut, location_id FROM retours WHERE id = $1 FOR UPDATE',
          [retour_id]
        );
        const retour = retourRows[0];
        if (!retour) {
          throw businessError(404, 'Retour introuvable.');
        }
        // Lot 05-C/1 : l'avoir d'un retour est à la boutique du retour — son
        // remboursement sort du tiroir où le client a rapporté l'article.
        if (retour.location_id != null) lieuAvoir = Number(retour.location_id);
        if (Number(retour.tiers_id) !== Number(tiers_id)) {
          throw businessError(422, `Le retour ${retour.numero_retour} concerne un autre client.`);
        }
        if (retour.statut !== 'traite') {
          throw businessError(409, `Approuvez le retour ${retour.numero_retour} avant de créer son avoir.`);
        }
        const { rows: existing } = await client.query(
          `SELECT numero_avoir FROM factures_avoir
           WHERE retour_id = $1 AND deleted_at IS NULL AND statut IS DISTINCT FROM 'annule'
           LIMIT 1`,
          [retour_id]
        );
        if (existing[0]) {
          throw businessError(409, `Le retour ${retour.numero_retour} a déjà son avoir : ${existing[0].numero_avoir}.`);
        }
      }

      // Calculate totals
      const { sousTotal, total, totalLignes } = calculateTotals(lignes);

      // Lot 05-A/1 : l'avoir d'un retour porte sur la facture du retour et ne
      // vaut pas plus que lui.
      if (retour_id) {
        const { rows: parts } = await client.query(
          `SELECT rl.facture_id, f.numero_facture, COALESCE(SUM(rl.total_ligne), 0) AS part
             FROM retour_lignes rl LEFT JOIN factures f ON f.id = rl.facture_id
            WHERE rl.retour_id = $1
            GROUP BY rl.facture_id, f.numero_facture
            ORDER BY rl.facture_id`,
          [retour_id]
        );
        const { rows: [numeroRetour] } = await client.query('SELECT numero_retour FROM retours WHERE id = $1', [retour_id]);
        const autres = parts.filter((p) => Number(p.facture_id) !== Number(facture_origine_id));
        if (autres.length > 0) {
          throw businessError(
            422,
            `Le retour ${numeroRetour.numero_retour} porte sur la facture ${autres.map((p) => p.numero_facture).join(', ')}, ` +
              `pas sur ${facture.numero_facture} : choisissez la facture du retour.`,
            'RETOUR_AUTRE_FACTURE'
          );
        }
        const totalRetour = parts.reduce((s, p) => s + (Number(p.part) || 0), 0);
        if (total > totalRetour) {
          throw businessError(
            422,
            `L’avoir du retour ${numeroRetour.numero_retour} ne peut pas dépasser le retour : ` +
              `${formatMontantFcfa(totalRetour)} au plus, cet avoir en vaut ${formatMontantFcfa(total)}.`,
            'AVOIR_DEPASSE_RETOUR',
            { montant_retour: totalRetour, montant: total }
          );
        }
      }

      // D3 : avoirs actifs + retours en cours ≤ total de la facture. La part
      // réservée par le retour de cet avoir ne compte pas deux fois.
      await exigerCreditPossible(client, facture_origine_id, total, { exclureRetourId: retour_id ?? null, piece: 'avoir' });

      // Generate avoir number
      const numeroAvoir = await generateDocumentNumber('avoir', client);

      // Insert credit note
      const { rows: avoirResult } = await client.query(
        'INSERT INTO factures_avoir (numero_avoir, tiers_id, facture_origine_id, retour_id, date_avoir, sous_total, tva, total, total_ht, total_ttc, statut, avoir_type, notes, location_id, cree_par) VALUES ($1, $2, $3, $4, CURRENT_DATE, $5, 0, $6, $6, $6, $7, $8, $9, $10, $11) RETURNING id',
        [numeroAvoir, tiers_id, facture_origine_id || null, retour_id || null, sousTotal, total, 'valide', avoir_type || (retour_id ? 'retour' : 'remise_commerciale'), notes || null, lieuAvoir, cree_par || null]
      );

      const avoirId = avoirResult[0].id;

      // Insert lines
      const produitIds: (number | null)[] = [];
      const descriptions: (string | null)[] = [];
      const quantities: number[] = [];
      const prices: number[] = [];
      const totals: number[] = [];

      for (const [index, ligne] of lignes.entries()) {
        produitIds.push(ligne.produit_id || null);
        descriptions.push(ligne.description || null);
        quantities.push(ligne.quantite);
        prices.push(ligne.prix_unitaire);
        // Rounded per-line total from calculateTotals — recomputing it here left
        // the stored lines out of step with the stored sous_total.
        totals.push(totalLignes[index]);
      }

      await client.query(
        `INSERT INTO document_lignes (document_type, document_id, produit_id, description, quantite, prix_unitaire, total_ligne)
         SELECT 'avoir', $1, unnest($2::int[]), unnest($3::text[]), unnest($4::int[]), unnest($5::numeric[]), unnest($6::numeric[])`,
        [avoirId, produitIds, descriptions, quantities, prices, totals]
      );

      // Adjust customer account
      await client.query(
        `INSERT INTO compte_client_lignes (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'avoir', $2, $3, 0, $4, 'Avoir ' || $5, $6)`,
        [tiers_id, avoirId, numeroAvoir, total, numeroAvoir, cree_par || null]
      );

      // Lot 05-B (D1) : déduit d'office de la facture d'origine.
      const { montant: montantImpute, avoir } = await imputerSurOrigine(client, avoirId, { userId: cree_par ?? null, req });

      // Trace dans la transaction : un ROLLBACK l'efface avec l'avoir.
      if (cree_par) {
        await AuditService.trace(client, {
          userId: cree_par,
          action: 'create',
          table: 'factures_avoir',
          recordId: avoirId,
          documentNumero: numeroAvoir,
          montant: total,
          motif: notes || null,
          magasinId: avoir.magasin_id != null ? Number(avoir.magasin_id) : null,
          req,
          apres: { numero_avoir: numeroAvoir, tiers_id, total, montant_impute: montantImpute },
        });
      }

      await client.query('COMMIT');

      logger.info({ avoirId, numero_avoir: numeroAvoir, montantImpute }, 'Manual credit note created');
      return {
        avoir_id: avoirId,
        numero_avoir: numeroAvoir,
        montant_impute: montantImpute,
        reste: avoir.reste,
        message: messageCreation(avoir, montantImpute),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating manual credit note');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Change le statut d'un avoir : brouillon → validé ou annulé, validé ou
   * utilisé → annulé. Lot 05-A/1 (D11) : une annulation est définitive — un
   * avoir annulé se remettait « validé » puis se remboursait, alors que son
   * retour avait été annulé et la marchandise ressortie du stock.
   *
   * Lot 05-B : valider un brouillon le déduit d'office de sa facture
   * d'origine ; annuler un avoir défait ses déductions (ses paiements
   * d'origine « avoir » disparaissent, les factures redeviennent dues), dans la
   * même transaction. Un avoir remboursé, même en partie, ne s'annule plus :
   * l'argent est sorti. Un avoir imputé avant le lot (par un acompte né de
   * l'avoir) non plus. Verrous : les factures du client, puis l'avoir.
   */
  async updateStatut(id: number, statut: string, req?: any): Promise<void> {
    const validStatuts = ['brouillon', 'valide', 'annule', 'utilise'];
    if (!validStatuts.includes(statut)) {
      throw businessError(400, 'Statut d’avoir inconnu.');
    }
    // 'utilise' carries money (imputed on an invoice or paid back): it is only
    // reached through those two actions and never left — flipping it back to
    // 'valide' would let the same credit note be imputed or refunded twice.
    if (statut === 'utilise') {
      throw businessError(422, 'Pour utiliser un avoir, imputez-le sur une facture ou remboursez-le.');
    }
    const userId: number | null = req?.user?.id ?? null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [proprietaire] } = await client.query(
        'SELECT tiers_id FROM factures_avoir WHERE id = $1 AND deleted_at IS NULL',
        [id]
      );
      if (!proprietaire) {
        throw businessError(404, 'Avoir introuvable.');
      }
      await verrouillerFacturesDuClient(client, proprietaire.tiers_id);
      const avoir = await lireAvoir(client, id, true);
      if (!avoir) {
        throw businessError(404, 'Avoir introuvable.');
      }
      if (avoir.statut === statut) {
        await client.query('COMMIT');
        return;
      }
      if (avoir.statut === 'annule') {
        throw businessError(
          409,
          `L’avoir ${avoir.numero_avoir} est annulé : une annulation est définitive. Faites un nouvel avoir si besoin.`,
          'AVOIR_ANNULE_DEFINITIF'
        );
      }
      if (statut !== 'annule' && avoir.statut === 'utilise') {
        throw businessError(409, `L’avoir ${avoir.numero_avoir} a déjà été utilisé : son statut ne change plus.`, 'AVOIR_DEJA_UTILISE');
      }
      if (!(TRANSITIONS_AVOIR[avoir.statut] ?? []).includes(statut)) {
        throw businessError(
          409,
          `L’avoir ${avoir.numero_avoir} est validé : il ne repasse pas en brouillon. Annulez-le si besoin.`,
          'TRANSITION_AVOIR_INTERDITE'
        );
      }

      let deductionsDefaites: { facture: string; montant: number }[] = [];
      if (statut === 'annule') {
        if (avoir.montant_rembourse > 0) {
          throw businessError(
            409,
            `L’avoir ${avoir.numero_avoir} a été remboursé (${formatMontantFcfa(avoir.montant_rembourse)}) : il ne s’annule plus.`,
            'AVOIR_REMBOURSE'
          );
        }
        const { rows: deductions } = await client.query(
          `SELECT p.id, p.montant, p.date_paiement, f.numero_facture
             FROM paiements p JOIN factures f ON f.id = p.facture_id
            WHERE p.avoir_id = $1
            ORDER BY p.id`,
          [id]
        );
        const somme = roundMoney(deductions.reduce((s: number, d: any) => s + (parseFloat(d.montant) || 0), 0));
        if (Math.abs(somme - avoir.montant_impute) >= 0.01) {
          // Imputé avant le lot 05-B : par un acompte né de l'avoir, déjà réparti.
          throw businessError(
            409,
            `L’avoir ${avoir.numero_avoir} a déjà été utilisé : son statut ne change plus.`,
            'AVOIR_DEJA_UTILISE'
          );
        }
        if (deductions.length > 0) {
          for (const d of deductions) {
            await checkPeriodIsOpen(new Date(d.date_paiement), client);
          }
          // Comme la suppression d'un paiement : l'argent d'acompte que les
          // factures comptaient déjà est lu avant, et lui seul y revient.
          const counted = await ClientAllocationService.countedAcompteMoney(avoir.tiers_id, client);
          await client.query('DELETE FROM paiements WHERE avoir_id = $1', [id]);
          await ClientAllocationService.recomputeClientAllocations(avoir.tiers_id, {
            transaction: client,
            userId,
            acomptePoolCap: counted,
          });
          deductionsDefaites = deductions.map((d: any) => ({
            facture: d.numero_facture,
            montant: roundMoney(parseFloat(d.montant) || 0),
          }));
        }
        await client.query(
          `UPDATE factures_avoir SET statut = 'annule', montant_impute = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [id]
        );
      } else {
        await client.query(
          `UPDATE factures_avoir SET statut = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [statut, id]
        );
      }
      await AuditService.trace(client, {
        userId,
        action: statut === 'annule' ? 'cancel' : 'update_statut',
        table: 'factures_avoir',
        recordId: id,
        documentNumero: avoir.numero_avoir,
        montant: avoir.total,
        magasinId: avoir.magasin_id ?? null,
        avant: { statut: avoir.statut },
        apres: { statut, ...(deductionsDefaites.length ? { deductions_defaites: deductionsDefaites } : {}) },
        req,
      });
      // Lot 05-B (D1) : un brouillon validé se déduit d'office de sa facture.
      if (statut === 'valide') {
        await imputerSurOrigine(client, id, { userId, req });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    logger.info({ avoirId: id, statut }, 'Credit note statut updated');
  }

  /**
   * Déduit un avoir de la facture que l'utilisateur choisit (lot 05-B, D5).
   *
   * Le montant est celui demandé — par défaut tout ce que la facture doit et
   * que l'avoir peut donner — et seulement lui : la déduction est un paiement
   * sans argent sur CETTE facture (mode et origine « avoir »), et ce qui reste
   * sur l'avoir y reste, visible, sans partir sur d'autres factures. Avant le
   * lot, l'avoir devenait un acompte dont le moteur répartissait le surplus
   * sur les plus vieilles factures du client (D5), et le montant envoyé était
   * ignoré.
   */
  async applyToFacture(avoirId: number, factureId: number, input: ApplyAvoirInput = {}, req?: any): Promise<ApplyAvoirResult> {
    const client = await pool.connect();
    const userId: number | null = req?.user?.id ?? null;

    try {
      await client.query('BEGIN');

      // The application is booked today: refuse a closed period up front.
      await checkPeriodIsOpen(new Date(), client);

      const { rows: [proprietaire] } = await client.query(
        'SELECT tiers_id FROM factures_avoir WHERE id = $1 AND deleted_at IS NULL',
        [avoirId]
      );
      if (!proprietaire) {
        throw businessError(404, 'Avoir non trouvé');
      }
      // Les factures du client, puis la facture choisie (si elle est à un
      // autre client, son verrou ne sert qu'au refus), puis l'avoir.
      await verrouillerFacturesDuClient(client, proprietaire.tiers_id);
      const { rows: factureRows } = await client.query(
        `SELECT id, tiers_id, statut, total, numero_facture, location_id,
                GREATEST(total - COALESCE(montant_paye, 0), 0) AS remaining
         FROM factures WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [factureId]
      );
      const avoir = await lireAvoir(client, avoirId, true);
      if (!avoir) {
        throw businessError(404, 'Avoir non trouvé');
      }
      if (factureRows.length === 0) {
        throw businessError(404, 'Facture non trouvée');
      }
      const facture = factureRows[0];
      if (avoir.statut === 'utilise') {
        throw businessError(
          409,
          `L’avoir ${avoir.numero_avoir} est entièrement utilisé : il ne reste rien à déduire.`,
          'AVOIR_DEJA_UTILISE'
        );
      }
      if (avoir.statut !== 'valide') {
        throw businessError(422, 'Seul un avoir validé peut être imputé sur une facture.');
      }
      if (input.reste_lu != null && Math.abs(roundMoney(input.reste_lu) - avoir.reste) >= 0.01) {
        throw businessError(
          409,
          `L’avoir ${avoir.numero_avoir} a changé depuis votre lecture : il lui reste ${formatMontantFcfa(avoir.reste)}. Relisez-le avant de le déduire.`,
          'AVOIR_MODIFIE',
          { reste: avoir.reste }
        );
      }
      if (facture.statut === 'annulee') {
        throw businessError(422, 'Impossible d\'appliquer un avoir sur une facture annulée');
      }
      if (Number(facture.tiers_id) !== Number(avoir.tiers_id)) {
        throw businessError(422, 'L’avoir et la facture doivent concerner le même client.');
      }

      const resteDuAvant = roundMoney(parseFloat(facture.remaining) || 0);
      if (resteDuAvant <= 0) {
        throw businessError(
          422,
          `La facture ${facture.numero_facture} est déjà soldée : rien à déduire. L’avoir ${avoir.numero_avoir} garde ses ${formatMontantFcfa(avoir.reste)}.`,
          'FACTURE_SOLDEE'
        );
      }
      const maximum = roundMoney(Math.min(avoir.reste, resteDuAvant));
      const montant = input.montant != null ? roundMoney(input.montant) : maximum;
      if (montant <= 0) {
        throw businessError(400, 'Le montant à déduire doit être supérieur à zéro.');
      }
      if (montant > maximum) {
        throw businessError(
          422,
          `Au plus ${formatMontantFcfa(maximum)} se déduisent de la facture ${facture.numero_facture} : ` +
            `elle doit ${formatMontantFcfa(resteDuAvant)}, il reste ${formatMontantFcfa(avoir.reste)} sur l’avoir ${avoir.numero_avoir}.`,
          'IMPUTATION_DEPASSE',
          { maximum, reste_du: resteDuAvant, reste_avoir: avoir.reste }
        );
      }

      await imputerAvoir(client, avoir, facture, montant, { userId, req, origine: false });

      const { rows: [apres] } = await client.query(
        `SELECT statut, GREATEST(total - COALESCE(montant_paye, 0), 0) AS reste_du FROM factures WHERE id = $1`,
        [factureId]
      );
      const resteDu = roundMoney(parseFloat(apres.reste_du) || 0);

      await client.query('COMMIT');

      logger.info({ avoirId, factureId, montant }, 'Credit note applied to invoice');

      let message = `Avoir ${avoir.numero_avoir} déduit de la facture ${facture.numero_facture} : ${formatMontantFcfa(montant)}. `
        + (resteDu > 0.005 ? `Reste dû : ${formatMontantFcfa(resteDu)}.` : 'Facture soldée.');
      if (avoir.reste > 0.005) {
        message += ` L’avoir garde ${formatMontantFcfa(avoir.reste)}.`;
      }

      return {
        avoir_id: avoirId,
        numero_avoir: avoir.numero_avoir,
        facture_id: factureId,
        numero_facture: facture.numero_facture,
        montant_avoir: avoir.total,
        montant_impute: montant,
        reste_avoir: avoir.reste,
        reste_du: resteDu,
        statut_facture: apres.statut,
        message,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * « Rembourser l’avoir » (E3) : rendre en argent au client ce que l'avoir
   * porte encore. Built on the deposit refund (AcompteService.refundClient):
   * the money goes out through a `remboursement_client` till movement (which
   * posts to the general ledger when CAISSE_GL_POSTING is on) and the client's
   * statement gets the matching debit. Espèces must leave the open till of the
   * credit note's shop (409 CAISSE_FERMEE otherwise); another method uses that
   * till when it is open, so the closing count sees it, and needs none
   * otherwise.
   *
   * Lot 05-B (D1) : on ne rend que l'argent reçu. Remboursable = min(reste de
   * l'avoir, argent reçu pour sa facture d'origine − ce que les avoirs de
   * cette facture ont déjà rendu) ; un avoir sans facture d'origine se déduit,
   * il ne se rembourse pas. Remboursement partiel possible ; l'avoir passe
   * « utilisé » quand il n'a plus de reste. `reste_lu` : un renvoi ne
   * rembourse pas deux fois. Verrous : la facture d'origine (deux avoirs de la
   * même vente se suivent), puis l'avoir ; les montants sont relus après.
   */
  async rembourser(avoirId: number, input: RembourserAvoirInput): Promise<RembourserAvoirResult> {
    const { methode_paiement, userId } = input;
    const notes = input.notes?.trim() || null;
    const reference = input.reference?.trim() || null;
    if (!isPaymentMethod(methode_paiement)) {
      throw businessError(400, 'Choisissez un mode de paiement.');
    }
    if (input.reste_lu == null || !Number.isFinite(Number(input.reste_lu))) {
      throw businessError(400, 'Indiquez le reste de l’avoir lu à l’écran.');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await checkPeriodIsOpen(new Date(), client);

      const { rows: [origine] } = await client.query(
        'SELECT facture_origine_id FROM factures_avoir WHERE id = $1 AND deleted_at IS NULL',
        [avoirId]
      );
      if (!origine) {
        throw businessError(404, 'Avoir introuvable.');
      }
      if (origine.facture_origine_id) {
        await client.query('SELECT id FROM factures WHERE id = $1 FOR UPDATE', [origine.facture_origine_id]);
      }
      const avoir = await lireAvoir(client, avoirId, true);
      if (!avoir) {
        throw businessError(404, 'Avoir introuvable.');
      }
      const numero: string = avoir.numero_avoir;
      if (avoir.statut === 'annule') {
        throw businessError(409, `L’avoir ${numero} est annulé : il ne peut pas être remboursé.`, 'AVOIR_ANNULE');
      }
      if (avoir.statut === 'brouillon') {
        throw businessError(409, `Validez l’avoir ${numero} avant de le rembourser.`, 'AVOIR_NON_VALIDE');
      }
      if (Math.abs(roundMoney(Number(input.reste_lu)) - avoir.reste) >= 0.01) {
        throw businessError(
          409,
          `L’avoir ${numero} a changé depuis votre lecture : il lui reste ${formatMontantFcfa(avoir.reste)}. Relisez-le avant de rembourser.`,
          'AVOIR_MODIFIE',
          { reste: avoir.reste }
        );
      }
      if (avoir.statut === 'utilise' || avoir.reste <= 0) {
        throw businessError(409, `L’avoir ${numero} a déjà été utilisé : il ne peut plus être remboursé.`, 'AVOIR_DEJA_UTILISE');
      }

      // Lu après les verrous, dans sa propre instruction.
      const vente = avoir.facture_origine_id ? await argentDeLaVente(client, avoir.facture_origine_id) : null;
      const plafond = remboursable(avoir, vente);
      if (plafond <= 0) {
        const facture = avoir.numero_facture_origine;
        let pourquoi: string;
        if (!vente) {
          pourquoi = `L’avoir ${numero} n’est rattaché à aucune facture : il se déduit d’une facture du client, il ne se rembourse pas.`;
        } else if (vente.recu <= 0) {
          pourquoi = `La facture ${facture} n’a reçu aucun paiement : l’avoir ${numero} ne se rembourse pas, ` +
            `ses ${formatMontantFcfa(avoir.reste)} se déduisent de ce que le client doit.`;
        } else {
          pourquoi = `L’argent reçu pour la facture ${facture} (${formatMontantFcfa(vente.recu)}) a déjà été rendu : ` +
            `l’avoir ${numero} ne se rembourse plus, ses ${formatMontantFcfa(avoir.reste)} se déduisent d’une prochaine facture.`;
        }
        throw businessError(422, pourquoi, 'AVOIR_NON_REMBOURSABLE', {
          remboursable: 0,
          reste: avoir.reste,
          argent_recu: vente?.recu ?? 0,
          deja_rembourse: vente?.dejaRembourse ?? 0,
        });
      }
      const montant = input.montant != null ? roundMoney(Number(input.montant)) : plafond;
      if (montant <= 0) {
        throw businessError(400, 'Le montant à rembourser doit être supérieur à zéro.');
      }
      if (montant > plafond) {
        const deja = vente!.dejaRembourse > 0 ? `, dont ${formatMontantFcfa(vente!.dejaRembourse)} déjà rendus` : '';
        throw businessError(
          422,
          `L’avoir ${numero} se rembourse au plus de ${formatMontantFcfa(plafond)} : la facture ${avoir.numero_facture_origine} ` +
            `a reçu ${formatMontantFcfa(vente!.recu)}${deja}. Le reste de l’avoir se déduit d’une prochaine facture.`,
          'REMBOURSEMENT_DEPASSE',
          { remboursable: plafond, reste: avoir.reste, argent_recu: vente!.recu, deja_rembourse: vente!.dejaRembourse }
        );
      }

      // The credit note's shop and its open till.
      const magasin = avoir.location_id
        ? (await client.query('SELECT id, nom FROM magasins WHERE location_id = $1 ORDER BY id LIMIT 1', [avoir.location_id])).rows[0] ?? null
        : null;
      const session = magasin
        ? (await client.query(
            `SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte' ORDER BY id DESC LIMIT 1`,
            [magasin.id]
          )).rows[0] ?? null
        : null;

      if (methode_paiement === 'espece' && !session) {
        if (!magasin) {
          throw businessError(
            422,
            `L’avoir ${numero} n’est rattaché à aucun magasin : remboursez-le par un autre mode de paiement.`,
            'CAISSE_INTROUVABLE'
          );
        }
        // The UI names the till and links to it (E3: warning + link).
        throw Object.assign(
          businessError(
            409,
            `La caisse de ${magasin.nom} est fermée : ouvrez-la avant de rembourser des espèces.`,
            'CAISSE_FERMEE'
          ),
          { details: { magasin_id: magasin.id, magasin_nom: magasin.nom } }
        );
      }

      const clientNom: string | null = avoir.client_nom || null;
      let mouvementId: number | null = null;
      if (session) {
        const mouvement = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: session.id,
          type: 'decaissement',
          categorie: 'remboursement_client',
          montant,
          methode_paiement,
          reference_type: 'avoir',
          reference_id: avoirId,
          reference_externe: reference,
          libelle: mouvementLibelle(`Remboursement avoir ${numero}`, clientNom),
          user_id: userId ?? undefined,
        });
        mouvementId = mouvement.id;
      }

      const resteApres = roundMoney(avoir.reste - montant);
      const statutApres = resteApres <= 0 ? 'utilise' : avoir.statut;
      await client.query(
        `UPDATE factures_avoir
            SET montant_rembourse = montant_rembourse + $2, statut = $3, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [avoirId, montant, statutApres]
      );

      // Client statement: the credit the avoir gave is paid out (same entry
      // as a deposit refund), one line per refund.
      const ledgerNotes = [`Remboursement de l’avoir ${numero} ${paymentMethodPhrase(methode_paiement)}`, reference ? `réf. ${reference}` : null, notes]
        .filter(Boolean)
        .join(' — ');
      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'ajustement', $2, $3, $4, 0, $5, $6)`,
        [avoir.tiers_id, avoirId, `REMB-${numero}`.slice(0, 100), montant, ledgerNotes, userId ?? null]
      );

      // Audit inside the transaction: the refund exists iff its record does.
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'rembourser',
        table: 'factures_avoir',
        recordId: avoirId,
        documentNumero: numero,
        montant,
        motif: notes ?? null,
        magasinId: magasin?.id ?? null,
        avant: { statut: avoir.statut, reste: avoir.reste },
        apres: {
          statut: statutApres,
          montant,
          reste: resteApres,
          methode_paiement,
          reference,
          mouvement_caisse_id: mouvementId,
          session_caisse_id: session?.id ?? null,
        },
        req: input.req,
      });

      await client.query('COMMIT');

      logger.info({ avoirId, montant, methode_paiement, mouvementId }, 'Credit note refunded');

      return {
        avoir_id: avoirId,
        numero_avoir: numero,
        montant,
        reste: resteApres,
        methode_paiement,
        mouvement_caisse_id: mouvementId,
        session_caisse_id: session?.id ?? null,
        message:
          `Avoir ${numero} remboursé : ${formatMontantFcfa(montant)} ${paymentMethodPhrase(methode_paiement)}.` +
          (resteApres > 0 ? ` Il reste ${formatMontantFcfa(resteApres)} sur l’avoir.` : ''),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Supprime un avoir (suppression douce). Lot 05-A/1 (D12) : un avoir qui a
   * servi — imputé sur une facture ou remboursé — ne se supprime plus : la
   * facture restait payée par un avoir disparu des listes. Un avoir qui n'a
   * pas servi se supprime, et rend sa part du crédit de sa facture. Lot 05-B :
   * « a servi » se lit sur ses montants (déduit, remboursé), un avoir pouvant
   * être entamé sans être « utilisé » ; l'annuler défait ses déductions.
   */
  async delete(id: number, req?: any): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [avoir] } = await client.query(
        `SELECT fa.id, fa.numero_avoir, fa.statut, fa.total, fa.tiers_id, fa.facture_origine_id, fa.retour_id,
                fa.facture_appliquee_id, fa.montant_impute, fa.montant_rembourse, f.numero_facture AS facture_appliquee,
                (SELECT m.id FROM magasins m WHERE m.location_id = fa.location_id LIMIT 1) AS magasin_id
           FROM factures_avoir fa
           LEFT JOIN factures f ON f.id = fa.facture_appliquee_id
          WHERE fa.id = $1 AND fa.deleted_at IS NULL
            FOR UPDATE OF fa`,
        [id]
      );
      if (!avoir) {
        throw businessError(404, 'Avoir introuvable.');
      }
      const impute = roundMoney(parseFloat(avoir.montant_impute) || 0);
      const rembourse = roundMoney(parseFloat(avoir.montant_rembourse) || 0);
      if (avoir.statut === 'utilise' || avoir.facture_appliquee_id || impute > 0 || rembourse > 0) {
        const usages = [
          avoir.facture_appliquee_id ? `imputé sur la facture ${avoir.facture_appliquee}` : null,
          !avoir.facture_appliquee_id && impute > 0 ? `déduit de factures : ${formatMontantFcfa(impute)}` : null,
          rembourse > 0 ? `remboursé : ${formatMontantFcfa(rembourse)}` : null,
        ].filter(Boolean);
        const usage = usages.length ? usages.join(', ') : 'remboursé';
        throw businessError(409, `L’avoir ${avoir.numero_avoir} a servi (${usage}) : il ne se supprime pas.`, 'AVOIR_UTILISE');
      }

      await client.query('UPDATE factures_avoir SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      await AuditService.trace(client, {
        userId: req?.user?.id ?? null,
        action: 'delete',
        table: 'factures_avoir',
        recordId: id,
        documentNumero: avoir.numero_avoir,
        montant: Number(avoir.total) || 0,
        magasinId: avoir.magasin_id ?? null,
        avant: {
          numero_avoir: avoir.numero_avoir,
          statut: avoir.statut,
          total: Number(avoir.total) || 0,
          tiers_id: avoir.tiers_id,
          facture_origine_id: avoir.facture_origine_id,
          retour_id: avoir.retour_id,
        },
        req,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    logger.info({ avoirId: id }, 'Credit note deleted');
  }
}

export default new CreditNoteService();
