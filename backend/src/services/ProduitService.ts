import type { Request } from 'express';
import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { BaseService, PaginatedResult, PaginationParams } from './BaseService';
import { AuditService, champsChanges, magasinDeLocation } from './AuditService';
import { applyStockMovement, declarerActeur, noterReevaluations, StockMovementType } from './StockCostingService';
import { businessError } from '../utils/errors';
import { nextProduitReference } from './NumberingService';
import { formatMontantFcfa } from '../utils/money';
import { MOTIF_LIBELLES, refusSensMotif, type MotifMouvement } from '../utils/motifsStock';
import { EMPLACEMENT_VENDABLE_SQL } from './StockMagasinService';

/** What a recorded stock movement reports back (stock = at that location). */
export interface StockMovementOutcome {
  produit_id: number;
  produit_nom: string;
  location_id: number;
  location_nom: string;
  stock_avant: number;
  /** Stock at `location_id` after the movement. */
  stock: number;
  mouvement_id: number;
}

export interface ProduitRecord {
  id: number;
  reference: string;
  nom: string;
  code_barre: string | null;
  description: string | null;
  categorie: string | null;
  prix_achat: string;
  prix_vente: string;
  stock: number;
  stock_min: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateProduitInput {
  /** Facultative : vide, une référence `P-00001` est donnée (lot 10-E). */
  reference?: string;
  nom: string;
  code_barre?: string;
  description?: string;
  categorie?: string | null;
  prix_achat: number;
  prix_vente: number;
  stock?: number;
  stock_min?: number;
  fournisseur_id?: number;
  location_id?: number;
  initial_stock?: number;
  cree_par?: number;
}

/** Lot 10-B : la correction du coût d'un produit, avant et après, par emplacement. */
export interface CorrectionCout {
  produit_id: number;
  reference: string;
  nom: string;
  apercu: boolean;
  quantite: number;
  cout_avant: number;
  cout_apres: number;
  valeur_avant: number;
  valeur_apres: number;
  ecart: number;
  sites: Array<{
    location_id: number;
    nom: string;
    quantite: number;
    cout_avant: number;
    valeur_avant: number;
    valeur_apres: number;
  }>;
}

const centimes = (n: number) => Math.round(n * 100) / 100;

/**
 * Verrouille les lignes de stock d'un produit, dans l'ordre des emplacements.
 * À prendre AVANT le verrou du produit : une vente ou une réception verrouille
 * sa ligne de stock, puis le produit (triggers de synchro). L'ordre inverse
 * interbloquerait.
 */
async function verrouillerStock(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, produitId: number) {
  await client.query(
    'SELECT 1 FROM stock_par_location WHERE produit_id = $1 ORDER BY location_id FOR UPDATE',
    [produitId]
  );
}

/**
 * Lot 10-B : indicateurs de coût, sur tous les emplacements (actifs ou non).
 *  - `cout_modifiable` : aucun stock valorisé (quantité > 0 au CMP > 0) — le
 *    prix d'achat de la fiche se saisit encore ; après, « Corriger le coût » ;
 *  - `cout_a_renseigner` : du stock sans coût (CMP 0) — sa valeur est fausse.
 */
const COUT_INDICATEURS = (produit: string) => `
  NOT EXISTS (SELECT 1 FROM stock_par_location cx
               WHERE cx.produit_id = ${produit}.id AND cx.quantite > 0 AND cx.cmp > 0) AS cout_modifiable,
  EXISTS (SELECT 1 FROM stock_par_location cx
           WHERE cx.produit_id = ${produit}.id AND cx.quantite > 0 AND COALESCE(cx.cmp, 0) = 0) AS cout_a_renseigner`;

/** `If-Match` : la date `updated_at` lue à l'ouverture de la fiche (ISO, guillemets tolérés). */
/** « Fixer à » : le stock voulu et celui que l'écran affichait (lot 12-A). */
export interface FixerStock {
  fixer_a: number;
  stock_lu: number;
}

/**
 * Lot 12-A : refuse un ajustement ou une perte si un inventaire en cours couvre
 * ce produit à cet emplacement — tout l'emplacement, sa catégorie, ou une
 * ligne de sa feuille (un produit ajouté au comptage). Le comptage tient déjà
 * compte de la casse vue en rayon : la corriger aussi ici la retirerait deux
 * fois à la validation (D1). Ventes, réceptions, transferts et retours ne
 * passent pas par ici et restent permis.
 */
async function refuserSiInventaireEnCours(
  client: PoolClient,
  produitId: number,
  produitNom: string,
  location: { id: number; nom: string }
): Promise<void> {
  const { rows } = await client.query(
    `SELECT i.id, i.numero
     FROM inventaires i
     WHERE i.location_id = $2 AND i.statut = 'en_cours'
       AND (i.categorie IS NULL
            OR i.categorie = (SELECT categorie FROM produits WHERE id = $1)
            OR EXISTS (SELECT 1 FROM inventaire_lignes l WHERE l.inventaire_id = i.id AND l.produit_id = $1))
     ORDER BY i.id
     LIMIT 1`,
    [produitId, location.id]
  );
  if (rows[0]) {
    throw businessError(
      409,
      `Inventaire ${rows[0].numero} en cours à ${location.nom} : corrigez le comptage de « ${produitNom} » dans l’inventaire, l’écart sera appliqué à sa validation.`,
      'INVENTAIRE_EN_COURS',
      { inventaire_id: Number(rows[0].id), inventaire_numero: rows[0].numero }
    );
  }
}

export function lireVersionFiche(entete: string | undefined | null): Date | null | 'illisible' {
  if (!entete || !entete.trim()) return null;
  const brut = entete.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  const date = new Date(brut);
  return Number.isNaN(date.getTime()) ? 'illisible' : date;
}

export interface UpdateProduitInput {
  reference?: string;
  nom?: string;
  code_barre?: string | null;
  description?: string;
  categorie?: string | null;
  prix_achat?: number;
  prix_vente?: number;
  stock?: number;
  stock_min?: number;
  fournisseur_id?: number | null;
  modifie_par?: number;
}

/**
 * `produits.code_barre` is UNIQUE, so a blank barcode must land as NULL —
 * two products saved with '' would collide on the constraint.
 */
function normalizeCodeBarre(value?: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Shared with ProduitController, which maps it to 400/422. */
export const EMPLACEMENT_INVALIDE = 'Emplacement invalide ou inactif.';

type Requeteur = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Lot 10-E : « REF », « ref » et « REF␠ » étaient trois produits. Une
 * référence déjà prise, à la casse et aux espaces près, est refusée (409) en
 * nommant le produit qui la porte.
 */
async function assertReferenceLibre(db: Requeteur, reference: string, saufId?: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT reference, nom FROM produits
      WHERE lower(trim(reference)) = lower(trim($1)) AND ($2::int IS NULL OR id <> $2)
      LIMIT 1`,
    [reference, saufId ?? null]
  );
  if (rows[0]) {
    throw businessError(
      409,
      `La référence « ${rows[0].reference} » est déjà celle du produit « ${rows[0].nom} ». Choisissez-en une autre ou laissez-la vide.`,
      'REFERENCE_EXISTE'
    );
  }
}

/**
 * Lot 10-E : « Riz », « riz » et « RIZ␠ » étaient trois catégories. Une
 * catégorie saisie reprend l'écriture d'une catégorie existante équivalente
 * (casse et espaces ignorés) ; vide = sans catégorie.
 */
async function categorieCanonique(db: Requeteur, categorie: string | null | undefined): Promise<string | null> {
  const nette = (categorie ?? '').replace(/\s+/g, ' ').trim();
  if (!nette) return null;
  const { rows } = await db.query(
    `SELECT categorie FROM produits
      WHERE lower(regexp_replace(trim(categorie), '\\s+', ' ', 'g')) = lower($1)
      GROUP BY categorie ORDER BY count(*) DESC, categorie LIMIT 1`,
    [nette]
  );
  return rows[0]?.categorie ?? nette;
}

/** Champs d'une fiche produit gardés au journal, avant → après (lot 26-A2). */
const CHAMPS_FICHE_TRACES = [
  'reference', 'nom', 'code_barre', 'description', 'categorie',
  'prix_vente', 'prix_achat', 'stock_min', 'fournisseur_id',
];

export class ProduitService extends BaseService<ProduitRecord> {
  protected tableName = 'produits';
  protected selectColumns = 'id, reference, nom, code_barre, description, categorie, prix_achat, prix_vente, stock, stock_min, fournisseur_id, created_at, updated_at';
  protected defaultSortColumn = 'nom';
  protected allowedSortColumns = ['nom', 'reference', 'categorie', 'prix_vente', 'stock', 'created_at'];

  /**
   * Get paginated products with optional filters
   * Uses stock_par_location for stock calculations
   */
  async getAll(
    search?: string,
    categorie?: string,
    lowStock?: boolean,
    pagination: PaginationParams = { page: 1, limit: 20, sort: 'p.nom', order: 'ASC' },
    locationId?: number
  ): Promise<PaginatedResult<ProduitRecord>> {
    let emplacementDefectueux = false;
    if (locationId !== undefined) {
      const { rows: locationRows } = await pool.query(
        'SELECT id, location_type FROM stock_locations WHERE id = $1 AND actif = true LIMIT 1',
        [locationId]
      );

      if (!locationRows[0]) {
        throw new Error(EMPLACEMENT_INVALIDE);
      }
      emplacementDefectueux = locationRows[0].location_type === 'defectueux';
    }

    const locationFilterJoin = locationId !== undefined
      ? ' AND spl.location_id = $1'
      : '';

    // Emplacements actifs seulement (lot 15-A) : la seconde jointure sur
    // stock_locations ne filtrait rien, le stock d'un emplacement désactivé
    // entrait dans la liste alors que `produits.stock` l'exclut (122).
    // Lot 05-C/2 : sans emplacement, le stock vendable — hors « Défectueux »,
    // comme `stock_vendable()` ; filtrée sur un emplacement, la liste montre
    // le sien, Défectueux compris.
    const vendableSeulement = locationId === undefined ? ` AND ${EMPLACEMENT_VENDABLE_SQL}` : '';
    let baseQuery = `
      FROM produits p
      LEFT JOIN (stock_par_location spl
                 JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif${vendableSeulement})
             ON p.id = spl.produit_id${locationFilterJoin}
      WHERE p.deleted_at IS NULL
    `;
    const params: any[] = [];

    if (locationId !== undefined) {
      params.push(locationId);
    }

    if (search) {
      const words = search.trim().split(/\s+/).filter(Boolean);
      for (const word of words) {
        const pattern = `%${word}%`;
        const n = params.length;
        baseQuery += ` AND (p.nom ILIKE $${n + 1} OR p.reference ILIKE $${n + 2} OR COALESCE(p.categorie,'') ILIKE $${n + 3} OR COALESCE(p.description,'') ILIKE $${n + 4} OR COALESCE(p.code_barre,'') = $${n + 5})`;
        params.push(pattern, pattern, pattern, pattern, word);
      }
    }

    if (categorie) {
      baseQuery += ' AND p.categorie = $' + (params.length + 1);
      params.push(categorie);
    }

    // Per-location low stock counts only the products carried at that location
    // (a stock_par_location row exists there). The LEFT JOIN otherwise turned
    // every product never stocked at a depot into « 0 ≤ minimum »: a dépôt
    // dashboard listed the whole catalogue as low stock.
    //
    // Lot 05-C/2 : un « Défectueux » ne liste que ce qu'il contient — ni le
    // catalogue en « Non stocké ici », ni de stock bas (son stock ne se vend
    // pas : un minimum n'y a pas de sens, le filtre est sans effet).
    const havingClause = emplacementDefectueux
      ? ' HAVING COALESCE(SUM(spl.quantite), 0) > 0'
      : lowStock
        ? locationId !== undefined
          ? ' HAVING COUNT(spl.id) > 0 AND COALESCE(SUM(spl.quantite), 0) <= p.stock_min'
          : ' HAVING COALESCE(SUM(spl.quantite), 0) <= p.stock_min'
        : '';

    // `stocke_ici`: the product is carried at the filtered location (a
    // stock_par_location row exists there, even at 0) — the UI says « Non
    // stocké ici » instead of a red « Rupture » for a product the location
    // never had. Without a location: carried somewhere.
    const dataQuery = `
      SELECT p.id, p.reference, p.nom, p.code_barre, p.description, p.categorie,
             p.prix_achat, p.prix_vente,
             COALESCE(SUM(spl.quantite), 0)::integer as stock,
             (COUNT(spl.id) > 0) AS stocke_ici,
             -- Lot 15-A : valeur au coût et coût moyen du stock listé (de
             -- l'emplacement filtré, sinon de tous) ; l'export les reprend.
             COALESCE(SUM(spl.valeur_stock), 0)::float AS valeur_stock,
             ${locationId !== undefined
               ? 'MAX(spl.cmp)::float'
               : 'ROUND(SUM(spl.valeur_stock) FILTER (WHERE spl.quantite > 0) / NULLIF(SUM(spl.quantite) FILTER (WHERE spl.quantite > 0), 0), 2)::float'} AS cout_moyen,
             p.stock_min, p.created_at, p.updated_at,
             ${COUT_INDICATEURS('p')}
      ${baseQuery}
      GROUP BY p.id
      ${havingClause}
    `;

    // The low-stock filter lives in HAVING, so the count must group exactly
    // like the data query. COUNT(DISTINCT p.id) over the bare WHERE counted the
    // whole catalogue (U-10: « 40 produits sous leur stock minimum » for 3).
    const countQuery = havingClause
      ? `SELECT COUNT(*) as total FROM (SELECT p.id ${baseQuery} GROUP BY p.id ${havingClause}) low_stock_products`
      : `SELECT COUNT(DISTINCT p.id) as total ${baseQuery}`;

    // Handle sorting — whitelist to prevent SQL injection
    const ALLOWED_SORT = ['nom', 'reference', 'categorie', 'prix_vente', 'stock', 'created_at'];
    const rawSort = (pagination.sort || 'nom').replace(/^p\./, '');
    const sortKey = ALLOWED_SORT.includes(rawSort) ? rawSort : 'nom';
    // Lot 2 : filtrée sur un emplacement, la colonne « Stock » est le stock de
    // CET emplacement — le tri suit ce qui est affiché. Trier sur `p.stock`
    // (tous emplacements) mettait en tête des « 5 stocks bas » d'une boutique
    // ou d'un dépôt les produits les plus bas ailleurs, pas chez eux.
    const sortExpression = sortKey === 'stock' && locationId !== undefined
      ? 'COALESCE(SUM(spl.quantite), 0)'
      : `p.${sortKey}`;
    // Ordre total (nom, puis id) : à égalité de stock ou de catégorie, une page
    // ne reprend ni ne saute un produit de la précédente (export paginé).
    const tieBreak = sortKey === 'nom' ? 'p.id ASC' : 'p.nom ASC, p.id ASC';
    const safeSortOrder = pagination.order === 'DESC' ? 'DESC' : 'ASC';
    const safeLimit = Number.isFinite(pagination.limit) ? Math.max(1, Math.min(1000, Math.trunc(pagination.limit))) : 50;
    const safePage = Number.isFinite(pagination.page) ? Math.max(1, Math.trunc(pagination.page)) : 1;
    const safeOffset = (safePage - 1) * safeLimit;

    const finalDataQuery = `${dataQuery} ORDER BY ${sortExpression} ${safeSortOrder}, ${tieBreak} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

    const [dataResult, countResult] = await Promise.all([
      pool.query(finalDataQuery, [...params, safeLimit, safeOffset]),
      pool.query(countQuery, params)
    ]);

    const total = parseInt(countResult.rows[0].total);

    return {
      data: dataResult.rows,
      pagination: {
        total,
        page: pagination.page,
        limit: pagination.limit,
        totalPages: Math.ceil(total / pagination.limit)
      }
    };
  }

  /**
   * Create a new product
   */
  async create(input: CreateProduitInput, req?: Request): Promise<ProduitRecord> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await declarerActeur(client, input.cree_par);

      const requestedInitialStock = input.initial_stock ?? input.stock ?? 0;
      if (requestedInitialStock < 0) {
        throw new Error('Stock initial invalide');
      }

      let effectiveLocationId: number | null = null;

      if (input.location_id !== undefined) {
        const { rows: locationRows } = await client.query(
          'SELECT id, nom, location_type FROM stock_locations WHERE id = $1 AND actif = true LIMIT 1',
          [input.location_id]
        );

        if (!locationRows[0]) {
          throw new Error(EMPLACEMENT_INVALIDE);
        }
        // Lot 05-C/2 : le Défectueux ne reçoit que des articles rendus défectueux.
        if (locationRows[0].location_type === 'defectueux' && requestedInitialStock > 0) {
          throw businessError(
            422,
            `« ${locationRows[0].nom} » ne reçoit que les articles rendus défectueux : rangez le stock initial dans une boutique ou un dépôt.`,
            'EMPLACEMENT_DEFECTUEUX'
          );
        }

        effectiveLocationId = locationRows[0].id;
      } else if (requestedInitialStock > 0) {
        const { rows: principalRows } = await client.query(
          'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
        );
        if (!principalRows[0]) {
          // Lot 10-A : un stock qui n'est dans aucun emplacement n'existe plus.
          throw businessError(
            422,
            'Aucun emplacement principal actif : précisez où ranger le stock initial.',
            'EMPLACEMENT_REQUIS'
          );
        }
        effectiveLocationId = principalRows[0].id;
      }

      // Lot 10-E : nom et prix suffisent — la référence vide est donnée.
      const referenceSaisie = input.reference?.trim();
      let reference: string;
      if (referenceSaisie) {
        await assertReferenceLibre(client, referenceSaisie);
        reference = referenceSaisie;
      } else {
        reference = await nextProduitReference(client);
      }
      const categorie = await categorieCanonique(client, input.categorie);

      const { rows: insertRows } = await client.query(
        `INSERT INTO produits (reference, nom, code_barre, description, categorie, prix_achat, prix_vente, stock_min, fournisseur_id, cree_par)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          reference,
          input.nom.trim(),
          normalizeCodeBarre(input.code_barre),
          input.description || null,
          categorie,
          input.prix_achat,
          input.prix_vente,
          input.stock_min ?? 5,
          input.fournisseur_id ?? null,
          input.cree_par || null,
        ]
      );

      const createdProduct = insertRows[0];

      if (effectiveLocationId && requestedInitialStock > 0) {
        // Stock initial valued at the purchase price, AND its movement (D9:
        // a product created with stock had no history line).
        await applyStockMovement(client, {
          produitId: createdProduct.id,
          locationId: effectiveLocationId,
          delta: requestedInitialStock,
          unitCost: input.prix_achat != null && input.prix_achat > 0 ? input.prix_achat : null,
          type: 'ajustement',
          raison: 'Stock initial',
          reference: createdProduct.reference,
        });
      }

      const { rows: finalRows } = await client.query('SELECT * FROM produits WHERE id = $1', [createdProduct.id]);

      // Lot 26-A2 : la fiche créée, ses prix et son stock initial (où), dans la transaction.
      await AuditService.trace(client, {
        userId: input.cree_par ?? null,
        action: 'create',
        table: 'produits',
        recordId: Number(createdProduct.id),
        documentNumero: createdProduct.reference,
        magasinId: await magasinDeLocation(client, effectiveLocationId),
        apres: {
          reference: createdProduct.reference,
          nom: createdProduct.nom,
          categorie: createdProduct.categorie,
          prix_vente: createdProduct.prix_vente,
          prix_achat: createdProduct.prix_achat,
          ...(effectiveLocationId && requestedInitialStock > 0
            ? { stock_initial: requestedInitialStock, location_id: effectiveLocationId }
            : {}),
        },
        req,
      });

      await client.query('COMMIT');

      return finalRows[0] || createdProduct;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** La fiche, avec ses indicateurs de coût (lot 10-B). */
  async findById(id: number): Promise<ProduitRecord | null> {
    const { rows } = await pool.query(
      `SELECT ${this.selectColumns}, ${COUT_INDICATEURS('produits')}
         FROM produits WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    );
    return rows[0] || null;
  }

  /**
   * Update a product.
   *
   * Lot 10-B :
   *  - `siVersion` (en-tête `If-Match`) : la date `updated_at` lue à
   *    l'ouverture de la fiche ; si la fiche a changé depuis, 409 au lieu
   *    d'écraser (une vente ou une réception ne la change plus, migration 124) ;
   *  - `prix_achat` égal à l'actuel est ignoré (un formulaire le renvoie) ;
   *    différent, il n'est accepté que tant qu'aucun stock n'est valorisé, et
   *    il donne alors son coût au stock déjà là (sinon la réception suivante
   *    moyennerait avec 0 : 10 à 0 puis 10 à 1 000 donnaient 500, D4). Après,
   *    le coût se change par `corrigerCout`, avec un motif.
   */
  async update(
    id: number,
    input: UpdateProduitInput,
    options: { siVersion?: Date | null; req?: Request } = {}
  ): Promise<ProduitRecord | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, input.modifie_par);
      // Même ordre de verrous qu'une vente ou une réception (ligne de stock,
      // puis produit par leurs triggers) : jamais d'interblocage avec elles.
      await verrouillerStock(client, id);
      const { rows: [actuel] } = await client.query(
        // Lot 26-A2 : toute la fiche est lue sous le verrou, c'est l'« avant » du journal.
        'SELECT * FROM produits WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (!actuel) {
        await client.query('ROLLBACK');
        return null;
      }
      if (options.siVersion && new Date(actuel.updated_at).getTime() !== options.siVersion.getTime()) {
        throw businessError(
          409,
          'Ce produit a été modifié depuis l’ouverture de la fiche. Rouvrez-la pour voir ses valeurs actuelles, puis refaites votre modification.',
          'PRODUIT_MODIFIE'
        );
      }

