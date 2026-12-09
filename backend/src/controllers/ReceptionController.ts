import { Request, Response } from 'express';
import { consoleError } from '../utils/logError';
import { receptionService } from '../services/ReceptionService';
import { AuthRequest } from '../middleware/auth';
import { businessStatusOf } from '../utils/errors';
import { PURCHASE_MONEY_KEYS, redactForRole, seesCosts } from '../utils/roleRedaction';

/**
 * E2: dépôt staff receive quantities, never the order's prices or value.
 * Lot 3: a reception's prices and costs are purchase costs — admin and
 * manager only (the read routes have no role guard).
 */
const redact = <T>(req: Request, data: T): T =>
  redactForRole((req as AuthRequest).user?.role, data, PURCHASE_MONEY_KEYS);

export class ReceptionController {

  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { search, page = '1', limit = '20' } = req.query;
      
      const pageNum = parseInt(page as string) || 1;
      const limitNum = parseInt(limit as string) || 20;
      
      const result = await receptionService.getAll({
        search: search as string,
        page: pageNum,
        limit: limitNum,
      });
      
      res.json({
        success: true,
        data: redact(req, result.data),
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: result.total,
          totalPages: Math.ceil(result.total / limitNum),
        }
      });
    } catch (error) {
      consoleError('GET /api/receptions', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const data = await receptionService.getById(parseInt(req.params.id));
      if (!data) {
        res.status(404).json({ success: false, error: 'Réception non trouvée' });
        return;
      }
      res.json({ success: true, data: redact(req, data) });
    } catch (error) {
      consoleError('GET /api/receptions/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const result = await receptionService.create({
        ...req.body,
        receptionne_par: authReq.user?.id,
        // A role that cannot see costs cannot set them: the order's unit
        // price is the reception cost (E2, lot 3).
        trustCouts: seesCosts(authReq.user?.role),
        req,
      });
      // Lot 17-A : un renvoi de la même saisie rend la réception déjà écrite.
      if (result.deja_enregistree) {
        res.status(200).json({ success: true, data: result, message: `Réception ${result.numero_reception} déjà enregistrée` });
        return;
      }
      res.status(201).json({ success: true, data: result, message: 'Réception créée et stock mis à jour' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) consoleError('POST /api/receptions', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
      });
    }
  }

  static async delete(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const deleted = await receptionService.delete(
        parseInt(req.params.id),
        authReq.user?.id,
        req
      );

      if (!deleted) {
        res.status(404).json({ success: false, error: 'Réception non trouvée' });
        return;
      }

      res.json({ success: true, message: 'Réception supprimée et stock ajusté' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) consoleError('DELETE /api/receptions/:id', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
      });
    }
  }

  static async getPendingOrders(req: Request, res: Response): Promise<void> {
    try {
      const data = await receptionService.getPendingOrders();
      res.json({ success: true, data: redact(req, data) });
    } catch (error) {
      consoleError('GET /api/receptions/pending', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getOrderDetails(req: Request, res: Response): Promise<void> {
    try {
      const locationId = Number(req.query.location_id);
      const data = await receptionService.getOrderDetails(
        parseInt(req.params.commandeId),
        Number.isInteger(locationId) && locationId > 0 ? locationId : null
      );
      if (!data) {
        res.status(404).json({ success: false, error: 'Commande non trouvée' });
        return;
      }
      // Lot 17-B : le coût moyen de l'emplacement ne sert qu'à l'aperçu du
      // gérant et de l'administrateur ; les autres rôles ne le reçoivent pas
      // (`cmp_emplacement` est un coût : `redact` le retire, lot 3).
      res.json({ success: true, data: redact(req, data) });
    } catch (error) {
      consoleError('GET /api/receptions/order/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getStats(req: Request, res: Response): Promise<void> {
    try {
      const data = await receptionService.getStats();
      res.json({ success: true, data: redact(req, data) });
    } catch (error) {
      consoleError('GET /api/receptions/stats', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
