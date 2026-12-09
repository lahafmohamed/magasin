import { Request, Response } from 'express';
import { stockLocationService } from '../services/StockLocationService';
import { successResponse } from '../utils/response';
import { AuthRequest } from '../middleware/auth';
import { PRODUCT_MONEY_KEYS, redactForRole } from '../utils/roleRedaction';

/**
 * Refus métier lors de l'écriture d'un emplacement (lots 08-G, 13-B) :
 *   - caisse ouverte sur une boutique qu'on passe en dépôt ou désactive
 *     (trigger `sync_magasin_caisse`, migration 115) ;
 *   - code déjà utilisé (contrainte unique) — 500 « Erreur serveur » avant.
 */
function refusEmplacement(error: any): { status: number; message: string; code?: string } | null {
  if (
    error?.code === 'P0001' &&
    typeof error.message === 'string' &&
    (error.message.startsWith('La caisse de') || error.message.startsWith('Le Défectueux de'))
  ) {
    // Lot 05-C/2 : une boutique dont le « Défectueux » contient des articles
    // ne se désactive pas (trigger `sync_emplacement_defectueux`, migration 140).
    return { status: 409, message: error.message };
  }
  if (error?.code === '23505') {
    return { status: 409, message: 'Un emplacement porte déjà ce code. Choisissez-en un autre.' };
  }
  // Refus métier du service (lot 05-C/2 : 409 EMPLACEMENT_DEFECTUEUX).
  if (typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
    return { status: error.statusCode, message: error.message, code: error.code };
  }
  return null;
}

function repondreRefus(res: Response, refus: { status: number; message: string; code?: string }): void {
  res.status(refus.status).json({ success: false, error: refus.message, ...(refus.code ? { code: refus.code } : {}) });
}

export class StockLocationController {
  /**
   * Get all stock locations
   */
  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { search, actif, inclure_defectueux } = req.query;

      const locations = await stockLocationService.getAll({
        search: search as string,
        actif: actif === 'true' ? true : actif === 'false' ? false : undefined,
        // Lot 05-C/2 : les « Défectueux » seulement sur demande.
        inclureDefectueux: inclure_defectueux === 'true',
      });

      successResponse(res, locations, 'Locations récupérées avec succès');
    } catch (error: any) {
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get stock location by ID
   */
  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const location = await stockLocationService.getById(parseInt(id));

      if (!location) {
        res.status(404).json({ success: false, error: 'Emplacement introuvable' });
        return;
      }

      successResponse(res, location, 'Location récupérée avec succès');
    } catch (error: any) {
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Create stock location
   */
  static async create(req: Request, res: Response): Promise<void> {
    try {
      const { code, nom, adresse, responsable_id, est_principal, location_type } = req.body;

      if (!code || !nom) {
        res.status(400).json({ success: false, error: 'Code et nom sont requis' });
        return;
      }

      // Une boutique reçoit sa caisse au même moment (trigger, migration 115).
      // Lot 2 : l'auteur de la trace est l'utilisateur connecté, pas le responsable.
      const location = await stockLocationService.create({
        code,
        nom,
        adresse,
        responsable_id,
        est_principal,
        location_type,
        acteurId: (req as AuthRequest).user?.id ?? null,
        req,
      });

      res.status(201).json({ success: true, data: location, message: 'Emplacement créé' });
    } catch (error: any) {
      const refus = refusEmplacement(error);
      if (refus) {
        repondreRefus(res, refus);
        return;
      }
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Update a stock location
   */
  static async update(req: Request, res: Response): Promise<void> {
    try {
      const { code, nom, adresse, responsable_id, est_principal, location_type } = req.body;
      const updated = await stockLocationService.update(parseInt(req.params.id), {
        code, nom, adresse, responsable_id, est_principal, location_type,
        acteurId: (req as AuthRequest).user?.id ?? null,
        req,
      });
      if (!updated) {
        res.status(404).json({ success: false, error: 'Emplacement introuvable' });
        return;
      }
      res.json({ success: true, data: updated, message: 'Emplacement mis à jour' });
    } catch (error: any) {
      const refus = refusEmplacement(error);
      if (refus) {
        repondreRefus(res, refus);
        return;
      }
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Deactivate a stock location
   */
  static async deactivate(req: Request, res: Response): Promise<void> {
    try {
      const result = await stockLocationService.deactivate(parseInt(req.params.id), req);
      if (!result.ok) {
        const msg = result.reason === 'not_found' ? 'Location non trouvée'
          : result.reason === 'principal' ? 'Impossible de désactiver la location principale'
          : result.reason === 'has_stock' ? 'Impossible de désactiver: la location contient encore du stock'
          : 'Opération impossible';
        res.status(result.reason === 'not_found' ? 404 : 400).json({ success: false, error: msg });
        return;
      }
      res.json({ success: true, message: 'Emplacement désactivé' });
    } catch (error: any) {
      const refus = refusEmplacement(error);
      if (refus) {
        repondreRefus(res, refus);
        return;
      }
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get stock levels for a location
   */
  static async getStockLevels(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const stockLevels = await stockLocationService.getStockLevels(parseInt(id));

      // E2: dépôt staff see quantities only.
      successResponse(
        res,
        redactForRole((req as AuthRequest).user?.role, stockLevels, PRODUCT_MONEY_KEYS),
        'Niveaux de stock récupérés avec succès'
      );
    } catch (error: any) {
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Lot 13-C : l'équipe d'un emplacement, en lecture (gérant, admin). Les
   * affectations se modifient sur la fiche de l'utilisateur.
   */
  static async getEquipe(req: Request, res: Response): Promise<void> {
    try {
      const equipe = await stockLocationService.getEquipe(parseInt(req.params.id, 10));
      if (!equipe) {
        res.status(404).json({ success: false, error: 'Emplacement introuvable.' });
        return;
      }
      successResponse(res, equipe, 'Équipe récupérée');
    } catch (error: any) {
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get products with stock for a location (optimized for cart selection)
   */
  static async getProductsWithStock(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { search, limit } = req.query;
      const locationId = parseInt(id);
      const searchTerm = (search as string) || '';
      const limitNum = limit ? parseInt(limit as string, 10) : 100;

      const products = await stockLocationService.getProductsWithStock(locationId, searchTerm, limitNum);

      successResponse(
        res,
        redactForRole((req as AuthRequest).user?.role, products, PRODUCT_MONEY_KEYS),
        'Produits récupérés avec succès'
      );
    } catch (error: any) {
      console.error('StockLocationController:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
