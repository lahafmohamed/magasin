import { Request, Response } from 'express';
import { caisseMagasinService } from '../services/CaisseMagasinService';
import { AuthRequest } from '../middleware/auth';
import { PAYMENT_METHODS } from '../utils/paymentMethods';
import { businessStatusOf } from '../utils/errors';
import { ROLES_TOUS_EMPLACEMENTS } from '../middleware/permissions';
import pool from '../db/connection';
import { formatMontantFcfa } from '../utils/money';

/** Lot 08-B : plafond d'une sortie d'argent sans accord du gérant (`company_settings`, 25 000 F par défaut). */
async function plafondSortieCaisse(q: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> }): Promise<number> {
  const { rows } = await q.query('SELECT plafond_sortie_caisse FROM company_settings ORDER BY id LIMIT 1');
  const plafond = rows[0]?.plafond_sortie_caisse;
  return plafond === undefined || plafond === null ? 25000 : parseFloat(plafond);
}

/** Lot 24-A1 : rôles qui lisent un historique de caisse (`cash` de `routeAccess.ts`). */
const ROLES_HISTORIQUE_CAISSE = ['admin', 'manager', 'caissier', 'magasin_staff'];

type HistoriqueCaisses = Awaited<ReturnType<typeof caisseMagasinService.getHistoriqueSessions>>;

/**
 * Historique des sessions de plusieurs caisses, paginé comme celui d'une seule
 * (`getHistoriqueSessions` ne prend qu'une caisse) : chaque caisse donne ses
 * `page × limit` sessions les plus récentes, la fusion garde la page demandée
 * et additionne les totaux. Aucune caisse : une page vide.
 */
