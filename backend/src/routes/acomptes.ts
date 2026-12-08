import { Router } from 'express';
import { AcompteController } from '../controllers/AcompteController';
import { authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import { applyAcompteSchema, applyAcompteClientSchema, refundAcompteSchema, refundAcompteClientSchema } from '../validation/schemas';

const router = Router();
router.use(authenticate);

router.get('/:id', AcompteController.getById);
router.get('/:id/applications', AcompteController.listApplications);
router.post('/:id/apply', authorize(['admin', 'manager', 'caissier', 'magasin_staff']), validateBody(applyAcompteClientSchema), AcompteController.apply);
router.post('/:id/refund', authorize(['admin', 'manager']), validateBody(refundAcompteClientSchema), AcompteController.refund);

// Supplier acomptes — separate path to avoid id collision with client acomptes
router.get('/fournisseur/:id', AcompteController.getByIdFournisseur);
router.get('/fournisseur/:id/applications', AcompteController.listApplicationsFournisseur);
router.post('/fournisseur/:id/apply', authorize(['admin', 'manager', 'caissier', 'magasin_staff']), validateBody(applyAcompteSchema), AcompteController.applyFournisseur);
router.post('/fournisseur/:id/refund', authorize(['admin', 'manager']), validateBody(refundAcompteSchema), AcompteController.refundFournisseur);

export default router;
