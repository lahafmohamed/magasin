import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { stockTransferService } from '../services/StockTransferService';
import { successResponse, paginatedResponse } from '../utils/response';
import { respondWithError } from '../utils/errors';

export class StockTransferController {
  /**
   * Get all stock transfers
   */
  static async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { search, statut, page, limit } = req.query;

      const transfers = await stockTransferService.getAll(
        {
          search: search as string,
          statut: statut as string,
          page: parseInt(page as string) || 1,
          limit: parseInt(limit as string) || 20,
        },
        req.user ? { id: req.user.id, role: req.user.role } : null
      );

      paginatedResponse(res, transfers.data, transfers.total, parseInt(page as string) || 1, parseInt(limit as string) || 20, 'Transferts récupérés avec succès');
    } catch (error: any) {
      console.error('StockTransferController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get stock transfer by ID
   */
  static async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const transfer = await stockTransferService.getById(
        parseInt(id),
        req.user ? { id: req.user.id, role: req.user.role } : null
      );

      if (!transfer) {
        res.status(404).json({ success: false, error: 'Transfert non trouvé' });
        return;
      }

      successResponse(res, transfer, 'Transfert récupéré avec succès');
    } catch (error: any) {
      console.error('StockTransferController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Create stock transfer
   */
  static async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { location_source_id, location_destination_id, lignes, notes } = req.body;

      if (!location_source_id || !location_destination_id || !lignes || lignes.length === 0) {
        res.status(400).json({ success: false, error: 'Choisissez les emplacements de départ et d’arrivée, et ajoutez au moins un produit.' });
        return;
      }

      const transfer = await stockTransferService.create({
        location_source_id,
        location_destination_id,
        lignes,
        notes,
        cree_par: req.user?.id,
        req,
      });

      res.status(201).json({ success: true, data: transfer, message: 'Transfert créé avec succès' });
    } catch (error: any) {
      respondWithError(res, error, 'StockTransferController.create', 'Erreur serveur');
    }
  }

  /** Lot 13-E : la marchandise quitte le départ. */
  static async expedier(req: AuthRequest, res: Response): Promise<void> {
    try {
      await stockTransferService.expedier(parseInt(req.params.id), req.user?.id, req);
      successResponse(res, null, 'Transfert expédié');
    } catch (error: any) {
      respondWithError(res, error, 'StockTransferController.expedier', 'Erreur serveur');
    }
  }

  /** Lot 13-E : la quantité reçue entre à l'arrivée, le manquant est tracé. */
  static async recevoir(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await stockTransferService.recevoir(parseInt(req.params.id), req.user?.id, req.body?.lignes ?? null, req);
      const n = result.manquants.reduce((s, m) => s + m.quantite, 0);
      successResponse(
        res,
        result,
        n > 0 ? `Transfert réceptionné : ${n} manquant${n > 1 ? 's' : ''} enregistré${n > 1 ? 's' : ''} en perte` : 'Transfert réceptionné'
      );
    } catch (error: any) {
      respondWithError(res, error, 'StockTransferController.recevoir', 'Erreur serveur');
    }
  }

  /**
   * Complete stock transfer
   */
  static async complete(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      await stockTransferService.complete(parseInt(id), req.user?.id, req);

      successResponse(res, null, 'Transfert complété avec succès');
    } catch (error: any) {
      respondWithError(res, error, 'StockTransferController.complete', 'Erreur serveur');
    }
  }

  static async cancel(req: AuthRequest, res: Response): Promise<void> {
    try {
      const etat = await stockTransferService.cancel(parseInt(req.params.id), req.user?.id, req);
      successResponse(
        res,
        { statut: etat },
        etat === 'retourne' ? 'Transfert annulé : la marchandise est revenue au départ' : 'Transfert annulé'
      );
    } catch (error: any) {
      respondWithError(res, error, 'StockTransferController.cancel', 'Erreur serveur');
    }
  }
}
