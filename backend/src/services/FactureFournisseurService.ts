import type { Pool, PoolClient } from 'pg';
import pool from '../db/connection';
import { BaseService } from './BaseService';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';
import { checkPeriodIsOpen } from './PeriodService';
import { businessError, businessStatusOf } from '../utils/errors';
import { computeLineTotals } from './PricingService';
import { SupplierAllocationService } from './SupplierAllocationService';
import { caisseMagasinService } from './CaisseMagasinService';
import { isPaymentMethod } from '../utils/paymentMethods';
import { mouvementLibelle, tiersNomSql } from '../utils/caisseLibelle';

type Queryable = Pool | PoolClient;

/** Paiement fournisseur enregistré (ou rejoué) et état de sa facture après lui. */
export interface PaiementFournisseurResult {
  /** Renvoi d'une même `idempotency_key` : le paiement déjà enregistré, rien n'a été écrit. */
  idempotent: boolean;
  id: number;
  facture_id: number;
  montant: number;
  methode_paiement: string;
  reference: string | null;
  /** Tenus par le trigger `trg_paiement_ff_iud` (somme des paiements non supprimés). */
  montant_paye: number;
  reste_due: number;
  statut: string;
}

interface PaiementFournisseurRow {
  id: number;
  facture_id: number;
  montant: string;
  methode_paiement: string;
  reference: string | null;
  montant_paye: string;
  reste_due: string;
  statut: string;
}

/** Paiement fournisseur et état de sa facture, tels qu'ils sont en base. */
const PAIEMENT_FOURNISSEUR_SQL = `
  SELECT pf.id, pf.facture_id, pf.montant, pf.methode_paiement, pf.reference,
         ff.montant_paye, ff.reste_due, ff.statut
    FROM paiements_fournisseur pf
    JOIN factures_fournisseur ff ON ff.id = pf.facture_id`;

function versResultat(row: PaiementFournisseurRow): Omit<PaiementFournisseurResult, 'idempotent'> {
  return {
    id: row.id,
    facture_id: row.facture_id,
    montant: Number(row.montant),
    methode_paiement: row.methode_paiement,
    reference: row.reference,
    montant_paye: Number(row.montant_paye),
    reste_due: Number(row.reste_due),
    statut: row.statut,
  };
}

export interface FactureFournisseurLigneInput {
  produit_id?: number;
  description?: string;
  quantite: number;
  prix_unitaire: number;
  tva_taux?: number;
}

export interface CreateFactureFournisseurInput {
  tiers_id: number;
  fournisseur_id?: number;
  reception_id?: number;
  commande_id?: number;
  numero_facture_fournisseur: string;
  date_facture: string;
  date_echeance?: string;
  condition_paiement?: string;
  lignes: FactureFournisseurLigneInput[];
  notes?: string;
  cree_par?: number;
  req?: any;
}

export interface FactureFournisseurRecord {
  id: number;
  tiers_id: number;
  commande_id: number | null;
  reception_id: number | null;
  numero_facture_fournisseur: string;
  numero_facture_interne: string;
  date_facture: string;
  date_echeance: string | null;
  sous_total: number;
  tva: number;
  total: number;
  montant_paye: number;
  reste_due: number;
  statut: string;
  condition_paiement: string | null;
  notes: string | null;
  cree_par: number | null;
  created_at: string;
}

export class FactureFournisseurService extends BaseService<FactureFournisseurRecord> {
  protected tableName = 'factures_fournisseur';
  protected selectColumns = 'ff.id, ff.tiers_id, ff.commande_id, ff.reception_id, ff.numero_facture_fournisseur, ff.numero_facture_interne, ff.date_facture, ff.date_echeance, ff.sous_total, ff.tva, ff.total, ff.montant_paye, ff.reste_due, ff.statut, ff.condition_paiement, ff.notes, ff.cree_par, ff.created_at, t.raison_sociale as fournisseur_nom';
  protected defaultSortColumn = 'created_at';
  protected allowedSortColumns = ['created_at', 'date_facture', 'date_echeance', 'total', 'statut'];