      const fields: string[] = [];
      const params: any[] = [];
      let paramIndex = 1;

      if (input.reference !== undefined) {
        const reference = input.reference.trim();
        await assertReferenceLibre(client, reference, id);
        fields.push(`reference = $${paramIndex++}`);
        params.push(reference);
      }
      if (input.nom !== undefined) { fields.push(`nom = $${paramIndex++}`); params.push(input.nom.trim()); }
      if (input.code_barre !== undefined) { fields.push(`code_barre = $${paramIndex++}`); params.push(normalizeCodeBarre(input.code_barre)); }
      if (input.description !== undefined) { fields.push(`description = $${paramIndex++}`); params.push(input.description || null); }
      // Modification : l'écriture choisie est appliquée telle quelle (espaces
      // nettoyés) — c'est ainsi qu'on corrige « riz » en « Riz », un produit ou
      // une sélection à la fois. Seule la création reprend une catégorie existante.
      if (input.categorie !== undefined) {
        const nette = (input.categorie ?? '').replace(/\s+/g, ' ').trim();
        fields.push(`categorie = $${paramIndex++}`);
        params.push(nette || null);
      }
      let nouveauCout: number | null = null;
      if (input.prix_achat !== undefined) {
        const voulu = centimes(Number(input.prix_achat));
        if (voulu !== centimes(Number(actuel.prix_achat ?? 0))) {
          const { rows: [valorise] } = await client.query(
            `SELECT round(SUM(quantite * cmp) / NULLIF(SUM(quantite), 0), 2)::float AS cmp
               FROM stock_par_location WHERE produit_id = $1 AND quantite > 0 AND cmp > 0`,
            [id]
          );
          if (valorise?.cmp) {
            throw businessError(
              409,
              `Ce produit a déjà du stock valorisé (coût moyen ${formatMontantFcfa(valorise.cmp)}) : son coût se change par « Corriger le coût », avec un motif.`,
              'COUT_VALORISE'
            );
          }
          fields.push(`prix_achat = $${paramIndex++}`);
          params.push(voulu);
          nouveauCout = voulu;
        }
      }
      if (input.prix_vente !== undefined) { fields.push(`prix_vente = $${paramIndex++}`); params.push(input.prix_vente); }
      // stock is intentionally excluded: use adjustStock() or the reception flow
      if (input.stock_min !== undefined) { fields.push(`stock_min = $${paramIndex++}`); params.push(input.stock_min); }
      if (input.fournisseur_id !== undefined) { fields.push(`fournisseur_id = $${paramIndex++}`); params.push(input.fournisseur_id ?? null); }
      if (input.modifie_par !== undefined) { fields.push(`modifie_par = $${paramIndex++}`); params.push(input.modifie_par); }

