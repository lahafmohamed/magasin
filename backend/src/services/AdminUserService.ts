import pool from '../db/connection';
import bcrypt from 'bcrypt';
import { revokeAllUserSessions } from '../middleware/auth';
import { AuditService, champsChanges } from './AuditService';
import type { Request } from 'express';
import { businessError } from '../utils/errors';
import type { PoolClient } from 'pg';

const BCRYPT_ROUNDS = 12;

export class AdminUserService {
  static async getAllUsers(page: number, limit: number) {
    const offset = (page - 1) * limit;

    const [usersResult, countResult] = await Promise.all([
      pool.query(
        `SELECT u.id, u.username, u.email, u.nom_complet, u.actif, u.created_at, u.role_id, r.nom as role,
          (
            SELECT json_agg(json_build_object('id', sl.id, 'nom', sl.nom, 'type', sl.location_type, 'est_defaut', ulr.est_defaut)
                            ORDER BY ulr.est_defaut DESC, sl.nom)
            FROM user_location_roles ulr
            JOIN stock_locations sl ON ulr.location_id = sl.id
            WHERE ulr.utilisateur_id = u.id
          ) as locations,
          (SELECT ulr.location_id FROM user_location_roles ulr
            WHERE ulr.utilisateur_id = u.id AND ulr.est_defaut) as location_defaut_id
         FROM utilisateurs u
         LEFT JOIN roles r ON u.role_id = r.id
         ORDER BY u.created_at DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      pool.query('SELECT COUNT(*) as total FROM utilisateurs')
    ]);

    return {
      users: usersResult.rows,
      total: parseInt(countResult.rows[0].total),
    };
  }

  static async getRoles() {
    const { rows } = await pool.query('SELECT * FROM roles ORDER BY id ASC');
    return rows;
  }

  static async createUser(data: any, actorId?: number, req?: Request) {
    const { username, email, nom_complet, password, role_id, location_ids, location_defaut_id } = data;
    
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      const password_hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      
      const userRes = await client.query(
        `INSERT INTO utilisateurs (username, email, nom_complet, password_hash, role_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [username, email, nom_complet, password_hash, role_id]
      );
      
      const newUserId = userRes.rows[0].id;

      await ecrireAffectations(client, newUserId, location_ids ?? [], location_defaut_id);

      // Lot 26-A2 : le compte créé, son rôle par son nom et ses emplacements, dans la transaction.
      await AuditService.trace(client, {
        userId: actorId ?? null,
        action: 'create',
        table: 'utilisateurs',
        recordId: newUserId,
        // Le nom d'utilisateur sert de numéro : « awa » se cherche dans le Journal (26-C2).
        documentNumero: username,
        apres: { username, ...(await droitsDe(client, newUserId)) },
        req,
      });

      await client.query('COMMIT');

      const { password_hash: _omit, ...safeUser } = userRes.rows[0];
      return safeUser;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  static async updateUser(id: number, data: any, actorId?: number, req?: Request) {
    const { email, nom_complet, role_id, password, actif, location_ids, location_defaut_id } = data;
    
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Lot 26-A2 (D5) : l'avant, lu sous verrou — rôle par son nom, emplacements nommés.
      const { rows: [verrou] } = await client.query('SELECT id FROM utilisateurs WHERE id = $1 FOR UPDATE', [id]);
      if (!verrou) throw businessError(404, 'Utilisateur introuvable : rechargez la page.', 'UTILISATEUR_INTROUVABLE');
      const avant = await droitsDe(client, id);

      const fields: string[] = [];
      const params: any[] = [];
      let paramIndex = 1;

      if (email !== undefined) {
        fields.push(`email = $${paramIndex++}`);
        params.push(email);
      }
      if (nom_complet !== undefined) {
        fields.push(`nom_complet = $${paramIndex++}`);
        params.push(nom_complet);
      }
      if (role_id !== undefined) {
        fields.push(`role_id = $${paramIndex++}`);
        params.push(role_id);
      }
      if (actif !== undefined) {
        fields.push(`actif = $${paramIndex++}`);
        params.push(actif);
      }
      if (password) {
        fields.push(`password_hash = $${paramIndex++}`);
        params.push(await bcrypt.hash(password, BCRYPT_ROUNDS));
      }

      if (fields.length > 0) {
        params.push(id);
        await client.query(
          `UPDATE utilisateurs SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${paramIndex}`,
          params
        );
      }

      // Lot 13-C : une seule affectation. Sans `location_ids`, la liste ne
      // change pas ; seul le défaut peut changer, parmi les emplacements déjà cochés.
      if (Array.isArray(location_ids)) {
        await ecrireAffectations(client, id, location_ids, location_defaut_id);
      } else if (location_defaut_id !== undefined) {
        const { rows } = await client.query(
          'SELECT location_id FROM user_location_roles WHERE utilisateur_id = $1 ORDER BY id',
          [id]
        );
        await ecrireAffectations(client, id, rows.map((r) => Number(r.location_id)), location_defaut_id);
      }

      // A deactivated, password-reset, or role-changed user must lose all live
      // sessions at once: the role is carried inside the JWT and re-read only on
      // login, so without revocation a demoted user keeps their old privileges
      // until the token expires (up to JWT_EXPIRATION). Lot 26-A2 : dans la
      // transaction, avec la trace.
      let sessionsRevoquees = 0;
      if (actif === false || password || role_id !== undefined) {
        sessionsRevoquees = await revokeAllUserSessions(id, undefined, client);
      }

      const apres = await droitsDe(client, id);
      const diff = champsChanges(avant, apres, ['role', 'actif', 'email', 'nom_complet', 'emplacements', 'emplacement_defaut']);
      if (diff || password || sessionsRevoquees > 0) {
        await AuditService.trace(client, {
          userId: actorId ?? null,
          action: diff?.apres.role !== undefined ? 'changer_role' : 'update',
          table: 'utilisateurs',
          recordId: id,
          documentNumero: apres.username as string,
          avant: diff?.avant ?? {},
          apres: {
            ...(diff?.apres ?? {}),
            // D6 : un oui/non, jamais le mot de passe — lisible au journal.
            ...(password ? { mot_de_passe_remis: true } : {}),
            ...(sessionsRevoquees > 0 ? { sessions_revoquees: sessionsRevoquees } : {}),
          },
          req,
        });
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

}

/**
 * Lot 26-A2 : les droits d'un compte tels que le journal les montre — rôle
 * par son nom (« role_id 5 » ne disait rien), emplacements par leur nom.
 */
async function droitsDe(client: PoolClient, userId: number): Promise<Record<string, unknown>> {
  const { rows: [u] } = await client.query(
    `SELECT u.username, u.email, u.nom_complet, u.actif, r.nom AS role
       FROM utilisateurs u LEFT JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1`,
    [userId]
  );
  const { rows: lieux } = await client.query(
    `SELECT sl.nom, ulr.est_defaut
       FROM user_location_roles ulr JOIN stock_locations sl ON sl.id = ulr.location_id
      WHERE ulr.utilisateur_id = $1
      ORDER BY sl.nom`,
    [userId]
  );
  return {
    username: u?.username ?? null,
    email: u?.email ?? null,
    nom_complet: u?.nom_complet ?? null,
    actif: u?.actif ?? null,
    role: u?.role ?? null,
    emplacements: lieux.map((l) => l.nom),
    emplacement_defaut: lieux.find((l) => l.est_defaut)?.nom ?? null,
  };
}

/**
 * Lot 13-C : écrit les emplacements d'un utilisateur et son emplacement par
 * défaut, dans la transaction de la fiche. Les affectations gardées ne sont pas
 * recréées. Défaut : celui demandé (il doit être coché), sinon le défaut actuel
 * s'il reste coché, sinon le premier coché ; aucun si rien n'est coché.
 */
async function ecrireAffectations(
  client: PoolClient,
  userId: number,
  locationIds: number[],
  defautDemande: number | null | undefined
): Promise<{ location_ids: number[]; location_defaut_id: number | null }> {
  const ids = [...new Set(locationIds.map(Number))];
  if (ids.length > 0) {
    const { rows } = await client.query(
      'SELECT id, nom, location_type FROM stock_locations WHERE id = ANY($1::int[])',
      [ids]
    );
    if (rows.length !== ids.length) {
      throw businessError(422, 'Un des emplacements cochés n’existe pas : rechargez la page.', 'EMPLACEMENT_INCONNU');
    }
    // Lot 05-C/2 : on ne travaille pas dans un « Défectueux » — il suit sa boutique.
    const defectueux = rows.find((r: { location_type: string | null }) => r.location_type === 'defectueux');
    if (defectueux) {
      throw businessError(
        422,
        `« ${defectueux.nom} » n’est pas un lieu de travail : cochez sa boutique.`,
        'EMPLACEMENT_DEFECTUEUX'
      );
    }
  }
  if (defautDemande != null && !ids.includes(Number(defautDemande))) {
    throw businessError(
      422,
      'L’emplacement par défaut doit faire partie des emplacements cochés.',
      'DEFAUT_HORS_AFFECTATIONS'
    );
  }

  const { rows: actuel } = await client.query(
    'SELECT location_id FROM user_location_roles WHERE utilisateur_id = $1 AND est_defaut',
    [userId]
  );
  const defautActuel = actuel[0] ? Number(actuel[0].location_id) : null;
  const defaut =
    ids.length === 0
      ? null
      : defautDemande != null
        ? Number(defautDemande)
        : defautActuel != null && ids.includes(defautActuel)
          ? defautActuel
          : ids[0];

  await client.query(
    'DELETE FROM user_location_roles WHERE utilisateur_id = $1 AND NOT (location_id = ANY($2::int[]))',
    [userId, ids]
  );
  await client.query(
    `INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut)
     SELECT $1, x, false FROM unnest($2::int[]) AS x
     ON CONFLICT (utilisateur_id, location_id) DO NOTHING`,
    [userId, ids]
  );
  // Deux temps : l'index unique « un défaut par utilisateur » est vérifié ligne à ligne.
  await client.query(
    'UPDATE user_location_roles SET est_defaut = false WHERE utilisateur_id = $1 AND est_defaut AND location_id IS DISTINCT FROM $2',
    [userId, defaut]
  );
  if (defaut != null) {
    await client.query(
      'UPDATE user_location_roles SET est_defaut = true WHERE utilisateur_id = $1 AND location_id = $2',
      [userId, defaut]
    );
  }
  return { location_ids: ids, location_defaut_id: defaut };
}
