import { Request, Response } from 'express';
import { DevisService } from '../services/DevisService';
import { pdfService } from '../services/PDFService';
import { AuthRequest } from '../middleware/auth';
import { respondWithError } from '../utils/errors';
import { omitKeysDeep, seesCosts } from '../utils/roleRedaction';

const devisService = new DevisService();

/**
 * Lot 4 : une ligne de devis porte la colonne du coût d'achat figé
 * (`prix_achat_unitaire`, lot 15-B). Comme sur la facture (lot 3), il reste
 * au gérant et à l'admin — le vendeur lit le devis sans ce coût.
 */
const COUT_LIGNE_KEYS = ['prix_achat_unitaire'] as const;

export class DevisController {

  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { search, statut, tiers_id, client_id, page, limit, sort, order, a_livrer } = req.query;
      const result = await devisService.getAll(
        search as string,
        statut as string,
        (tiers_id || client_id) ? parseInt((tiers_id || client_id) as string) : undefined,
        page ? parseInt(page as string) : 1,
        Math.min(200, (limit ? parseInt(limit as string) : 20) || 20),
        (sort as string) || 'date_devis',
        (order as string) || 'DESC',
        // Lot 02-A : seulement les devis confirmés qui ont encore un reste à livrer.
        a_livrer === 'true' || a_livrer === '1'
      );
      res.json({ success: true, data: result.data, pagination: result.pagination });
    } catch (error: any) {
      console.error('DevisController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const devis = await devisService.getById(parseInt(req.params.id));
      if (!devis) {
        res.status(404).json({ success: false, error: 'Devis non trouvé' });
        return;
      }
      const role = (req as AuthRequest).user?.role;
      res.json({ success: true, data: seesCosts(role) ? devis : omitKeysDeep(devis, COUT_LIGNE_KEYS) });
    } catch (error: any) {
      respondWithError(res, error, 'DevisController.getById', 'Erreur serveur');
    }
  }

  static async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { tiers_id, client_id, lignes, date_validite, notes, conditions, location_id, remise_globale, remise_globale_pct } = req.body;
      const resolvedTiersId = tiers_id ?? client_id;

      if (!resolvedTiersId || !lignes || lignes.length === 0) {
        res.status(400).json({ success: false, error: 'Choisissez le client et ajoutez au moins une ligne.' });
        return;
      }

      const result = await devisService.create({
        tiers_id: resolvedTiersId,
        lignes,
        date_validite,
        notes,
        conditions,
        location_id,
        remise_globale,
        remise_globale_pct,
        cree_par: req.user?.id,
        req,
      });

      res.status(201).json({ success: true, data: result });
    } catch (error: any) {
      // Lot 2 : une erreur métier garde son message, son code (HORS_AFFECTATION,
      // CLIENT_INTROUVABLE…) et ses détails (`offending_lines`) ; toute autre
      // erreur répond 500 « Erreur serveur ». Avant, un message contenant
      // « devis » partait en 400 tel quel — dont l'erreur PostgreSQL de la clé
      // étrangère `devis_tiers_id_fkey` pour un client inconnu.
      respondWithError(res, error, 'DevisController.create', 'Erreur serveur');
    }
  }

  static async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Lot 2 : l'auteur du geste vient de la session, jamais du corps de la
      // requête (le schéma Zod retire `cree_par` : la trace n'était jamais écrite).
      const result = await devisService.update(parseInt(req.params.id), req.body, req, req.user?.id ?? null);
      res.json({ success: true, data: result });
    } catch (error: any) {
      respondWithError(res, error, 'DevisController.update', 'Erreur serveur');
    }
  }

  static async updateStatut(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { statut } = req.body;
      if (!statut) {
        res.status(400).json({ success: false, error: 'Choisissez le nouveau statut.' });
        return;
      }
      // Lot 01-A : `prolonger_jusqu_au` prolonge un devis expiré ; la réponse
      // porte l'avertissement de crédit d'une confirmation, et un refus porte son
      // code et ses détails (`DEVIS_EXPIRE` : validité, prix du catalogue changés).
      const resultat = await devisService.updateStatut(parseInt(req.params.id), statut, req, {
        prolongerJusquAu: req.body.prolonger_jusqu_au ?? null,
      });
      res.json({ success: true, message: 'Statut mis à jour', data: resultat });
    } catch (error: any) {
      respondWithError(res, error, 'DevisController.updateStatut', 'Erreur serveur');
    }
  }

  static async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      await devisService.delete(parseInt(req.params.id), req);
      res.json({ success: true, message: 'Devis supprimé' });
    } catch (error: any) {
      // Lot 01-A : 404 et 409 du service arrivent tels quels (avant : tout en 500).
      respondWithError(res, error, 'DevisController.delete', 'Erreur serveur');
    }
  }

  static async getStats(_req: Request, res: Response): Promise<void> {
    try {
      const stats = await devisService.getStats();
      res.json({ success: true, data: stats });
    } catch (error: any) {
      console.error('DevisController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async generatePDF(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const buffer = await pdfService.generateDevisPDF(parseInt(id));
      const devis = await devisService.getById(parseInt(id));
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="devis-${devis?.numero_devis || id}.pdf"`);
      res.send(buffer);
    } catch (error: any) {
      // Lot 2 : devis introuvable ou supprimé → 404 du service PDF, pas 500.
      respondWithError(res, error, 'DevisController.generatePDF', 'Erreur serveur');
    }
  }
}
