import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { calculateTotals, lignesAvecRemiseRepartie, roundMoney } from './PricingService';
import { generateDocumentNumber } from './NumberingService';
import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';
import { calculateDueDate, formatDateForPg, ensureRequiredAccountsForInvoice } from '../utils/dueDate';
import { paiementAcompteLisible } from '../utils/caisseLibelle';
import { ClientAllocationService } from './ClientAllocationService';
import { checkPeriodIsOpen } from './PeriodService';
import { creditService } from './CreditService';
import { synchroniserStatutDevis } from './LivraisonDevis';
import { NotificationService } from './NotificationService';
import { applyStockMovement, declarerActeur } from './StockCostingService';
import { creditFacture } from './CreditFacture';
import { lignesVendues } from './RetourParLigne';
import {
  resolveSalesLocationId,
  acteurDe,
} from './StockMagasinService';

/** Ce que l'annulation d'une facture a fait, pour le message et l'écran. */
export interface FactureAnnulationResult {
  id: number;
  numero_facture: string;
  statut: 'annulee';
  /** Lignes de contre-passation écrites au grand livre. */
  ecritures_contre_passees: number;
  articles_remis_en_stock: Array<{
    produit_id: number;
    produit_nom: string;
    quantite: number;
    location_id: number;
    location_nom: string;
  }>;
  emplacements: Array<{ id: number; nom: string }>;
  /** Bons de livraison livrés de la vente, annulés avec elle. */
  bons_livraison_annules: Array<{ id: number; numero_bl: string }>;
  message: string;
}

/** Ligne de remise en stock, avant agrégation. */
interface RestockItem {
  produitId: number;
  locationId: number;
  quantite: number;
}

/** « 10/2026 » depuis le message du trigger 075 ou de PeriodService. */
function periodFromMessage(message: string): string | null {
  const match = /(\d{2})\/(\d{4})/.exec(message);
  return match ? `${match[1]}/${match[2]}` : null;
}

export interface FactureLigneInput {
  produit_id: number;
  quantite: number;
  prix_unitaire: number;
  /** Lot 03-B : remise de la ligne, en % puis en montant (stockées, visibles). */
  remise_pct?: number;
  remise_montant?: number;
}

export interface CreateFactureInput {
  tiers_id: number;
  client_id?: number; // legacy alias
  lignes: FactureLigneInput[];
  location_id?: number;
  notes?: string;
  cree_par?: number;
  req?: any; // Express request for audit
  remise_globale?: number;
  remise_globale_pct?: number;
  /**
   * Une clé par facture saisie (écran « Nouvelle facture ») : un renvoi après
   * une coupure ou un double clic retrouve la facture au lieu d'en créer une
   * seconde (stock sorti deux fois, client débité deux fois).
   */
  idempotency_key?: string;
}

/** Réponse de `create` : `idempotent` quand la clé désignait une facture déjà enregistrée. */
export interface FactureCreeeResult {
  id: number;
  numero_facture: string;
  total: number;
  idempotent: boolean;
}

/** Facture enregistrée sous une clé de saisie (`GET /factures/par-cle/:cle`). */
export interface FactureParCle {
  id: number;
  numero_facture: string;
  total: number;
  statut: string;
  date_facture: string | null;
}

/**
 * Empreinte d'une facture saisie : client, emplacement demandé, lignes triées
 * avec leurs remises, remise sur le total. Deux envois de la même clé avec la
 * même empreinte sont le même geste ; une autre empreinte est une autre
 * facture (409). Les notes n'en font pas partie : ce sont des notes internes,
 * les corriger après une coupure renvoie la même facture. Une remise absente
 * vaut 0 (l'écran n'envoie pas les remises nulles).
 */
function empreinteFacture(input: CreateFactureInput): string {
  const lignes = (input.lignes ?? [])
    .map((l) => [
      Number(l.produit_id),
      Number(l.quantite),
      roundMoney(Number(l.prix_unitaire ?? 0)),
      roundMoney(Number(l.remise_pct ?? 0)),
      roundMoney(Number(l.remise_montant ?? 0)),
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4]);
  const contenu = JSON.stringify({
    t: Number(input.tiers_id ?? input.client_id),
    l: input.location_id ?? null,
    lignes,
    rg: roundMoney(Number(input.remise_globale ?? 0)),
    rgp: roundMoney(Number(input.remise_globale_pct ?? 0)),
  });
  return createHash('sha256').update(contenu).digest('hex');
}

/** Product name for a user-facing message (never an internal id alone). */
async function produitNom(client: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> }, produitId: number): Promise<string> {
  const { rows } = await client.query('SELECT nom FROM produits WHERE id = $1', [produitId]);
  return rows[0]?.nom ?? `n° ${produitId}`;
}

export class FactureService {
  private isMagasinLocation(location: { code?: string | null; nom?: string | null }): boolean {
    const code = String(location.code || '').toUpperCase();
    const nom = String(location.nom || '').toUpperCase();

    if (code.startsWith('MAG') || nom.includes('MAGASIN')) return true;
    if (code.startsWith('DEPOT') || nom.includes('DEPOT') || nom.includes('DÉPÔT')) return false;

    return true;
  }

  private async resolveMagasinLocationId(client: any, requestedLocationId?: number, acteurId?: number | null): Promise<number> {
    // Lot 13-D1 : l'acteur vend dans ses boutiques (sa boutique par défaut sans emplacement).
    const acteur = acteurId ? await acteurDe(acteurId, client) : null;
    return resolveSalesLocationId(requestedLocationId ?? null, client, acteur);
  }

  private async getPrincipalLocationId(client: any): Promise<number> {
    const { rows } = await client.query(
      'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true LIMIT 1'
    );

    if (rows.length === 0) {
      throw new Error('Aucune location principale active configuree');
    }

    return rows[0].id;
  }


  /**
   * Factures paginées, filtrées. Lot 23-B : période (`du`, `au` : jours entiers),
   * boutiques (`locationIds`), plusieurs statuts ; la réponse porte `summary`
   * — le résumé de la période, calculé par le serveur, quel que soit le filtre
   * de statut : `nombre` et `total` des factures non annulées, `non_soldees`
   * et `reste_du` des factures en attente ou partielles.
   */
  async getAll(
    search?: string,
    statut?: string | string[],
    page: number = 1,
    limit: number = 20,
    sort: string = 'date_facture',
    order: string = 'DESC',
    filtres: { du?: string; au?: string; locationIds?: number[] } = {}
  ): Promise<any> {
    const validSortColumns = ['numero_facture', 'date_facture', 'total', 'statut', 'client_nom', 'montant_paye'];
    const sortColumn = validSortColumns.includes(sort) ? sort : 'date_facture';
    // client_nom is a joined alias (tiers), not a factures column — qualify accordingly.
    const sortExpr = sortColumn === 'client_nom' ? 't.raison_sociale' : `f.${sortColumn}`;
    const sortOrder = order.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const offset = (page - 1) * limit;

    // Conditions communes à la liste, au compte et au résumé.
    const conditions: string[] = ['f.deleted_at IS NULL'];
    const params: any[] = [];
    const param = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };

    if (search) {
      const words = search.trim().split(/\s+/).filter(Boolean);
      for (const word of words) {
        const p = param(`%${word}%`);
        conditions.push(`(f.numero_facture ILIKE ${p} OR t.raison_sociale ILIKE ${p} OR COALESCE(t.prenom,'') ILIKE ${p} OR COALESCE(t.telephone,'') ILIKE ${p})`);
      }
    }
    // Jours entiers : une facture à 23 h 59 compte dans son jour, pas le lendemain à minuit.
    if (filtres.du) conditions.push(`f.date_facture >= ${param(filtres.du)}::date`);
    if (filtres.au) conditions.push(`f.date_facture < ${param(filtres.au)}::date + interval '1 day'`);
    if (filtres.locationIds && filtres.locationIds.length > 0) {
      conditions.push(`f.location_id = ANY(${param(filtres.locationIds)}::int[])`);
    }

