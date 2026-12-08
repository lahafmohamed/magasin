/**
 * Comptabilité — il ne reste que la trésorerie prévisionnelle (page
 * Trésorerie, jusqu'au lot 21-B).
 *
 * Lot 22-A (2026-12-05) : l'écran Comptabilité est retiré au commerçant, avec
 * ses routes : la saisie libre d'une pièce (`POST /ecritures`, qui laissait
 * passer une vente saisie à la main au 701), le grand-livre par compte et
 * toutes les routes `/api/general-ledger` (écritures, balance, plan comptable,
 * PDF bilan et compte de résultat). Elles lisaient un journal faux (fiche 22,
 * D1 : aucune vente dans la balance). Le journal sera recalculé (22-C à 22-E)
 * et exporté pour le cabinet (22-H).
 */
import { Router, Request, Response } from 'express';
import { authenticate, authorize } from '../middleware/auth';
import { validateQuery } from '../middleware/validation';
import { tresorerieQuerySchema } from '../validation/schemas';
import { comptabiliteService } from '../services/ComptabiliteService';

const router = Router();
router.use(authenticate);
router.use(authorize(['admin', 'manager']));

// ========== TRÉSORERIE PRÉVISIONNELLE ==========
// Lot 21-A : `jours` validé (1 à 366, jour N compris), défaut 90.
router.get('/tresorerie', validateQuery(tresorerieQuerySchema), async (req: Request, res: Response) => {
  try {
    const jours = req.query.jours !== undefined ? Number(req.query.jours) : 90;
    const data = await comptabiliteService.getTresoreriePrevisionnelle(jours);
    res.json({ success: true, data });
  } catch (error) {
    console.error('GET /api/comptabilite/tresorerie error:', error);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
});

export default router;
