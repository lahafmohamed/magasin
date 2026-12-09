import { Router } from 'express';
import { FactureFournisseurController } from '../controllers/FactureFournisseurController';
import { authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import {
  createFactureFournisseurSchema,
  recordFactureFournisseurPaiementSchema,
  updateMatchConfigSchema,
} from '../validation/schemas';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Lot 24-A1 : les achats sont l'écran du gérant et de l'administrateur
// (`purchasing` de `frontend/src/config/routeAccess.ts`). Décision E2 : le
// dépôt ne voit que des quantités ; ni le vendeur, ni le caissier, ni le
// lecteur ne lisent une facture fournisseur.
const PURCHASING = ['admin', 'manager'];

router.get('/', authorize(PURCHASING), FactureFournisseurController.getAll);
router.get('/payable', authorize(PURCHASING), FactureFournisseurController.getPayableInvoices);
router.get('/stats', authorize(PURCHASING), FactureFournisseurController.getStats);
router.get('/match-config', authorize(PURCHASING), FactureFournisseurController.getMatchConfig);
router.put('/match-config', authorize(['admin']), validateBody(updateMatchConfigSchema), FactureFournisseurController.updateMatchConfig);
router.get('/:id', authorize(PURCHASING), FactureFournisseurController.getById);
router.post('/', authorize(PURCHASING), validateBody(createFactureFournisseurSchema), FactureFournisseurController.create);
router.post('/:id/paiement', authorize(PURCHASING), validateBody(recordFactureFournisseurPaiementSchema), FactureFournisseurController.recordPayment);

export default router;
