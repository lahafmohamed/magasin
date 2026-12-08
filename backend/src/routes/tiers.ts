import { Router } from 'express';
import { TiersController } from '../controllers/TiersController';
import pool from '../db/connection';
import { authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import { createTiersSchema, updateTiersSchema, createCompensationSchema, recordAcompteSchema, recordAcompteClientSchema, recomputeAllocationsSchema } from '../validation/schemas';

const router = Router();
router.use(authenticate);

// List & search
router.get('/', TiersController.getAll);
router.get('/search', TiersController.search);
// Walk-in client « Client comptoir » (code PASS) — must precede '/:id'
router.get('/comptoir', TiersController.getComptoir);

// CRUD — caissier/magasin_staff create clients only, without credit terms (D4,
// enforced in TiersController.create)
router.post('/', authorize(['admin', 'manager', 'caissier', 'magasin_staff']), validateBody(createTiersSchema), TiersController.create);
router.get('/:id', TiersController.getById);
router.put('/:id', authorize(['admin', 'manager']), validateBody(updateTiersSchema), TiersController.update);
router.delete('/:id', authorize(['admin']), TiersController.delete);
// Lot 19-A : un contact qui a des pièces s'archive (il ne se supprime pas).
router.post('/:id/archiver', authorize(['admin', 'manager']), TiersController.archiver);
router.post('/:id/reactiver', authorize(['admin', 'manager']), TiersController.reactiver);

// Role promotion
router.patch('/:id/promouvoir', authorize(['admin', 'manager']), TiersController.promouvoir);

// Compte (unified ledger + balances)
router.get('/:id/compte', TiersController.getCompte);

// Relevé de compte client détaillé (lignes produits + versements)
router.get('/:id/releve-detaille', TiersController.getReleveDetaille);
router.get('/:id/releve-detaille/pdf', TiersController.getRelevePDF);

// Acomptes
router.post('/:id/acomptes-client', authorize(['admin', 'manager', 'magasin_staff', 'caissier']), validateBody(recordAcompteClientSchema), TiersController.recordAcompteClient);
router.post('/:id/acomptes-fournisseur', authorize(['admin', 'manager']), validateBody(recordAcompteSchema), TiersController.recordAcompteFournisseur);

// List available acomptes (montant_restant > 0)
router.get('/:id/acomptes-fournisseur/disponibles', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ac.*, t.raison_sociale AS tiers_nom
       FROM acomptes_fournisseur ac
       JOIN tiers t ON ac.tiers_id = t.id
       WHERE ac.tiers_id = $1
         AND ac.deleted_at IS NULL
         AND ac.statut IN ('disponible','partiellement_utilise')
         AND ac.montant_restant > 0
       ORDER BY ac.date_acompte ASC`,
      [req.params.id]
    );
    res.json({ success: true, data: rows });
  } catch (err: any) {
    console.error('GET /api/tiers/:id/acomptes-fournisseur/disponibles error:', err);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
});

router.get('/:id/acomptes-client/disponibles', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ac.*, t.raison_sociale AS tiers_nom
       FROM acomptes_clients ac
       JOIN tiers t ON ac.tiers_id = t.id
       WHERE ac.tiers_id = $1
         AND ac.deleted_at IS NULL
         AND ac.statut IN ('disponible','partiellement_utilise')
         AND ac.montant_restant > 0
       ORDER BY ac.date_acompte ASC`,
      [req.params.id]
    );
    res.json({ success: true, data: rows });
  } catch (err: any) {
    console.error('GET /api/tiers/:id/acomptes-client/disponibles error:', err);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
});

// Compensation (netting)
router.get('/:id/compensations', TiersController.getCompensations);
router.post('/:id/compensation', authorize(['admin', 'manager']), validateBody(createCompensationSchema), TiersController.createCompensation);

// Payment re-spread (admin): one client, or every client once after the E1
// deploy (simulation unless `appliquer: true`) — see ClientAllocationService.
router.post('/recompute-allocations', authorize(['admin']), validateBody(recomputeAllocationsSchema), TiersController.recomputeAllAllocations);
router.post('/:id/recompute-allocation', authorize(['admin']), TiersController.recomputeAllocation);

export default router;
