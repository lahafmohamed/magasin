import './middleware/patch-router';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { authenticate, authorize, extractToken, JWT_SECRET } from './middleware/auth';
import { lireEtatSauvegarde } from './services/SauvegardeService';
import produitsRoutes from './routes/produits';
import tiersRoutes from './routes/tiers';
import facturesRoutes from './routes/factures';
import paiementsRoutes from './routes/paiements';
import commandesRoutes from './routes/commandes';
import authRoutes from './routes/auth';
import receptionsRoutes from './routes/receptions';
import retoursRoutes from './routes/retours';
import reportsRoutes from './routes/reports';
import caisseRoutes from './routes/caisse';
import acomptesRoutes from './routes/acomptes';
import stockLocationsRoutes from './routes/stock-locations';
import stockTransfersRoutes from './routes/stock-transfers';
import inventairesRoutes from './routes/inventaires';
import demandesRoutes from './routes/demandes';
import facturesFournisseurRoutes from './routes/factures-fournisseur';
import employesRoutes from './routes/employes';
import devisRoutes from './routes/devis';
import bonsLivraisonRoutes from './routes/bons-livraison';
import depensesRoutes from './routes/depenses';
import avoirsRoutes from './routes/avoirs';
import adminUsersRoutes from './routes/admin-users';
import companySettingsRoutes from './routes/company-settings';
import auditRoutes from './routes/audit';
import notificationRoutes from './routes/notifications';
import crmRoutes from './routes/crm';
import comptabiliteRoutes from './routes/comptabilite';
import payrollRoutes from './routes/payroll';
import attachmentsRoutes from './routes/attachments';
import pool from './db/connection';
import { startSessionCleanup } from './services/SessionCleanupService';
import { logger, requestLogger } from './utils/logger';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// Behind the production reverse proxy (nginx): trust the first X-Forwarded-For hop
// so express-rate-limit and req.ip see the real client IP, not the proxy's.
app.set('trust proxy', 1);

// Security middleware
app.use(helmet());

// CORS - restrict to frontend origin
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:6001',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Rate limiting — ceilings are per instance via env (defaults unchanged).
const envLimit = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

// Le contrôle de santé n'entame aucun budget : un moniteur l'appelle en
// continu, et l'écran hors ligne (lot 29-B) le sonde toutes les 5 s jusqu'au
// retour du réseau — 180 appels par quart d'heure pris sur le budget du
// vendeur connecté.
const estControleDeSante = (req: express.Request): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') && /^\/api\/health\/?$/i.test(req.path);

// Signed-in traffic is counted per user, not per IP: every PC of a shop shares
// one public IP, so a per-IP budget let one busy till (≈30 requests per
// dashboard load) lock the whole shop out. Only a token whose signature
// verifies picks the key — anything else is counted against the client IP.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: envLimit('RATE_LIMIT_MAX', 500), // per signed-in user, or per IP when anonymous
  skip: estControleDeSante,
  keyGenerator: (req) => {
    const token = extractToken(req);
    if (token) {
      try {
        const { id } = jwt.verify(token, JWT_SECRET as string, { algorithms: ['HS256'] }) as { id?: number };
        if (id) return `user:${id}`;
      } catch {
        // invalid or expired token: fall through to the IP bucket
      }
    }
    return `ip:${ipKeyGenerator(req.ip ?? '')}`;
  },
  message: { success: false, error: 'Trop de requêtes, veuillez réessayer plus tard' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter rate limit for credential endpoints only (login/register).
// Must NOT cover the rest of /api/auth: the SPA calls GET /me on every load,
// so a blanket limiter locks users out after a few page refreshes.
// Only failed attempts count: a shop's staff signing in all day from one IP
// must not use up the budget meant to stop password guessing.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: envLimit('AUTH_RATE_LIMIT_MAX', 10), // failed attempts per IP per 15 minutes
  skipSuccessfulRequests: true,
  message: { success: false, error: 'Trop de tentatives de connexion, veuillez réessayer plus tard' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(limiter);

// Middleware
// Attachments carry base64 file payloads; give that path a larger JSON limit.
// (express.json below no-ops once the body is already parsed.)
app.use('/api/attachments', express.json({ limit: '15mb' }));
// Le logo de l'entreprise voyage en base64 avec les paramètres : une image de
// 2 Mo en fait 2,7. Sous la limite par défaut (100 ko), tout logo de plus de
// 75 Ko était refusé — et le refus remontait en « Erreur interne du serveur ».
app.use('/api/company-settings', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));

// Request logging (all environments)
app.use(requestLogger);

// Routes API
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
// change-password verifies the current password with bcrypt; throttle it like the
// other credential endpoints so an authenticated session cannot grind it.
app.use('/api/auth/change-password', authLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/produits', produitsRoutes);
app.use('/api/tiers', tiersRoutes);
app.use('/api/acomptes', acomptesRoutes);
app.use('/api/factures', facturesRoutes);
app.use('/api/paiements', paiementsRoutes);
app.use('/api/commandes', commandesRoutes);
app.use('/api/receptions', receptionsRoutes);
app.use('/api/retours', retoursRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/caisse', caisseRoutes);
// ERP Modules
app.use('/api/stock-locations', stockLocationsRoutes);
app.use('/api/stock-transfers', stockTransfersRoutes);
app.use('/api/inventaires', inventairesRoutes);
app.use('/api/demandes', demandesRoutes);
app.use('/api/factures-fournisseur', facturesFournisseurRoutes);
app.use('/api/employes', employesRoutes);

// Phase 5 ERP Modules
app.use('/api/devis', devisRoutes);
app.use('/api/bons-livraison', bonsLivraisonRoutes);
app.use('/api/depenses', depensesRoutes);
app.use('/api/avoirs', avoirsRoutes);
app.use('/api/admin/users', adminUsersRoutes);
app.use('/api/company-settings', companySettingsRoutes);
app.use('/api/admin/audit', auditRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/comptabilite', comptabiliteRoutes);
app.use('/api/payroll', payrollRoutes);
app.use('/api/attachments', attachmentsRoutes);

// Health check (no rate limit) — includes a DB ping so monitors detect a dead Postgres
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    logger.error({ err }, 'Health check: database unreachable');
    res.status(503).json({ status: 'degraded', db: 'unreachable', timestamp: new Date().toISOString() });
  }
});

// Lot 28-A : état des sauvegardes horaires et de leur copie hors serveur,
// pour l'admin (Paramètres). Lu dans le fichier écrit par scripts/backup-db.sh.
app.get('/api/health/sauvegarde', authenticate, authorize('admin'), async (_req, res) => {
  res.json({ success: true, data: await lireEtatSauvegarde() });
});

// 404 handler — same `{ success, error }` envelope as every other failure, so
// the client can read one shape instead of special-casing framework-level errors.
app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Route non trouvée' });
});