  /**
   * Get all supplier invoices with pagination
   */
  async getAll(options?: { search?: string; statut?: string; tiers_id?: number; fournisseur_id?: number; page?: number; limit?: number }): Promise<{ data: any[]; total: number }> {
    const page = options?.page || 1;
    const limit = options?.limit || 20;
    const offset = (page - 1) * limit;

    let query = `
      SELECT ${this.selectColumns}
      FROM factures_fournisseur ff
      LEFT JOIN tiers t ON ff.tiers_id = t.id
      WHERE 1=1
    `;
    const params: any[] = [];

    const filterTiersId = options?.tiers_id ?? options?.fournisseur_id;
    if (filterTiersId) { query += ` AND ff.tiers_id = $${params.length + 1}`; params.push(filterTiersId); }

    if (options?.statut) {
      query += ` AND ff.statut = $${params.length + 1}`;
      params.push(options.statut);
    }

    if (options?.search) {
      query += ` AND (ff.numero_facture_fournisseur ILIKE $${params.length + 1} OR ff.numero_facture_interne ILIKE $${params.length + 2} OR t.raison_sociale ILIKE $${params.length + 3})`;
      params.push(`%${options.search}%`, `%${options.search}%`, `%${options.search}%`);
    }

    query += ' ORDER BY ff.date_facture DESC';
    query += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Get total count
    let countQuery = `SELECT COUNT(*) as total FROM factures_fournisseur ff LEFT JOIN tiers t ON ff.tiers_id = t.id WHERE 1=1`;
    const countParams: any[] = [];
    if (filterTiersId) { countQuery += ` AND ff.tiers_id = $${countParams.length + 1}`; countParams.push(filterTiersId); }
    if (options?.statut) {
      countQuery += ` AND ff.statut = $${countParams.length + 1}`;
      countParams.push(options.statut);
    }
    if (options?.search) {
      countQuery += ` AND (ff.numero_facture_fournisseur ILIKE $${countParams.length + 1} OR ff.numero_facture_interne ILIKE $${countParams.length + 2} OR t.raison_sociale ILIKE $${countParams.length + 3})`;
      countParams.push(`%${options.search}%`, `%${options.search}%`, `%${options.search}%`);
    }
    const { rows: countRows } = await pool.query(countQuery, countParams);
    const total = parseInt(countRows[0].total);

    return { data: rows, total };
  }

