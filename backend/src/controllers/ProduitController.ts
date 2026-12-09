import { Request, Response } from 'express';
import { consoleError as loggerError } from '../utils/logError';
import pool from '../db/connection';
import { produitService, EMPLACEMENT_INVALIDE, lireVersionFiche } from '../services/ProduitService';
import { codeBarreService } from '../services/CodeBarreService';
import {
  buildMagasinProductsQuery,
  isMagasinLocationId,
  getDefaultMagasinLocationId,
  getMagasinLocations,
  boutiquesDeVente,
  SALES_DEPOT_ERROR_MESSAGE,
} from '../services/StockMagasinService';
import { successResponse } from '../utils/response';
import { AuthRequest } from '../middleware/auth';
import { parsePagination } from '../utils/pagination';
import { businessStatusOf } from '../utils/errors';
import { PRODUCT_MONEY_KEYS, redactForRole, redactMouvementsForRole, seesAmounts, seesCosts } from '../utils/roleRedaction';

/**
 * E2: dépôt staff see stock quantities, never purchase or sale prices.
 * Lot 3: cost, CMP, stock value and margin stay with admin and manager; the
 * other roles keep the sale price only.
 */
const redact = <T>(req: Request, data: T): T =>
  redactForRole((req as AuthRequest).user?.role, data, PRODUCT_MONEY_KEYS);

/** `produits` carries two UNIQUE columns — name the offending one. */
function uniqueViolationMessage(error: { constraint?: string }): string {
  if (error.constraint?.includes('code_barre')) {
    return 'Ce code-barres est déjà attribué à un autre produit';
  }
  return 'Cette référence existe déjà';
}

export class ProduitController {

