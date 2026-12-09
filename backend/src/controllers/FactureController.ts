import { Request, Response } from 'express';
import { consoleError } from '../utils/logError';
import { businessStatusOf, rejouerSurInterblocage } from '../utils/errors';
import { factureService } from '../services/FactureService';
import { venteComptoirService } from '../services/VenteComptoirService';
import { AuthRequest } from '../middleware/auth';
import { parsePagination, EXPORT_MAX_ROWS } from '../utils/pagination';
import { pdfService } from '../services/PDFService';
import { exigerBoutiqueDeVente } from '../services/StockMagasinService';
import { omitKeysDeep, seesCosts } from '../utils/roleRedaction';

/**
 * Lot 3 : une ligne vendue porte son coût d'achat figé (`prix_achat_unitaire`,
 * lot 15-B). Il reste au gérant et à l'admin, comme sur le bon de livraison.
 */
const COUT_LIGNE_KEYS = ['prix_achat_unitaire'] as const;

export class FactureController {

  static async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { search, statut, du, au, location_id } = req.query as any;
      const { page, limit, sort, order } = parsePagination(req.query, { sort: 'date_facture', order: 'DESC' });
      const locationIds: number[] | undefined = location_id;
      // Lot 23-B : un vendeur ou un caissier ne lit que ses boutiques (403 sinon).
      for (const locationId of locationIds ?? []) await exigerBoutiqueDeVente(req.user?.id, locationId);
      const result = await factureService.getAll(search, statut, page, limit, sort, order, { du, au, locationIds });
      res.json({ success: true, ...result });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      consoleError('GET /api/factures', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getAllExport(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { search, statut, du, au, location_id } = req.query as any;
      const locationIds: number[] | undefined = location_id;
      for (const locationId of locationIds ?? []) await exigerBoutiqueDeVente(req.user?.id, locationId);
      const result = await factureService.getAll(search, statut, 1, EXPORT_MAX_ROWS, 'date_facture', 'DESC', {
        du,
        au,
        locationIds,
      });
      // `total` est dans `pagination` : l'ancien `result.total` valait toujours undefined.
      if ((result.pagination?.total ?? 0) > EXPORT_MAX_ROWS) {
        consoleError('GET /api/factures/export', `truncated: ${result.pagination.total} rows > cap ${EXPORT_MAX_ROWS}`);
      }
      res.json({ success: true, data: result.data || [], truncated: (result.pagination?.total ?? 0) > EXPORT_MAX_ROWS });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      consoleError('GET /api/factures/export', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ success: false, error: 'Identifiant invalide' });
        return;
      }
      const facture = await factureService.getById(id);
      if (!facture) {
        res.status(404).json({ success: false, error: 'Facture non trouvée' });
        return;
      }
      const role = (req as AuthRequest).user?.role;
      res.json({ success: true, data: seesCosts(role) ? facture : omitKeysDeep(facture, COUT_LIGNE_KEYS) });
    } catch (error) {
      consoleError('GET /api/factures/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const result = await factureService.create({
        ...req.body,
        cree_par: authReq.user?.id,
        req,
      });
      // Renvoi d'une saisie déjà enregistrée (même clé, même contenu) : la
      // facture existante, rien de plus — 200 et non 201.
      if (result.idempotent) {
        res.status(200).json({
          success: true,
          data: result,
          message: `Facture ${result.numero_facture} déjà enregistrée`,
        });
        return;
      }
      res.status(201).json({ success: true, data: result, message: 'Facture créée et stock mis à jour' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        // Lot 02-C : `details` (plafond, encours et son détail d'un refus de crédit).
        const payload: any = { ...(error?.details ?? {}), success: false, error: error.message };
        // Lot 13-D1 : le code métier (HORS_AFFECTATION…) suit le message.
        if (typeof error?.code === 'string') payload.code = error.code;
        if (Array.isArray(error?.offending_lines)) {
          payload.offending_lines = error.offending_lines;
        }
        res.status(status).json(payload);
        return;
      }
      consoleError('création facture', error);
      res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
    }
  }

  /** POST /factures/comptoir — vente comptoir : facture et paiements validés ensemble. */
  static async createVenteComptoir(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const result = await rejouerSurInterblocage(() =>
        venteComptoirService.create({
          ...req.body,
          userId: authReq.user?.id ?? null,
          req,
        })
      );
      res.status(result.idempotent ? 200 : 201).json({ success: true, data: result, message: result.message });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      consoleError('vente comptoir', error);
      res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
    }
  }

  /** GET /factures/comptoir/:cle — la vente enregistrée sous cette clé (404 si aucune). */
  static async getVenteComptoir(req: Request, res: Response): Promise<void> {
    try {
      const cle = String(req.params.cle || '');
      if (!cle || cle.length > 80) {
        res.status(400).json({ success: false, error: 'Clé de vente invalide.' });
        return;
      }
      const vente = await venteComptoirService.findByCle(cle);
      if (!vente) {
        res.status(404).json({ success: false, error: 'Aucune vente enregistrée sous cette clé.', code: 'VENTE_ABSENTE' });
        return;
      }
      res.json({ success: true, data: vente });
    } catch (error: any) {
      consoleError('vente comptoir (clé)', error);
      res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
    }
  }

  /**
   * GET /factures/par-cle/:cle — la facture enregistrée sous cette clé de
   * saisie (« Nouvelle facture »), 404 `FACTURE_ABSENTE` sinon : après une
   * coupure, l'écran vérifie avant de dire « pas enregistrée ».
   */
  static async getParCle(req: Request, res: Response): Promise<void> {
    try {
      const cle = String(req.params.cle || '');
      if (cle.length < 8 || cle.length > 80) {
        res.status(400).json({ success: false, error: 'Clé de facture invalide.' });
        return;
      }
      const facture = await factureService.findByCle(cle);
      if (!facture) {
        res.status(404).json({
          success: false,
          error: 'Aucune facture enregistrée sous cette clé.',
          code: 'FACTURE_ABSENTE',
        });
        return;
      }
      res.json({ success: true, data: facture });
    } catch (error: any) {
      consoleError('facture (clé)', error);
      res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
    }
  }

  static async updateStatut(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ success: false, error: 'Identifiant invalide' });
        return;
      }

      // Annulation : contre-passation + remise en stock, le message dit ce
      // qui a été fait (« Facture FAC-… annulée : écritures contre-passées,
      // articles remis en stock à … »).
      if (req.body.statut === 'annulee') {
        const result = await factureService.annuler(id, authReq.user?.id, req);
        if (!result) {
          res.status(404).json({ success: false, error: 'Facture non trouvée' });
          return;
        }
        res.json({ success: true, data: result, message: result.message });
        return;
      }

      const updated = await factureService.updateStatut(
        id,
        req.body.statut,
        authReq.user?.id,
        req
      );

      if (!updated) {
        res.status(404).json({ success: false, error: 'Facture non trouvée' });
        return;
      }

      res.json({ success: true, message: 'Statut mis à jour' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      consoleError('PUT /api/factures/:id/statut', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async delete(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const { restaurer_stock }: { restaurer_stock?: boolean } = req.body;
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ success: false, error: 'Identifiant invalide' });
        return;
      }
      const deleted = await factureService.delete(
        id,
        restaurer_stock,
        authReq.user?.id,
        req
      );

      if (!deleted) {
        res.status(404).json({ success: false, error: 'Facture non trouvée' });
        return;
      }

      res.json({ success: true, message: restaurer_stock ? 'Facture supprimée et stock restauré' : 'Facture supprimée' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) });
        return;
      }
      consoleError('DELETE /api/factures/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getStats(req: Request, res: Response): Promise<void> {
    try {
      const stats = await factureService.getStats();
      const produitService = await import('../services/ProduitService');
      const lowStockCount = await produitService.produitService.getLowStockCount();
      res.json({ success: true, data: { ...stats, alertes_stock: lowStockCount } });
    } catch (error) {
      consoleError('GET /api/factures/stats', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getRevenueTrends(req: Request, res: Response): Promise<void> {
    try {
      const days = parseInt(req.query.days as string) || 30;
      const data = await factureService.getRevenueTrends(days);
      res.json({ success: true, data });
    } catch (error) {
      consoleError('GET /api/factures/revenue-trends', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getTopProducts(req: Request, res: Response): Promise<void> {
    try {
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 5, 1), 50);
      // Lot 23-A : une période, 30 jours par défaut (aujourd'hui compris).
      const jours = Math.min(Math.max(parseInt(req.query.jours as string) || 30, 1), 366);
      const data = await factureService.getTopProducts(limit, jours);
      res.json({ success: true, data });
    } catch (error) {
      consoleError('GET /api/factures/top-products', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getTopClients(req: Request, res: Response): Promise<void> {
    try {
      const limit = parseInt(req.query.limit as string) || 5;
      const data = await factureService.getTopClients(limit);
      res.json({ success: true, data });
    } catch (error) {
      consoleError('GET /api/factures/top-clients', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async generatePDF(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const numId = parseInt(id);
      if (isNaN(numId)) {
        res.status(400).json({ success: false, error: 'Identifiant invalide' });
        return;
      }
      const buffer = await pdfService.generateInvoicePDF(numId);
      const facture = await factureService.getById(numId);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="facture-${facture?.numero_facture || id}.pdf"`);
      res.send(buffer);
    } catch (error) {
      // Lot 2 : facture introuvable ou supprimée → 404 du service PDF, pas 500.
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: (error as Error).message });
        return;
      }
      consoleError('GET /api/factures/:id/pdf', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
