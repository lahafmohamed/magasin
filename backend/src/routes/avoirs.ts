import { Router } from 'express';
import { CreditNoteController } from '../controllers/CreditNoteController';
import { validateBody } from '../middleware/validation';
import { createAvoirFromRetourSchema, createAvoirManualSchema, updateAvoirStatutSchema, applyAvoirToFactureSchema, rembourserAvoirSchema } from '../validation/schemas';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.use(authenticate);

// Lot 24-A1 : les avoirs sont un écran des responsables (`managers` de
// `frontend/src/config/routeAccess.ts`) : l'API refuse aussi leur lecture au
// vendeur, au caissier, au dépôt et au lecteur.
const MANAGERS = ['admin', 'manager'];

// GET /api/avoirs - Get all credit notes
router.get('/', authorize(MANAGERS), CreditNoteController.getAll);

// GET /api/avoirs/stats - Totaux par statut (déclaré avant /:id, sinon capturé comme un id)
router.get('/stats', authorize(MANAGERS), CreditNoteController.getStats);

// GET /api/avoirs/:id - Get credit note by ID
router.get('/:id', authorize(MANAGERS), CreditNoteController.getById);

// GET /api/avoirs/:id/pdf - Generate PDF
router.get('/:id/pdf', authorize(MANAGERS), CreditNoteController.generatePDF);

// POST /api/avoirs/from-retour - Create from return (admin, manager only)
router.post('/from-retour', authorize(['admin', 'manager']), validateBody(createAvoirFromRetourSchema), CreditNoteController.createFromRetour);

// POST /api/avoirs/manual - Create manual credit note (admin, manager only)
router.post('/manual', authorize(['admin', 'manager']), validateBody(createAvoirManualSchema), CreditNoteController.createManual);

// PATCH /api/avoirs/:id/statut - Update statut (admin, manager only)
router.patch('/:id/statut', authorize(['admin', 'manager']), validateBody(updateAvoirStatutSchema), CreditNoteController.updateStatut);

// POST /api/avoirs/:id/apply-to-facture - Apply credit note to an invoice (admin, manager only)
router.post('/:id/apply-to-facture', authorize(['admin', 'manager']), validateBody(applyAvoirToFactureSchema), CreditNoteController.applyToFacture);

// POST /api/avoirs/:id/rembourser - Pay a valid, unused credit note back (admin, manager only)
router.post('/:id/rembourser', authorize(['admin', 'manager']), validateBody(rembourserAvoirSchema), CreditNoteController.rembourser);

// DELETE /api/avoirs/:id - Delete (admin only)
router.delete('/:id', authorize(['admin']), CreditNoteController.delete);

export default router;