    const statuts = (Array.isArray(statut) ? statut : statut ? statut.split(',') : [])
      .map((x) => x.trim())
      .filter(Boolean);
    const filtreStatut = statuts.length > 0 ? `f.statut = ANY(${param(statuts)}::text[])` : 'true';

    const where = `WHERE ${conditions.join(' AND ')}`;
    const from = `FROM factures f LEFT JOIN tiers t ON f.tiers_id = t.id`;

    const { rows } = await pool.query(
      `SELECT f.*, t.raison_sociale as client_nom, t.prenom as client_prenom
         ${from}
         ${where} AND ${filtreStatut}
        ORDER BY ${sortExpr} ${sortOrder}
        LIMIT ${param(limit)} OFFSET ${param(offset)}`,
      params
    );

    // Le compte de la liste et le résumé de la période, en une lecture.
    const resumeParams = params.slice(0, params.length - 2);
    const { rows: [agg] } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE ${filtreStatut})::int AS lignes,
              COUNT(*) FILTER (WHERE f.statut <> 'annulee')::int AS nombre,
              COALESCE(SUM(f.total) FILTER (WHERE f.statut <> 'annulee'), 0) AS total,
              COUNT(*) FILTER (WHERE f.statut IN ('en_attente', 'partielle'))::int AS non_soldees,
              COALESCE(SUM(f.remaining_due) FILTER (WHERE f.statut IN ('en_attente', 'partielle')), 0) AS reste_du
         ${from}
         ${where}`,
      resumeParams
    );
    const total = Number(agg.lignes);

    return {
      data: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        nombre: Number(agg.nombre),
        total: agg.total,
        non_soldees: Number(agg.non_soldees),
        reste_du: agg.reste_du,
      },
    };
  }

  /**
   * Get invoice by ID with lines and payments
   */
  async getById(id: number): Promise<any> {
    // cree_par_nom : le vendeur, selon la règle des commissions (100) —
    // créateur de la facture, sinon du BL, sinon du devis d'origine : une
    // facture issue d'une conversion n'a souvent pas de cree_par.
    const { rows: factureRows } = await pool.query(
      `SELECT f.*, t.raison_sociale as client_nom, t.prenom as client_prenom, t.code AS client_code, t.email, t.telephone, t.adresse, t.nif,
              COALESCE(NULLIF(TRIM(u.nom_complet), ''), u.username) AS cree_par_nom
       FROM factures f
       LEFT JOIN tiers t ON f.tiers_id = t.id
       LEFT JOIN utilisateurs u ON u.id = COALESCE(
         f.cree_par,
         (SELECT bl.cree_par FROM bons_livraison bl WHERE bl.id = f.bl_id),
         (SELECT d.cree_par FROM devis d WHERE d.id = f.devis_id)
       )
       WHERE f.id = $1 AND f.deleted_at IS NULL`,
      [id]
    );

    if (factureRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT dl.*,
              p.nom as produit_nom,
              p.reference as produit_reference,
              CASE
                WHEN dl.produit_id IS NULL THEN false
                WHEN EXISTS (
                  SELECT 1 FROM stock_par_location spl
                  JOIN stock_locations sl ON sl.id = spl.location_id
                  WHERE spl.produit_id = dl.produit_id
                    AND sl.actif = true
                    AND sl.location_type = 'magasin'
                ) THEN false
                ELSE true
              END AS is_depot_only_history
       FROM document_lignes dl
       LEFT JOIN produits p ON dl.produit_id = p.id
       WHERE dl.document_type = 'facture' AND dl.document_id = $1
       ORDER BY dl.id`,
      [id]
    );

    // Lot 05-A/2 : par ligne, les unités déjà rendues (retours non annulés,
    // en attente compris) et le montant vendu (remise globale d'une ancienne
    // facture déduite) — ce que l'écran de retour propose et rembourse.
    const vendues = new Map((await lignesVendues(pool, id)).map((v) => [v.ligne_id, v]));
    const lignes = lignesRows.map((l: any) => {
      const vendue = vendues.get(Number(l.id));
      return l.produit_id == null || !vendue
        ? l
        : { ...l, quantite_rendue: vendue.rendu, montant_vendu: vendue.montant_vendu };
    });

    // Chaque ligne dit si elle se supprime (`supprimable`) et sinon pourquoi
    // (`suppression_bloquee`), avec les mêmes règles que DELETE /paiements/:id :
    // une application d'acompte s'annule côté acompte (409 sinon), un
    // encaissement d'une session de caisse clôturée ou d'une période fermée ne
    // bouge plus. Les anciennes imputations d'acompte (avant 048, id négatif)
    // ne sont pas des paiements : jamais supprimables ici.
    const { rows: paiementsRows } = await pool.query(
      `SELECT p.id, p.montant, p.methode_paiement, p.date_paiement, p.reference, p.notes, p.source,
              (SELECT aa.acompte_id FROM acompte_applications aa WHERE aa.paiement_id = p.id LIMIT 1) AS acompte_id,
              p.avoir_id, fa.numero_avoir,
              CASE
                WHEN p.avoir_id IS NOT NULL
                  THEN 'Avoir ' || fa.numero_avoir || ' déduit de cette facture : annulez l’avoir pour défaire la déduction.'
                WHEN p.source = 'acompte_application'
                  THEN 'Paiement pris sur un acompte : annulez l’application de l’acompte.'
                WHEN s.statut IS NOT NULL AND s.statut <> 'ouverte'
                  THEN 'Encaissé dans une session de caisse clôturée.'
                WHEN pc.statut = 'fermee'
                  THEN 'Période comptable clôturée.'
              END AS suppression_bloquee
       FROM paiements p
       LEFT JOIN factures_avoir fa ON fa.id = p.avoir_id
       LEFT JOIN mouvements_caisse m ON m.id = p.mouvement_caisse_id
       LEFT JOIN sessions_caisse s ON s.id = m.session_caisse_id
       LEFT JOIN periodes_comptables pc
         ON pc.exercice = EXTRACT(YEAR FROM p.date_paiement)::int
        AND pc.periode = EXTRACT(MONTH FROM p.date_paiement)::int
       WHERE p.facture_id = $1 AND p.deleted_at IS NULL
       UNION ALL
       SELECT -ac.id AS id, ac.montant, 'acompte' AS methode_paiement, ac.date_utilisation AS date_paiement,
              'Acompte n° ' || ac.id AS reference, ac.notes, 'acompte_application' AS source,
              ac.id AS acompte_id,
              NULL::int AS avoir_id, NULL::varchar AS numero_avoir,
              'Ancienne imputation d’acompte : elle ne se supprime pas ici.' AS suppression_bloquee
       FROM acomptes_clients ac
       WHERE ac.facture_id_applique = $1 AND ac.statut = 'utilise' AND ac.deleted_at IS NULL
       ORDER BY date_paiement DESC`,
      [id]
    );
    const paiements = paiementsRows.map((p: any) => ({
      ...paiementAcompteLisible(p),
      supprimable: p.suppression_bloquee === null,
    }));

    // Le lien d'origine est porté dans les deux sens selon le chemin de
    // création (factures.devis_id/bl_id côté conversions récentes,
    // devis.facture_id / bons_livraison.facture_id côté fonctions SQL et
    // données historiques) : on résout les deux, sinon le fil de vie affiche
    // « — » pour des documents qui existent.
    const { rows: originRows } = await pool.query(
      `SELECT d.id AS devis_id, d.numero_devis,
              bl.id AS bl_id, bl.numero_bl,
              av.id AS avoir_id, av.numero_avoir
       FROM factures f
       LEFT JOIN LATERAL (
         SELECT b.id, b.numero_bl, b.devis_id
         FROM bons_livraison b
         WHERE b.id = f.bl_id OR b.facture_id = f.id
         ORDER BY (b.id = f.bl_id) DESC NULLS LAST, b.id DESC
         LIMIT 1
       ) bl ON TRUE
       LEFT JOIN LATERAL (
         SELECT dv.id, dv.numero_devis
         FROM devis dv
         WHERE dv.id = COALESCE(f.devis_id, bl.devis_id) OR dv.facture_id = f.id
         ORDER BY (dv.id = f.devis_id) DESC NULLS LAST, dv.id DESC
         LIMIT 1
       ) d ON TRUE
       LEFT JOIN LATERAL (
         SELECT fa.id, fa.numero_avoir
         FROM factures_avoir fa
         WHERE fa.facture_origine_id = f.id AND fa.statut <> 'annule' AND fa.deleted_at IS NULL
         ORDER BY fa.id DESC
         LIMIT 1
       ) av ON TRUE
       WHERE f.id = $1`,
      [id]
    );

    // E1-R1 : quand les paiements listés ne font pas le montant payé (données
    // ré-imputées selon E1, facture annulée), dire où est allé l'excédent et
    // d'où vient ce qui a été reçu d'une autre facture.
    const reports = await ClientAllocationService.getFactureReports(factureRows[0], paiementsRows);

    // Lot 05-A/1 : ce que la facture a déjà crédité (avoirs actifs, retours en
    // cours) et ce qu'elle peut encore créditer — les chiffres du refus 422
    // CREDIT_DEPASSE_FACTURE, que l'écran de l'avoir affiche avant l'envoi.
    const credit = await creditFacture(pool, id);

    return {
      ...factureRows[0],
      lignes,
      paiements,
      ...reports,
      montant_credite: credit?.montant_credite ?? 0,
      reste_creditable: credit?.reste_creditable ?? 0,
      origine: originRows[0] || null,
    };
  }

  /**
   * Create invoice with automatic stock deduction (transactional)
   *
   * Avec `idempotency_key` (écran « Nouvelle facture ») : la clé est vérifiée
   * DANS la transaction, sous un verrou par clé — un renvoi arrivé pendant que
   * le premier envoi travaille attend ici, puis trouve la facture validée et
   * la rend (`idempotent: true`) au lieu d'en créer une seconde. Même clé,
   * autre contenu : 409 `CLE_FACTURE_CONFLIT`. La clé et l'empreinte vivent
   * sur la facture (`cle_vente`, `empreinte_vente`, migration 117, comme la
   * vente comptoir) : l'index unique est le dernier filet.
   */
  async create(input: CreateFactureInput): Promise<FactureCreeeResult> {
    const cle = input.idempotency_key || null;
    const empreinte = cle ? empreinteFacture(input) : null;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      if (cle) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [`facture:${cle}`]);
        const existante = await this.lireParCle(cle, client);
        if (existante) {
          await client.query('ROLLBACK');
          return this.verifierMemeFacture(existante, empreinte);
        }
      }
      const { result, afterCommit } = await this.createInTransaction(client, input);
      if (cle) {
        await client.query('UPDATE factures SET cle_vente = $2, empreinte_vente = $3 WHERE id = $1', [
          result.id,
          cle,
          empreinte,
        ]);
      }
      await client.query('COMMIT');
      afterCommit();
      return { ...result, idempotent: false };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      // Filet : deux envois de la même clé validés ensemble malgré le verrou.
      if (cle && (error as { code?: string })?.code === '23505') {
        const existante = await this.lireParCle(cle);
        if (existante) return this.verifierMemeFacture(existante, empreinte);
      }
      logger.error({ err: error }, 'Error creating invoice');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * `GET /factures/par-cle/:cle` : la facture enregistrée sous cette clé de
   * saisie, ou null — l'écran la relit après une coupure avant de dire « pas
   * enregistrée ».
   */
  async findByCle(cle: string): Promise<FactureParCle | null> {
    const trouvee = await this.lireParCle(cle);
    if (!trouvee) return null;
    const { empreinte: _empreinte, ...facture } = trouvee;
    return facture;
  }

  /**
   * Facture portant cette clé. Sans filtre `deleted_at` : l'index unique voit
   * aussi les factures supprimées, la lecture doit les voir pour que le filet
   * `23505` retrouve toujours la facture qui l'a déclenché.
   */
  private async lireParCle(
    cle: string,
    db: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool
  ): Promise<(FactureParCle & { empreinte: string | null }) | null> {
    const { rows } = await db.query(
      `SELECT id, numero_facture, total, statut, date_facture, empreinte_vente
         FROM factures
        WHERE cle_vente = $1
        LIMIT 1`,
      [cle]
    );
    if (rows.length === 0) return null;
    const f = rows[0];
    return {
      id: Number(f.id),
      numero_facture: f.numero_facture,
      total: roundMoney(parseFloat(f.total)),
      statut: f.statut,
      date_facture: f.date_facture ? new Date(f.date_facture).toISOString() : null,
      empreinte: f.empreinte_vente ?? null,
    };
  }

  /** Même clé : même contenu → la facture existante ; autre contenu → 409. */
  private verifierMemeFacture(
    existante: FactureParCle & { empreinte: string | null },
    empreinte: string | null
  ): FactureCreeeResult {
    if (existante.empreinte && empreinte && existante.empreinte !== empreinte) {
      throw businessError(
        409,
        `La facture ${existante.numero_facture} (${formatMontantFcfa(existante.total)}) est déjà enregistrée sous cette saisie, avec d’autres lignes. Ouvrez-la avant de refaire une facture.`,
        'CLE_FACTURE_CONFLIT',
        { facture_id: existante.id, numero_facture: existante.numero_facture }
      );
    }
    return {
      id: existante.id,
      numero_facture: existante.numero_facture,
      total: existante.total,
      idempotent: true,
    };
  }

  /**
   * Corps de `create`, dans une transaction ouverte par l'appelant (la vente
   * comptoir y ajoute ses paiements avant le COMMIT). `afterCommit` envoie les
   * notifications : à n'appeler qu'une fois la transaction validée.
   *
   * `paiementImmediat` : l'appelant encaisse le total dans la même
   * transaction, la facture n'ouvre donc aucun crédit — le plafond du client
   * n'a pas à être vérifié.
   */
  async createInTransaction(
    client: PoolClient,
    input: CreateFactureInput,
    options: { paiementImmediat?: boolean } = {}
  ): Promise<{ result: { id: number; numero_facture: string; total: number }; afterCommit: () => void }> {
    {
      // Reject posts to closed accounting periods
      await checkPeriodIsOpen(new Date(), client);

      const tiers_id = input.tiers_id ?? input.client_id!;
      const { lignes, notes, cree_par, req, remise_globale, remise_globale_pct } = input;
      await declarerActeur(client, cree_par);
      const effectiveLocationId = await this.resolveMagasinLocationId(client, input.location_id, cree_par);

      if (!lignes || lignes.length === 0) {
        throw businessError(422, 'La facture doit contenir au moins un produit');
      }

      // Verify stock availability and collect purchase prices — one query for
      // all products, per-line checks unchanged (identical error messages)
      const ligneProduitIds = [...new Set(lignes.map((l) => l.produit_id))];
      const purchasePricesMap = new Map<number, number>();
      // Lot 26-A2 (D4) : le prix catalogue de chaque produit, pour tracer la remise.
      const catalogue = new Map<number, { reference: string; prix: number }>();
      for (const ligne of lignes) {
        if (!Number.isInteger(ligne.quantite) || ligne.quantite <= 0) {
          throw businessError(422, `Quantité invalide pour le produit ID ${ligne.produit_id} (doit être un entier positif)`);
        }
      }
      {
        const { rows: stockRows } = await client.query(
          // Lot 10-B : le coût d'une vente est le CMP du site qui vend (le prix
          // d'achat du produit suivait le dernier site modifié) ; à défaut de
          // CMP à ce site (stock sans coût), le prix d'achat de la fiche.
          `SELECT p.id, p.nom, p.reference, p.prix_vente, COALESCE(NULLIF(spl.cmp, 0), p.prix_achat, 0.00) as prix_achat, COALESCE(spl.quantite, 0) as stock_location
           FROM produits p
           LEFT JOIN stock_par_location spl ON spl.produit_id = p.id AND spl.location_id = $2
           WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL`,
          [ligneProduitIds, effectiveLocationId]
        );
        const infoByProduit = new Map(stockRows.map((r: any) => [Number(r.id), r]));

        for (const ligne of lignes) {
          const info = infoByProduit.get(ligne.produit_id);
          if (!info) {
            throw businessError(404, `Produit introuvable (n° ${ligne.produit_id}) : il a peut-être été supprimé.`);
          }
          if (parseInt(info.stock_location, 10) < ligne.quantite) {
            throw businessError(
              422,
              `Stock insuffisant pour « ${info.nom} » : ${info.stock_location} disponible(s) à cet emplacement, ${ligne.quantite} demandé(s).`
            );
          }
          purchasePricesMap.set(ligne.produit_id, parseFloat(info.prix_achat || '0.00'));
          catalogue.set(ligne.produit_id, { reference: info.reference, prix: Number(info.prix_vente ?? 0) });
        }
      }

      // Generate invoice number
      const numeroFacture = await generateDocumentNumber('facture', client);

      // Nom et délai de paiement du client (le crédit est contrôlé par
      // CreditService, qui relit le client sous verrou).
      const { rows: clientRows } = await client.query(
        `SELECT
          raison_sociale as nom,
          prenom,
          COALESCE(delai_paiement, 'immediat') as delai_paiement
         FROM tiers
         WHERE id = $1 AND deleted_at IS NULL`,
        [tiers_id]
      );

      if (clientRows.length === 0) {
        throw businessError(404, `Tiers ID ${tiers_id} non trouvé`);
      }

      // Calculate totals (no TVA). Lot 03-B : en francs entiers, chaque ligne
      // arrondie au franc ; la remise sur le total est répartie sur les lignes
      // (leur `remise_montant`), donc Σ lignes = sous-total = total payé.
      const totaux = calculateTotals(lignes, remise_globale, remise_globale_pct);
      const lignesNettes = lignesAvecRemiseRepartie(lignes, totaux);
      const total = totaux.total;
      const sousTotal = total;
      const totalLignes = lignesNettes.map((l) => l.total_ligne);

      // Contrôle du crédit (encours vivant, bons non facturés compris depuis le
      // lot 02-C, verrou du client) — même règle que le bon de livraison.
      if (!options.paiementImmediat) {
        await creditService.assertWithinCreditLimit(client, tiers_id, total, { document: 'cette facture' });
      }

      const delaiPaiement = clientRows[0].delai_paiement || 'immediat';
      const dateEcheance = formatDateForPg(calculateDueDate(delaiPaiement));

      // Guard against legacy DB trigger variants that assume these accounts already exist.
      await ensureRequiredAccountsForInvoice(client);

      // Insert invoice
      let factureResult: any[] = [];
      try {
        await client.query('SAVEPOINT facture_insert');
        const insertWithDueDate = await client.query(
          'INSERT INTO factures (numero_facture, tiers_id, sous_total, tva, total, montant_paye, remaining_due, statut, notes, cree_par, remise_globale, remise_globale_pct, date_echeance, delai_paiement, location_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id',
          [numeroFacture, tiers_id, sousTotal, 0, total, 0, total, 'en_attente', notes || null, cree_par || null, 0, 0, dateEcheance, delaiPaiement, effectiveLocationId]
        );
        factureResult = insertWithDueDate.rows;
      } catch (error: any) {
        if (error?.code !== '42703') {
          throw error;
        }

        await client.query('ROLLBACK TO SAVEPOINT facture_insert');
        const insertLegacy = await client.query(
          'INSERT INTO factures (numero_facture, tiers_id, sous_total, tva, total, montant_paye, remaining_due, statut, notes, cree_par, remise_globale, remise_globale_pct) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id',
          [numeroFacture, tiers_id, sousTotal, 0, total, 0, total, 'en_attente', notes || null, cree_par || null, 0, 0]
        );
        factureResult = insertLegacy.rows;
      }

      const factureId = factureResult[0].id;

      // Batch insert lines and update stock
      const produitIds: number[] = [];
      const quantities: number[] = [];
      const prices: number[] = [];
      const remisesPct: number[] = [];
      const remisesMontant: number[] = [];
      const totals: number[] = [];
      const purchasePrices: number[] = [];

      for (const [index, ligne] of lignesNettes.entries()) {
        produitIds.push(ligne.produit_id);
        quantities.push(ligne.quantite);
        prices.push(ligne.prix_unitaire);
        remisesPct.push(roundMoney(Number(ligne.remise_pct ?? 0)));
        remisesMontant.push(ligne.remise_montant);
        // Reuse the rounded per-line totals the header was built from. Recomputing
        // quantite * prix_unitaire here left the stored lines unrounded while
        // sous_total was rounded per line, so the two disagreed on fractional prices.
        totals.push(totalLignes[index]);
        purchasePrices.push(purchasePricesMap.get(ligne.produit_id) ?? 0.00);
      }

      // Lock every touched stock row in ONE ordered pass (produit_id ASC).
      // A stable lock order across concurrent invoices removes the deadlock
      // exposure the per-line FOR UPDATE loop had.
      const { rows: splRows } = await client.query(
        `SELECT produit_id, quantite
         FROM stock_par_location
         WHERE location_id = $2 AND produit_id = ANY($1::int[])
         ORDER BY produit_id
         FOR UPDATE`,
        [ligneProduitIds, effectiveLocationId]
      );
      const splStock = new Map<number, number>(
        splRows.map((r: any) => [Number(r.produit_id), parseInt(r.quantite, 10)])
      );

      // Lot 10-A : no row at the selling location = nothing to sell there. The
      // old fallback to produits.stock sold, from a shop, stock held at the
      // depot (D2) without taking it out of anywhere.

      // Per-line validation on a running balance (duplicate lines of one
      // product see the stock left by the previous line, exactly like the
      // sequential loop did), building movement rows as we go.
      const mvtProduits: number[] = [];
      const mvtQuantites: number[] = [];
      const mvtAvant: number[] = [];
      const mvtApres: number[] = [];
      const deductSpl = new Map<number, number>();
      for (const ligne of lignes) {
        const currentStock = splStock.get(ligne.produit_id) ?? 0;
        if (currentStock < ligne.quantite) {
          throw businessError(422, `Stock insuffisant pour « ${await produitNom(client, ligne.produit_id)} » : ${currentStock} disponible(s) à cet emplacement, ${ligne.quantite} demandé(s).`);
        }
        splStock.set(ligne.produit_id, currentStock - ligne.quantite);
        deductSpl.set(ligne.produit_id, (deductSpl.get(ligne.produit_id) ?? 0) + ligne.quantite);
        mvtProduits.push(ligne.produit_id);
        mvtQuantites.push(-ligne.quantite);
        mvtAvant.push(currentStock);
        mvtApres.push(currentStock - ligne.quantite);
      }

      // Set-based deductions, race guard kept (quantite >= total demanded)
      if (deductSpl.size > 0) {
        const ids = [...deductSpl.keys()];
        const qtes = ids.map((id) => deductSpl.get(id)!);
        const { rows: updated } = await client.query(
          `UPDATE stock_par_location spl
           SET quantite = spl.quantite - v.qte
           FROM (SELECT unnest($1::int[]) AS pid, unnest($2::int[]) AS qte) v
           WHERE spl.produit_id = v.pid AND spl.location_id = $3 AND spl.quantite >= v.qte
           RETURNING spl.produit_id`,
          [ids, qtes, effectiveLocationId]
        );
        if (updated.length !== ids.length) {
          const ok = new Set(updated.map((r: any) => Number(r.produit_id)));
          const failed = ids.find((id) => !ok.has(id));
          throw businessError(422, `Stock insuffisant pour « ${await produitNom(client, failed!)} » : il vient d’être vendu depuis un autre poste. Vérifiez le stock et réessayez.`);
        }
      }

      // One movement row per invoice line (committed with the facture)
      await client.query(
        `INSERT INTO mouvements_stock
           (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
         SELECT unnest($1::int[]), 'vente', unnest($2::int[]), unnest($3::int[]), unnest($4::int[]), $5, $6, $7`,
        [mvtProduits, mvtQuantites, mvtAvant, mvtApres, `Vente — facture ${numeroFacture}`, numeroFacture, effectiveLocationId]
      );

      // Batch insert invoice lines without tax, capturing purchase price. Lot
      // 03-B : prix, remise et net — le client voit les trois.
      await client.query(
        `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, remise_pct, remise_montant, total_ligne, prix_achat_unitaire)
         SELECT 'facture', $1, unnest($2::int[]), unnest($3::int[]), unnest($4::numeric[]), unnest($5::numeric[]), unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::numeric[])`,
        [factureId, produitIds, quantities, prices, remisesPct, remisesMontant, totals, purchasePrices]
      );

      // Customer ledger: debit entry for new invoice
      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'facture', $2, $3, $4, 0, $5, $6)`,
        [tiers_id, factureId, numeroFacture, total, notes || null, cree_par || null]
      );

      // Recompute FIFO allocation (also refreshes clients.solde_actuel). Lot
      // 04-B (question 13) : l'acompte du client se propose (fiche facture,
      // « Acomptes disponibles »), il n'est plus déduit d'office d'une facture
      // neuve — une vente comptoir payée en entier passe donc (avant : 422
      // « dépasse le reste dû », l'acompte ayant déjà réduit la facture).
      await ClientAllocationService.recomputeClientAllocations(tiers_id, {
        transaction: client,
        acomptePoolCap: await ClientAllocationService.countedAcompteMoney(tiers_id, client),
      });

      // Audit inside the transaction so it's atomic with the sale. Lot 26-A2
      // (D4) : chaque ligne garde prix catalogue, prix vendu et remise — la
      // souris vendue 4 000 au lieu de 5 000 ne laissait que le total. Lot
      // 03-B : la remise est ce que le client ne paie pas par rapport au
      // catalogue (prix baissé, remise de ligne, part de la remise globale).
      const lignesTracees = lignesNettes.map((ligne, index) => {
        const cat = catalogue.get(ligne.produit_id);
        const prixCatalogue = cat?.prix ?? 0;
        const remise = roundMoney(prixCatalogue * ligne.quantite - totalLignes[index]);
        return {
          produit_id: ligne.produit_id,
          reference: cat?.reference ?? null,
          quantite: ligne.quantite,
          prix_catalogue: prixCatalogue,
          prix_vendu: Number(ligne.prix_unitaire),
          ...(Number(ligne.remise_pct ?? 0) > 0 ? { remise_pct: roundMoney(Number(ligne.remise_pct)) } : {}),
          remise: remise > 0 ? remise : 0,
          total: totalLignes[index],
        };
      });
      // Remises des lignes seules (prix baissé, remise de ligne) : la remise sur
      // le total est tracée à part, elle n'est pas comptée deux fois.
      const remiseLignes = lignesNettes.reduce((t, ligne, index) => {
        const prixCatalogue = catalogue.get(ligne.produit_id)?.prix ?? 0;
        return t + Math.max(0, prixCatalogue * ligne.quantite - totaux.totalLignes[index]);
      }, 0);
      await AuditService.trace(client, {
        userId: cree_par ?? null,
        action: 'create',
        table: 'factures',
        recordId: factureId,
        documentNumero: numeroFacture,
        montant: total,
        magasinId: await magasinDeLocation(client, effectiveLocationId),
        apres: {
          tiers_id,
          client: clientRows[0].nom,
          // Lot 03-B : avant la remise sur le total (répartie sur les lignes).
          sous_total: totaux.sousTotal,
          remise_globale: totaux.remiseGlobale,
          ...(totaux.remiseGlobalePct ? { remise_globale_pct: totaux.remiseGlobalePct } : {}),
          remise_lignes: roundMoney(remiseLignes),
          total,
          lignes: lignesTracees,
        },
        req,
      });

      // Notifications temps réel — après le COMMIT et non bloquantes : une panne
      // de notification ne doit jamais annuler une vente déjà enregistrée.
      const afterCommit = () => {
        NotificationService.safely(() =>
          NotificationService.invoiceCreated({
            id: factureId,
            numero: numeroFacture,
            total,
            client_nom: clientRows[0].nom,
          })
        );
        NotificationService.safely(() => NotificationService.checkLowStock(produitIds));
      };

      return { result: { id: factureId, numero_facture: numeroFacture, total }, afterCommit };
    }
  }

  /**
   * Update invoice status. Only 'annulee' and 'en_attente' may be asked for:
   * 'payee' / 'partielle' derive from the payments.
   *
   * 'annulee' runs the full cancellation (see `annuler`): contra GL entries,
   * restock, client balance. 'en_attente' never revives a cancelled invoice
   * (its entries were reversed and its goods restocked) and never overrides a
   * paid status; on an unpaid invoice it is a no-op.
   */
  async updateStatut(id: number, statut: string, userId?: number, req?: any): Promise<boolean> {
    if (statut === 'payee' || statut === 'partielle') {
      throw businessError(
        400,
        'Le statut « payée » ou « partiellement payée » découle des paiements : il ne se choisit pas.'
      );
    }
    if (statut !== 'en_attente' && statut !== 'annulee') {
      throw businessError(400, 'Statut de facture inconnu.');
    }

    if (statut === 'annulee') {
      return (await this.annuler(id, userId, req)) !== null;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT numero_facture, statut, montant_paye FROM factures WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const facture = rows[0];
      if (facture.statut === 'annulee') {
        throw businessError(
          409,
          `La facture ${facture.numero_facture} est annulée : ses écritures ont été contre-passées et ses articles remis en stock. Établissez une nouvelle facture.`,
          'FACTURE_ANNULEE'
        );
      }
      if (parseFloat(facture.montant_paye) > 0) {
        throw businessError(
          409,
          `Le statut de la facture ${facture.numero_facture} découle de ses paiements : il ne se modifie pas à la main.`
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Cancel an unpaid invoice (decision 2026-10-23: cancelling reverses its
   * accounting and restocks). One transaction, invoice row locked:
   *
   *  1. Refused (409) when anything is settled on it (payments, acompte
   *     applications, old-style acompte imputations, FIFO allocation), when a
   *     pending/approved return or an active avoir refers to it, or when it is
   *     already cancelled; refused (422 PERIOD_CLOSED) when the current
   *     accounting period is closed — the 075 trigger enforces the same thing
   *     on every contra line.
   *  2. Contra entries: every line the 072 trigger posted for the invoice
   *     (piece_type 'facture') is mirrored — same journal, account (compte_id
   *     AND compte_numero, whichever the posting carried), tiers, debit/credit
   *     swapped — dated today, libellé « Annulation facture FAC-… ». The
   *     invoice's net effect on every account is then zero.
   *  3. Restock with one mouvements_stock row per product: a counter invoice
   *     returns its own lines at its location; an invoice issued from delivery
   *     notes returns what those BLs delivered, at their location, and the BLs
   *     are cancelled with it (they cannot be cancelled again → no double
   *     restock). Inflows are costed at the sale-time unit cost (same rule as a
   *     client return), so cmp/valeur_stock stay consistent (076).
   *  4. Customer ledger credit line, FIFO recompute capped to the acompte money
   *     already counted (no deposit gets spent as a side effect), so the
   *     client's balance drops by the invoice total.
   *
   * Commissions need no write: payroll and the employee sheet already skip the
   * commissions of cancelled invoices (100).
   *
   * Returns null when the invoice does not exist (or is deleted).
   */
  async annuler(id: number, userId?: number, req?: any): Promise<FactureAnnulationResult | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId);

      const { rows: factRows } = await client.query(
        `SELECT id, numero_facture, statut, tiers_id, total, montant_paye, location_id, bl_id, devis_id
         FROM factures
         WHERE id = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [id]
      );
      if (factRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const facture = factRows[0];
      const numero: string = facture.numero_facture;

      if (facture.statut === 'annulee') {
        throw businessError(409, `La facture ${numero} est déjà annulée.`, 'FACTURE_DEJA_ANNULEE');
      }

      // Lot 05-B : le retour et l'avoir d'abord — un avoir déduit de la
      // facture y figure comme un paiement ; le message nomme l'avoir à annuler
      // (son annulation défait la déduction), pas « ses paiements ».
      const { rows: retourRows } = await client.query(
        `SELECT r.numero_retour
         FROM retours r
         WHERE r.statut IN ('en_attente', 'traite')
           AND EXISTS (SELECT 1 FROM retour_lignes rl WHERE rl.retour_id = r.id AND rl.facture_id = $1)
         ORDER BY r.id
         LIMIT 1`,
        [id]
      );
      if (retourRows[0]) {
        throw businessError(
          409,
          `Impossible d’annuler la facture ${numero} : le retour ${retourRows[0].numero_retour} la concerne. Annulez d’abord ce retour.`,
          'FACTURE_RETOUR_ACTIF'
        );
      }

      const { rows: avoirRows } = await client.query(
        `SELECT fa.numero_avoir
         FROM factures_avoir fa
         WHERE (fa.facture_origine_id = $1 OR fa.facture_appliquee_id = $1
                OR EXISTS (SELECT 1 FROM paiements p WHERE p.avoir_id = fa.id AND p.facture_id = $1))
           AND fa.deleted_at IS NULL
           AND fa.statut IS DISTINCT FROM 'annule'
         ORDER BY fa.id
         LIMIT 1`,
        [id]
      );
      if (avoirRows[0]) {
        throw businessError(
          409,
          `Impossible d’annuler la facture ${numero} : l’avoir ${avoirRows[0].numero_avoir} la concerne. Annulez d’abord cet avoir.`,
          'FACTURE_AVOIR_ACTIF'
        );
      }

      // Nothing may be settled on it: payment rows (direct or from an acompte),
      // pre-048 acompte imputations, or money the FIFO allocation put there.
      const { rows: paidRows } = await client.query(
        `SELECT
           COALESCE((SELECT SUM(montant) FROM paiements
                     WHERE facture_id = $1 AND deleted_at IS NULL), 0)
         + COALESCE((SELECT SUM(montant) FROM acomptes_clients
                     WHERE facture_id_applique = $1 AND statut = 'utilise' AND deleted_at IS NULL), 0) AS regle`,
        [id]
      );
      const regle = Math.max(
        roundMoney(parseFloat(paidRows[0].regle) || 0),
        roundMoney(parseFloat(facture.montant_paye) || 0)
      );
      if (regle > 0) {
        throw businessError(
          409,
          `Impossible d’annuler la facture ${numero} : ${formatMontantFcfa(regle)} y sont déjà réglés. Supprimez d’abord ses paiements, ou établissez un avoir.`,
          'FACTURE_REGLEE'
        );
      }

      // The contra entries are dated today: a closed current period refuses
      // them. Friendly check first; the 075 trigger stays the hard guarantee.
      try {
        await checkPeriodIsOpen(new Date(), client);
      } catch (err: any) {
        if (err?.code === 'PERIOD_CLOSED') throw this.periodClosedError(numero, err.message);
        throw err;
      }

      // Read before anything changes (see ClientAllocationService).
      const countedAcomptes = await ClientAllocationService.countedAcompteMoney(facture.tiers_id, client);

      const ecrituresContrePassees = await this.contrePasserEcritures(client, id, numero, userId);

      const restock = await this.remettreEnStock(client, facture);
      // Lot 01-A : un devis « Facturé » dont un bon vient d'être annulé avec sa
      // facture redevient « Confirmé » (il reste à livrer).
      if (restock.bons_livraison.length > 0) {
        const { rows: devisDesBons } = await client.query(
          `SELECT DISTINCT devis_id FROM bons_livraison
            WHERE id = ANY($1::int[]) AND devis_id IS NOT NULL
            ORDER BY devis_id`,
          [restock.bons_livraison.map((b) => b.id)]
        );
        for (const r of devisDesBons) await synchroniserStatutDevis(client, Number(r.devis_id));
      }

      await client.query(
        `UPDATE factures
         SET statut = 'annulee', montant_paye = 0, remaining_due = 0, modifie_par = $2
         WHERE id = $1`,
        [id, userId ?? null]
      );

      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'ajustement', $2, $3, 0, $4, $5, $6)`,
        [facture.tiers_id, id, numero, facture.total, `Annulation facture ${numero}`, userId ?? null]
      );

      await ClientAllocationService.recomputeClientAllocations(facture.tiers_id, {
        transaction: client,
        userId: userId ?? null,
        acomptePoolCap: countedAcomptes,
      });

      const message = this.annulationMessage(numero, ecrituresContrePassees, restock);

      // Audit inside the transaction: atomic with the cancellation.
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'cancel',
        table: 'factures',
        recordId: id,
        documentNumero: numero,
        montant: Number(facture.total),
        magasinId: await magasinDeLocation(client, facture.location_id ?? null),
        avant: { statut: facture.statut, total: Number(facture.total) },
        apres: {
          statut: 'annulee',
          ecritures_contre_passees: ecrituresContrePassees,
          articles_remis_en_stock: restock.articles.map((a) => ({
            produit_id: a.produit_id,
            quantite: a.quantite,
            location_id: a.location_id,
          })),
          bons_livraison_annules: restock.bons_livraison.map((b) => b.numero_bl),
        },
        req,
      });

      await client.query('COMMIT');

      logger.info({ factureId: id, ecrituresContrePassees, articles: restock.articles.length }, 'Invoice cancelled');

      return {
        id,
        numero_facture: numero,
        statut: 'annulee',
        ecritures_contre_passees: ecrituresContrePassees,
        articles_remis_en_stock: restock.articles,
        emplacements: restock.emplacements,
        bons_livraison_annules: restock.bons_livraison,
        message,
      };
    } catch (err: any) {
      await client.query('ROLLBACK');
      // The 075 trigger fired (period closed between the check and the insert).
      if (err?.code === 'P0001' && /p[ée]riode comptable/i.test(String(err.message))) {
        const { rows } = await pool.query('SELECT numero_facture FROM factures WHERE id = $1', [id]);
        throw this.periodClosedError(rows[0]?.numero_facture ?? `n° ${id}`, err.message);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private periodClosedError(numero: string, sourceMessage: string) {
    const periode = periodFromMessage(sourceMessage);
    return businessError(
      422,
      `Impossible d’annuler la facture ${numero} : la période comptable ${periode ?? 'en cours'} est clôturée, ses écritures ne peuvent pas être contre-passées.`,
      'PERIOD_CLOSED'
    );
  }

  /**
   * Mirror every GL line posted for the invoice: same journal, accounts and
   * tiers, debit and credit swapped, dated now. Copies compte_id AND
   * compte_numero as posted, so every report — whichever key it groups by —
   * nets the invoice to zero. Returns the number of contra lines written.
   */
  private async contrePasserEcritures(
    client: any,
    factureId: number,
    numero: string,
    userId?: number
  ): Promise<number> {
    const { rows } = await client.query(
      `INSERT INTO ecritures_comptables
         (numero_piece, date_ecriture, journal, piece_id, piece_type, ligne_numero,
          compte_id, compte_numero, debit, credit, libelle, tiers_id, reference_type, reference_id, cree_par)
       SELECT COALESCE(ec.numero_piece, $2), CURRENT_TIMESTAMP, ec.journal, ec.piece_id, ec.piece_type,
              m.max_ligne + ROW_NUMBER() OVER (ORDER BY ec.ligne_numero NULLS LAST, ec.id),
              ec.compte_id, ec.compte_numero, ec.credit, ec.debit, $3, ec.tiers_id,
              ec.reference_type, ec.reference_id, $4
       FROM ecritures_comptables ec
       CROSS JOIN (
         SELECT COALESCE(MAX(ligne_numero), 0) AS max_ligne
         FROM ecritures_comptables
         WHERE piece_type = 'facture' AND piece_id = $1
       ) m
       WHERE ec.piece_type = 'facture' AND ec.piece_id = $1
         AND (ec.debit <> 0 OR ec.credit <> 0)
       RETURNING id`,
      [factureId, numero, `Annulation facture ${numero}`, userId ?? null]
    );
    return rows.length;
  }

  /**
   * Put back in stock what the sale took out (see `annuler`, step 3).
   * Delivery-note sales: the BLs carried the stock-out, so their delivered
   * quantities return at their location and the BLs are cancelled.
   * Counter sales: the invoice lines return at the invoice's location.
   */
  private async remettreEnStock(
    client: any,
    facture: { id: number; numero_facture: string; location_id: number | null; bl_id: number | null; devis_id: number | null }
  ): Promise<{
    articles: FactureAnnulationResult['articles_remis_en_stock'];
    emplacements: FactureAnnulationResult['emplacements'];
    bons_livraison: FactureAnnulationResult['bons_livraison_annules'];
  }> {
    const numero = facture.numero_facture;
    const { rows: principalRows } = await client.query(
      'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
    );
    const principalId: number | null = principalRows[0]?.id ?? null;

    // BLs of this sale: linked either way (factures.bl_id / bons_livraison.facture_id).
    let { rows: bls } = await client.query(
      `SELECT id, numero_bl, statut, location_id
       FROM bons_livraison
       WHERE deleted_at IS NULL AND (id = $2 OR facture_id = $1)
       ORDER BY id
       FOR UPDATE`,
      [facture.id, facture.bl_id]
    );
    // An invoice converted straight from its devis (devis.facture_id) bills the
    // devis' delivered BLs, which stay 'livre' and unlinked.
    if (bls.length === 0 && facture.devis_id) {
      const { rows: devisRows } = await client.query(
        'SELECT id FROM devis WHERE id = $1 AND facture_id = $2',
        [facture.devis_id, facture.id]
      );
      if (devisRows[0]) {
        ({ rows: bls } = await client.query(
          `SELECT id, numero_bl, statut, location_id
           FROM bons_livraison
           WHERE deleted_at IS NULL AND devis_id = $1 AND statut = 'livre'
           ORDER BY id
           FOR UPDATE`,
          [facture.devis_id]
        ));
      }
    }
    const delivered = bls.filter((b: any) => b.statut === 'livre' || b.statut === 'facture');

    const items: RestockItem[] = [];
    if (delivered.length > 0) {
      for (const bl of delivered) {
        const locationId = bl.location_id ?? facture.location_id ?? principalId;
        const { rows: lignes } = await client.query(
          // Lot 03-A : une ligne livrée à 0 n'est pas sortie, elle ne rentre pas
          // (`NULLIF(…, 0)` remettait en stock la quantité commandée).
          `SELECT produit_id, COALESCE(quantite_livree, quantite, 0) AS quantite
           FROM document_lignes
           WHERE document_type = 'bl' AND document_id = $1 AND produit_id IS NOT NULL`,
          [bl.id]
        );
        for (const l of lignes) {
          items.push({ produitId: Number(l.produit_id), locationId, quantite: Number(l.quantite) });
        }
      }
    } else {
      const locationId = facture.location_id ?? principalId;
      const { rows: lignes } = await client.query(
        `SELECT produit_id, quantite
         FROM document_lignes
         WHERE document_type = 'facture' AND document_id = $1 AND produit_id IS NOT NULL`,
        [facture.id]
      );
      for (const l of lignes) {
        items.push({ produitId: Number(l.produit_id), locationId: locationId as number, quantite: Number(l.quantite) });
      }
    }

    // One movement per product and location, in a stable lock order.
    const merged = new Map<string, RestockItem>();
    for (const item of items) {
      if (!(item.quantite > 0)) continue;
      if (item.locationId === null || item.locationId === undefined) {
        throw businessError(
          422,
          `Impossible d’annuler la facture ${numero} : aucun emplacement actif pour remettre ses articles en stock.`
        );
      }
      const key = `${item.produitId}:${item.locationId}`;
      const existing = merged.get(key);
      if (existing) existing.quantite += item.quantite;
      else merged.set(key, { ...item });
    }
    const toRestock = [...merged.values()].sort(
      (a, b) => a.produitId - b.produitId || a.locationId - b.locationId
    );

    // Sale-time unit cost recorded on the invoice lines (061), like a client return.
    const { rows: costRows } = await client.query(
      `SELECT produit_id,
              SUM(quantite * prix_achat_unitaire) / NULLIF(SUM(quantite), 0) AS cout
       FROM document_lignes
       WHERE document_type = 'facture' AND document_id = $1
         AND produit_id IS NOT NULL AND prix_achat_unitaire > 0
       GROUP BY produit_id`,
      [facture.id]
    );
    const costByProduit = new Map<number, number>(
      costRows.map((r: any) => [Number(r.produit_id), roundMoney(Number(r.cout))])
    );

    const blLabel = delivered.length > 0
      ? ` (${delivered.map((b: any) => b.numero_bl).join(', ')})`
      : '';
    for (const item of toRestock) {
      await applyStockMovement(client, {
        produitId: item.produitId,
        locationId: item.locationId,
        delta: item.quantite,
        unitCost: costByProduit.get(item.produitId) ?? null,
        type: 'vente',
        raison: `Annulation facture ${numero}${blLabel}`,
        reference: numero,
      });
    }

    if (delivered.length > 0) {
      await client.query(
        `UPDATE bons_livraison SET statut = 'annule', updated_at = CURRENT_TIMESTAMP
         WHERE id = ANY($1::int[])`,
        [delivered.map((b: any) => b.id)]
      );
    }

    const produitIds = [...new Set(toRestock.map((i) => i.produitId))];
    const locationIds = [...new Set(toRestock.map((i) => i.locationId))];
    const [{ rows: produitRows }, { rows: locationRows }] = await Promise.all([
      client.query('SELECT id, nom FROM produits WHERE id = ANY($1::int[])', [produitIds]),
      client.query('SELECT id, nom FROM stock_locations WHERE id = ANY($1::int[]) ORDER BY id', [locationIds]),
    ]);
    const produitNom = new Map<number, string>(produitRows.map((r: any) => [Number(r.id), r.nom]));
    const locationNom = new Map<number, string>(locationRows.map((r: any) => [Number(r.id), r.nom]));

    return {
      articles: toRestock.map((i) => ({
        produit_id: i.produitId,
        produit_nom: produitNom.get(i.produitId) ?? `n° ${i.produitId}`,
        quantite: i.quantite,
        location_id: i.locationId,
        location_nom: locationNom.get(i.locationId) ?? `n° ${i.locationId}`,
      })),
      emplacements: locationIds.map((lid) => ({ id: lid, nom: locationNom.get(lid) ?? `n° ${lid}` })),
      bons_livraison: delivered.map((b: any) => ({ id: Number(b.id), numero_bl: b.numero_bl })),
    };
  }

  /**
   * « Facture FAC-… annulée : écritures contre-passées, articles remis en stock
   * à Hitek Plateau. » (+ « Bon de livraison BL-… annulé. » for a BL sale).
   */
  private annulationMessage(
    numero: string,
    ecritures: number,
    restock: { emplacements: Array<{ nom: string }>; bons_livraison: Array<{ numero_bl: string }>; articles: unknown[] }
  ): string {
    const gl = ecritures > 0 ? 'écritures contre-passées' : 'aucune écriture à contre-passer';
    const lieux = restock.emplacements.map((e) => e.nom);
    const stock = restock.articles.length > 0
      ? `articles remis en stock à ${lieux.length > 1 ? `${lieux.slice(0, -1).join(', ')} et ${lieux[lieux.length - 1]}` : lieux[0]}`
      : 'aucun article à remettre en stock';
    let message = `Facture ${numero} annulée : ${gl}, ${stock}.`;
    const bls = restock.bons_livraison.map((b) => b.numero_bl);
    if (bls.length === 1) message += ` Le bon de livraison ${bls[0]} est annulé.`;
    else if (bls.length > 1) message += ` Les bons de livraison ${bls.join(', ')} sont annulés.`;
    return message;
  }

  /**
   * Soft delete invoice with optional stock restoration.
   *
   * The restock now writes its mouvements_stock rows (it used to change stock
   * silently) and is skipped for an invoice whose cancellation already put its
   * goods back — deleting a cancelled invoice with restaurer_stock=true no
   * longer restocks twice.
   */
  async delete(id: number, restaurerStock: boolean = false, userId?: number, req?: any): Promise<boolean> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: factureRows } = await client.query(
        `SELECT numero_facture, statut, tiers_id, location_id, total, montant_paye, remaining_due,
                date_facture, remise_globale
           FROM factures WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id]
      );
      if (factureRows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }

      const clientId = factureRows[0].tiers_id;
      const numero: string = factureRows[0].numero_facture;

      let alreadyRestocked = false;
      if (restaurerStock && factureRows[0].statut === 'annulee') {
        const { rows } = await client.query(
          `SELECT 1 FROM mouvements_stock
           WHERE reference_liee = $1 AND quantite > 0 AND raison LIKE 'Annulation facture%'
           LIMIT 1`,
          [numero]
        );
        alreadyRestocked = rows.length > 0;
      }

      if (restaurerStock && !alreadyRestocked) {
        const { rows: locationRows } = await client.query(
          'SELECT COALESCE($1::int, (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1)) as effective_location_id',
          [factureRows[0].location_id]
        );
        const effectiveLocationId = locationRows[0]?.effective_location_id;

        const { rows: lignesRows } = await client.query(
          `SELECT produit_id, SUM(quantite)::int AS quantite
           FROM document_lignes
           WHERE document_type = 'facture' AND document_id = $1 AND produit_id IS NOT NULL
           GROUP BY produit_id
           ORDER BY produit_id`,
          [id]
        );

        for (const ligne of lignesRows) {
          if (!(Number(ligne.quantite) > 0) || !effectiveLocationId) continue;
          await applyStockMovement(client, {
            produitId: Number(ligne.produit_id),
            locationId: Number(effectiveLocationId),
            delta: Number(ligne.quantite),
            unitCost: null,
            type: 'vente',
            raison: `Suppression facture ${numero}`,
            reference: numero,
          });
        }
      }

      // Lot 04-B : lu avant la suppression — la facture supprimée ne fait pas
      // partir les acomptes du client sur ses autres factures.
      const acomptesDejaComptes = await ClientAllocationService.countedAcompteMoney(clientId, client);

      await client.query('UPDATE factures SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);

      // Recompute FIFO allocation for this client (deleted invoice releases its allocation)
      await ClientAllocationService.recomputeClientAllocations(clientId, {
        transaction: client,
        acomptePoolCap: acomptesDejaComptes,
      });

      // Lot 26-A2 (D5) : ce qu'était la facture (avant vide jusque-là), dans la transaction.
      const f = factureRows[0];
      const { rows: lignesAvant } = await client.query(
        `SELECT dl.produit_id, p.reference, dl.quantite, dl.prix_unitaire::float AS prix_vendu,
                GREATEST(dl.quantite * dl.prix_unitaire - dl.total_ligne, 0)::float AS remise,
                dl.total_ligne::float AS total
           FROM document_lignes dl LEFT JOIN produits p ON p.id = dl.produit_id
          WHERE dl.document_type = 'facture' AND dl.document_id = $1
          ORDER BY dl.id`,
        [id]
      );
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'delete',
        table: 'factures',
        recordId: id,
        documentNumero: numero,
        montant: Number(f.total),
        magasinId: await magasinDeLocation(client, f.location_id ?? null),
        avant: {
          statut: f.statut,
          tiers_id: f.tiers_id,
          date_facture: f.date_facture,
          total: Number(f.total),
          montant_paye: Number(f.montant_paye),
          reste_du: Number(f.remaining_due),
          remise_globale: Number(f.remise_globale ?? 0),
          lignes: lignesAvant,
        },
        apres: { stock_restaure: restaurerStock && !alreadyRestocked },
        req,
      });

      await client.query('COMMIT');

      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get dashboard stats
   */
  async getStats(): Promise<any> {
    const { rows: totalFactures } = await pool.query(
      'SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as montant FROM factures WHERE statut != $1 AND deleted_at IS NULL',
      ['annulee']
    );
    const { rows: facturesMois } = await pool.query(
      // Lot 23-A : mois en cours en plage (index utilisable), pas en EXTRACT.
      `SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as montant FROM factures
        WHERE date_facture >= date_trunc('month', CURRENT_DATE)
          AND date_facture < date_trunc('month', CURRENT_DATE) + INTERVAL '1 month'
          AND statut != $1 AND deleted_at IS NULL`,
      ['annulee']
    );
    // Lot 05-D : le chiffre d'affaires est net des avoirs (`ventes_nettes`) ;
    // `montant` reste le facturé (« … facturés » sous le nombre de factures).
    const { rows: [chiffre] } = await pool.query(
      `SELECT COALESCE(SUM(v.montant), 0) AS total,
              COALESCE(SUM(v.montant) FILTER (
                WHERE v.jour >= date_trunc('month', CURRENT_DATE)
                  AND v.jour < date_trunc('month', CURRENT_DATE) + INTERVAL '1 month'), 0) AS mois
         FROM ventes_nettes v`
    );

    return {
      total_factures: totalFactures[0],
      factures_mois: facturesMois[0],
      chiffre_affaires: chiffre,
    };
  }

  /**
   * Get revenue trends
   */
  async getRevenueTrends(days: number = 30): Promise<any[]> {
    // Lot 05-D : chiffre d'affaires net par jour, chaque avoir à son jour (un
    // jour sans vente mais avec un avoir est négatif) ; `count` = factures.
    const { rows } = await pool.query(
      `SELECT
        v.jour as date,
        COUNT(DISTINCT v.piece_id) FILTER (WHERE v.origine = 'facture') as count,
        COALESCE(SUM(v.montant), 0) as total
       FROM ventes_nettes v
       WHERE v.jour >= CURRENT_DATE - ($1 || ' days')::interval
       GROUP BY v.jour
       ORDER BY date ASC`,
      [days]
    );
    return rows;
  }

  /**
   * Produits les plus vendus sur les `jours` derniers jours (aujourd'hui compris).
   *
   * Lot 23-A (fiche 23, D4) : le classement lisait toutes les lignes de
   * facture depuis toujours, factures annulées et supprimées comprises, sans
   * déduire les retours (écran Dell 51 « vendus » pour 50).
   * Lot 05-D : il lit `ventes_nettes` comme le chiffre d'affaires — ventes
   * de la période moins les articles rendus par un avoir de la période (un
   * retour compte à son avoir) ; quantité et montant nets.
   */
  async getTopProducts(limit: number = 5, jours: number = 30): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT p.id,
              p.nom,
              p.reference,
              SUM(v.quantite) AS total_quantite,
              SUM(v.montant) AS total_ventes
         FROM ventes_nettes v
         JOIN produits p ON p.id = v.produit_id
        WHERE v.jour >= CURRENT_DATE - ($2::int - 1)
        GROUP BY p.id, p.nom, p.reference
       HAVING SUM(v.quantite) > 0
        ORDER BY total_quantite DESC, total_ventes DESC, p.nom
        LIMIT $1`,
      [limit, jours]
    );
    return rows;
  }

  /**
   * Meilleurs clients, toutes périodes. Lot 05-D : chiffre d'affaires net
   * de leurs avoirs (`ventes_nettes`) ; un client dont tout a été rendu n'y
   * figure plus.
   */
  async getTopClients(limit: number = 5): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT
        t.id as tiers_id,
        t.raison_sociale as nom,
        t.prenom,
        COUNT(DISTINCT v.piece_id) FILTER (WHERE v.origine = 'facture') as nombre_factures,
        SUM(v.montant) as total_depenses
       FROM ventes_nettes v
       JOIN tiers t ON t.id = v.tiers_id
       GROUP BY t.id, t.raison_sociale, t.prenom
       HAVING SUM(v.montant) > 0
       ORDER BY total_depenses DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  }
}

export const factureService = new FactureService();
