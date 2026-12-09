import { Router } from 'express';
import { BonLivraisonController } from '../controllers/BonLivraisonController';
import { validateBody } from '../middleware/validation';
import { createBonLivraisonSchema, updateBonLivraisonSchema, updateBonLivraisonStatutSchema } from '../validation/schemas';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.use(authenticate);

// Lot 24-A1 : les bons de livraison sont l'écran des vendeurs et des
// responsables (`salesDocuments` de `frontend/src/config/routeAccess.ts`) — ni
// le caissier, ni le dépôt (quantités seulement, E2), ni le lecteur.
const SALES_DOCUMENTS = ['admin', 'manager', 'magasin_staff'];

// GET /api/bons-livraison - Get all delivery notes
router.get('/', authorize(SALES_DOCUMENTS), BonLivraisonController.getAll);

// GET /api/bons-livraison/stats - List KPIs (must precede /:id)
router.get('/stats', authorize(SALES_DOCUMENTS), BonLivraisonController.getStats);

// GET /api/bons-livraison/:id - Get delivery note by ID
router.get('/:id', authorize(SALES_DOCUMENTS), BonLivraisonController.getById);

// GET /api/bons-livraison/:id/pdf - Generate PDF
router.get('/:id/pdf', authorize(SALES_DOCUMENTS), BonLivraisonController.generatePDF);

// POST /api/bons-livraison - Create delivery note (admin, manager only)
router.post('/', authorize(SALES_DOCUMENTS), validateBody(createBonLivraisonSchema), BonLivraisonController.create);

// PUT /api/bons-livraison/:id - Update delivery note (admin, manager only)
router.put('/:id', authorize(SALES_DOCUMENTS), validateBody(updateBonLivraisonSchema), BonLivraisonController.update);

// PATCH /api/bons-livraison/:id/statut - Update status (admin, manager only)
router.patch('/:id/statut', authorize(SALES_DOCUMENTS), validateBody(updateBonLivraisonStatutSchema), BonLivraisonController.updateStatut);

// POST /api/bons-livraison/:id/convert - Convert to invoice (admin, manager only)
router.post('/:id/convert', authorize(SALES_DOCUMENTS), BonLivraisonController.convertToFacture);

// DELETE /api/bons-livraison/:id - Delete (admin only)
router.delete('/:id', authorize(['admin']), BonLivraisonController.delete);

export default router;