async function historiqueDesCaisses(
  magasinIds: number[],
  from: string | undefined,
  to: string | undefined,
  page: number,
  limit: number
): Promise<HistoriqueCaisses> {
  if (magasinIds.length === 1) {
    return caisseMagasinService.getHistoriqueSessions(magasinIds[0], from, to, page, limit);
  }
  const parCaisse = await Promise.all(
    magasinIds.map((id) => caisseMagasinService.getHistoriqueSessions(id, from, to, 1, page * limit))
  );
  const total = parCaisse.reduce((somme, r) => somme + r.pagination.total, 0);
  const data = parCaisse
    .flatMap((r) => r.data)
    .sort((a, b) => new Date(b.date_ouverture).getTime() - new Date(a.date_ouverture).getTime())
    .slice((page - 1) * limit, page * limit);
  return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export class CaisseMagasinController {
  /**
   * Get active session for a magasin
   * GET /api/caisse/session-active?magasin_id=X
   */
  static async getSessionActive(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const magasinId = parseInt(req.query.magasin_id as string);

      if (!magasinId) {
        res.status(400).json({ success: false, error: 'Choisissez un magasin.' });
        return;
      }

      // Check permission
      const userRole = await caisseMagasinService.getUserMagasinRole(authReq.user!.id, magasinId);
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }

      const session = await caisseMagasinService.getSessionActive(magasinId);

      res.json({
        success: true,
        data: session,
        message: session ? 'Session active trouvée' : 'Aucune session ouverte pour ce magasin'
      });
    } catch (error: any) {
      console.error('Erreur GET /api/caisse/session-active:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Lot 08-B : ce que le tiroir doit contenir à l'ouverture.
   * GET /api/caisse/ouverture/:magasin_id
   */
  static async getOuverture(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const magasinId = parseInt(req.params.magasin_id);
      if (!magasinId) {
        res.status(400).json({ success: false, error: 'Choisissez un magasin.' });
        return;
      }
      const userRole = await caisseMagasinService.getUserMagasinRole(authReq.user!.id, magasinId);
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }
      res.json({ success: true, data: await caisseMagasinService.getOuverture(magasinId) });
    } catch (error: any) {
      console.error('Erreur GET /api/caisse/ouverture:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Open a new cash session
   * POST /api/caisse/ouvrir
   */
  static async ouvrirSession(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const { magasin_id, fond_initial, commentaire_ouverture, motif_ecart_ouverture } = req.body;

      if (!magasin_id || fond_initial === undefined || fond_initial === null) {
        res.status(400).json({ success: false, error: 'Choisissez le magasin et saisissez le fonds de caisse.' });
        return;
      }

      const session = await caisseMagasinService.ouvrirSession({
        magasin_id: parseInt(magasin_id),
        fond_initial: parseFloat(fond_initial),
        commentaire_ouverture,
        motif_ecart_ouverture,
        user_id: authReq.user!.id
      });

      res.status(201).json({
        success: true,
        data: session,
        message: 'Caisse ouverte avec succès'
      });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) console.error('Erreur POST /api/caisse/ouvrir:', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
      });
    }
  }

  /**
   * Close a cash session
   * POST /api/caisse/cloturer/:session_id
   */
  static async cloturerSession(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const sessionId = parseInt(req.params.session_id);
      const { fond_final_compte, commentaire_cloture, fond_laisse, remis_a, dernier_mouvement_id, cle_cloture } = req.body;

      if (!sessionId || fond_final_compte === undefined || fond_final_compte === null) {
        res.status(400).json({ success: false, error: 'Saisissez le montant des espèces comptées.' });
        return;
      }

      const result = await caisseMagasinService.cloturerSession({
        session_id: sessionId,
        fond_final_compte: parseFloat(fond_final_compte),
        commentaire_cloture,
        fond_laisse: fond_laisse === undefined || fond_laisse === null ? undefined : Number(fond_laisse),
        remis_a,
        // `null` = l'écran n'avait vu aucun mouvement ; absent = pas de contrôle.
        dernier_mouvement_id:
          dernier_mouvement_id === undefined ? undefined : dernier_mouvement_id === null ? null : Number(dernier_mouvement_id),
        cle_cloture,
        user_id: authReq.user!.id
      });

      res.json({
        success: true,
        data: result,
        message: result.message
      });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) console.error('Erreur POST /api/caisse/cloturer:', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
        ...(status && error.details ? error.details : {}),
      });
    }
  }

  /**
   * Get session details with movements
   * GET /api/caisse/session/:session_id
   */
  static async getSessionDetail(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const sessionId = parseInt(req.params.session_id);

      if (!sessionId) {
        res.status(400).json({ success: false, error: 'Session de caisse non précisée.' });
        return;
      }

      const session = await caisseMagasinService.getSessionDetail(sessionId);

      // Check permission
      const userRole = await caisseMagasinService.getUserMagasinRole(authReq.user!.id, session.magasin_id);
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }

      res.json({
        success: true,
        data: session
      });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) console.error('Erreur GET /api/caisse/session:', error);
      res.status(status ?? 500).json({ success: false, error: status ? error.message : 'Erreur serveur' });
    }
  }

  /**
   * Get historique des sessions
   * GET /api/caisse/historique?magasin_id=X&from=YYYY-MM-DD&to=YYYY-MM-DD
   */
  static async getHistorique(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const user = authReq.user!;
      const { magasin_id, from, to, page, limit } = req.query;

      // Lot 24-A1 : l'historique des caisses est au gérant et à l'admin
      // (partout), au vendeur et au caissier (leurs boutiques seulement). Le
      // dépôt et le lecteur n'ont pas de caisse : refusés, magasin précisé ou non.
      if (!ROLES_HISTORIQUE_CAISSE.includes(user.role)) {
        res.status(403).json({ success: false, error: 'Permissions insuffisantes' });
        return;
      }

      const isDay = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
      if ((from !== undefined && from !== '' && !isDay(from)) || (to !== undefined && to !== '' && !isDay(to))) {
        res.status(400).json({ success: false, error: 'Date invalide : utilisez le format AAAA-MM-JJ.' });
        return;
      }

      // If magasin_id specified, check permission
      if (magasin_id) {
        const userRole = await caisseMagasinService.getUserMagasinRole(
          user.id,
          parseInt(magasin_id as string)
        );
        if (userRole === 'none') {
          res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
          return;
        }
      }

      const pageN = Math.max(parseInt(page as string) || 1, 1);
      const limitN = Math.max(parseInt(limit as string) || 20, 1);
      let result;
      if (magasin_id || ROLES_TOUS_EMPLACEMENTS.includes(user.role)) {
        result = await caisseMagasinService.getHistoriqueSessions(
          magasin_id ? parseInt(magasin_id as string) : undefined,
          from as string,
          to as string,
          pageN,
          limitN
        );
      } else {
        // Sans magasin précisé, le vendeur et le caissier lisent les caisses de
        // leurs boutiques — jamais celles de toutes les boutiques.
        const magasins = await caisseMagasinService.getMagasinsForUser(user.id, user.role);
        result = await historiqueDesCaisses(
          magasins.map((m) => Number(m.id)),
          from as string,
          to as string,
          pageN,
          limitN
        );
      }

      res.json({
        success: true,
        ...result
      });
    } catch (error: any) {
      console.error('Erreur GET /api/caisse/historique:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get list of magasins for current user
   * GET /api/caisse/magasins
   */
  static async getMagasins(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;

      const magasins = await caisseMagasinService.getMagasinsForUser(
        authReq.user!.id,
        authReq.user!.role
      );

      res.json({
        success: true,
        data: magasins
      });
    } catch (error: any) {
      console.error('Erreur GET /api/caisse/magasins:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Get mouvements for a session
   * GET /api/caisse/:session_id/mouvements
   */
  /**
   * Cloture preview: shows expected_cash, per-method totals, orphans.
   * GET /api/caisse/cloture-preview/:session_id?fond_final_compte=X
   */
  static async getCloturePreview(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const sessionId = parseInt(req.params.session_id);
      const fondFinal = req.query.fond_final_compte !== undefined
        ? parseFloat(req.query.fond_final_compte as string)
        : undefined;

      if (!sessionId) {
        res.status(400).json({ success: false, error: 'Session de caisse non précisée.' });
        return;
      }

      const preview = await caisseMagasinService.getCloturePreview(sessionId, fondFinal);

      const userRole = await caisseMagasinService.getUserMagasinRole(authReq.user!.id, preview.magasin_id);
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }

      res.json({ success: true, data: preview });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (!status) console.error('Erreur GET /api/caisse/cloture-preview:', error);
      res.status(status ?? 500).json({ success: false, error: status ? error.message : 'Erreur serveur' });
    }
  }

  /**
   * Record a "divers" cash movement (apport, retrait_banque, autre_entree, autre_sortie).
   * These are the only categories allowed without a source-record link;
   * libelle (reason) is mandatory.
   * POST /api/caisse/:session_id/mouvement-divers
   */
  static async recordMouvementDivers(req: Request, res: Response): Promise<void> {
    const dbClient = await pool.connect();
    try {
      const authReq = req as AuthRequest;
      const sessionId = parseInt(req.params.session_id);
      const { type, categorie, montant, methode_paiement, libelle, idempotency_key } = req.body;

      const ALLOWED_CATEGORIES = ['apport', 'retrait_banque', 'autre_entree', 'autre_sortie'];
      const VALID_METHODS: readonly string[] = PAYMENT_METHODS;

      if (!sessionId) {
        res.status(400).json({ success: false, error: 'Session de caisse non précisée.' });
        return;
      }
      if (!['encaissement', 'decaissement'].includes(type)) {
        res.status(400).json({ success: false, error: 'Type de mouvement invalide : encaissement ou décaissement.' });
        return;
      }
      if (!ALLOWED_CATEGORIES.includes(categorie)) {
        res.status(400).json({ success: false, error: 'Catégorie de mouvement invalide.' });
        return;
      }
      if (!methode_paiement || !VALID_METHODS.includes(methode_paiement)) {
        res.status(400).json({ success: false, error: 'Mode de paiement invalide.' });
        return;
      }
      if (!libelle || libelle.trim().length < 3) {
        res.status(400).json({ success: false, error: 'Indiquez le motif du mouvement (au moins 3 caractères).' });
        return;
      }
      if (!montant || Number(montant) <= 0) {
        res.status(400).json({ success: false, error: 'Le montant doit être supérieur à 0.' });
        return;
      }

      // Permission check
      const { rows: sessRows } = await dbClient.query(
        'SELECT magasin_id FROM sessions_caisse WHERE id = $1',
        [sessionId]
      );
      if (sessRows.length === 0) {
        res.status(404).json({ success: false, error: 'Session introuvable' });
        return;
      }
      const userRole = await caisseMagasinService.getUserMagasinRole(authReq.user!.id, sessRows[0].magasin_id);
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }

      // Lot 08-B : au-delà du plafond (question 16 : 25 000 F, réglable), une
      // sortie d'argent demande l'accord du gérant — sans code PIN (lot 24-I),
      // elle lui est réservée (question 59).
      if (type === 'decaissement' && userRole !== 'admin') {
        const plafond = await plafondSortieCaisse(dbClient);
        if (Number(montant) > plafond) {
          res.status(403).json({
            success: false,
            error: `Une sortie de plus de ${formatMontantFcfa(plafond)} demande l’accord du gérant : demandez-lui de l’enregistrer.`,
            code: 'ACCORD_GERANT_REQUIS',
          });
          return;
        }
      }

      await dbClient.query('BEGIN');
      const mouvement = await caisseMagasinService.enregistrerMouvement(dbClient, {
        session_caisse_id: sessionId,
        type,
        categorie,
        montant: Number(montant),
        methode_paiement,
        libelle: libelle.trim(),
        user_id: authReq.user!.id,
        idempotency_key,
      });
      await dbClient.query('COMMIT');

      res.status(201).json({ success: true, data: mouvement });
    } catch (error: any) {
      await dbClient.query('ROLLBACK');
      const status = businessStatusOf(error);
      if (!status) console.error('Erreur POST /api/caisse/:session_id/mouvement-divers:', error);
      res.status(status ?? 500).json({
        success: false,
        error: status ? error.message : 'Erreur serveur',
        ...(status && error.code ? { code: error.code } : {}),
        ...(status && error.details ? error.details : {}),
      });
    } finally {
      dbClient.release();
    }
  }

  static async getMouvements(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const sessionId = parseInt(req.params.session_id);

      if (!sessionId) {
        res.status(400).json({ success: false, error: 'Session de caisse non précisée.' });
        return;
      }

      // Get mouvements first
      const mouvements = await caisseMagasinService.getMouvementsSession(sessionId);
      
      if (mouvements.length === 0) {
        // Try to get session info to check permission
        const session = await caisseMagasinService.getSessionDetail(sessionId).catch(() => null);
        if (!session) {
          res.status(404).json({ success: false, error: 'Session non trouvée' });
          return;
        }
        
        const userRole = await caisseMagasinService.getUserMagasinRole(
          authReq.user!.id,
          session.magasin_id
        );
        if (userRole === 'none') {
          res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
          return;
        }
        
        res.json({ success: true, data: [] });
        return;
      }

      // Get session from first mouvement
      const { rows: sessionRows } = await pool.query(
        'SELECT magasin_id FROM sessions_caisse WHERE id = $1',
        [sessionId]
      );

      if (sessionRows.length === 0) {
        res.status(404).json({ success: false, error: 'Session non trouvée' });
        return;
      }

      const userRole = await caisseMagasinService.getUserMagasinRole(
        authReq.user!.id,
        sessionRows[0].magasin_id
      );
      if (userRole === 'none') {
        res.status(403).json({ success: false, error: 'Accès refusé : vous n’êtes pas affecté à ce magasin.' });
        return;
      }

      res.json({
        success: true,
        data: mouvements
      });
    } catch (error: any) {
      console.error('Erreur GET /api/caisse/mouvements:', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
