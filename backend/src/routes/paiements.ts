import { Router } from 'express';
import { PaiementController } from '../controllers/PaiementController';
import { validateBody } from '../middleware/validation';
import { changerModePaiementSchema, createPaiementSchema, updatePaiementSchema } from '../validation/schemas';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.use(authenticate);

// Lot 24-A1 : rôles des groupes de `frontend/src/config/routeAccess.ts`. La
// liste et les totaux des encaissements ne servent qu'à l'accueil du gérant ;
// le reçu s'imprime depuis la fiche facture, ouverte à ceux qui vendent. Le
// dépôt (quantités seulement, E2) et le lecteur n'ont aucun écran d'argent.
const SALES = ['admin', 'manager', 'magasin_staff', 'caissier'];
const MANAGERS = ['admin', 'manager'];

// Get all payments (with pagination and filters)
router.get('/', authorize(MANAGERS), PaiementController.getAll);

// Get payment statistics
router.get('/stats', authorize(MANAGERS), PaiementController.getStats);

// GET /api/paiements/:id/recu - Reçu de paiement (PDF)
router.get('/:id/recu', authorize(SALES), PaiementController.generateRecuPDF);

// Update a payment (admin, manager only)
router.put('/:id', authorize(MANAGERS), validateBody(updatePaiementSchema), PaiementController.update);

// Delete a payment (admin only)
router.delete('/:id', authorize(['admin']), PaiementController.delete);

// Lot 08-K : changer le mode d'un paiement (gérant, admin), motif obligatoire.
router.post('/:id/changer-mode', authorize(MANAGERS), validateBody(changerModePaiementSchema), PaiementController.changerMode);

// Create standalone payment
router.post('/', authorize(SALES), validateBody(createPaiementSchema), PaiementController.create);

export default router;
