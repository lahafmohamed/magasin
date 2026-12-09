import { Request, Response } from 'express';
import { BonLivraisonService } from '../services/BonLivraisonService';
import { pdfService } from '../services/PDFService';
import { AuthRequest } from '../middleware/auth';
import { businessStatusOf, respondWithError } from '../utils/errors';
import { omitKeysDeep } from '../utils/roleRedaction';

const blService = new BonLivraisonService();

/**
 * Lot 15-B : une ligne livrée porte son coût d'achat figé (`prix_achat_unitaire`).
 * Il reste au gérant et à l'admin, comme le coût d'un transfert (lot 13-E/1).
 */
const COUT_KEYS = ['prix_achat_unitaire'] as const;
const voitLeCout = (role?: string | null) => role === 'admin' || role === 'manager';

export class BonLivraisonController {

  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { search, statut, tiers_id, client_id, page, limit, sort, order } = req.query;
      const result = await blService.getAll(
        search as string,
        statut as string,
        (tiers_id || client_id) ? parseInt((tiers_id || client_id) as string) : undefined,
        page ? parseInt(page as string) : 1,
        Math.min(200, (limit ? parseInt(limit as string) : 20) || 20),
        (sort as string) || 'date_bl',
        (order as string) || 'DESC'
      );
      res.json({ success: true, data: result.data, pagination: result.pagination });
    } catch (error: any) {
      console.error('BonLivraisonController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const bl = await blService.getById(parseInt(req.params.id));
      if (!bl) {
        res.status(404).json({ success: false, error: 'Bon de livraison non trouvé' });
        return;
      }
      const role = (req as AuthRequest).user?.role;
      res.json({ success: true, data: voitLeCout(role) ? bl : omitKeysDeep(bl, COUT_KEYS) });
    } catch (error: any) {
      console.error('BonLivraisonController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tiers_id, client_id, devis_id, lignes, notes, adresse_livraison, date_livraison_prevue, location_id } = req.body;
      const resolvedTiersId = tiers_id ?? client_id;

      if (!resolvedTiersId || !lignes || lignes.length === 0) {
        res.status(400).json({ success: false, error: 'Choisissez le client et ajoutez au moins une ligne.' });
        return;
      }

      const result = await blService.create({
        tiers_id: resolvedTiersId,
        devis_id,
        lignes,
        notes,
        adresse_livraison,
        date_livraison_prevue,
        location_id,
        cree_par: req.user?.id,
        req,
      });

      res.status(201).json({ success: true, data: result });
    } catch (error: any) {
      const msg = error?.message || 'Erreur lors de la création du bon de livraison';
      const status = businessStatusOf(error);
      if (status) {
        // Lot 02-A : `details` (ligne, reste…) pour que l'écran montre la ligne refusée.
        res.status(status).json({ success: false, error: msg, code: error.code, ...(error.details ?? {}) });
        return;
      }
      // Lot 2 : une erreur PostgreSQL (elle porte `severity`) n'est jamais un
      // message métier, même quand son texte cite « devis » ou « client »
      // (« … violates foreign key constraint "bons_livraison_client_id_fkey" »).
      const isBusinessError =
        typeof error?.severity !== 'string' &&
        (msg.includes('devis') ||
          msg.includes('Devis') ||
          msg.includes('client') ||
          msg.includes('Client') ||
          msg.includes('doit') ||
          msg.includes('Impossible'));

      if (!isBusinessError) {
        console.error('BonLivraisonController.create:', error);
        res.status(500).json({ success: false, error: 'Erreur serveur' });
        return;
      }
      res.status(400).json({ success: false, error: msg });
    }
  }

  static async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await blService.update(parseInt(req.params.id), req.body, req);
      res.json({ success: true, data: result });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({
          success: false,
          error: error.message,
          code: error?.code,
          ...(error?.details ?? {}),
        });
        return;
      }
      console.error('BonLivraisonController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async updateStatut(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { statut } = req.body;
      if (!statut) {
        res.status(400).json({ success: false, error: 'Choisissez le nouveau statut.' });
        return;
      }
      await blService.updateStatut(parseInt(req.params.id), statut, req);
      res.json({ success: true, message: 'Statut mis à jour' });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) console.error('BonLivraisonController.updateStatut:', error);
      res.status(status ?? 500).json({
        // Lot 02-C : plafond, encours et son détail quand le crédit refuse la livraison.
        ...(status ? (error?.details ?? {}) : {}),
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error?.code ? { code: error.code } : {}),
      });
    }
  }

  static async convertToFacture(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await blService.convertToFacture(parseInt(req.params.id), req.user!.id, req);
      res.json({ success: true, data: result });
    } catch (error: any) {
      // Lot 2 : une erreur métier (4xx) garde son message, son code et ses
      // détails ; une panne (erreur PostgreSQL, bug) est notée au journal et
      // répond 500 « Erreur serveur » — avant, elle partait en 400 avec son
      // texte brut (noms de tables et de contraintes compris).
      respondWithError(res, error, 'BonLivraisonController.convertToFacture', 'Erreur serveur');
    }
  }

  static async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      await blService.delete(parseInt(req.params.id), req);
      res.json({ success: true, message: 'Bon de livraison supprimé' });
    } catch (error: any) {
      // Lot 02-B : 404 et 409 du service arrivent tels quels (avant : tout en 500).
      const status = businessStatusOf(error);
      if (!status) console.error('BonLivraisonController:', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error?.code ? { code: error.code } : {}),
      });
    }
  }

  static async getStats(_req: Request, res: Response): Promise<void> {
    try {
      const stats = await blService.getStats();
      res.json({ success: true, data: stats });
    } catch (error: any) {
      console.error('BonLivraisonController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async generatePDF(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const buffer = await pdfService.generateBLPDF(parseInt(id));
      const bl = await blService.getById(parseInt(id));
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="bl-${bl?.numero_bl || id}.pdf"`);
      res.send(buffer);
    } catch (error: any) {
      // Lot 2 : bon introuvable (ou supprimé) → 404 du service PDF, pas 500.
      respondWithError(res, error, 'BonLivraisonController.generatePDF', 'Erreur serveur');
    }
  }
}
