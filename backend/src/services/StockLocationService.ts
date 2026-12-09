import type { Request } from 'express';
import pool from '../db/connection';
import { BaseService } from './BaseService';
import { AuditService, champsChanges, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';

export interface StockLocationRecord {
  id: number;
  code: string;
  nom: string;
  adresse: string | null;
  responsable_id: number | null;
  actif: boolean;
  est_principal: boolean;
  location_type: 'depot' | 'magasin' | 'defectueux' | null;
  /** Lot 05-C/2 : la boutique d'un emplacement « Défectueux » ; NULL sinon. */
  boutique_id: number | null;
  created_at: string;
}

export interface CreateLocationInput {
  code: string;
  nom: string;
  adresse?: string;
  responsable_id?: number;
  est_principal?: boolean;
  /** Lot 08-G / 13-B : « magasin » vend et a sa caisse, « depot » ne vend pas. */
  location_type?: 'magasin' | 'depot';
  /**
   * Lot 2 : l'utilisateur connecté, auteur de la trace — jamais le
   * responsable du site (la création lui attribuait le geste).
   */
  acteurId?: number | null;
  /** Source, adresse IP et navigateur de la trace — jamais dans ses valeurs. */
  req?: Request;
}

/** Champs d'un emplacement gardés au journal, avant → après (lot 2). */
const CHAMPS_EMPLACEMENT = ['code', 'nom', 'adresse', 'responsable_id', 'est_principal', 'location_type'] as const;

/** L'auteur d'une trace : l'acteur passé par le contrôleur, sinon l'utilisateur de la requête. */
function acteurDe(input: { acteurId?: number | null; req?: Request }): number | null {
  if (input.acteurId !== undefined && input.acteurId !== null) return input.acteurId;
  const id = (input.req as (Request & { user?: { id?: number } }) | undefined)?.user?.id;
  return typeof id === 'number' ? id : null;
}

/**
 * Lot 05-C/2 : un emplacement « Défectueux » suit sa boutique (nom, adresse,
 * état — trigger `trg_sync_emplacement_defectueux`) : il ne se modifie ni ne
 * se désactive seul (409 EMPLACEMENT_DEFECTUEUX).
 */
function refusDefectueux(nom: string, geste: 'se modifie' | 'se désactive'): Error {
  return businessError(
    409,
    `« ${nom} » suit sa boutique : il ${geste} avec elle.`,
    'EMPLACEMENT_DEFECTUEUX'
  );
}

export class StockLocationService extends BaseService<StockLocationRecord> {
  protected tableName = 'stock_locations';
  protected selectColumns = 'sl.id, sl.code, sl.nom, sl.adresse, sl.responsable_id, sl.actif, sl.est_principal, sl.location_type, sl.boutique_id, sl.created_at, u.username as responsable_username';
  protected defaultSortColumn = 'created_at';
  protected allowedSortColumns = ['created_at', 'nom', 'code'];

  /**
   * Get all stock locations
   */
  async getAll(options?: { search?: string; actif?: boolean; inclureDefectueux?: boolean }): Promise<StockLocationRecord[]> {
    // Lot 05-C/2 : les emplacements « Défectueux » ne sont ni des lieux de
    // vente, ni des départs ou arrivées de transfert : hors de la liste, sauf
    // demande (filtre de l'inventaire). Chacun suit sa boutique dans l'ordre.
    let query = `
      SELECT ${this.selectColumns}
      FROM stock_locations sl
      LEFT JOIN utilisateurs u ON sl.responsable_id = u.id
      LEFT JOIN stock_locations b ON b.id = sl.boutique_id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (!options?.inclureDefectueux) {
      query += ` AND sl.location_type IS DISTINCT FROM 'defectueux'`;
    }

    if (options?.actif !== undefined) {
      query += ` AND sl.actif = $${params.length + 1}`;
      params.push(options.actif);
    }

    if (options?.search) {
      query += ` AND (sl.nom ILIKE $${params.length + 1} OR sl.code ILIKE $${params.length + 2})`;
      params.push(`%${options.search}%`, `%${options.search}%`);
    }

    query += ' ORDER BY COALESCE(b.est_principal, sl.est_principal) DESC, COALESCE(b.nom, sl.nom) ASC, COALESCE(b.id, sl.id) ASC, sl.boutique_id NULLS FIRST';

    const { rows } = await pool.query(query, params);
    return rows;
  }

  /**
   * Get location by ID
   */
  async getById(id: number): Promise<StockLocationRecord | null> {
    const query = `
      SELECT ${this.selectColumns}
      FROM stock_locations sl
      LEFT JOIN utilisateurs u ON sl.responsable_id = u.id
      WHERE sl.id = $1
    `;
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  }

  /**
   * Create new location
   */
  async create(input: CreateLocationInput): Promise<StockLocationRecord> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { code, nom, adresse, responsable_id, est_principal, location_type, req } = input;

      // If this is marked as principal, unset others
      if (est_principal) {
        await client.query('UPDATE stock_locations SET est_principal = false');
      }

      const { rows } = await client.query(
        `INSERT INTO stock_locations (code, nom, adresse, responsable_id, est_principal, location_type)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [code, nom, adresse || null, responsable_id || null, est_principal || false, location_type]
      );

      // Lot 2 : la trace est écrite dans la transaction, au nom de
      // l'utilisateur connecté — elle créditait le responsable du site.
      await AuditService.trace(client, {
        userId: acteurDe(input),
        action: 'create',
        table: 'stock_locations',
        recordId: Number(rows[0].id),
        documentNumero: rows[0].code,
        // La caisse d'une boutique naît avec elle (trigger, migration 115).
        magasinId: await magasinDeLocation(client, rows[0].id),
        apres: Object.fromEntries(CHAMPS_EMPLACEMENT.map((c) => [c, rows[0][c] ?? null])),
        req,
      });

      await client.query('COMMIT');

      logger.info({ locationId: rows[0].id, code }, 'Stock location created');

      return rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating stock location');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update an existing location
   */
  async update(id: number, input: Partial<CreateLocationInput>): Promise<StockLocationRecord | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Toute la ligne, lue sous le verrou : c'est l'« avant » du journal (lot 2).
      const { rows: existing } = await client.query(
        'SELECT * FROM stock_locations WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (existing.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      if (existing[0].location_type === 'defectueux') {
        throw refusDefectueux(existing[0].nom, 'se modifie');
      }

      if (input.est_principal) {
        await client.query('UPDATE stock_locations SET est_principal = false WHERE id <> $1', [id]);
      }

      const fields: string[] = [];
      const params: any[] = [];
      let i = 1;
      for (const col of ['code', 'nom', 'adresse', 'responsable_id', 'est_principal', 'location_type'] as const) {
        if (input[col] !== undefined) {
          fields.push(`${col} = $${i++}`);
          params.push(input[col]);
        }
      }
      if (fields.length === 0) {
        await client.query('ROLLBACK');
        return this.getById(id);
      }
      params.push(id);
      const { rows } = await client.query(
        `UPDATE stock_locations SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
        params
      );

      // Lot 2 : les champs changés, avant → après, dans la transaction et au
      // nom de l'utilisateur connecté. L'objet de la requête partait dans les
      // valeurs tracées : sa référence circulaire faisait échouer l'écriture,
      // que `noter` avalait — aucune modification d'emplacement n'était tracée.
      const diff = champsChanges(existing[0], rows[0], [...CHAMPS_EMPLACEMENT]);
      if (diff) {
        await AuditService.trace(client, {
          userId: acteurDe(input),
          action: 'update',
          table: 'stock_locations',
          recordId: id,
          documentNumero: rows[0].code,
          magasinId: await magasinDeLocation(client, id),
          avant: diff.avant,
          apres: diff.apres,
          req: input.req,
        });
      }

      await client.query('COMMIT');
      return rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error updating stock location');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Deactivate a location (soft). Blocked if it is principal or still holds stock.
   */
  async deactivate(id: number, req?: any): Promise<{ ok: boolean; reason?: string }> {
    const { rows: locRows } = await pool.query(
      'SELECT est_principal, nom, location_type FROM stock_locations WHERE id = $1',
      [id]
    );
    if (locRows.length === 0) return { ok: false, reason: 'not_found' };
    if (locRows[0].location_type === 'defectueux') throw refusDefectueux(locRows[0].nom, 'se désactive');
    if (locRows[0].est_principal) return { ok: false, reason: 'principal' };

    const { rows: stockRows } = await pool.query(
      'SELECT COALESCE(SUM(quantite), 0) AS qty FROM stock_par_location WHERE location_id = $1',
      [id]
    );
    if (parseFloat(stockRows[0].qty) > 0) return { ok: false, reason: 'has_stock' };

    await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [id]);
    await AuditService.noter({
      userId: req?.user?.id || null,
      action: 'deactivate',
      table: 'stock_locations',
      recordId: id,
      req,
    });
    return { ok: true };
  }

  /**
   * Get stock levels for a location
   */
  /**
   * Lot 13-C : les comptes affectés à l'emplacement (une seule table), ceux
   * dont c'est l'emplacement par défaut en tête. null si l'emplacement n'existe pas.
   */
  async getEquipe(locationId: number): Promise<any[] | null> {
    const { rows: existe } = await pool.query('SELECT 1 FROM stock_locations WHERE id = $1', [locationId]);
    if (existe.length === 0) return null;
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.nom_complet, r.nom AS role, u.actif, ulr.est_defaut
         FROM user_location_roles ulr
         JOIN utilisateurs u ON u.id = ulr.utilisateur_id
         LEFT JOIN roles r ON r.id = u.role_id
        WHERE ulr.location_id = $1
        ORDER BY u.actif DESC, ulr.est_defaut DESC, COALESCE(NULLIF(u.nom_complet, ''), u.username)`,
      [locationId]
    );
    return rows;
  }

  async getStockLevels(locationId: number): Promise<any[]> {
    const { rows } = await pool.query(
      `SELECT spl.id, spl.produit_id, spl.quantite,
              p.nom as produit_nom, p.reference, p.prix_vente,
              spl.quantite as quantite_disponible
       FROM stock_par_location spl
       JOIN produits p ON spl.produit_id = p.id
       WHERE spl.location_id = $1 AND spl.quantite > 0
       ORDER BY p.nom ASC`,
      [locationId]
    );
    return rows;
  }

  /**
   * Get products with stock for a location (optimized for cart selection)
   */
  async getProductsWithStock(locationId: number, search?: string, limit?: number): Promise<any[]> {
    // A deleted product is no longer offered (transfer picker), even with
    // stock left at the location.
    let query = `
      SELECT spl.id, spl.produit_id, spl.quantite,
             p.nom as produit_nom, p.reference, p.prix_vente,
             spl.quantite as quantite_disponible
      FROM stock_par_location spl
      JOIN produits p ON spl.produit_id = p.id
      WHERE spl.location_id = $1 AND spl.quantite > 0 AND p.deleted_at IS NULL
    `;
    const params: any[] = [locationId];

    if (search) {
      query += ` AND (p.nom ILIKE $2 OR p.reference ILIKE $2)`;
      params.push(`%${search}%`);
    }

    query += ` ORDER BY p.nom ASC`;

    if (limit) {
      query += ` LIMIT $${params.length + 1}`;
      params.push(limit);
    }

    const { rows } = await pool.query(query, params);
    return rows;
  }
}

export const stockLocationService = new StockLocationService();