  /**
   * Get supplier invoice with line items
   */
  async getById(id: number): Promise<any | null> {
    const { rows: invoiceRows } = await pool.query(
      `SELECT ${this.selectColumns}, r.numero_reception
       FROM factures_fournisseur ff
       LEFT JOIN tiers t ON ff.tiers_id = t.id
       LEFT JOIN receptions r ON ff.reception_id = r.id
       WHERE ff.id = $1`,
      [id]
    );

    if (invoiceRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT ffl.*, p.nom as produit_nom, p.reference as produit_reference
       FROM facture_fournisseur_lignes ffl
       LEFT JOIN produits p ON ffl.produit_id = p.id
       WHERE ffl.facture_id = $1`,
      [id]
    );

    return {
      ...invoiceRows[0],
      lignes: lignesRows,
    };
  }

  /**
   * Three-way match for a purchase order: reconcile ordered (commande) vs
   * received (receptions) vs invoiced (existing supplier invoices + an optional
   * candidate invoice being created) per product.
   *
   * `candidate` lines (the not-yet-persisted invoice) are folded into the
   * invoiced totals so creation-time enforcement sees the full picture.
   */
  async computeMatch(
    commandeId: number,
    candidate?: FactureFournisseurLigneInput[],
    client?: any
  ): Promise<{
    commande_id: number;
    /** Lot 16-A : factures saisies (non annulées) rattachées à la commande. */
    nb_factures: number;
    coherent: boolean;
    within_tolerance: boolean;
    config: { qte_tolerance_pct: number; prix_tolerance_pct: number; bloquer: boolean };
    lignes: any[];
    violations: any[];
  }> {
    const q = client || pool;

    // Lot 16-A : une commande ne crée plus de facture ; seules comptent celles
    // que l'on a saisies (les automatiques d'avant sont annulées par la 141).
    const { rows: nbRows } = await q.query(
      `SELECT COUNT(*)::int AS n FROM factures_fournisseur WHERE commande_id = $1 AND statut <> 'annulee'`,
      [commandeId]
    );
    const nbFactures = Number(nbRows[0]?.n ?? 0);

    const { rows: cfgRows } = await q.query(
      `SELECT qte_tolerance_pct, prix_tolerance_pct, bloquer FROM three_way_match_config WHERE id = 1`
    );
    const config = cfgRows[0]
      ? { qte_tolerance_pct: Number(cfgRows[0].qte_tolerance_pct), prix_tolerance_pct: Number(cfgRows[0].prix_tolerance_pct), bloquer: cfgRows[0].bloquer }
      : { qte_tolerance_pct: 0, prix_tolerance_pct: 0.05, bloquer: false };

    const { rows: ordered } = await q.query(
      `SELECT cl.produit_id, p.nom AS produit_nom, p.reference,
              SUM(cl.quantite) AS qte_commandee, MAX(cl.prix_unitaire) AS prix_commande
       FROM commande_lignes cl LEFT JOIN produits p ON p.id = cl.produit_id
       WHERE cl.commande_id = $1 GROUP BY cl.produit_id, p.nom, p.reference`,
      [commandeId]
    );
    const { rows: received } = await q.query(
      `SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte_recue
       FROM reception_lignes rl JOIN receptions r ON rl.reception_id = r.id
       WHERE r.commande_id = $1 GROUP BY rl.produit_id`,
      [commandeId]
    );
    const { rows: invoiced } = await q.query(
      `SELECT ffl.produit_id, SUM(ffl.quantite) AS qte_facturee, MAX(ffl.prix_unitaire) AS prix_facture
       FROM facture_fournisseur_lignes ffl JOIN factures_fournisseur ff ON ffl.facture_id = ff.id
       WHERE ff.commande_id = $1 AND ff.statut <> 'annulee' GROUP BY ffl.produit_id`,
      [commandeId]
    );

    const recMap = new Map<number, number>(received.map((r: any) => [r.produit_id, Number(r.qte_recue)]));
    const invMap = new Map<number, { qte: number; prix: number | null }>(
      invoiced.map((r: any) => [r.produit_id, { qte: Number(r.qte_facturee), prix: r.prix_facture != null ? Number(r.prix_facture) : null }])
    );
    // Fold the candidate (in-flight) invoice into invoiced totals.
    for (const l of candidate || []) {
      if (!l.produit_id) continue;
      const prev = invMap.get(l.produit_id) || { qte: 0, prix: null };
      invMap.set(l.produit_id, { qte: prev.qte + Number(l.quantite), prix: Number(l.prix_unitaire) });
    }

    const lignes: any[] = [];
    const violations: any[] = [];
    for (const o of ordered) {
      const qteCommandee = Number(o.qte_commandee);
      const qteRecue = recMap.get(o.produit_id) || 0;
      const inv = invMap.get(o.produit_id);
      const qteFacturee = inv ? inv.qte : 0;
      const prixCommande = o.prix_commande != null ? Number(o.prix_commande) : null;
      const prixFacture = inv && inv.prix != null ? inv.prix : null;

      const ecartReception = qteRecue - qteCommandee;
      const ecartFacturation = qteFacturee - qteRecue;
      const ecartPrix = prixCommande != null && prixFacture != null ? prixFacture - prixCommande : null;
      const ecartPrixPct = prixCommande && prixCommande !== 0 && ecartPrix != null ? ecartPrix / prixCommande : null;

      // Tolerance: invoiced qty must not exceed received qty (+tol); price must stay within tol of PO.
      const qteOk = qteFacturee <= qteRecue * (1 + config.qte_tolerance_pct) + 0.0001;
      const prixOk = ecartPrixPct == null || Math.abs(ecartPrixPct) <= config.prix_tolerance_pct + 0.0001;
      const coherent = ecartFacturation <= 0.0001 && (ecartPrix == null || Math.abs(ecartPrix) < 0.01);

      const ligne = {
        produit_id: o.produit_id, produit_nom: o.produit_nom, reference: o.reference,
        qte_commandee: qteCommandee, qte_recue: qteRecue, qte_facturee: qteFacturee,
        prix_commande: prixCommande, prix_facture: prixFacture,
        ecart_reception: ecartReception, ecart_facturation: ecartFacturation,
        ecart_prix: ecartPrix, ecart_prix_pct: ecartPrixPct,
        coherent, within_tolerance: qteOk && prixOk,
      };
      lignes.push(ligne);
      if (!qteOk || !prixOk) {
        const reasons: string[] = [];
        if (!qteOk) reasons.push(`quantité facturée (${qteFacturee}) > quantité reçue (${qteRecue})`);
        if (!prixOk) reasons.push(`prix facturé ${prixFacture} s'écarte du prix commandé ${prixCommande}`);
        violations.push({ produit_id: o.produit_id, produit_nom: o.produit_nom, reasons });
      }
    }

