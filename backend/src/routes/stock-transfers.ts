import { Router } from 'express';
import { StockTransferController } from '../controllers/StockTransferController';
import { authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import { createStockTransferSchema, recevoirTransfertSchema } from '../validation/schemas';

const router = Router();

// All routes require authentication
router.use(authenticate);

router.get('/', StockTransferController.getAll);
router.get('/:id', StockTransferController.getById);
router.post('/', authorize(['admin', 'manager', 'depot_staff']), validateBody(createStockTransferSchema), StockTransferController.create);
// Lot 13-E : expédier (le départ), puis réceptionner (l'équipe de l'arrivée,
// contrôlée par le service). « Exécuter » d'un coup reste au gérant et à
// l'admin ; annuler un transfert expédié le fait revenir au départ.
router.post('/:id/expedier', authorize(['admin', 'manager', 'depot_staff']), StockTransferController.expedier);
router.post(
  '/:id/recevoir',
  authorize(['admin', 'manager', 'depot_staff', 'magasin_staff', 'caissier']),
  validateBody(recevoirTransfertSchema),
  StockTransferController.recevoir
);
router.post('/:id/complete', authorize(['admin', 'manager']), StockTransferController.complete);
router.post('/:id/cancel', authorize(['admin', 'manager', 'depot_staff']), StockTransferController.cancel);

export default router;