/**
 * Refus du lecteur de corps (body-parser), par type : un message français
 * fixe. Jamais `err.message` — celui d'un JSON mal formé cite le corps reçu.
 */
const REFUS_DE_REQUETE: Record<string, { error: string; code: string }> = {
  'entity.too.large': {
    error: 'Les données envoyées sont trop volumineuses. Pour une image, choisissez un fichier plus léger.',
    code: 'REQUETE_TROP_VOLUMINEUSE',
  },
  'entity.parse.failed': {
    error: 'Les données envoyées sont illisibles : le serveur attend du JSON valide.',
    code: 'JSON_INVALIDE',
  },
  'request.aborted': {
    error: 'L’envoi a été interrompu avant la fin. Réessayez.',
    code: 'ENVOI_INTERROMPU',
  },
  'encoding.unsupported': {
    error: 'L’encodage des données envoyées n’est pas pris en charge.',
    code: 'ENCODAGE_NON_PRIS_EN_CHARGE',
  },
  'charset.unsupported': {
    error: 'Le jeu de caractères des données envoyées n’est pas pris en charge.',
    code: 'ENCODAGE_NON_PRIS_EN_CHARGE',
  },
  'parameters.too.many': {
    error: 'Les données envoyées comptent trop de champs.',
    code: 'TROP_DE_CHAMPS',
  },
};

// Error handler — un refus 4xx garde son statut (413 trop volumineux, 400 JSON
// mal formé…) avec un message français ; tout le reste reste un 500 générique.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = Number(err?.status ?? err?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    const refus = REFUS_DE_REQUETE[err?.type] ?? (status === 413 ? REFUS_DE_REQUETE['entity.too.large'] : undefined);
    logger.warn({ type: err?.type, status, path: req.path }, 'Requête refusée');
    res.status(status).json({
      success: false,
      ...(refus ?? { error: 'Requête invalide.', code: 'REQUETE_INVALIDE' }),
    });
    return;
  }
  logger.error({ err }, 'Unhandled error');
  res.status(500).json({ success: false, error: 'Erreur interne du serveur' });
});

if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(PORT, () => {
    logger.info(`Backend démarré sur http://localhost:${PORT}`);
    logger.info(`API Health: http://localhost:${PORT}/api/health`);
  });

  // Periodic prune of expired/revoked session rows (unbounded growth guard)
  startSessionCleanup();

  // Graceful shutdown: stop accepting connections, drain in-flight requests,
  // then close the pg pool. Forced exit after 10s if something hangs.
  const shutdown = (signal: string) => {
    logger.info(`${signal} reçu — arrêt en cours`);
    const forceExit = setTimeout(() => {
      logger.error('Arrêt forcé (délai de 10s dépassé)');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    server.close(async () => {
      try {
        await pool.end();
        logger.info('Arrêt propre terminé');
        process.exit(0);
      } catch (err) {
        logger.error({ err }, 'Erreur lors de la fermeture du pool');
        process.exit(1);
      }
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export default app;