      if (fields.length === 0) throw new Error('Aucun champ à mettre à jour');

      params.push(id);
      await client.query(`UPDATE produits SET ${fields.join(', ')} WHERE id = $${paramIndex}`, params);

      if (nouveauCout !== null && nouveauCout > 0) {
        // Stock sans coût (CMP 0) : il prend le prix d'achat saisi.
        await client.query(
          `UPDATE stock_par_location SET cmp = $2 WHERE produit_id = $1`,
          [id, nouveauCout]
        );
        // Lot 15-C : la valeur gagnée par ce stock est un mouvement (quantité 0).
        await noterReevaluations(client, id, `Coût renseigné sur la fiche : ${formatMontantFcfa(nouveauCout)}`, null);
      }

      const { rows: [produit] } = await client.query(
        `SELECT *, ${COUT_INDICATEURS('produits')} FROM produits WHERE id = $1`,
        [id]
      );
      // Lot 26-A2 (D5) : les champs changés, avant → après (le prix de vente
      // avait « — → 3000 » : une copie de la requête, sans l'ancien prix).
      const diff = champsChanges(actuel, produit, CHAMPS_FICHE_TRACES);
      if (diff) {
        await AuditService.trace(client, {
          userId: input.modifie_par ?? null,
          action: diff.apres.prix_vente !== undefined || diff.apres.prix_achat !== undefined ? 'changer_prix' : 'update',
          table: 'produits',
          recordId: id,
          documentNumero: produit.reference,
          avant: diff.avant,
          apres: diff.apres,
          req: options.req,
        });
      }
      await client.query('COMMIT');
      return produit;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 10-B : corriger le coût d'un produit (faute de saisie, prix oublié).
   * Le CMP de chaque emplacement, la valeur du stock et le prix d'achat
   * prennent le nouveau coût, dans une transaction qui verrouille le produit
   * puis ses lignes de stock (une réception simultanée passe avant ou après,
   * jamais au milieu) ; la trace (avant, après, écart de valeur, motif) est
   * écrite dans la même transaction. `apercu` rend le résultat sans rien
   * écrire. Pas d'écriture comptable de l'écart (fiches 15 et 22).
   */
  async corrigerCout(
    id: number,
    input: { cout: number; motif?: string; apercu?: boolean },
    userId: number | null | undefined,
    req?: Request
  ): Promise<CorrectionCout | null> {
    const cout = centimes(input.cout);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId);
      // Lignes de stock d'abord, produit ensuite : l'ordre d'une réception.
      const { rows: [existe] } = await client.query(
        'SELECT id FROM produits WHERE id = $1 AND deleted_at IS NULL',
        [id]
      );
      if (!existe) {
        await client.query('ROLLBACK');
        return null;
      }
      await verrouillerStock(client, id);
      const { rows: [p] } = await client.query(
        'SELECT id, reference, nom, prix_achat FROM produits WHERE id = $1 FOR UPDATE',
        [id]
      );
      const { rows: lignes } = await client.query(
        `SELECT spl.location_id, sl.nom, spl.quantite,
                COALESCE(spl.cmp, 0)::float AS cmp, COALESCE(spl.valeur_stock, 0)::float AS valeur_stock
           FROM stock_par_location spl
           JOIN stock_locations sl ON sl.id = spl.location_id
          WHERE spl.produit_id = $1
          ORDER BY spl.location_id`,
        [id]
      );
      const sites = lignes.map((l: any) => ({
        location_id: Number(l.location_id),
        nom: l.nom as string,
        quantite: Number(l.quantite),
        cout_avant: Number(l.cmp),
        valeur_avant: centimes(Number(l.valeur_stock)),
        valeur_apres: centimes(Number(l.quantite) * cout),
      }));
      const quantite = sites.reduce((t, l) => t + l.quantite, 0);
      const valeurAvant = centimes(sites.reduce((t, l) => t + l.valeur_avant, 0));
      const valeurApres = centimes(sites.reduce((t, l) => t + l.valeur_apres, 0));
      const resultat: CorrectionCout = {
        produit_id: Number(p.id),
        reference: p.reference,
        nom: p.nom,
        apercu: Boolean(input.apercu),
        quantite,
        cout_avant: quantite > 0 ? centimes(valeurAvant / quantite) : centimes(Number(p.prix_achat ?? 0)),
        cout_apres: cout,
        valeur_avant: valeurAvant,
        valeur_apres: valeurApres,
        ecart: centimes(valeurApres - valeurAvant),
        sites,
      };
      if (input.apercu) {
        await client.query('ROLLBACK');
        return resultat;
      }

