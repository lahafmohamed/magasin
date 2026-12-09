import { Router } from 'express';
import { AcompteController } from '../controllers/AcompteController';
import { authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import { applyAcompteSchema, applyAcompteClientSchema, refundAcompteSchema, refundAcompteClientSchema } from '../validation/schemas';

const router = Router();
router.use(authenticate);

// Lot 24-A1 : rôles des groupes de `frontend/src/config/routeAccess.ts`.
// L'acompte d'un client sert à la vente (fiche facture : ceux qui vendent) ;
// l'acompte d'un fournisseur est un achat, au gérant et à l'administrateur
// seulement — le caissier et le vendeur l'imputaient par l'API (fiche 24, D3).
// Le dépôt (quantités seulement, E2) et le lecteur n'ont aucun écran d'argent.
const SALES = ['admin', 'manager', 'magasin_staff', 'caissier'];
const PURCHASING = ['admin', 'manager'];

router.get('/:id', authorize(SALES), AcompteController.getById);
router.get('/:id/applications', authorize(SALES), AcompteController.listApplications);
router.post('/:id/apply', authorize(SALES), validateBody(applyAcompteClientSchema), AcompteController.apply);
router.post('/:id/refund', authorize(['admin', 'manager']), validateBody(refundAcompteClientSchema), AcompteController.refund);

// Supplier acomptes — separate path to avoid id collision with client acomptes
router.get('/fournisseur/:id', authorize(PURCHASING), AcompteController.getByIdFournisseur);
router.get('/fournisseur/:id/applications', authorize(PURCHASING), AcompteController.listApplicationsFournisseur);
router.post('/fournisseur/:id/apply', authorize(PURCHASING), validateBody(applyAcompteSchema), AcompteController.applyFournisseur);
router.post('/fournisseur/:id/refund', authorize(PURCHASING), validateBody(refundAcompteSchema), AcompteController.refundFournisseur);

export default router;