  /**
   * GET /api/produits/ventes
   * Magasin-only product picker for Factures and Devis forms.
   * Dépôt rows are excluded at SQL level. If a location_id is provided,
   * it MUST be a magasin or the request is rejected with 422.
   */
  static async getAllVentes(req: Request, res: Response): Promise<void> {
    try {
      const { search, categorie, location_id } = req.query;
      const locationId = location_id ? parseInt(location_id as string, 10) : undefined;

      if (location_id !== undefined && Number.isNaN(locationId)) {
        res.status(400).json({ success: false, error: 'Emplacement invalide.' });
        return;
      }

      if (locationId !== undefined) {
        const ok = await isMagasinLocationId(locationId);
        if (!ok) {
          res.status(422).json({ success: false, error: SALES_DEPOT_ERROR_MESSAGE });
          return;
        }
      } else {
        // Surface a clear error if no magasin is configured at all.
        try {
          await getDefaultMagasinLocationId();
        } catch (err: any) {
          loggerError('GET /api/produits/ventes (magasin par défaut)', err);
          res.status(500).json({ success: false, error: 'Erreur serveur' });
          return;
        }
      }

      const { page, limit, sort, order } = parsePagination(req.query, { sort: 'nom', order: 'ASC' });

      const { sql, params } = buildMagasinProductsQuery({
        search: search ? String(search) : undefined,
        categorie: categorie ? String(categorie) : undefined,
        locationId,
      });

      const ALLOWED_SORT: Record<string, string> = {
        nom: 'p.nom',
        reference: 'p.reference',
        categorie: 'p.categorie',
        prix_vente: 'p.prix_vente',
        stock: 'stock',
        created_at: 'p.created_at',
      };
      const sortColumn = ALLOWED_SORT[String(sort)] || 'p.nom';
      const sortOrder = String(order).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const offset = (page - 1) * limit;

      const dataSql = `${sql} ORDER BY ${sortColumn} ${sortOrder} LIMIT ${limit} OFFSET ${offset}`;
      const countSql = `SELECT COUNT(*) AS total FROM (${sql}) AS picker`;

      const [dataResult, countResult] = await Promise.all([
        pool.query(dataSql, params),
        pool.query(countSql, params),
      ]);

      const total = parseInt(countResult.rows[0].total, 10);
      res.json(
        successResponse(redact(req, dataResult.rows), undefined, {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        }),
      );
    } catch (error: any) {
      loggerError('GET /api/produits/ventes', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * GET /api/produits/ventes/locations
   * Magasin-only locations for the Ventes location selector.
   */
  static async getVentesLocations(req: Request, res: Response): Promise<void> {
    try {
      // Lot 13-B : une seule définition du périmètre de vente (StockMagasinService).
      // Lot 13-D1 : seulement les boutiques où l'utilisateur vend, sa boutique
      // par défaut en tête (`est_defaut`) ; une seule → l'écran ne demande rien.
      const user = (req as AuthRequest).user;
      res.json(successResponse(user ? await boutiquesDeVente({ id: user.id, role: user.role }) : await getMagasinLocations()));
    } catch (error: any) {
      loggerError('GET /api/produits/ventes/locations', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getAll(req: Request, res: Response): Promise<void> {
    try {
      const { search, categorie, low_stock, location_id } = req.query;
      const locationId = location_id ? parseInt(location_id as string, 10) : undefined;

      if (location_id && Number.isNaN(locationId)) {
        res.status(400).json({ success: false, error: 'Emplacement invalide.' });
        return;
      }

      const { page, limit, sort, order } = parsePagination(req.query, { sort: 'nom', order: 'ASC' });
      const result = await produitService.getAll(
        search as string,
        categorie as string,
        low_stock === 'true',
        { page, limit, sort, order },
        locationId
      );
      res.json(successResponse(redact(req, result.data), undefined, result.pagination));
    } catch (error: any) {
      if (error?.message === EMPLACEMENT_INVALIDE) {
        res.status(400).json({ success: false, error: error.message });
        return;
      }
      loggerError('GET /api/produits', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getById(req: Request, res: Response): Promise<void> {
    try {
      const produit = await produitService.findById(parseInt(req.params.id));
      if (!produit) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }
      res.json(successResponse(redact(req, produit)));
    } catch (error) {
      loggerError('GET /api/produits/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async create(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      // Lot 26-A2 : la trace est écrite par le service, dans la transaction.
      const produit = await produitService.create(
        { ...req.body, cree_par: authReq.user?.id },
        req
      );

      res.status(201).json(successResponse(redact(req, produit), 'Produit créé'));
    } catch (error: any) {
      const statut = businessStatusOf(error);
      if (statut) {
        res.status(statut).json({ success: false, error: error.message, code: error.code });
        return;
      }
      if (error.code === '23505') {
        res.status(400).json({ success: false, error: uniqueViolationMessage(error) });
        return;
      }
      if (error.message === EMPLACEMENT_INVALIDE || error.message === 'Stock initial invalide') {
        res.status(400).json({ success: false, error: error.message });
        return;
      }
      loggerError('POST /api/produits', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /** POST /produits/codes-barres — EAN-13 internes pour les produits qui n'en ont pas. */
  static async genererCodesBarres(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const produits = await codeBarreService.genererCodesManquants(req.body.produit_ids, authReq.user?.id ?? null);
      const crees = produits.filter((p) => p.cree).length;
      const message = crees === 0
        ? 'Ces produits avaient déjà un code-barres.'
        : crees === 1
          ? '1 code-barres créé.'
          : `${crees} codes-barres créés.`;
      res.json({ success: true, data: produits, message });
    } catch (error: any) {
      const status = businessStatusOf(error);
      if (status) {
        res.status(status).json({ success: false, error: error.message });
        return;
      }
      loggerError('POST /api/produits/codes-barres', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async update(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      if (!req.body || Object.keys(req.body).length === 0) {
        res.status(400).json({ success: false, error: 'Aucun champ à mettre à jour' });
        return;
      }
      // A role that does not see a price does not change it (E2, lot 3): a
      // form without price fields must not reset them.
      const role = authReq.user?.role;
      const { prix_achat: prixAchat, prix_vente: prixVente, ...sansPrix } = req.body;
      const body = {
        ...sansPrix,
        ...(seesCosts(role) && prixAchat !== undefined ? { prix_achat: prixAchat } : {}),
        ...(seesAmounts(role) && prixVente !== undefined ? { prix_vente: prixVente } : {}),
      };
      if (Object.keys(body).length === 0) {
        res.status(400).json({ success: false, error: 'Aucun champ à mettre à jour' });
        return;
      }
      // Lot 10-B : `If-Match` = la date `updated_at` lue à l'ouverture de la fiche.
      const siVersion = lireVersionFiche(req.get('If-Match'));
      if (siVersion === 'illisible') {
        res.status(400).json({ success: false, error: 'En-tête If-Match illisible : attendu la date de modification du produit.' });
        return;
      }
      const produit = await produitService.update(
        parseInt(req.params.id),
        { ...body, modifie_par: authReq.user?.id },
        { siVersion, req }
      );

      if (!produit) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }

      res.json(successResponse(redact(req, produit), 'Produit modifié'));
    } catch (error: any) {
      if (error.message === 'Aucun champ à mettre à jour') {
        res.status(400).json({ success: false, error: error.message });
        return;
      }
      const statut = businessStatusOf(error);
      if (statut) {
        res.status(statut).json({ success: false, error: error.message, code: error.code });
        return;
      }
      if (error.code === '23505') {
        res.status(400).json({ success: false, error: uniqueViolationMessage(error) });
        return;
      }
      loggerError('PUT /api/produits/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async delete(req: Request, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id);
      const deleted = await produitService.supprimer(id, (req as AuthRequest).user?.id ?? null, req);

      if (!deleted) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }

      res.json(successResponse(null, 'Produit supprimé'));
    } catch (error: any) {
      const statut = businessStatusOf(error);
      if (statut) {
        res.status(statut).json({ success: false, error: error.message, code: error.code });
        return;
      }
      if (error.code === '23503') {
        res.status(400).json({ success: false, error: 'Ce produit est lié à des factures' });
        return;
      }
      loggerError('DELETE /api/produits/:id', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /** Lot 10-B : `POST /produits/:id/corriger-cout` (gérant, admin). `apercu` n'écrit rien. */
  static async corrigerCout(req: Request, res: Response): Promise<void> {
    try {
      const authReq = req as AuthRequest;
      const { cout, motif, apercu } = req.body;
      const resultat = await produitService.corrigerCout(
        parseInt(req.params.id),
        { cout, motif, apercu },
        authReq.user?.id,
        req
      );
      if (!resultat) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }
      res.json(successResponse(resultat, apercu ? 'Aperçu de la correction' : 'Coût corrigé'));
    } catch (error: any) {
      const statut = businessStatusOf(error);
      if (statut) {
        res.status(statut).json({ success: false, error: error.message, code: error.code });
        return;
      }
      loggerError('POST /api/produits/:id/corriger-cout', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async adjustStock(req: Request, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id);
      const { quantite, fixer_a, stock_lu, location_id, raison, motif_code } = req.body;
      const ecart = fixer_a !== undefined ? { fixer_a, stock_lu } : quantite;
      const result = await produitService.adjustStock(id, ecart, location_id, raison, (req as AuthRequest).user?.id, motif_code, req);

      if (!result) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }


      res.json(successResponse(result, 'Stock mis à jour'));
    } catch (error: any) {
      ProduitController.stockMovementError(res, error, 'PATCH /api/produits/:id/stock');
    }
  }

  /** Shared error mapping of the two stock-changing routes. */
  private static stockMovementError(res: Response, error: any, context: string): void {
    if (error?.message === EMPLACEMENT_INVALIDE) {
      res.status(400).json({ success: false, error: error.message });
      return;
    }
    const status = businessStatusOf(error);
    if (status) {
      res.status(status).json({
        success: false,
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.details ?? {}),
      });
      return;
    }
    loggerError(context, error);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }

  /**
   * Valorisation du stock : la route est réservée au gérant et à l'admin
   * (lot 3) ; le masquage reste en défense si elle s'ouvrait à un autre rôle.
   */
  static async getStockValuation(req: Request, res: Response): Promise<void> {
    try {
      const data = await produitService.getStockValuation();
      res.json(successResponse(redact(req, data)));
    } catch (error) {
      loggerError('GET /api/produits/stock-valuation', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * Stock par catégorie. Ouvert à tous : l'Inventaire et l'inventaire
   * physique y lisent la liste des catégories, pour tous les rôles. Lot 3 :
   * hors gérant et admin, une ligne n'a plus que la catégorie, le nombre de
   * produits et les unités — ni valeur au coût, ni valeur de vente.
   */
  static async getStockByCategory(req: Request, res: Response): Promise<void> {
    try {
      const data = await produitService.getStockByCategory();
      res.json(successResponse(redact(req, data)));
    } catch (error) {
      loggerError('GET /api/produits/stock-by-category', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getReorderSuggestions(req: Request, res: Response): Promise<void> {
    try {
      const data = await produitService.getReorderSuggestions();
      res.json(successResponse(redact(req, data)));
    } catch (error) {
      loggerError('GET /api/produits/reorder-suggestions', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getStockParEmplacement(req: Request, res: Response): Promise<void> {
    try {
      const data = await produitService.getStockParEmplacement(parseInt(req.params.id));
      res.json(successResponse(data));
    } catch (error) {
      loggerError('GET /api/produits/:id/stock-emplacements', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async getStockHistory(req: Request, res: Response): Promise<void> {
    try {
      const data = await produitService.getStockHistory(parseInt(req.params.id), parseInt(req.query.limit as string) || 50);
      // Lot 15-C : le dépôt voit les quantités, jamais la valeur d'un mouvement.
      // Lot 3 : de même pour tout rôle hors gérant et admin, et le motif
      // d'une réévaluation (qui écrit le coût en clair) devient un libellé.
      res.json(successResponse(redactMouvementsForRole((req as AuthRequest).user?.role, data)));
    } catch (error) {
      loggerError('GET /api/produits/:id/mouvements', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  static async addStockMovement(req: Request, res: Response): Promise<void> {
    try {
      const id = parseInt(req.params.id);
      const { type_mouvement, quantite, fixer_a, stock_lu, location_id, raison, reference_liee, motif_code } = req.body;
      // « Fixer à » (lot 12-A) : l'écart est calculé par le service, sur le stock verrouillé.
      const ecart = fixer_a !== undefined ? { fixer_a, stock_lu } : quantite;
      const result = await produitService.addStockMovement(
        id, type_mouvement, ecart, location_id, raison, reference_liee, (req as AuthRequest).user?.id, motif_code, req
      );

      if (!result) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }


      res.status(201).json(successResponse(result, 'Mouvement enregistré'));
    } catch (error: any) {
      ProduitController.stockMovementError(res, error, 'POST /api/produits/:id/mouvements');
    }
  }

  /**
   * GET /api/produits/:id/info-achat
   * Returns supplier info, purchase prices, and top buyer for a product.
   */
  static async getPurchaseInfo(req: Request, res: Response): Promise<void> {
    try {
      const productId = parseInt(req.params.id, 10);
      if (!productId) {
        res.status(400).json({ success: false, error: 'ID produit invalide' });
        return;
      }

      // 1. Default supplier + purchase price from product record
      const supplierResult = await pool.query(
        `SELECT t.id, t.raison_sociale, t.telephone, t.email, p.prix_achat
         FROM produits p
         LEFT JOIN tiers t ON p.fournisseur_id = t.id
         WHERE p.id = $1 AND p.deleted_at IS NULL`,
        [productId],
      );

      if (supplierResult.rows.length === 0) {
        res.status(404).json({ success: false, error: 'Produit non trouvé' });
        return;
      }

      const defaultSupplier = supplierResult.rows[0];

      // Lot 16-A : un achat est ce qui est entré (une réception, à son coût)
      // ou une facture fournisseur saisie seule (ni commande ni réception) —
      // jamais une ligne de commande, qui n'est qu'une intention. Une facture
      // rattachée à une commande ou à une réception est déjà comptée par la
      // réception : la compter aussi doublerait l'achat.
      const ACHATS_SQL = `
        SELECT rl.cout_unitaire AS prix_unitaire, rl.quantite_recue AS quantite,
               r.date_reception::timestamp AS date_achat, r.numero_reception AS numero,
               t.raison_sociale AS fournisseur_nom, 'reception' AS source
          FROM reception_lignes rl
          JOIN receptions r ON r.id = rl.reception_id
          LEFT JOIN commandes_fournisseur c ON c.id = r.commande_id
          LEFT JOIN tiers t ON t.id = c.tiers_id
         WHERE rl.produit_id = $1 AND rl.quantite_recue > 0
        UNION ALL
        SELECT ffl.prix_unitaire, ffl.quantite,
               ff.date_facture::timestamp, ff.numero_facture_fournisseur,
               t.raison_sociale, 'facture'
          FROM facture_fournisseur_lignes ffl
          JOIN factures_fournisseur ff ON ff.id = ffl.facture_id AND ff.statut <> 'annulee'
          LEFT JOIN tiers t ON t.id = ff.tiers_id
         WHERE ffl.produit_id = $1 AND ff.commande_id IS NULL AND ff.reception_id IS NULL`;

      // Queries 2-5 are independent of each other (only keyed on productId) and
      // run after the existence check above — fire them in parallel.
      const [
        priceStatsResult,
        recentPurchaseResult,
        purchaseHistoryResult,
        topBuyerResult,
      ] = await Promise.all([
        // 2. Purchase price stats (min, max, avg, count)
        pool.query(
          `SELECT COUNT(*)::int as total_achats,
                  MIN(prix_unitaire) as prix_min,
                  MAX(prix_unitaire) as prix_max,
                  ROUND(AVG(prix_unitaire), 0)::numeric(15,0) as prix_moyen
           FROM (${ACHATS_SQL}) achats`,
          [productId],
        ),
        // 3. Most recent purchase
        pool.query(
          `SELECT prix_unitaire, fournisseur_nom, source, date_achat
             FROM (${ACHATS_SQL}) achats
            ORDER BY date_achat DESC
            LIMIT 1`,
          [productId],
        ),
        // 4. Last purchases (réceptions and stand-alone supplier invoices)
        pool.query(
          `SELECT prix_unitaire, quantite, date_achat, numero, fournisseur_nom, source
             FROM (${ACHATS_SQL}) achats
            ORDER BY date_achat DESC
            LIMIT 10`,
          [productId],
        ),
        // 5. Top buyer (client who buys this product the most)
        pool.query(
          `SELECT t.id, t.raison_sociale, t.prenom, t.telephone,
                  SUM(dl.quantite)::int as total_quantite,
                  SUM(dl.total_ligne) as total_depense,
                  COUNT(DISTINCT f.id) as nombre_factures
           FROM document_lignes dl
           JOIN factures f ON dl.document_id = f.id
             AND f.deleted_at IS NULL AND f.statut != 'annulee'
           JOIN tiers t ON f.tiers_id = t.id
           WHERE dl.document_type = 'facture' AND dl.produit_id = $1
           GROUP BY t.id, t.raison_sociale, t.prenom, t.telephone
           ORDER BY total_quantite DESC
           LIMIT 1`,
          [productId],
        ),
      ]);

      const recentPurchase = recentPurchaseResult.rows[0];
      const priceStats = priceStatsResult.rows[0];

      // E2: dépôt staff get the supplier side only — who supplies it, when it
      // was last bought and in what quantity — never a price nor a customer.
      // Lot 3: so does every role but admin and manager (the route has no
      // role guard; the screen only offers it to them).
      if (!seesCosts((req as AuthRequest).user?.role)) {
        res.json(
          successResponse({
            default_supplier: defaultSupplier.raison_sociale
              ? { id: defaultSupplier.id, raison_sociale: defaultSupplier.raison_sociale, telephone: defaultSupplier.telephone, email: defaultSupplier.email }
              : null,
            prix_achat: null,
            price_stats: null,
            recent_purchase: recentPurchase
              ? { fournisseur: recentPurchase.fournisseur_nom, source: recentPurchase.source, date: recentPurchase.date_achat }
              : null,
            purchase_history: purchaseHistoryResult.rows.map((r) => ({
              fournisseur: r.fournisseur_nom,
              numero: r.numero,
              date: r.date_achat,
              quantite: r.quantite,
              source: r.source,
            })),
            top_buyer: null,
          }),
        );
        return;
      }

      res.json(
        successResponse({
          default_supplier: defaultSupplier.raison_sociale
            ? { id: defaultSupplier.id, raison_sociale: defaultSupplier.raison_sociale, telephone: defaultSupplier.telephone, email: defaultSupplier.email }
            : null,
          prix_achat: parseFloat(defaultSupplier.prix_achat) || 0,
          price_stats: priceStats?.total_achats > 0
            ? {
                total_achats: priceStats.total_achats,
                prix_min: parseFloat(priceStats.prix_min) || 0,
                prix_max: parseFloat(priceStats.prix_max) || 0,
                prix_moyen: parseFloat(priceStats.prix_moyen) || 0,
              }
            : null,
          recent_purchase: recentPurchase
            ? {
                prix_unitaire: parseFloat(recentPurchase.prix_unitaire) || 0,
                fournisseur: recentPurchase.fournisseur_nom,
                source: recentPurchase.source,
                date: recentPurchase.date_achat,
              }
            : null,
          purchase_history: purchaseHistoryResult.rows.map((r) => ({
            fournisseur: r.fournisseur_nom,
            numero: r.numero,
            date: r.date_achat,
            prix_unitaire: parseFloat(r.prix_unitaire) || 0,
            quantite: r.quantite,
            source: r.source,
          })),
          top_buyer: topBuyerResult.rows[0]
            ? {
                id: topBuyerResult.rows[0].id,
                raison_sociale: topBuyerResult.rows[0].raison_sociale,
                prenom: topBuyerResult.rows[0].prenom,
                telephone: topBuyerResult.rows[0].telephone,
                total_quantite: parseInt(topBuyerResult.rows[0].total_quantite) || 0,
                total_depense: parseFloat(topBuyerResult.rows[0].total_depense) || 0,
                nombre_factures: parseInt(topBuyerResult.rows[0].nombre_factures) || 0,
              }
            : null,
        }),
      );
    } catch (error: any) {
      loggerError('GET /api/produits/:id/info-achat', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * GET /api/produits/search/fuzzy
   * Fuzzy search with similarity scoring
   */
  static async searchFuzzy(req: Request, res: Response): Promise<void> {
    try {
      const { q, limit, threshold, location_id } = req.query;

      let locationId: number | undefined;
      if (location_id !== undefined && location_id !== '') {
        locationId = parseInt(location_id as string, 10);
        const { rows } = Number.isInteger(locationId) && locationId > 0
          ? await pool.query('SELECT id FROM stock_locations WHERE id = $1 AND actif = true', [locationId])
          : { rows: [] as any[] };
        if (!rows[0]) {
          res.status(400).json({ success: false, error: 'Emplacement invalide ou inactif.' });
          return;
        }
      }

      const results = await produitService.searchFuzzy(
        q as string,
        limit ? parseInt(limit as string, 10) : 10,
        threshold ? parseFloat(threshold as string) : 0.1,
        locationId
      );

      // Le coût d'achat reste réservé au gérant et à l'administrateur (U-26,
      // lot 3 : `redact` le retire) : la recherche sert aussi les formulaires
      // de vente du caissier.
      res.json(successResponse(redact(req, results)));
    } catch (error) {
      loggerError('GET /api/produits/search/fuzzy', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }

  /**
   * GET /api/produits/suggestions
   * Quick autocomplete suggestions
   */
  static async getSuggestions(req: Request, res: Response): Promise<void> {
    try {
      const { q, limit } = req.query;
      const results = await produitService.getSuggestions(
        q as string,
        limit ? parseInt(limit as string, 10) : 5
      );
      res.json(successResponse(results));
    } catch (error) {
      loggerError('GET /api/produits/suggestions', error);
      res.status(500).json({ success: false, error: 'Erreur serveur' });
    }
  }
}
