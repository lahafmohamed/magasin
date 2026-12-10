import { Request, Response } from 'express';
import pool from '../db/connection';
import { businessStatusOf, rejouerSurInterblocage, respondWithError } from '../utils/errors';
import { parsePagination } from '../utils/pagination';
import { logger } from '../utils/logger';
import { paiementService } from '../services/PaiementService';
import { pdfService } from '../services/PDFService';
import { AuthRequest } from '../middleware/auth';
import { successResponse } from '../utils/response';
import { encaissementSql } from '../services/Encaissement';

/** Lot 05-B (D7) : un encaissement est de l'argent reçu (`services/Encaissement.ts`). */
const ENCAISSEMENT = encaissementSql('p');

/**
 * Thin HTTP layer over PaiementService: parse the request, call the service,
 * map business errors (statusCode) to their HTTP status — everything else is
 * a generic 500.
 */
export class PaiementController {

  /**
   * Record a new payment on a facture: exactly `montant` (D3). Acomptes are
   * applied first only when the body says `appliquer_acomptes: true`.
   * Response: { success, data: CreatePaiementResult, message } — `message` is
   * the French sentence stating what was recorded.
   */
  static async create(req: Request, res: Response): Promise<void> {
    try {
      // Support both /factures/:factureId/paiements and standalone /paiements (facture_id in body)
      const factureId = req.params.factureId ?? (req.body.facture_id != null ? String(req.body.facture_id) : undefined);
      if (!factureId || Number.isNaN(Number(factureId))) {
        res.status(400).json({ success: false, error: 'facture_id requis' });
        return;
      }

      const userId = (req as AuthRequest).user?.id || null;
      const result = await rejouerSurInterblocage(() => paiementService.create({
        factureId: Number(factureId),
        montant: req.body.montant,
        methode_paiement: req.body.methode_paiement,
        date_paiement: req.body.date_paiement,
        reference: req.body.reference,
        notes: req.body.notes,
        session_caisse_id: req.body.session_caisse_id,
        idempotency_key: req.body.idempotency_key,
        appliquer_acomptes: req.body.appliquer_acomptes,
        skip_acompte_application: req.body.skip_acompte_application,
        userId,
      }));

      // Même clé déjà enregistrée — renvoi, double clic ou envois simultanés
      // (lot 2 : verrou par clé et filet de l'index unique) : 200, jamais 500.
      if (result.idempotent) {
        res.status(200).json({
          success: true,
          data: { idempotent: true, ...result.existing },
          message: 'Ce paiement a déjà été enregistré.',
        });
        return;
      }
      res.status(201).json({
        success: true,
        data: result,
        message: result.message,
        // Lot 07-F : référence déjà servie — avertir, jamais refuser.
        ...(result.avertissement ? { avertissement: result.avertissement } : {}),
      });
    } catch (error: any) {
      logger.error({ err: error }, 'Erreur POST /api/factures/:factureId/paiements');
      const status = businessStatusOf(error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        // e.g. CAISSE_FERMEE (cash with no open till), STALE_CASH_SESSION
        ...(status && error.code ? { code: error.code } : {}),
      });
    }
  }

  /**
   * Get all payments for a specific invoice
   */
  static async getByFacture(req: Request, res: Response): Promise<void> {
    try {
      const { factureId } = req.params;

      // Verify invoice exists
      const { rows: factureRows } = await pool.query(
        'SELECT id FROM factures WHERE id = $1',
        [factureId]
      );

      if (factureRows.length === 0) {
        res.status(404).json({ success: false, error: 'Facture non trouvée' });
        return;
      }

      // Same rule as GET /factures/:id: a soft-deleted payment is not a payment.
      const { rows } = await pool.query(
        `SELECT * FROM paiements WHERE facture_id = $1 AND deleted_at IS NULL ORDER BY date_paiement DESC`,
        [factureId]
      );

      successResponse(res, rows);
    } catch (error) {
      logger.error({ err: error }, 'Erreur GET /api/factures/:factureId/paiements');
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get all payments across all invoices (with pagination)
   */
  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { methode, date_debut, date_fin } = req.query;

      let query = `
        SELECT p.*, f.numero_facture, t.raison_sociale as client_nom, t.prenom as client_prenom
        FROM paiements p
        LEFT JOIN factures f ON p.facture_id = f.id
        LEFT JOIN tiers t ON f.tiers_id = t.id
        WHERE 1=1
      `;
      const params: any[] = [];

      if (methode) {
        query += ' AND p.methode_paiement = $' + (params.length + 1);
        params.push(methode);
      }

      if (date_debut) {
        query += ' AND p.date_paiement >= $' + (params.length + 1);
        params.push(date_debut);
      }

      if (date_fin) {
        query += ' AND p.date_paiement <= $' + (params.length + 1);
        params.push(date_fin);
      }

      query += ' ORDER BY p.date_paiement DESC';

      // Pagination (clamped)
      const { page: pageNum, limit: limitNum } = parsePagination(req.query);
      const offset = (pageNum - 1) * limitNum;
      query += ' LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2);
      params.push(limitNum, offset);

      const { rows } = await pool.query(query, params);

      // Get total count
      let countQuery = `
        SELECT COUNT(*) FROM paiements p
        LEFT JOIN factures f ON p.facture_id = f.id
        WHERE 1=1
      `;
      const countParams: any[] = [];
      if (methode) {
        countQuery += ' AND p.methode_paiement = $' + (countParams.length + 1);
        countParams.push(methode);
      }
      if (date_debut) {
        countQuery += ' AND p.date_paiement >= $' + (countParams.length + 1);
        countParams.push(date_debut);
      }
      if (date_fin) {
        countQuery += ' AND p.date_paiement <= $' + (countParams.length + 1);
        countParams.push(date_fin);
      }

      const { rows: countRows } = await pool.query(countQuery, countParams);
      const total = parseInt(countRows[0].count);

      successResponse(res, rows, undefined, {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      });
    } catch (error) {
      logger.error({ err: error }, 'Erreur GET /api/paiements');
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get payment statistics. Lot 05-B (D7) : des encaissements — l'argent
   * reçu. La déduction d'un avoir n'en est pas un (`ENCAISSEMENT`).
   */
  static async getStats(req: Request, res: Response): Promise<void> {
    try {
      // Total payments by method
      const { rows: parMethode } = await pool.query(
        `SELECT p.methode_paiement, COUNT(*) as nombre, SUM(p.montant) as total
         FROM paiements p
         WHERE ${ENCAISSEMENT}
         GROUP BY p.methode_paiement
         ORDER BY total DESC`
      );

      // Payments this month
      const { rows: moisActuel } = await pool.query(
        `SELECT COUNT(*) as nombre, COALESCE(SUM(p.montant), 0) as total
         FROM paiements p
         WHERE p.date_paiement >= date_trunc('month', CURRENT_DATE)
           AND p.date_paiement < date_trunc('month', CURRENT_DATE) + INTERVAL '1 month'
           AND ${ENCAISSEMENT}`
      );

      // Payments today — lot 23-A : en plage (index utilisable), pas `DATE()`.
      const { rows: aujourdhui } = await pool.query(
        `SELECT COUNT(*) as nombre, COALESCE(SUM(p.montant), 0) as total
         FROM paiements p
         WHERE p.date_paiement >= CURRENT_DATE AND p.date_paiement < CURRENT_DATE + 1
           AND ${ENCAISSEMENT}`
      );

      // Average payment amount
      const { rows: moyenne } = await pool.query(
        `SELECT AVG(p.montant) as moyenne_paiement
         FROM paiements p
         WHERE ${ENCAISSEMENT}`
      );

      successResponse(res, {
        par_methode: parMethode,
        mois_actuel: moisActuel[0],
        aujourdhui: aujourdhui[0],
        moyenne: moyenne[0],
      });
    } catch (error) {
      logger.error({ err: error }, 'Erreur GET /api/paiements/stats');
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /** Lot 08-K : POST /api/paiements/:id/changer-mode — corriger le mode d'un paiement sans rien effacer. */
  static async changerMode(req: Request, res: Response): Promise<void> {
    try {
      const result = await rejouerSurInterblocage(() =>
        paiementService.changerMode(Number(req.params.id), {
          methode_paiement: req.body.methode_paiement,
          motif: req.body.motif,
          userId: (req as AuthRequest).user?.id ?? null,
        })
      );
      res.json({ success: true, data: result, message: result.message });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) logger.error({ err: error }, 'Erreur POST /api/paiements/:id/changer-mode');
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
        ...(status && error.details ? error.details : {}),
      });
    }
  }

  /**
   * Update a payment (triggers FIFO reallocation)
   */
  static async update(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as AuthRequest).user?.id || null;
      await paiementService.update(Number(req.params.id), {
        montant: req.body.montant,
        methode_paiement: req.body.methode_paiement,
        reference: req.body.reference,
        notes: req.body.notes,
        date_paiement: req.body.date_paiement,
      }, userId);
      successResponse(res, null, 'Paiement mis à jour et allocation FIFO recalculée');
    } catch (error: any) {
      // Lot 05-B : le code métier suit (PAIEMENT_AVOIR : une déduction d'avoir).
      respondWithError(res, error, 'Erreur PUT /api/paiements/:id', 'Erreur serveur');
    }
  }

  /**
   * Delete a payment (triggers FIFO reallocation)
   */
  static async delete(req: Request, res: Response): Promise<void> {
    try {
      const userId = (req as AuthRequest).user?.id || null;
      await paiementService.delete(Number(req.params.id), userId);
      successResponse(res, null, 'Paiement supprimé et allocation FIFO recalculée');
    } catch (error: any) {
      respondWithError(res, error, 'Erreur DELETE /api/paiements/:id', 'Erreur serveur');
    }
  }

  /** Reçu de paiement (quittance) remis au client. */
  static async generateRecuPDF(req: Request, res: Response): Promise<void> {
    try {
      const id = Number(req.params.id);
      const { rows } = await pool.query(
        `SELECT p.id,
                COALESCE(fa.numero_avoir,
                         (SELECT av.numero_avoir FROM acompte_applications aa
                            JOIN acomptes_clients a ON a.id = aa.acompte_id
                            JOIN factures_avoir av ON av.id = a.avoir_id
                           WHERE aa.paiement_id = p.id LIMIT 1)) AS numero_avoir
           FROM paiements p
           LEFT JOIN factures_avoir fa ON fa.id = p.avoir_id
          WHERE p.id = $1 AND p.deleted_at IS NULL`,
        [id]
      );
      if (!rows[0]) {
        res.status(404).json({ success: false, error: 'Paiement introuvable' });
        return;
      }
      // Lot 05-B (D7) : la déduction d'un avoir n'est pas un encaissement.
      if (rows[0].numero_avoir) {
        res.status(422).json({
          success: false,
          code: 'RECU_AVOIR',
          error: `Pas de reçu pour la déduction de l’avoir ${rows[0].numero_avoir} : ce n’est pas un encaissement. Imprimez l’avoir.`,
        });
        return;
      }
      const buffer = await pdfService.generatePaiementRecuPDF(id);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="recu-paiement-${id}.pdf"`);
      res.send(buffer);
    } catch (error) {
      // Lot 2 : un paiement supprimé entre-temps → 404 du service PDF, pas 500.
      respondWithError(res, error, 'Erreur GET /api/paiements/:id/recu', 'Erreur serveur');
    }
  }
}
