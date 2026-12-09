import { Router } from 'express';
import { AttachmentController } from '../controllers/AttachmentController';
import { authenticate, authorize } from '../middleware/auth';

const router = Router();

router.use(authenticate);

// Lot 24-A1 : le lecteur ne lit, ne joint ni ne retire aucun fichier (il en
// joignait un à une facture : fiche 24, D2). Pour les autres, chaque type de
// pièce a ses rôles (`attachmentRolesFor`), vérifiés à la liste, à l'ajout et
// au téléchargement : le dépôt ne touche qu'aux fichiers d'une réception.
const STAFF = ['admin', 'manager', 'magasin_staff', 'caissier', 'depot_staff'];

router.get('/', authorize(STAFF), AttachmentController.list);
router.get('/:id/download', authorize(STAFF), AttachmentController.download);
router.post('/', authorize(STAFF), AttachmentController.create);
router.delete('/:id', authorize(['admin', 'manager']), AttachmentController.remove);

export default router;
