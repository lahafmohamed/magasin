import type { Pool, PoolClient } from 'pg';
import pool from '../db/connection';

// ============================================
// Affectations utilisateur ↔ emplacement (lot 13-C)
//
// Une seule table, `user_location_roles` : où travaille un employé, et son
// emplacement par défaut (`est_defaut`, un au plus). L'accès se lit dans
// l'affectation, le métier dans le rôle du compte (`authorize`). L'ancienne
// seconde table (`utilisateur_locations`, écran « Affectations ») et le rôle
// par emplacement (`role_at_location`, toujours « both ») sont retirés par la
// migration 128.
// ============================================

type Db = Pool | PoolClient;

/** Rôles qui travaillent partout, sans affectation. */
export const ROLES_TOUS_EMPLACEMENTS = ['admin', 'manager'];

export interface UtilisateurAffecte {
  id: number;
  role?: string | null;
}

/**
 * Les emplacements où l'utilisateur travaille : tous pour l'admin et le
 * gérant, ses affectations pour les autres. `type` restreint aux boutiques
 * (`magasin`) ou aux dépôts (`depot`). Prend le client d'une transaction en
 * cours quand il y en a une.
 */
export async function userLocationIds(
  user: UtilisateurAffecte,
  options: { type?: 'magasin' | 'depot'; db?: Db } = {}
): Promise<number[]> {
  const db = options.db ?? pool;
  const tous = !!user.role && ROLES_TOUS_EMPLACEMENTS.includes(user.role);
  const { rows } = await db.query(
    `SELECT sl.id
       FROM stock_locations sl
      WHERE ($1::boolean OR EXISTS (
              SELECT 1 FROM user_location_roles ulr
               WHERE ulr.utilisateur_id = $2 AND ulr.location_id = sl.id))
        AND ($3::text IS NULL OR sl.location_type = $3)
        -- Lot 05-C/2 : le « Défectueux » d'une boutique n'est le poste de personne.
        AND sl.location_type IS DISTINCT FROM 'defectueux'
      ORDER BY sl.id`,
    [tous, user.id, options.type ?? null]
  );
  return rows.map((r) => Number(r.id));
}

/** L'utilisateur travaille-t-il à cet emplacement ? */
export async function travailleA(
  user: UtilisateurAffecte,
  locationId: number | null | undefined,
  db: Db = pool
): Promise<boolean> {
  if (!locationId) return false;
  if (user.role && ROLES_TOUS_EMPLACEMENTS.includes(user.role)) return true;
  const { rows } = await db.query(
    'SELECT 1 FROM user_location_roles WHERE utilisateur_id = $1 AND location_id = $2',
    [user.id, locationId]
  );
  return rows.length > 0;
}

export interface Affectation {
  id: number;
  code: string | null;
  nom: string;
  location_type: string | null;
  actif: boolean;
  est_defaut: boolean;
}

/** Les affectations d'un utilisateur, défaut en tête (fiche, `/auth/me`). */
export async function affectationsDe(userId: number, db: Db = pool): Promise<Affectation[]> {
  const { rows } = await db.query(
    `SELECT sl.id, sl.code, sl.nom, sl.location_type, sl.actif, ulr.est_defaut
       FROM user_location_roles ulr
       JOIN stock_locations sl ON sl.id = ulr.location_id
      WHERE ulr.utilisateur_id = $1
      ORDER BY ulr.est_defaut DESC, sl.nom`,
    [userId]
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