    // Invoiced products absent from the PO are violations too.
    for (const [produit_id, inv] of invMap) {
      if (!ordered.some((o: any) => o.produit_id === produit_id)) {
        violations.push({ produit_id, produit_nom: null, reasons: [`produit facturé (qté ${inv.qte}) absent de la commande`] });
      }
    }

    return {
      commande_id: commandeId,
      nb_factures: nbFactures,
      coherent: lignes.every((l) => l.coherent) && violations.length === 0,
      within_tolerance: violations.length === 0,
      config,
      lignes,
      violations,
    };
  }

  /** Read the three-way match tolerance config. */
  async getMatchConfig(): Promise<{ qte_tolerance_pct: number; prix_tolerance_pct: number; bloquer: boolean }> {
    const { rows } = await pool.query(
      `SELECT qte_tolerance_pct, prix_tolerance_pct, bloquer FROM three_way_match_config WHERE id = 1`
    );
    return rows[0]
      ? { qte_tolerance_pct: Number(rows[0].qte_tolerance_pct), prix_tolerance_pct: Number(rows[0].prix_tolerance_pct), bloquer: rows[0].bloquer }
      : { qte_tolerance_pct: 0, prix_tolerance_pct: 0.05, bloquer: false };
  }

  /** Update the three-way match tolerance config (singleton row). */
  async updateMatchConfig(input: { qte_tolerance_pct?: number; prix_tolerance_pct?: number; bloquer?: boolean }): Promise<any> {
    await pool.query(
      `UPDATE three_way_match_config SET
         qte_tolerance_pct  = COALESCE($1, qte_tolerance_pct),
         prix_tolerance_pct = COALESCE($2, prix_tolerance_pct),
         bloquer            = COALESCE($3, bloquer),
         updated_at         = CURRENT_TIMESTAMP
       WHERE id = 1`,
      [input.qte_tolerance_pct ?? null, input.prix_tolerance_pct ?? null, input.bloquer ?? null]
    );
    return this.getMatchConfig();
  }

  /**
   * Create supplier invoice
   */
  async create(input: CreateFactureFournisseurInput): Promise<{ id: number; numero_facture_interne: string }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await checkPeriodIsOpen(new Date(), client);

      const tiers_id_fourn = input.tiers_id ?? input.fournisseur_id!;
      const { reception_id, numero_facture_fournisseur, date_facture, date_echeance, condition_paiement, lignes, notes, cree_par, req } = input;

      if (!lignes || lignes.length === 0) {
        throw new Error('La facture doit contenir au moins une ligne');
      }

      // Resolve the PO link: explicit commande_id wins, else derive from reception.
      let commande_id = input.commande_id ?? null;
      if (!commande_id && reception_id) {
        const { rows: recRows } = await client.query('SELECT commande_id FROM receptions WHERE id = $1', [reception_id]);
        if (recRows[0]) commande_id = recRows[0].commande_id;
      }

      // Three-way match: reconcile this invoice against PO + receptions.
      if (commande_id) {
        const match = await this.computeMatch(commande_id, lignes, client);
        if (match.config.bloquer && !match.within_tolerance) {
          const err: any = new Error(
            'Rapprochement 3 voies échoué: ' + match.violations.map((v) => `${v.produit_nom || 'produit ' + v.produit_id}: ${v.reasons.join('; ')}`).join(' | ')
          );
          err.statusCode = 422;
          err.code = 'THREE_WAY_MATCH_FAILED';
          err.violations = match.violations;
          throw err;
        }
      }

      // Generate internal invoice number
      const { rows: seqRows } = await client.query("SELECT nextval('facture_fournisseur_numero_seq') as num");
      const numeroFactureInterne = `FF-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

      // Calculate totals through the shared, cents-safe primitive — the same one
      // client invoices use. The previous raw float accumulation left sous_total
      // rounded once at the end while Postgres rounded each total_ligne on
      // insert, so header and lines disagreed on fractional prices.
      const { totalLignes, sousTotal } = computeLineTotals(lignes);
      const total = sousTotal;

      // Insert invoice
      const { rows: invoiceResult } = await client.query(
        `INSERT INTO factures_fournisseur
         (tiers_id, commande_id, reception_id, numero_facture_fournisseur, numero_facture_interne, date_facture, date_echeance, condition_paiement, sous_total, tva, total, reste_due, notes, cree_par)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $10, $11, $12)
         RETURNING id`,
        [tiers_id_fourn, commande_id, reception_id || null, numero_facture_fournisseur, numeroFactureInterne, date_facture, date_echeance || null, condition_paiement || null, sousTotal, total, notes || null, cree_par || null]
      );

      const invoiceId = invoiceResult[0].id;

      // Insert line items in one statement, reusing the totals the header was
      // built from so the two can never diverge.
      await client.query(
        `INSERT INTO facture_fournisseur_lignes
           (facture_id, produit_id, description, quantite, prix_unitaire, total_ligne)
         SELECT $1, unnest($2::int[]), unnest($3::text[]), unnest($4::int[]), unnest($5::numeric[]), unnest($6::numeric[])`,
        [
          invoiceId,
          lignes.map((l) => l.produit_id ?? null),
          lignes.map((l) => l.description ?? null),
          lignes.map((l) => l.quantite),
          lignes.map((l) => l.prix_unitaire),
          totalLignes,
        ]
      );

      // Supplier ledger: credit entry (new invoice increases AP liability)
      await client.query(
        `INSERT INTO compte_fournisseur_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'facture', $2, $3, 0, $4, $5, $6)`,
        [tiers_id_fourn, invoiceId, numeroFactureInterne, total, notes || null, cree_par || null]
      );

      // Affecter les acomptes encore disponibles à la nouvelle facture (FIFO).
      // Aucun nouveau mouvement de caisse : il a déjà été saisi avec l'acompte.
      await SupplierAllocationService.allocateAvailableAdvances(tiers_id_fourn, {
        transaction: client,
        userId: cree_par ?? null,
      });

      // Trace dans la transaction : un ROLLBACK l'efface avec la facture.
      await AuditService.trace(client, {
        userId: cree_par || (req?.user?.id),
        action: 'create',
        table: 'factures_fournisseur',
        recordId: invoiceId,
        documentNumero: numeroFactureInterne,
        montant: total,
        req,
        apres: {
          numero_facture_interne: numeroFactureInterne,
          numero_facture_fournisseur,
          tiers_id: tiers_id_fourn,
          total,
        },
      });

      await client.query('COMMIT');

      logger.info({ invoiceId, numeroFactureInterne, tiers_id: tiers_id_fourn }, 'Supplier invoice created');

      return { id: invoiceId, numero_facture_interne: numeroFactureInterne };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating supplier invoice');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Paiement d'une facture fournisseur (lot 1 — achats).
   *
   * La facture est verrouillée (`FOR UPDATE`) avant toute lecture : deux
   * paiements simultanés passent l'un après l'autre et le second voit le
   * premier — aucun n'est perdu, leur somme ne dépasse jamais le total.
   * `montant_paye`, `reste_due` et `statut` sont tenus par le trigger
   * `trg_paiement_ff_iud` (somme des paiements non supprimés) : le service ne
   * les écrit pas, il contrôle le reste dû sur cette même somme.
   *
   * `idempotencyKey` (une clé par ouverture du formulaire) : un renvoi avec la
   * même clé rend le paiement déjà enregistré sans rien écrire, même si la
   * facture a été soldée entre-temps ; la même clé pour un autre paiement
   * (autre facture, autre montant, autre mode) est refusée (409).
   */
  async recordPayment(
    factureId: number,
    montant: number,
    methodePaiement: string,
    reference?: string,
    effectuePar?: number,
    req?: any,
    idempotencyKey?: string | null,
    /**
     * Lot 18-B : la caisse d'où sort l'argent (session, sinon caisse ; sinon
     * la seule caisse active) et la date du paiement (contrôle de période).
     */
    caisse: { sessionCaisseId?: number | null; magasinId?: number | null; datePaiement?: string | null } = {}
  ): Promise<PaiementFournisseurResult> {
    const cle = idempotencyKey?.trim() || null;
    // En centimes entiers : le montant contrôlé est exactement celui qui est écrit.
    const montantCentimes = Math.round(Number(montant) * 100);
    if (!Number.isFinite(montantCentimes) || montantCentimes <= 0) {
      throw businessError(400, 'Le montant du paiement doit être positif');
    }
    const montantPaiement = montantCentimes / 100;

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // 1. Verrou de la facture, avant tout contrôle.
      const { rows: [facture] } = await client.query(
        'SELECT id, tiers_id, total, statut FROM factures_fournisseur WHERE id = $1 FOR UPDATE',
        [factureId]
      );
      if (!facture) {
        throw businessError(404, 'Facture non trouvée');
      }

      // 2. Renvoi d'une clé déjà servie : lu sous le verrou, avant les
      //    contrôles (le premier envoi a pu solder la facture).
      if (cle) {
        const deja = await this.paiementParCle(client, cle);
        if (deja) {
          const rejeu = this.rejouerPaiement(deja, factureId, montantCentimes, methodePaiement);
          await client.query('COMMIT');
          return rejeu;
        }
      }

      if (facture.statut === 'annulee') {
        throw businessError(409, "Impossible d'enregistrer un paiement sur une facture fournisseur annulée.", 'FACTURE_ANNULEE');
      }

      // 3. Reste dû = total − paiements non supprimés : la somme que le trigger écrira.
      const { rows: [paye] } = await client.query(
        `SELECT COALESCE(SUM(montant), 0) AS montant
           FROM paiements_fournisseur
          WHERE facture_id = $1 AND deleted_at IS NULL`,
        [factureId]
      );
      const resteCentimes = Math.round(Number(facture.total) * 100) - Math.round(Number(paye.montant) * 100);
      if (montantCentimes > resteCentimes) {
        throw businessError(
          400,
          `Le montant du paiement (${montantPaiement}) dépasse le reste dû (${Math.max(0, resteCentimes) / 100})`
        );
      }

      // Lot 18-B : une période close ne reçoit plus de paiement (date du paiement).
      await checkPeriodIsOpen(caisse.datePaiement ? new Date(caisse.datePaiement) : new Date(), client);

      // Lot 18-B / 08-D : l'argent sort d'une caisse ouverte, quel que soit le
      // mode (avant : aucun mouvement, le tiroir ne baissait pas — D7).
      if (!isPaymentMethod(methodePaiement)) {
        throw businessError(400, 'Mode de paiement invalide.');
      }
      const sortie = await caisseMagasinService.resoudreSessionOuverte(client, {
        sessionCaisseId: caisse.sessionCaisseId,
        magasinId: caisse.magasinId,
        userId: effectuePar ?? null,
        methode: methodePaiement,
        geste: 'payer ce fournisseur',
        messageMagasinRequis: 'Choisissez la caisse d’où sort l’argent du paiement.',
      });

      // 4. Le paiement ; `trg_paiement_ff_iud` met la facture à jour.
      const { rows: [paiement] } = await client.query(
        `INSERT INTO paiements_fournisseur
           (facture_id, montant, methode_paiement, reference, effectue_par, idempotency_key,
            magasin_id, session_caisse_id, date_paiement)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamp, CURRENT_TIMESTAMP))
         RETURNING id`,
        [
          factureId, montantPaiement, methodePaiement, reference || null, effectuePar || null, cle,
          sortie.magasinId, sortie.sessionId, caisse.datePaiement || null,
        ]
      );

      // Le décaissement, avec la référence ; espèces au-delà du tiroir : 422.
      const { rows: [infos] } = await client.query(
        `SELECT ff.numero_facture_fournisseur, ff.numero_facture_interne, ${tiersNomSql('t')} AS fournisseur
           FROM factures_fournisseur ff LEFT JOIN tiers t ON t.id = ff.tiers_id
          WHERE ff.id = $1`,
        [factureId]
      );
      const mouvement = await caisseMagasinService.enregistrerMouvement(client, {
        session_caisse_id: sortie.sessionId,
        type: 'decaissement',
        categorie: 'paiement_fournisseur',
        montant: montantPaiement,
        methode_paiement: methodePaiement,
        reference_type: 'paiement_fournisseur',
        reference_id: paiement.id,
        reference_externe: reference?.trim() || null,
        libelle: mouvementLibelle(`Paiement ${infos?.numero_facture_fournisseur ?? 'facture fournisseur'}`, infos?.fournisseur ?? null),
        user_id: effectuePar ?? undefined,
        idempotency_key: cle ? `${cle}:mvt` : undefined,
      });
      await client.query('UPDATE paiements_fournisseur SET mouvement_caisse_id = $1 WHERE id = $2', [
        mouvement.id,
        paiement.id,
      ]);

      // Supplier ledger: debit entry (payment reduces AP liability)
      await client.query(
        `INSERT INTO compte_fournisseur_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'paiement', $2, $3, $4, 0, $5, $6)`,
        [facture.tiers_id, paiement.id, `PAI-FF-${paiement.id}`, montantPaiement, null, effectuePar || null]
      );

      const enregistre = await this.paiementParId(client, paiement.id);

      // Trace dans la transaction ; un renvoi de la même clé est rendu plus
      // haut (`rejouerPaiement`), sans seconde trace.
      await AuditService.trace(client, {
        userId: effectuePar || (req?.user?.id),
        action: 'create',
        table: 'paiements_fournisseur',
        recordId: factureId,
        // Numéro interne (≤ 50, comme à la création) : le numéro du fournisseur
        // peut faire 100 caractères et `audit_log.document_numero` n'en prend
        // que 50 — la trace, désormais dans la transaction, bloquerait le
        // paiement.
        documentNumero: infos?.numero_facture_interne ?? null,
        montant: montantPaiement,
        magasinId: sortie.magasinId != null ? Number(sortie.magasinId) : null,
        req,
        apres: {
          montant: montantPaiement,
          methode_paiement: methodePaiement,
          paiement_id: paiement.id,
          ...(reference?.trim() ? { reference: reference.trim() } : {}),
        },
      });

      await client.query('COMMIT');

      logger.info({ factureId, montant: montantPaiement, paiementId: paiement.id }, 'Supplier payment recorded');

      return { idempotent: false, ...enregistre };
    } catch (error) {
      await client.query('ROLLBACK');
      // Filet : la même clé envoyée au même moment pour une autre facture (le
      // verrou ne les sérialise pas) bute sur l'index unique — jamais un 500.
      const pgError = error as { code?: string; constraint?: string };
      if (cle && pgError?.code === '23505' && pgError?.constraint === 'uq_paiements_fourn_idempotency') {
        const deja = await this.paiementParCle(pool, cle);
        if (deja) return this.rejouerPaiement(deja, factureId, montantCentimes, methodePaiement);
      }
      if (!businessStatusOf(error)) logger.error({ err: error }, 'Error recording supplier payment');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Paiement portant cette clé, supprimé compris (l'index unique les couvre aussi). */
  private async paiementParCle(q: Queryable, cle: string): Promise<PaiementFournisseurRow | null> {
    const { rows } = await q.query(`${PAIEMENT_FOURNISSEUR_SQL} WHERE pf.idempotency_key = $1`, [cle]);
    return rows[0] ?? null;
  }

  private async paiementParId(q: Queryable, id: number): Promise<Omit<PaiementFournisseurResult, 'idempotent'>> {
    const { rows } = await q.query(`${PAIEMENT_FOURNISSEUR_SQL} WHERE pf.id = $1`, [id]);
    return versResultat(rows[0]);
  }

  /**
   * Renvoi d'une clé : le même paiement (même facture, même montant, même
   * mode) est rendu tel quel, rien n'est écrit ; tout autre paiement avec
   * cette clé est refusé.
   */
  private rejouerPaiement(
    deja: PaiementFournisseurRow,
    factureId: number,
    montantCentimes: number,
    methodePaiement: string
  ): PaiementFournisseurResult {
    const memePaiement =
      Number(deja.facture_id) === Number(factureId) &&
      Math.round(Number(deja.montant) * 100) === montantCentimes &&
      deja.methode_paiement === methodePaiement;
    if (!memePaiement) {
      throw businessError(
        409,
        'Cette clé de paiement a déjà servi pour un autre paiement : fermez le formulaire et vérifiez la facture avant d’en saisir un nouveau.',
        'CLE_PAIEMENT_DEJA_UTILISEE'
      );
    }
    return { idempotent: true, ...versResultat(deja) };
  }

  /**
   * Get payable invoices (due or overdue)
   */
  async getPayableInvoices(): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT ff.*, t.raison_sociale as fournisseur_nom,
              ff.total - ff.montant_paye as reste_du,
              CASE 
                WHEN ff.date_echeance < CURRENT_DATE THEN 'en_retard'
                WHEN ff.date_echeance <= CURRENT_DATE + INTERVAL '7 days' THEN 'bientot_echu'
                ELSE 'a_echeance'
              END as statut_echeance
       FROM factures_fournisseur ff
       LEFT JOIN tiers t ON ff.tiers_id = t.id
       WHERE ff.statut NOT IN ('payee', 'annulee')
         AND (ff.total - ff.montant_paye) > 0
       ORDER BY ff.date_echeance ASC`
    );
    return rows;
  }

  /**
   * Get supplier invoice statistics
   *
   * Lot 1 (achats) : une facture annulée ne vaut rien et ne doit rien — la
   * migration 141 annule les factures automatiques avec `montant_paye = 0`,
   * qui gonflaient « Reste à payer » de tout leur total. `total_factures`
   * compte toutes les factures : c'est la puce « Toutes » de la liste.
   */
  async getStats(): Promise<any> {
    const { rows } = await pool.query(
      `SELECT
        COUNT(*) as total_factures,
        COALESCE(SUM(total) FILTER (WHERE statut IS DISTINCT FROM 'annulee'), 0) as valeur_totale,
        COALESCE(SUM(total - montant_paye) FILTER (WHERE statut IS DISTINCT FROM 'annulee'), 0) as reste_du_total,
        COUNT(CASE WHEN statut = 'en_attente' THEN 1 END) as factures_en_attente,
        COUNT(CASE WHEN statut = 'payee' THEN 1 END) as factures_payees
       FROM factures_fournisseur`
    );
    return rows[0];
  }
}

export const factureFournisseurService = new FactureFournisseurService();
