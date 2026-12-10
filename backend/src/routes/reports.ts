import { Router } from 'express';
import { ReportingController } from '../controllers/ReportingController';
import { authenticate, authorize } from '../middleware/auth';
import { validateQuery } from '../middleware/validation';
import { periodeRapportQuerySchema, pertesRapportQuerySchema, receivablesReportQuerySchema } from '../validation/schemas';

const router = Router();

router.use(authenticate);
router.use(authorize(['admin', 'manager']));

router.get('/dashboard', ReportingController.getDashboardKPIs);
router.get('/pnl', validateQuery(periodeRapportQuerySchema), ReportingController.getPnL);
router.get('/receivables/export', validateQuery(receivablesReportQuerySchema), ReportingController.exportReceivablesAging);
router.get('/receivables', validateQuery(receivablesReportQuerySchema), ReportingController.getReceivablesAging);
router.get('/sales-by-category', validateQuery(periodeRapportQuerySchema), ReportingController.getSalesByCategory);
router.get('/products', validateQuery(periodeRapportQuerySchema), ReportingController.getProductPerformance);
router.get('/margins', validateQuery(periodeRapportQuerySchema), ReportingController.getMarginsReport);
// Lots 15-D et 12-F : pertes, corrections et écarts d'inventaire chiffrés.
router.get('/pertes', validateQuery(pertesRapportQuerySchema), ReportingController.getPertes);
// Lot 23-C : une seule définition par chiffre (vendu, encaissé par mode, remboursé, sorti, à crédit, marge).
router.get('/chiffres', validateQuery(pertesRapportQuerySchema), ReportingController.getChiffres);
router.get('/revenue-trends', ReportingController.getRevenueTrends);
router.get('/yoy', ReportingController.getYoYComparison);
router.get('/forecast', ReportingController.getRevenueForecast);
router.get('/consolidated', ReportingController.getConsolidatedDashboard);
router.get('/alerts', ReportingController.getAlerts);

export default router;
