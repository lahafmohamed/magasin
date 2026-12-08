import pool from '../db/connection';

/**
 * StockMagasinService — single source of truth for the "magasin" stock scope.
 *
 * Sales rule (factures, devis):
 *   Only stock rows belonging to a magasin location are visible or sellable.
 *   Dépôt rows are excluded at SQL level.
 *
 * Magasin scope definition (lot 13-B) :
 *   stock_locations.actif = true AND stock_locations.location_type = 'magasin'
 *
 * Le type décide, pas le nom : avant, un dépôt nommé « Entrepôt » vendait, et
 * une boutique « près du dépôt » ne vendait pas.
 */

// SQL fragment usable in WHERE clauses. Always reference stock_locations as `sl`.
export const MAGASIN_SCOPE_SQL = `(
  sl.actif = true
  AND sl.location_type = 'magasin'
)`;

/**
 * Lot 05-C/2 : un emplacement dont le stock se vend — tout sauf le
 * « Défectueux » d'une boutique (alias `sl`). En base, `stock_vendable(produit)`
 * est la seule définition du stock vendable (emplacements actifs, hors
 * Défectueux) et `produits.stock` la tient ; une somme écrite en TypeScript
 * reprend `sl.actif AND ${EMPLACEMENT_VENDABLE_SQL}`.
 */
export const EMPLACEMENT_VENDABLE_SQL = `sl.location_type <> 'defectueux'`;

// Same predicate, but standalone (no alias) — for use against a raw stock_locations row.
const MAGASIN_SCOPE_SQL_STANDALONE = `(
  actif = true
  AND location_type = 'magasin'
)`;

export const SALES_DEPOT_ERROR_MESSAGE =
  'Article non disponible à la vente — stock dépôt.';

export interface MagasinLocation {
  id: number;
  code: string;
  nom: string;
  est_principal: boolean;
}

/**
 * Returns the list of all active magasin location ids.
 * Used to build IN (...) filters for read endpoints.
 */
export async function getMagasinLocationIds(client?: any): Promise<number[]> {
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT id FROM stock_locations WHERE ${MAGASIN_SCOPE_SQL_STANDALONE} ORDER BY id ASC`
  );
  return rows.map((r: any) => Number(r.id));
}

/**
 * Returns all active magasin locations (full rows).
 */
export async function getMagasinLocations(client?: any): Promise<MagasinLocation[]> {
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT id, code, nom, est_principal
     FROM stock_locations
     WHERE ${MAGASIN_SCOPE_SQL_STANDALONE}
     ORDER BY est_principal DESC, id ASC`
  );
  return rows;
}

/**
 * Returns the default magasin location id (principal magasin if set,
 * otherwise the first active magasin by id). Throws if no magasin exists.
 */
export async function getDefaultMagasinLocationId(client?: any): Promise<number> {
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT id FROM stock_locations
     WHERE ${MAGASIN_SCOPE_SQL_STANDALONE}
     ORDER BY est_principal DESC, id ASC
     LIMIT 1`
  );
  if (rows.length === 0) {
    throw new Error('Aucun magasin actif configuré pour les opérations de vente');
  }
  return Number(rows[0].id);
}

/**
 * Returns true iff the given location_id refers to an active magasin.
 * Used by write-path validation in factures/devis.
 */
export async function isMagasinLocationId(
  locationId: number | null | undefined,
  client?: any,
): Promise<boolean> {
  if (locationId === null || locationId === undefined) return false;
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT 1 FROM stock_locations
     WHERE id = $1 AND ${MAGASIN_SCOPE_SQL_STANDALONE}
     LIMIT 1`,
    [locationId],
  );
  return rows.length > 0;
}

// ============================================================================
// Lot 13-D1 : chacun vend dans sa boutique.
//
// Avant : le vendeur affecté à Yopougon vendait sur la boutique principale
// (sélecteur à l'écran, et le serveur prenait le site principal quand rien
// n'était envoyé), et l'argent tombait dans le tiroir d'une autre boutique.
// Désormais : un vendeur ou un caissier vend dans les boutiques où il est
// affecté (`user_location_roles`, lot 13-C), sa boutique par défaut d'abord ;
// le gérant et l'admin partout. Seule tolérance : sans aucune affectation,
// avec une seule boutique active, il y vend (« un magasin : rien à régler »).
// ============================================================================

export interface ActeurVente {
  id: number;
  role?: string | null;
}

export interface BoutiqueVente extends MagasinLocation {
  /** Boutique par défaut de l'utilisateur. */
  est_defaut: boolean;
}

const ROLES_PARTOUT = ['admin', 'manager'];

/** Décision pure (testée seule) : les boutiques où l'acteur vend. */
export function choisirBoutiquesDeVente(p: {
  partout: boolean;
  actives: Array<BoutiqueVente & { affectee: boolean }>;
  aDesAffectations: boolean;
}): BoutiqueVente[] {
  const sans = ({ affectee: _a, ...b }: BoutiqueVente & { affectee: boolean }): BoutiqueVente => b;
  if (p.partout) return p.actives.map(sans);
  const affectees = p.actives.filter((b) => b.affectee);
  if (affectees.length > 0) return affectees.map(sans);
  if (!p.aDesAffectations && p.actives.length === 1) return p.actives.map(sans);
  return [];
}

