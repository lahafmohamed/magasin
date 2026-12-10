import { Router, Request, Response } from 'express';
import { TiersController } from '../controllers/TiersController';
import pool from '../db/connection';
import { AuthRequest, authenticate, authorize } from '../middleware/auth';
import { validateBody } from '../middleware/validation';
import { createTiersSchema, updateTiersSchema, createCompensationSchema, annulerCompensationSchema, recordAcompteSchema, recordAcompteClientSchema, recomputeAllocationsSchema } from '../validation/schemas';

const router = Router();
router.use(authenticate);

// Lot 24-A1 : le serveur refuse ce que l'écran cache. Rôles des groupes de
// `frontend/src/config/routeAccess.ts` :
//  - ceux qui vendent cherchent un client, prennent le client comptoir,
//    relisent sa fiche (délai de paiement de la nouvelle facture, devis, bons)
//    et voient ses acomptes sur la fiche facture (`sales`) ;
//  - la liste des contacts, le compte, le relevé, les compensations et tout ce
//    qui touche aux fournisseurs restent au gérant et à l'administrateur.
// Le dépôt (quantités seulement, E2) et le lecteur ne lisent aucun solde.
const SALES = ['admin', 'manager', 'magasin_staff', 'caissier'];
const MANAGERS = ['admin', 'manager'];

/**
 * Le dépôt modifie un produit (Inventaire) et y choisit son fournisseur par
 * défaut : la fiche produit demande `GET /tiers?role=fournisseur&limit=200`.
 * Il reçoit les fournisseurs actifs, identifiant, code et nom — jamais un
 * solde, un plafond ni une coordonnée, quel que soit le tri ou le filtre
 * demandé (la liste complète trie et filtre sur les soldes).
 */
async function fournisseursPourLeDepot(req: Request, res: Response): Promise<void> {
  try {
    const page = Math.max(parseInt(req.query.page as string) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 20, 1), 200);
    const filtre = 'deleted_at IS NULL AND archive_le IS NULL AND est_fournisseur = true';
    const [{ rows }, { rows: [compte] }] = await Promise.all([
      pool.query(
        `SELECT id, code, raison_sociale
           FROM tiers
          WHERE ${filtre}
          ORDER BY raison_sociale, id
          LIMIT $1 OFFSET $2`,
        [limit, (page - 1) * limit]
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM tiers WHERE ${filtre}`),
    ]);
    res.json({
      success: true,
      data: rows,
      pagination: { page, limit, total: compte.total, totalPages: Math.ceil(compte.total / limit) },
    });
  } catch (err) {
    console.error('GET /api/tiers (fournisseurs du dépôt) error:', err);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}

async function listeDesContacts(req: Request, res: Response): Promise<void> {
  const role = (req as AuthRequest).user?.role;
  if (role && MANAGERS.includes(role)) {
    await TiersController.getAll(req, res);
    return;
  }
  if (role === 'depot_staff' && req.query.role === 'fournisseur') {
    await fournisseursPourLeDepot(req, res);
    return;
  }
  res.status(403).json({ success: false, error: 'Permissions insuffisantes' });
}

// List & search
router.get('/', listeDesContacts);
router.get('/search', authorize(SALES), TiersController.search);
// Walk-in client « Client comptoir » (code PASS) — must precede '/:id'
router.get('/comptoir', authorize(SALES), TiersController.getComptoir);

// CRUD — caissier/magasin_staff create clients only, without credit terms (D4,
// enforced in TiersController.create)
router.post('/', authorize(SALES), validateBody(createTiersSchema), TiersController.create);
router.get('/:id', authorize(SALES), TiersController.getById);
router.put('/:id', authorize(MANAGERS), validateBody(updateTiersSchema), TiersController.update);
router.delete('/:id', authorize(['admin']), TiersController.delete);
// Lot 19-A : un contact qui a des pièces s'archive (il ne se supprime pas).
router.post('/:id/archiver', authorize(MANAGERS), TiersController.archiver);
router.post('/:id/reactiver', authorize(MANAGERS), TiersController.reactiver);

// Role promotion
router.patch('/:id/promouvoir', authorize(MANAGERS), TiersController.promouvoir);

// Compte (unified ledger + balances)
router.get('/:id/compte', authorize(MANAGERS), TiersController.getCompte);

// Relevé de compte client détaillé (lignes produits + versements)
router.get('/:id/releve-detaille', authorize(MANAGERS), TiersController.getReleveDetaille);
router.get('/:id/releve-detaille/pdf', authorize(MANAGERS), TiersController.getRelevePDF);

// Acomptes
router.post('/:id/acomptes-client', authorize(SALES), validateBody(recordAcompteClientSchema), TiersController.recordAcompteClient);
router.post('/:id/acomptes-fournisseur', authorize(MANAGERS), validateBody(recordAcompteSchema), TiersController.recordAcompteFournisseur);

// List available acomptes (montant_restant > 0)
router.get('/:id/acomptes-fournisseur/disponibles', authorize(MANAGERS), async (req, res) => {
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

router.get('/:id/acomptes-client/disponibles', authorize(SALES), async (req, res) => {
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
router.get('/:id/compensations', authorize(MANAGERS), TiersController.getCompensations);
router.post('/:id/compensation', authorize(MANAGERS), validateBody(createCompensationSchema), TiersController.createCompensation);
// Lot 04-J : les factures dues des deux côtés, pour choisir ce qui se compense.
router.get('/:id/compensation/factures', authorize(MANAGERS), TiersController.getFacturesCompensables);
// Lot 04-J : une compensation s'annule d'un geste, motif obligatoire.
router.post('/:id/compensations/:compensationId/annuler', authorize(MANAGERS), validateBody(annulerCompensationSchema), TiersController.annulerCompensation);

// Payment re-spread (admin): one client, or every client once after the E1
// deploy (simulation unless `appliquer: true`) — see ClientAllocationService.
router.post('/recompute-allocations', authorize(['admin']), validateBody(recomputeAllocationsSchema), TiersController.recomputeAllAllocations);
router.post('/:id/recompute-allocation', authorize(['admin']), TiersController.recomputeAllocation);

export default router;
