import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../middleware/auth';
import { validateQuery } from '../middleware/validation';
import { logger } from '../utils/logger';
import { AuditService, CATEGORIES_JOURNAL, type CategorieJournal } from '../services/AuditService';

const router = Router();

router.use(authenticate);
router.use(authorize('admin'));

// Lot 26-C1 : une date mal formée répond 400 en français au lieu d'une erreur 500.
const jour = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date attendue au format AAAA-MM-JJ.').refine((d) => !Number.isNaN(Date.parse(d)), 'Date invalide.');
const auditQuerySchema = z.object({
  table: z.string().max(100).optional(),
  record_id: z.coerce.number().int().positive().optional(),
  action: z.string().max(50).optional(),
  date_from: jour.optional(),
  date_to: jour.optional(),
  user_id: z.coerce.number().int().positive().optional(),
  // Lot 26-C2 : recherche, « Quoi », boutique, connexions.
  q: z.string().trim().max(100).optional(),
  categorie: z.enum(Object.keys(CATEGORIES_JOURNAL) as [CategorieJournal, ...CategorieJournal[]], {
    error: 'Catégorie inconnue.',
  }).optional(),
  magasin_id: z.coerce.number().int().positive().optional(),
  connexions: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});

router.get('/', validateQuery(auditQuerySchema), async (req: Request, res: Response) => {
  try {
    const { table, record_id, action, date_from, date_to, user_id, q, categorie, magasin_id, connexions, page, limit } = req.query;
    const result = await AuditService.getLogs({
      table: table as string,
      record_id: record_id ? parseInt(record_id as string) : undefined,
      action: action as string,
      date_from: date_from as string,
      date_to: date_to as string,
      user_id: user_id ? parseInt(user_id as string) : undefined,
      q: (q as string) || undefined,
      categorie: (categorie as CategorieJournal) || undefined,
      magasin_id: magasin_id ? parseInt(magasin_id as string) : undefined,
      connexions: connexions === 'true',
      page: page ? parseInt(page as string) : 1,
      limit: limit ? parseInt(limit as string) : 50,
    });
    res.json({ success: true, data: result.data, total: result.total });
  } catch (error: any) {
    logger.error({ err: error }, 'GET /api/admin/audit');
    res.status(500).json({ success: false, error: 'Erreur lors de la récupération des logs d\'audit' });
  }
});

export default router;
