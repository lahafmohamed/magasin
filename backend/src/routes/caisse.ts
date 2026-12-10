import { Router } from 'express';
import { CaisseMagasinController } from '../controllers/CaisseMagasinController';
import pool from '../db/connection';
import { authenticate, authorize } from '../middleware/auth';
import { tiersNomSql } from '../utils/caisseLibelle';
import { validateBody } from '../middleware/validation';
import {
  ouvrirSessionCaisseSchema,
  cloturerSessionCaisseSchema,
  createMouvementDiversSchema,
} from '../validation/schemas';
import { encaissementSql } from '../services/Encaissement';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Get magasins for current user
router.get('/magasins', CaisseMagasinController.getMagasins);

// Get active session for a magasin
router.get('/session-active', CaisseMagasinController.getSessionActive);

// Lot 08-B : fonds attendu à l'ouverture (laissé à la dernière clôture)
router.get('/ouverture/:magasin_id', CaisseMagasinController.getOuverture);

// Open new session
router.post('/ouvrir', authorize(['admin', 'manager', 'caissier', 'magasin_staff']), validateBody(ouvrirSessionCaisseSchema), CaisseMagasinController.ouvrirSession);

// Close session
router.post('/cloturer/:session_id', authorize(['admin', 'manager', 'caissier', 'magasin_staff']), validateBody(cloturerSessionCaisseSchema), CaisseMagasinController.cloturerSession);

// Get session details with movements
router.get('/session/:session_id', CaisseMagasinController.getSessionDetail);

// Get movements for a session
router.get('/:session_id/mouvements', CaisseMagasinController.getMouvements);

// Get historique des sessions
router.get('/historique', CaisseMagasinController.getHistorique);

// Cloture preview (expected/counted/variance/orphans)
router.get('/cloture-preview/:session_id', CaisseMagasinController.getCloturePreview);

// Record a divers (no-source) movement: apport/retrait_banque/autre_*
router.post(
  '/:session_id/mouvement-divers',
  authorize(['admin', 'manager', 'caissier', 'magasin_staff']),
  validateBody(createMouvementDiversSchema),
  CaisseMagasinController.recordMouvementDivers
);

// Audit: unified view of every money-event vs caisse link
router.get('/audit', authorize(['admin', 'manager']), async (req, res) => {
  try {
    const {
      orphans_only,
      source_kind,
      tiers_id,
      date_from,
      date_to,
      limit = '200',
    } = req.query as Record<string, string>;

    // Lot 05-B (D7) : la déduction d'un avoir (et l'application d'un acompte né
    // d'un avoir ou d'une compensation) règle une facture sans argent : elle
    // n'a rien à faire dans l'audit de l'argent.
    const argentSeulement = `(v.source_kind <> 'paiement'
      OR EXISTS (SELECT 1 FROM paiements pe WHERE pe.id = v.source_id AND ${encaissementSql('pe')}))`;
    const where: string[] = [argentSeulement];
    const params: any[] = [];
    let p = 1;
    if (orphans_only === 'true') where.push('v.is_orphan = TRUE');
    if (source_kind) { where.push(`v.source_kind = $${p++}`); params.push(source_kind); }
    if (tiers_id) { where.push(`v.tiers_id = $${p++}`); params.push(parseInt(tiers_id)); }
    if (date_from) { where.push(`v.source_date >= $${p++}`); params.push(date_from); }
    if (date_to) { where.push(`v.source_date <= $${p++}`); params.push(date_to); }
    const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const lim = Math.min(parseInt(limit) || 200, 1000);

    const [{ rows: items }, { rows: summary }, { rows: orphCount }] = await Promise.all([
      pool.query(
        // P-M4: name the client and the invoice, not just their ids.
        `SELECT v.*,
                ${tiersNomSql('t')} AS tiers_nom,
                f.id AS facture_id,
                f.numero_facture
         FROM v_caisse_audit v
         LEFT JOIN tiers t ON t.id = v.tiers_id
         LEFT JOIN paiements pa ON v.source_kind = 'paiement' AND pa.id = v.source_id
         LEFT JOIN factures f ON f.id = pa.facture_id
         ${whereSQL}
         ORDER BY v.source_date DESC LIMIT ${lim}`,
        params
      ),
      pool.query(
        `SELECT source_kind,
                COUNT(*) AS total,
                COALESCE(SUM(montant),0) AS total_montant,
                SUM(CASE WHEN is_orphan THEN 1 ELSE 0 END) AS orphans
         FROM v_caisse_audit v
         WHERE ${argentSeulement}
         GROUP BY source_kind
         ORDER BY source_kind`
      ),
      pool.query(`SELECT COUNT(*)::int AS n FROM v_caisse_audit v WHERE is_orphan AND ${argentSeulement}`),
    ]);

    res.json({
      success: true,
      data: items,
      summary,
      orphans_total: orphCount[0]?.n || 0,
    });
  } catch (err: any) {
    console.error('Erreur GET /api/caisse/audit:', err);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
});

export default router;
