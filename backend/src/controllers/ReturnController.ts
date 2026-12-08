import { Request, Response } from 'express';
import { consoleError } from '../utils/logError';
import { returnService } from '../services/ReturnService';
import { AuthRequest } from '../middleware/auth';
import { respondWithError } from '../utils/errors';

export class ReturnController {

  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const rawStatut = typeof req.query.statut === 'string' ? req.query.statut.trim() : '';
      if (rawStatut && !['en_attente', 'traite', 'annule'].includes(rawStatut)) {
        res.status(400).json({ success: false, error: 'Statut de retour inconnu.' });
        return;
      }
      const data = await returnService.getAll(page, limit, rawStatut || undefined);
      res.json({ success: true, ...data });
    } catch (error) {
      consoleError('GET /api/retours', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const data = await returnService.getById(parseInt(req.params.id));
      if (!data) {
        res.status(404).json({ success: false, error: 'Retour non trouvé' });
        return;
      }
      res.json({ success: true, data });
    } catch (error) {
      consoleError('GET /api/retours/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const result = await returnService.create({
        ...req.body,
        cree_par: authReq.user?.id,
        req,
      });
      // Le stock ne bouge qu'à l'approbation : le message le dit (il annonçait
      // « stock mis à jour » à la création).
      res.status(201).json({
        success: true,
        data: result,
        message: `Retour ${result.numero_retour} enregistré : approuvez-le pour remettre les articles en stock.`,
      });
    } catch (error: any) {
      respondWithError(res, error, 'POST /api/retours', 'Erreur serveur');
    }
  }

  static async updateStatut(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const updated = await returnService.updateStatut(
        parseInt(req.params.id),
        req.body.statut,
        authReq.user?.id,
        req
      );

      if (!updated) {
        res.status(404).json({ success: false, error: 'Retour non trouvé' });
        return;
      }

      res.json({ success: true, message: 'Statut mis à jour' });
    } catch (error: any) {
      // Code et détails suivent le message (FACTURE_ANNULEE, CREDIT_DEPASSE_FACTURE).
      respondWithError(res, error, 'PUT /api/retours/:id/statut', 'Erreur serveur');
    }
  }

  static async getStats(req: Request, res: Response): Promise<void> {
    try {
      const data = await returnService.getStats();
      res.json({ success: true, data });
    } catch (error) {
      consoleError('GET /api/retours/stats', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