      await client.query('UPDATE stock_par_location SET cmp = $2 WHERE produit_id = $1', [id, cout]);
      // Lot 15-C : l'écart de valeur de chaque site est un mouvement « reevaluation ».
      await noterReevaluations(
        client,
        id,
        `Coût corrigé à ${formatMontantFcfa(cout)}${input.motif ? ` : ${input.motif}` : ''}`,
        p.reference
      );
      await client.query('UPDATE produits SET prix_achat = $2, modifie_par = $3 WHERE id = $1', [id, cout, userId ?? null]);
      await AuditService.trace(client, {
        userId,
        action: 'corriger_cout',
        table: 'produits',
        recordId: Number(p.id),
        documentNumero: p.reference,
        montant: resultat.ecart,
        motif: input.motif,
        avant: {
          prix_achat: Number(p.prix_achat ?? 0),
          valeur_stock: valeurAvant,
          sites: sites.map((l) => ({ location_id: l.location_id, quantite: l.quantite, cmp: l.cout_avant })),
        },
        apres: {
          prix_achat: cout,
          valeur_stock: valeurApres,
          sites: sites.map((l) => ({ location_id: l.location_id, quantite: l.quantite, cmp: cout })),
        },
        req,
      });
      await client.query('COMMIT');
      return resultat;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 10-B (D6) : supprimer un produit qui a encore du stock faisait
   * disparaître sa valeur sans mouvement. Refusé tant qu'un emplacement (actif
   * ou non) en porte : on le sort d'abord (inventaire, perte).
   *
   * Lot 2 : refusé aussi (409) tant qu'il est en route dans un transfert
   * expédié (`PRODUIT_EN_TRANSIT`) ou sur la feuille d'un inventaire en cours
   * (`INVENTAIRE_EN_COURS`). La suppression groupée de l'écran passe ici,
   * produit par produit.
   */
  async supprimer(id: number, userId?: number | null, req?: Request): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await verrouillerStock(client, id);
      const { rows: [p] } = await client.query(
        'SELECT * FROM produits WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (!p) {
        await client.query('ROLLBACK');
        return false;
      }
      const { rows: stock } = await client.query(
        `SELECT sl.nom, spl.quantite
           FROM stock_par_location spl JOIN stock_locations sl ON sl.id = spl.location_id
          WHERE spl.produit_id = $1 AND spl.quantite > 0
          ORDER BY spl.quantite DESC, sl.nom`,
        [id]
      );
      if (stock.length > 0) {
        const total = stock.reduce((t: number, l: any) => t + Number(l.quantite), 0);
        const detail = stock.map((l: any) => `${l.quantite} à ${l.nom}`).join(', ');
        throw businessError(
          409,
          `« ${p.nom} » a encore ${total} pièce${total > 1 ? 's' : ''} en stock (${detail}) : sortez-les par un inventaire ou une perte avant de le supprimer.`,
          'PRODUIT_EN_STOCK'
        );
      }
      // Lot 2 : du stock en route (transfert expédié, pas encore réceptionné)
      // n'est dans aucun emplacement — le contrôle ci-dessus ne le voit pas.
      // Produit supprimé, la réception ferait entrer ce stock dans un produit
      // qui n'existe plus. Un ancien transfert « en cours » sans expédition
      // (avant le lot 13-E) ne se réceptionne ni ne s'annule : il ne bloque pas.
      const { rows: [enRoute] } = await client.query(
        `SELECT st.id, st.numero_transfer,
                SUM(COALESCE(stl.quantite_transferee, stl.quantite_demandee))::int AS quantite,
                ls.nom AS depart, ld.nom AS arrivee
           FROM stock_transfer_lignes stl
           JOIN stock_transfers st ON st.id = stl.transfer_id
           LEFT JOIN stock_locations ls ON ls.id = st.location_source_id
           LEFT JOIN stock_locations ld ON ld.id = st.location_destination_id
          WHERE stl.produit_id = $1 AND st.statut = 'en_cours' AND st.expedie_le IS NOT NULL
          GROUP BY st.id, st.numero_transfer, ls.nom, ld.nom
          ORDER BY st.id
          LIMIT 1`,
        [id]
      );
      if (enRoute) {
        const n = Number(enRoute.quantite);
        throw businessError(
          409,
          `« ${p.nom} » est en route : ${n} pièce${n > 1 ? 's' : ''} dans le transfert ${enRoute.numero_transfer}` +
            `${enRoute.depart && enRoute.arrivee ? ` (${enRoute.depart} → ${enRoute.arrivee})` : ''}. ` +
            'Réceptionnez ou annulez ce transfert avant de supprimer le produit.',
          'PRODUIT_EN_TRANSIT',
          { transfert_id: Number(enRoute.id), numero_transfer: enRoute.numero_transfer }
        );
      }
      // Lot 2 : sur la feuille d'un inventaire en cours, sa validation
      // écrirait un écart (un article retrouvé en rayon) sur un produit supprimé.
      const { rows: [inventaire] } = await client.query(
        `SELECT i.id, i.numero, sl.nom AS emplacement
           FROM inventaire_lignes l
           JOIN inventaires i ON i.id = l.inventaire_id
           JOIN stock_locations sl ON sl.id = i.location_id
          WHERE l.produit_id = $1 AND i.statut = 'en_cours'
          ORDER BY i.id
          LIMIT 1`,
        [id]
      );
      if (inventaire) {
        throw businessError(
          409,
          `« ${p.nom} » est sur la feuille de l’inventaire ${inventaire.numero} en cours à ${inventaire.emplacement} : validez ou annulez cet inventaire avant de supprimer le produit.`,
          'INVENTAIRE_EN_COURS',
          { inventaire_id: Number(inventaire.id), inventaire_numero: inventaire.numero }
        );
      }
      await client.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      // Lot 26-A2 (D5) : ce qu'était le produit, pas une ligne vide.
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'delete',
        table: 'produits',
        recordId: id,
        documentNumero: p.reference,
        avant: Object.fromEntries(CHAMPS_FICHE_TRACES.map((c) => [c, p[c] ?? null])),
        req,
      });
      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * PATCH /produits/:id/stock — a manual stock adjustment. It used to change
   * stock_par_location without writing any mouvements_stock row (the history
   * missed every such change); it is now an « ajustement » movement through the
   * same transactional path as POST /produits/:id/mouvements.
   */
  async adjustStock(
    id: number,
    quantite: number | FixerStock,
    locationId?: number,
    raison?: string,
    acteurId?: number | null,
    motifCode?: string | null,
    req?: Request
  ): Promise<StockMovementOutcome | null> {
    return this.addStockMovement(
      id,
      'ajustement',
      quantite,
      locationId,
      raison?.trim() || 'Ajustement manuel du stock',
      undefined,
      acteurId,
      motifCode,
      req
    );
  }

  /**
   * Valorisation du stock (page « Valorisation du stock »).
   *
   * Lot 15-A : la valeur au coût vient de `valeur_stock_au_cout()`, la même
   * fonction que les Rapports et l'accueil. Les emplacements désactivés ne
   * comptent plus : la jointure `LEFT JOIN stock_locations … AND sl.actif`
   * ne filtrait rien, leur stock entrait dans la valeur.
   *
   * Lot 05-C/2 : unités, valeur et marge portent sur le stock vendable ; les
   * articles rangés dans les « Défectueux » sont donnés à part
   * (`unites_defectueux`, `valeur_defectueux` = `valeur_stock_defectueux()`).
   */
  async getStockValuation(): Promise<any> {
    const { rows } = await pool.query(
      `SELECT
        COUNT(DISTINCT p.id) as total_produits,
        COALESCE(SUM(spl.quantite), 0) as total_unites,
        valeur_stock_au_cout() as valeur_achat,
        COALESCE(SUM(spl.quantite * p.prix_vente), 0) as valeur_vente,
        COALESCE(SUM(spl.quantite * p.prix_vente), 0) - valeur_stock_au_cout() as marge_potentielle,
        (SELECT COALESCE(SUM(d.quantite), 0)
           FROM stock_par_location d
           JOIN stock_locations dl ON dl.id = d.location_id AND dl.actif AND dl.location_type = 'defectueux'
           JOIN produits dp ON dp.id = d.produit_id AND dp.deleted_at IS NULL) as unites_defectueux,
        valeur_stock_defectueux() as valeur_defectueux
       FROM produits p
       LEFT JOIN (stock_par_location spl
                  JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif AND ${EMPLACEMENT_VENDABLE_SQL})
              ON spl.produit_id = p.id
       WHERE p.deleted_at IS NULL`
    );
    return rows[0];
  }

  /**
   * Get stock by category - Uses stock_par_location
   */
  async getStockByCategory(): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT
        COALESCE(p.categorie, 'Sans catégorie') as categorie,
        COUNT(DISTINCT p.id) as nombre_produits,
        COALESCE(SUM(spl.quantite), 0) as total_unites,
        -- Même base que valeur_stock_au_cout() : la somme des catégories = le
        -- total (stock vendable, hors « Défectueux » depuis le lot 05-C/2).
        COALESCE(SUM(spl.valeur_stock), 0) as valeur_achat,
        COALESCE(SUM(spl.quantite * p.prix_vente), 0) as valeur_vente
       FROM produits p
       LEFT JOIN (stock_par_location spl
                  JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif AND ${EMPLACEMENT_VENDABLE_SQL})
              ON spl.produit_id = p.id
       WHERE p.deleted_at IS NULL
       GROUP BY p.categorie
       ORDER BY valeur_vente DESC`
    );
    return rows;
  }

  /**
   * Get stock movement history for a product
   */
  /**
   * Lot 07-C : où est le stock d'un produit — emplacements actifs qui en ont,
   * le plus fourni d'abord. Des quantités seulement (aucun prix : le dépôt y a
   * droit). Sert « Rupture ici, 12 à Vridi » à la vente : le stock vendable,
   * jamais un « Défectueux » (lot 05-C/2).
   */
  async getStockParEmplacement(produitId: number): Promise<
    Array<{ location_id: number; code: string; nom: string; location_type: string; quantite: number }>
  > {
    const { rows } = await pool.query(
      `SELECT sl.id AS location_id, sl.code, sl.nom, sl.location_type, spl.quantite
       FROM stock_par_location spl
       JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif AND ${EMPLACEMENT_VENDABLE_SQL}
       WHERE spl.produit_id = $1 AND spl.quantite > 0
       ORDER BY spl.quantite DESC, sl.nom`,
      [produitId]
    );
    return rows.map((r) => ({ ...r, quantite: Number(r.quantite) }));
  }

  async getStockHistory(produitId: number, limit: number = 50): Promise<any[]> {
    // Lot 15-C : valeur, coût et auteur du mouvement (nom lu ici : pas de clé
    // étrangère, un compte supprimé garde ses mouvements).
    const { rows } = await pool.query(
      `SELECT m.*,
              m.valeur::float AS valeur, m.cout_unitaire::float AS cout_unitaire, m.cmp_apres::float AS cmp_apres,
              sl.nom AS location_nom,
              COALESCE(NULLIF(TRIM(u.nom_complet), ''), u.username) AS utilisateur_nom
         FROM mouvements_stock m
         LEFT JOIN stock_locations sl ON sl.id = m.location_id
         LEFT JOIN utilisateurs u ON u.id = m.utilisateur_id
        WHERE m.produit_id = $1
        ORDER BY m.date_mouvement DESC, m.id DESC
        LIMIT $2`,
      [produitId, limit]
    );
    return rows;
  }

  /**
   * Record one stock movement at one location (POST /produits/:id/mouvements).
   *
   * One transaction: the location's stock row is locked FOR UPDATE, the
   * change and its mouvements_stock row are written together, and a removal
   * larger than the stock is refused with a French 422 naming the product and
   * the location (STOCK_INSUFFISANT). Before, the movement row was inserted
   * first and the stock change could then fail — an orphan row stayed behind
   * and the user got a 500 with the SQL function's English message.
   *
   * Without `locationId` the movement lands on the active principal location;
   * stock_avant / stock_apres are that location's stock (they used to mix the
   * all-locations total with a change applied to the principal one).
   *
   * Returns null when the product does not exist (or is deleted).
   */
  async addStockMovement(
    produitId: number,
    type_mouvement: StockMovementType,
    quantite: number | FixerStock,
    locationId?: number,
    raison?: string,
    reference_liee?: string,
    acteurId?: number | null,
    motifCode?: string | null,
    req?: Request
  ): Promise<StockMovementOutcome | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, acteurId);

      const { rows: produitRows } = await client.query(
        'SELECT id, nom, reference FROM produits WHERE id = $1 AND deleted_at IS NULL',
        [produitId]
      );
      if (!produitRows[0]) {
        await client.query('ROLLBACK');
        return null;
      }

      let location: { id: number; nom: string } | undefined;
      if (locationId !== undefined && locationId !== null) {
        const { rows } = await client.query(
          'SELECT id, nom FROM stock_locations WHERE id = $1 AND actif = true',
          [locationId]
        );
        if (!rows[0]) throw new Error(EMPLACEMENT_INVALIDE);
        location = rows[0];
      } else {
        const { rows } = await client.query(
          'SELECT id, nom FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
        );
        if (!rows[0]) {
          throw businessError(
            422,
            'Aucun emplacement principal actif : précisez l’emplacement du mouvement.',
            'EMPLACEMENT_REQUIS'
          );
        }
        location = rows[0];
      }

      // Lot 12-A : pendant un inventaire, une casse ou un écart se corrige
      // dans le comptage — sinon la validation le retire une seconde fois.
      if (type_mouvement === 'ajustement' || type_mouvement === 'perte') {
        await refuserSiInventaireEnCours(client, produitId, produitRows[0].nom, location!);
      }

      // « Fixer à » : l'écart se calcule ici, sur le stock verrouillé, et non
      // dans le navigateur avec un stock lu à l'ouverture de la fenêtre (D6).
      let delta: number;
      if (typeof quantite === 'number') {
        delta = quantite;
      } else {
        const { rows: splRows } = await client.query(
          `SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2 FOR UPDATE`,
          [produitId, location!.id]
        );
        const actuel = splRows[0] ? Number(splRows[0].quantite) : 0;
        if (actuel !== quantite.stock_lu) {
          throw businessError(
            409,
            `Le stock de « ${produitRows[0].nom} » à ${location!.nom} est passé de ${quantite.stock_lu} à ${actuel} depuis l’ouverture de la fenêtre : vérifiez ce nouveau stock, puis recommencez.`,
            'STOCK_MODIFIE',
            { stock_actuel: actuel }
          );
        }
        delta = quantite.fixer_a - actuel;
        if (delta === 0) {
          throw businessError(
            422,
            `Le stock de « ${produitRows[0].nom} » à ${location!.nom} est déjà de ${actuel} : rien à changer.`,
            'STOCK_INCHANGE'
          );
        }
      }

      // Lot 12-D : « Fixer à » ne connaît son sens qu'ici.
      const refusSens = refusSensMotif(motifCode, delta);
      if (refusSens) throw businessError(422, refusSens, 'MOTIF_INCOMPATIBLE');

      const movement = await applyStockMovement(client, {
        produitId,
        locationId: location!.id,
        delta,
        unitCost: null,
        type: type_mouvement,
        raison: raison?.trim() || null,
        reference: reference_liee?.trim() || null,
        motifCode: motifCode ?? null,
      });

      // Lot 26-A2 (D5) : stock avant → après à cet emplacement, motif et
      // valeur du mouvement (posée par le trigger de 15-C), dans la transaction.
      const { rows: [mvt] } = await client.query(
        'SELECT valeur::float AS valeur FROM mouvements_stock WHERE id = $1',
        [movement.mouvementId]
      );
      const libelleMotif = motifCode ? MOTIF_LIBELLES[motifCode as MotifMouvement] ?? motifCode : null;
      const precision = raison?.trim() || null;
      await AuditService.trace(client, {
        userId: acteurId ?? null,
        action: type_mouvement === 'perte' ? 'perte' : 'ajuster_stock',
        table: 'produits',
        recordId: produitId,
        documentNumero: produitRows[0].reference,
        montant: mvt?.valeur ?? null,
        motif: [libelleMotif, precision].filter(Boolean).join(' : ') || null,
        magasinId: await magasinDeLocation(client, location!.id),
        avant: { stock: movement.stockAvant, location_id: location!.id, emplacement: location!.nom },
        apres: {
          stock: movement.stockApres,
          quantite: movement.stockApres - movement.stockAvant,
          motif_code: motifCode ?? null,
          ...(typeof quantite === 'number' ? {} : { fixer_a: quantite.fixer_a }),
          mouvement_id: movement.mouvementId,
        },
        req,
      });

      await client.query('COMMIT');

      return {
        produit_id: produitId,
        produit_nom: produitRows[0].nom,
        location_id: location!.id,
        location_nom: location!.nom,
        stock_avant: movement.stockAvant,
        stock: movement.stockApres,
        mouvement_id: movement.mouvementId,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Fuzzy search with suggestions - Uses pg_trgm for similarity matching
   * Returns products ranked by similarity to the search query
   */
  async searchFuzzy(
    query: string,
    limit: number = 10,
    threshold: number = 0.1,
    locationId?: number
  ): Promise<Array<ProduitRecord & { similarity: number; stock_total: number }>> {
    if (!query || query.trim().length < 2) {
      return [];
    }

    const searchTerm = query.trim();
    const location = locationId ?? null;

    // With a location, `stock` is the stock AT that location (no row = 0,
    // lot 10-A); `stock_total` is always every active location.
    const stockSelect = `
          CASE WHEN $LOC::int IS NULL THEN p.stock
               ELSE COALESCE(spl.quantite, 0)
          END AS stock,
          p.stock AS stock_total`;
    const stockJoin = 'LEFT JOIN stock_par_location spl ON spl.produit_id = p.id AND spl.location_id = $LOC::int';

    try {
      const { rows } = await pool.query(
        `SELECT
          p.id,
          p.reference,
          p.nom,
          p.code_barre,
          p.description,
          p.categorie,
          p.prix_achat,
          p.prix_vente,
          ${stockSelect.replace(/\$LOC/g, '$4')},
          p.stock_min,
          p.created_at,
          p.updated_at,
          CASE WHEN p.code_barre = $1 THEN 1 ELSE GREATEST(
            similarity(p.nom, $1),
            similarity(p.reference, $1) * 0.9,
            similarity(COALESCE(p.description, ''), $1) * 0.7,
            similarity(COALESCE(p.categorie, ''), $1) * 0.5
          ) END as similarity
        FROM produits p
        ${stockJoin.replace(/\$LOC/g, '$4')}
        WHERE p.deleted_at IS NULL
          AND (
            p.nom % $1
            OR p.reference % $1
            OR COALESCE(p.description, '') % $1
            OR p.nom ILIKE '%' || $1 || '%'
            OR p.reference ILIKE '%' || $1 || '%'
            OR p.code_barre = $1
          )
          AND (p.code_barre = $1 OR GREATEST(
            similarity(p.nom, $1),
            similarity(p.reference, $1) * 0.9,
            similarity(COALESCE(p.description, ''), $1) * 0.7,
            similarity(COALESCE(p.categorie, ''), $1) * 0.5
          ) > $2)
        ORDER BY similarity DESC, p.nom ASC
        LIMIT $3`,
        [searchTerm, threshold, limit, location]
      );
      return rows;
    } catch (error: any) {
      // Fallback to simple ILIKE search if pg_trgm is not available
      if (error.message?.includes('similarity') || error.message?.includes('operator does not exist')) {
        const { rows } = await pool.query(
          `SELECT
            p.id,
            p.reference,
            p.nom,
            p.code_barre,
            p.description,
            p.categorie,
            p.prix_achat,
            p.prix_vente,
            ${stockSelect.replace(/\$LOC/g, '$3')},
            p.stock_min,
            p.created_at,
            p.updated_at,
            CASE WHEN p.code_barre = $1 THEN 1 ELSE 0.5 END as similarity
          FROM produits p
          ${stockJoin.replace(/\$LOC/g, '$3')}
          WHERE p.deleted_at IS NULL
            AND (
              p.nom ILIKE '%' || $1 || '%'
              OR p.reference ILIKE '%' || $1 || '%'
              OR COALESCE(p.description, '') ILIKE '%' || $1 || '%'
              OR p.code_barre = $1
            )
          ORDER BY similarity DESC, p.nom ASC
          LIMIT $2`,
          [searchTerm, limit, location]
        );
        return rows;
      }
      throw error;
    }
  }

  /**
   * Get suggestions for autocomplete - fast fuzzy search
   */
  async getSuggestions(
    query: string,
    limit: number = 5
  ): Promise<Array<{ id: number; nom: string; reference: string; categorie: string | null; similarity: number }>> {
    if (!query || query.trim().length < 1) {
      return [];
    }

    const searchTerm = query.trim();

    try {
      const { rows } = await pool.query(
        `SELECT 
          p.id, 
          p.nom, 
          p.reference,
          p.categorie,
          GREATEST(
            similarity(p.nom, $1),
            similarity(p.reference, $1) * 0.9
          ) as similarity
        FROM produits p
        WHERE p.deleted_at IS NULL
          AND (p.nom % $1 OR p.reference % $1 OR p.nom ILIKE '%' || $1 || '%')
        ORDER BY similarity DESC, p.nom ASC
        LIMIT $2`,
        [searchTerm, limit]
      );
      return rows;
    } catch (error: any) {
      // Fallback to simple ILIKE if pg_trgm is not available
      if (error.message?.includes('similarity') || error.message?.includes('operator does not exist')) {
        const { rows } = await pool.query(
          `SELECT 
            p.id, 
            p.nom, 
            p.reference,
            p.categorie,
            0.5 as similarity
          FROM produits p
          WHERE p.deleted_at IS NULL
            AND (p.nom ILIKE '%' || $1 || '%' OR p.reference ILIKE '%' || $1 || '%')
          ORDER BY p.nom ASC
          LIMIT $2`,
          [searchTerm, limit]
        );
        return rows;
      }
      throw error;
    }
  }

  /**
   * Get low stock alert count - Uses stock_par_location
   */
  async getLowStockCount(): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*) as count FROM (
        SELECT p.id
        FROM produits p
        -- Même jointure que la liste (lot 15-A) : le stock d'un emplacement
        -- désactivé ne compte pas. L'ancien LEFT JOIN … AND sl.actif gardait
        -- la ligne de stock et l'additionnait quand même : la tuile « sous le
        -- minimum » et la liste filtrée divergeaient. Lot 05-C/2 : le stock
        -- vendable (un « Défectueux » ne remplit pas le rayon).
        LEFT JOIN (stock_par_location spl
                   JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif AND ${EMPLACEMENT_VENDABLE_SQL})
               ON p.id = spl.produit_id
        WHERE p.deleted_at IS NULL
        GROUP BY p.id, p.stock_min
        HAVING COALESCE(SUM(spl.quantite), 0) <= p.stock_min
      ) as low_stock_products`
    );
    return parseInt(rows[0].count);
  }

  /**
   * Reorder suggestions: products at/below their stock_min, with a suggested
   * reorder quantity (top up to 2× the minimum, at least 1) and their default
   * supplier so the UI can group draft purchase orders per fournisseur.
   */
  async getReorderSuggestions(): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT p.id AS produit_id, p.reference, p.nom, p.prix_achat, p.stock_min,
              p.fournisseur_id, t.raison_sociale AS fournisseur_nom,
              COALESCE(SUM(spl.quantite), 0)::int AS stock,
              GREATEST(p.stock_min * 2 - COALESCE(SUM(spl.quantite), 0), 1)::int AS quantite_suggeree
       FROM produits p
       -- Le stock d'un emplacement désactivé ne compte pas (même jointure que
       -- la liste), ni celui d'un « Défectueux » (lot 05-C/2).
       LEFT JOIN (stock_par_location spl
                  JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif AND ${EMPLACEMENT_VENDABLE_SQL})
              ON p.id = spl.produit_id
       LEFT JOIN tiers t ON p.fournisseur_id = t.id
       WHERE p.deleted_at IS NULL
       GROUP BY p.id, p.reference, p.nom, p.prix_achat, p.stock_min, p.fournisseur_id, t.raison_sociale
       HAVING COALESCE(SUM(spl.quantite), 0) <= p.stock_min
       ORDER BY t.raison_sociale NULLS LAST, p.nom ASC`
    );
    return rows;
  }
}

export const produitService = new ProduitService();
