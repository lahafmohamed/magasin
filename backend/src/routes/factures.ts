import { Router } from 'express';
import { FactureController } from '../controllers/FactureController';
import { PaiementController } from '../controllers/PaiementController';
import { validateBody, validateQuery } from '../middleware/validation';
import {
  createFactureSchema,
  updateFactureStatutSchema,
  createPaiementSchema,
  venteComptoirSchema,
  listFacturesQuerySchema,
} from '../validation/schemas';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.use(authenticate);

// Lot 23-B : période, boutiques et statuts validés ; réponse avec `summary`.
router.get('/', validateQuery(listFacturesQuerySchema), FactureController.getAll);
router.get('/export', validateQuery(listFacturesQuerySchema), FactureController.getAllExport);
router.get('/stats', FactureController.getStats);
router.get('/revenue-trends', FactureController.getRevenueTrends);
router.get('/top-products', FactureController.getTopProducts);
router.get('/top-clients', FactureController.getTopClients);
// Lot 07-A : « cette vente est-elle passée ? » après une coupure (utilisé par 29-B).
router.get('/comptoir/:cle', authorize('admin', 'manager', 'magasin_staff', 'caissier'), FactureController.getVenteComptoir);
// « Nouvelle facture » : cette facture est-elle passée ? (relue après une coupure).
router.get('/par-cle/:cle', authorize('admin', 'manager', 'magasin_staff', 'caissier'), FactureController.getParCle);
router.get('/:id', FactureController.getById);
router.get('/:id/pdf', FactureController.generatePDF);
router.post('/', authorize('admin', 'manager', 'magasin_staff', 'caissier'), validateBody(createFactureSchema), FactureController.create);
// Vente comptoir : facture + encaissement en une transaction (lot 2).
router.post('/comptoir', authorize('admin', 'manager', 'magasin_staff', 'caissier'), validateBody(venteComptoirSchema), FactureController.createVenteComptoir);
router.put('/:id/statut', authorize('admin', 'manager'), validateBody(updateFactureStatutSchema), FactureController.updateStatut);
router.delete('/:id', authorize('admin', 'manager'), FactureController.delete);

// Payment routes for invoices
router.get('/:factureId/paiements', PaiementController.getByFacture);
router.post('/:factureId/paiements', authorize('admin', 'manager', 'magasin_staff', 'caissier'), validateBody(createPaiementSchema), PaiementController.create);

export default router;
