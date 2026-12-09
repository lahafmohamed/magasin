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

// Lot 24-A1 : le serveur refuse ce que l'écran cache. Rôles des groupes de
// `frontend/src/config/routeAccess.ts` : les factures se lisent par ceux qui
// vendent (`sales`) ; chiffre d'affaires, plus vendus et meilleurs clients
// (accueil du gérant, analyse clients) par les responsables. Le dépôt
// (quantités seulement, E2) et le lecteur n'ont aucun écran de vente.
const SALES = ['admin', 'manager', 'magasin_staff', 'caissier'];
const MANAGERS = ['admin', 'manager'];

// Lot 23-B : période, boutiques et statuts validés ; réponse avec `summary`.
router.get('/', authorize(SALES), validateQuery(listFacturesQuerySchema), FactureController.getAll);
router.get('/export', authorize(SALES), validateQuery(listFacturesQuerySchema), FactureController.getAllExport);
router.get('/stats', authorize(SALES), FactureController.getStats);
router.get('/revenue-trends', authorize(MANAGERS), FactureController.getRevenueTrends);
router.get('/top-products', authorize(MANAGERS), FactureController.getTopProducts);
router.get('/top-clients', authorize(MANAGERS), FactureController.getTopClients);
// Lot 07-A : « cette vente est-elle passée ? » après une coupure (utilisé par 29-B).
router.get('/comptoir/:cle', authorize(SALES), FactureController.getVenteComptoir);
// « Nouvelle facture » : cette facture est-elle passée ? (relue après une coupure).
router.get('/par-cle/:cle', authorize(SALES), FactureController.getParCle);
router.get('/:id', authorize(SALES), FactureController.getById);
router.get('/:id/pdf', authorize(SALES), FactureController.generatePDF);
router.post('/', authorize(SALES), validateBody(createFactureSchema), FactureController.create);
// Vente comptoir : facture + encaissement en une transaction (lot 2).
router.post('/comptoir', authorize(SALES), validateBody(venteComptoirSchema), FactureController.createVenteComptoir);
router.put('/:id/statut', authorize(MANAGERS), validateBody(updateFactureStatutSchema), FactureController.updateStatut);
router.delete('/:id', authorize(MANAGERS), FactureController.delete);

// Payment routes for invoices
router.get('/:factureId/paiements', authorize(SALES), PaiementController.getByFacture);
router.post('/:factureId/paiements', authorize(SALES), validateBody(createPaiementSchema), PaiementController.create);

export default router;