/** Rôle d'un utilisateur, lu en base (le service n'a pas toujours `req`). */
export async function acteurDe(userId: number, client?: any): Promise<ActeurVente> {
  const runner = client || pool;
  const { rows } = await runner.query(
    'SELECT r.nom AS role FROM utilisateurs u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1',
    [userId]
  );
  return { id: userId, role: rows[0]?.role ?? null };
}

/**
 * Les boutiques où l'acteur vend et encaisse, sa boutique par défaut en tête,
 * puis la principale.
 */
export async function boutiquesDeVente(acteur: ActeurVente, client?: any): Promise<BoutiqueVente[]> {
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT sl.id, sl.code, sl.nom, sl.est_principal,
            COALESCE(ulr.est_defaut, false) AS est_defaut,
            (ulr.id IS NOT NULL) AS affectee,
            EXISTS (SELECT 1 FROM user_location_roles x WHERE x.utilisateur_id = $1) AS a_des_affectations
       FROM stock_locations sl
       LEFT JOIN user_location_roles ulr ON ulr.location_id = sl.id AND ulr.utilisateur_id = $1
      WHERE ${MAGASIN_SCOPE_SQL}
      ORDER BY COALESCE(ulr.est_defaut, false) DESC, sl.est_principal DESC, sl.id ASC`,
    [acteur.id]
  );
  return choisirBoutiquesDeVente({
    partout: !!acteur.role && ROLES_PARTOUT.includes(acteur.role),
    actives: rows.map((r: any) => ({ ...r, id: Number(r.id) })),
    aDesAffectations: rows[0]?.a_des_affectations ?? (await aDesAffectations(acteur.id, runner)),
  });
}

async function aDesAffectations(userId: number, runner: any): Promise<boolean> {
  const { rows } = await runner.query('SELECT 1 FROM user_location_roles WHERE utilisateur_id = $1 LIMIT 1', [userId]);
  return rows.length > 0;
}

export async function refusHorsBoutique(locationId: number, boutiques: BoutiqueVente[], runner: any): Promise<Error> {
  if (boutiques.length === 0) {
    return businessErrorLocal(
      403,
      'Vous n’êtes affecté à aucune boutique : l’administrateur l’indique sur votre fiche (Utilisateurs).',
      'AUCUNE_BOUTIQUE'
    );
  }
  const { rows } = await runner.query('SELECT nom FROM stock_locations WHERE id = $1', [locationId]);
  const nom = rows[0]?.nom ?? 'cet emplacement';
  return businessErrorLocal(
    403,
    `Vous n’êtes pas affecté à ${nom} : vous vendez à ${boutiques.map((b) => b.nom).join(', ')}.`,
    'HORS_AFFECTATION'
  );
}

function businessErrorLocal(statusCode: number, message: string, code: string): Error {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Lot 05-C/2 : l'emplacement « Défectueux » d'une boutique ne vend ni ne
 * livre, pour personne — admin et gérant compris (422 EMPLACEMENT_DEFECTUEUX).
 */
export async function refuserEmplacementDefectueux(
  locationId: number | null | undefined,
  client?: any
): Promise<void> {
  if (locationId === null || locationId === undefined) return;
  const runner = client || pool;
  const { rows } = await runner.query(
    `SELECT nom FROM stock_locations WHERE id = $1 AND location_type = 'defectueux'`,
    [locationId]
  );
  if (rows.length > 0) {
    throw businessErrorLocal(
      422,
      `« ${rows[0].nom} » ne vend pas : ses articles sont hors de la vente.`,
      'EMPLACEMENT_DEFECTUEUX'
    );
  }
}

/**
 * Lot 13-D1 : refuse (403) d'agir sur une pièce d'une boutique où l'acteur ne
 * vend pas — confirmer, livrer, facturer, modifier, rendre. Sans acteur
 * (conversion interne) : rien n'est vérifié. Un emplacement absent vaut la
 * boutique principale (ancien bon de livraison sans emplacement).
 */
export async function exigerBoutiqueDeVente(
  userId: number | null | undefined,
  locationId: number | null | undefined,
  client?: any
): Promise<void> {
  if (!userId) return;
  const runner = client || pool;
  await refuserEmplacementDefectueux(locationId, runner);
  const acteur = await acteurDe(userId, runner);
  if (acteur.role && ROLES_PARTOUT.includes(acteur.role)) return;
  const cible = locationId ?? (await getDefaultMagasinLocationId(runner));
  const boutiques = await boutiquesDeVente(acteur, runner);
  if (!boutiques.some((b) => b.id === Number(cible))) throw await refusHorsBoutique(Number(cible), boutiques, runner);
}

/**
 * Validates that locationId is a magasin and returns it; otherwise resolves
 * to the default magasin. Throws with French message if neither works.
 *
 * Lot 13-D1 : avec un acteur, l'emplacement demandé doit être une de ses
 * boutiques (403 sinon) et, sans emplacement, c'est sa boutique par défaut —
 * plus la principale. Sans acteur : comportement d'avant (appels internes).
 *
 * Use this from factures/devis create/update paths only.
 */
export async function resolveSalesLocationId(
  locationId: number | null | undefined,
  client?: any,
  acteur?: ActeurVente | null,
): Promise<number> {
  if (locationId !== null && locationId !== undefined) {
    const ok = await isMagasinLocationId(locationId, client);
    if (!ok) {
      await refuserEmplacementDefectueux(locationId, client);
      const err: any = new Error(SALES_DEPOT_ERROR_MESSAGE);
      err.statusCode = 422;
      err.code = 'SALES_DEPOT_LOCATION';
      throw err;
    }
    if (acteur) {
      const boutiques = await boutiquesDeVente(acteur, client);
      if (!boutiques.some((b) => b.id === Number(locationId))) {
        throw await refusHorsBoutique(Number(locationId), boutiques, client || pool);
      }
    }
    return Number(locationId);
  }
  if (acteur) {
    const boutiques = await boutiquesDeVente(acteur, client);
    if (boutiques.length > 0) return boutiques[0].id;
    if (!(acteur.role && ROLES_PARTOUT.includes(acteur.role))) {
      throw await refusHorsBoutique(0, boutiques, client || pool);
    }
  }
  return getDefaultMagasinLocationId(client);
}

/**
 * For a list of {produit_id, location_id?} line items, returns indices that
 * reference a non-magasin (dépôt) stock row. Used to validate write payloads.
 *
 * Lines without an explicit location_id are validated against the resolved
 * sales location (passed as fallbackMagasinId).
 */
export async function findOffendingDepotLines(
  lines: Array<{ produit_id: number; location_id?: number | null }>,
  fallbackMagasinId: number,
  client?: any,
): Promise<Array<{ index: number; produit_id: number; reason: string }>> {
  const offending: Array<{ index: number; produit_id: number; reason: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const locId =
      ln.location_id === null || ln.location_id === undefined
        ? fallbackMagasinId
        : Number(ln.location_id);
    const ok = await isMagasinLocationId(locId, client);
    if (!ok) {
      offending.push({
        index: i,
        produit_id: Number(ln.produit_id),
        reason: 'depot_location',
      });
    }
  }
  return offending;
}

/**
 * Returns a SELECT query (and param array) producing the magasin-only stock view
 * for the products picker on Ventes pages.
 *
 * Result columns:
 *   id, reference, nom, code_barre, description, categorie, prix_achat, prix_vente,
 *   stock (SUM across magasin locations only), stock_min, created_at, updated_at
 *
 * Caller is responsible for adding ORDER BY / LIMIT / OFFSET / extra filters.
 *
 * @param search optional substring on nom or reference, or an exact code_barre (scanner input)
 * @param categorie optional categorie filter
 */
export function buildMagasinProductsQuery(opts: {
  search?: string;
  categorie?: string;
  locationId?: number;
}): { sql: string; params: any[] } {
  const params: any[] = [];
  let where = `p.deleted_at IS NULL`;
  let join = `
    LEFT JOIN stock_par_location spl ON spl.produit_id = p.id
    LEFT JOIN stock_locations sl ON sl.id = spl.location_id AND ${MAGASIN_SCOPE_SQL}
  `;

  if (opts.locationId !== undefined) {
    params.push(opts.locationId);
    join = `
      LEFT JOIN stock_par_location spl ON spl.produit_id = p.id AND spl.location_id = $${params.length}
      LEFT JOIN stock_locations sl ON sl.id = spl.location_id AND ${MAGASIN_SCOPE_SQL}
    `;
    where += ` AND $${params.length} IN (SELECT id FROM stock_locations WHERE ${MAGASIN_SCOPE_SQL_STANDALONE})`;
  }

  if (opts.search) {
    params.push(`%${opts.search}%`);
    const sIdx = params.length;
    params.push(opts.search);
    where += ` AND (p.nom ILIKE $${sIdx} OR p.reference ILIKE $${sIdx} OR COALESCE(p.code_barre,'') = $${params.length})`;
  }
  if (opts.categorie) {
    params.push(opts.categorie);
    where += ` AND p.categorie = $${params.length}`;
  }

  // SUM only counts joined rows where sl matched the magasin predicate, so dépôt rows are excluded.
  const sql = `
    SELECT
      p.id, p.reference, p.nom, p.code_barre, p.description, p.categorie,
      p.prix_achat, p.prix_vente,
      COALESCE(SUM(CASE WHEN sl.id IS NOT NULL THEN spl.quantite ELSE 0 END), 0) AS stock,
      p.stock_min, p.created_at, p.updated_at
    FROM produits p
    ${join}
    WHERE ${where}
    GROUP BY p.id
  `;

  return { sql, params };
}
