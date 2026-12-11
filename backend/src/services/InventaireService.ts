import type { Request } from 'express';
import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { applyStockMovement, declarerActeur } from './StockCostingService';
import { generateDocumentNumber } from './NumberingService';

/**
 * Inventaire physique (migration 111).
 *
 * Une session de comptage par emplacement : la feuille est créée avec les
 * produits que le système croit en stock, on compte (saisie ou scan), puis la
 * validation passe tous les écarts en mouvements « ajustement » dans UNE
 * transaction, par la même primitive que les ajustements manuels
 * (`applyStockMovement` : verrou de la ligne de stock, CMP pondéré à l'entrée,
 * mouvement d'historique).
 *
 * Écart = quantité comptée − stock du système AU MOMENT DU COMPTAGE de la
 * ligne. Il est appliqué en delta au stock courant : une vente passée entre le
 * comptage et la validation n'est ni perdue ni comptée deux fois.
 *
 * Comme un ajustement manuel, la validation ne passe aucune écriture
 * comptable : la valeur de l'écart est restituée, pas comptabilisée.
 *
 * Qui voit quoi :
 *  - gérant / admin : tout, y compris la valeur des écarts ;
 *  - compteurs (dépôt, magasin) : jamais de coût ni de valeur ; pendant un
 *    comptage « à l'aveugle », ni le stock théorique ni l'écart — on compte ce
 *    qu'on voit, pas ce que l'écran annonce.
 */

export type InventaireStatut = 'en_cours' | 'valide' | 'annule';
export type FiltreLignes = 'tous' | 'a_compter' | 'comptes' | 'ecarts';

const MANAGER_ROLES = new Set(['admin', 'manager']);

/** Le rôle voit-il coûts et valeurs d'écart ? */
export function voitValeurs(role?: string | null): boolean {
  return MANAGER_ROLES.has(role ?? '');
}

/** Le rôle voit-il le stock théorique et les écarts de cet inventaire ? */
export function voitEcarts(role: string | null | undefined, comptageAveugle: boolean, statut: InventaireStatut): boolean {
  if (voitValeurs(role)) return true;
  // Une fois l'inventaire clôturé, il n'y a plus rien à influencer.
  return !comptageAveugle || statut !== 'en_cours';
}

/**
 * Stock du système d'un produit `p` à l'emplacement donné : sa ligne
 * `stock_par_location`, 0 sans ligne (lot 10-A : plus de stock « legacy »).
 */
const stockCourantSql = (locationParam: string) => `
  COALESCE(
    (SELECT spl.quantite FROM stock_par_location spl
      WHERE spl.produit_id = p.id AND spl.location_id = ${locationParam}),
    0
  )`;

/** Coût unitaire retenu pour valoriser l'écart : CMP de l'emplacement, sinon prix d'achat. */
const coutUnitaireSql = (locationParam: string) => `
  COALESCE(
    (SELECT NULLIF(spl.cmp, 0) FROM stock_par_location spl
      WHERE spl.produit_id = p.id AND spl.location_id = ${locationParam}),
    p.prix_achat,
    0
  )`;

const AGREGATS_SQL = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS nb_lignes,
           COUNT(l.quantite_comptee)::int AS nb_comptees,
           (COUNT(*) FILTER (
              WHERE l.quantite_comptee IS NOT NULL AND l.quantite_comptee <> l.quantite_theorique
            ))::int AS nb_ecarts,
           COALESCE(SUM(GREATEST(l.quantite_comptee - l.quantite_theorique, 0)), 0)::int AS unites_en_plus,
           COALESCE(SUM(GREATEST(l.quantite_theorique - l.quantite_comptee, 0)), 0)::int AS unites_en_moins,
           COALESCE(SUM(e.valeur), 0)::numeric(15,2) AS valeur_ecart,
           COALESCE(SUM(e.valeur) FILTER (WHERE e.valeur < 0), 0)::numeric(15,2) AS valeur_manquants,
           COALESCE(SUM(e.valeur) FILTER (WHERE e.valeur > 0), 0)::numeric(15,2) AS valeur_surplus
    FROM inventaire_lignes l
    -- Lot 12-F : une ligne validée vaut son mouvement (coût figé, lot 15-C) —
    -- l'en-tête dit alors ce que dit le rapport « Pertes et écarts » ; avant
    -- la validation, l'écart au coût de la feuille.
    LEFT JOIN mouvements_stock m ON m.id = l.mouvement_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(m.valeur, (l.quantite_comptee - l.quantite_theorique) * l.cmp) AS valeur
    ) e
    WHERE l.inventaire_id = i.id
  ) agg ON true`;

const ENTETE_SQL = `
  SELECT i.id, i.numero, i.location_id, sl.nom AS location_nom, sl.location_type,
         i.statut, i.categorie, i.comptage_aveugle, i.notes,
         i.created_at, i.date_validation,
         COALESCE(uc.nom_complet, uc.username) AS cree_par_nom,
         COALESCE(uv.nom_complet, uv.username) AS valide_par_nom,
         agg.nb_lignes, agg.nb_comptees, agg.nb_ecarts,
         agg.unites_en_plus, agg.unites_en_moins, agg.valeur_ecart,
         agg.valeur_manquants, agg.valeur_surplus
  FROM inventaires i
  JOIN stock_locations sl ON sl.id = i.location_id
  LEFT JOIN utilisateurs uc ON uc.id = i.cree_par
  LEFT JOIN utilisateurs uv ON uv.id = i.valide_par
  ${AGREGATS_SQL}`;

/**
 * Lot 12-C : quantité de chaque compteur d'une ligne = sa dernière saisie
 * (`fixer`, 0 s'il n'en a pas) + ses ajouts qui la suivent. `ligne` est une
 * expression SQL (paramètre ou colonne).
 */
const COMPTEURS_SQL = (ligne: string) => `
  SELECT pc.utilisateur_id,
         (COALESCE((SELECT c.quantite FROM inventaire_comptages c WHERE c.id = pc.derniere_saisie), 0)
          + COALESCE((SELECT SUM(c.quantite) FROM inventaire_comptages c
                       WHERE c.ligne_id = ${ligne} AND c.mode = 'ajouter'
                         AND c.utilisateur_id IS NOT DISTINCT FROM pc.utilisateur_id
                         AND c.id > COALESCE(pc.derniere_saisie, 0)), 0))::int AS quantite,
         pc.dernier_geste
  FROM (
    SELECT c.utilisateur_id,
           MAX(c.id) FILTER (WHERE c.mode = 'fixer') AS derniere_saisie,
           MAX(c.cree_le) AS dernier_geste
    FROM inventaire_comptages c
    WHERE c.ligne_id = ${ligne}
    GROUP BY c.utilisateur_id
  ) pc`;

/** Détail par compteur (gérant) et part de l'utilisateur courant, pour la ligne `l`. */
const DETAIL_COMPTEURS_SQL = (userParam: string) => `
  (SELECT json_agg(json_build_object(
            'utilisateur_id', t.utilisateur_id,
            'nom', COALESCE(u.nom_complet, u.username, 'Compte supprimé'),
            'quantite', t.quantite) ORDER BY t.dernier_geste)
     FROM (${COMPTEURS_SQL('l.id')}) t
     LEFT JOIN utilisateurs u ON u.id = t.utilisateur_id) AS compteurs,
  (SELECT t.quantite FROM (${COMPTEURS_SQL('l.id')}) t
    WHERE t.utilisateur_id IS NOT DISTINCT FROM ${userParam}::int) AS mon_comptage`;

const CLES_ECART = ['nb_ecarts', 'unites_en_plus', 'unites_en_moins', 'quantite_theorique', 'ecart', 'ecart_applique'] as const;
const CLES_VALEUR = ['valeur_ecart', 'valeur_manquants', 'valeur_surplus', 'cmp'] as const;
/** Lot 12-C : qui a compté combien — réservé au gérant (comme les valeurs). */
const CLES_GERANT = ['compteurs'] as const;

/** Retire d'une ligne ou d'un en-tête ce que le rôle ne doit pas voir. */
function pourRole<T extends Record<string, any>>(
  row: T,
  role: string | null | undefined,
  comptageAveugle: boolean,
  statut: InventaireStatut
): T {
  const out: Record<string, any> = { ...row };
  if (!voitValeurs(role)) for (const k of [...CLES_VALEUR, ...CLES_GERANT]) delete out[k];
  if (!voitEcarts(role, comptageAveugle, statut)) for (const k of CLES_ECART) delete out[k];
  return out as T;
}

function numerique<T extends Record<string, any>>(row: T): T {
  for (const cle of ['valeur_ecart', 'valeur_manquants', 'valeur_surplus'] as const) {
    if (row && row[cle] !== undefined && row[cle] !== null) (row as any)[cle] = Number(row[cle]);
  }
  if (row && row.cmp !== undefined && row.cmp !== null) (row as any).cmp = Number(row.cmp);
  return row;
}

export interface CreateInventaireInput {
  location_id: number;
  categorie?: string | null;
  comptage_aveugle?: boolean;
  notes?: string | null;
  cree_par?: number;
  req?: Request;
}

export interface CompterInput {
  produit_id?: number;
  /** Code-barres ou référence, tel que scanné ou saisi. */
  code?: string;
  quantite: number;
  /**
   * `fixer` remplace la saisie de CE compteur (pas celle des autres) ;
   * `ajouter` l'incrémente (scan unité par unité). Lot 12-C.
   */
  mode: 'fixer' | 'ajouter';
  /** Clé du geste (lots 29-B, 12-C) : renvoyée, elle rend le même résultat sans recompter. */
  cle_client?: string;
}

export interface ValidationResult {
  id: number;
  numero: string;
  lignes_ajustees: number;
  unites_en_plus: number;
  unites_en_moins: number;
  valeur_ecart: number;
  /**
   * Lot 12-B : valeur des unités manquantes (≤ 0) et des surplus (≥ 0). Lot 12-F :
   * celle des mouvements écrits (coût figé, lot 15-C), comme l'en-tête et le
   * rapport « Pertes et écarts ».
   */
  valeur_manquants: number;
  valeur_surplus: number;
  /** Ce que « Les sortir du stock » sort (ou sortirait) : lignes, unités, valeur. */
  sortie_non_comptes: { lignes: number; unites: number; valeur: number };
  /** Plus ancienne date de comptage encore retenue, `null` si rien n'est compté. */
  plus_ancien_comptage: string | null;
}

/** Lot 12-B : la validation calculée puis annulée, avec tous les produits à recompter. */
export interface ApercuValidation extends ValidationResult {
  non_comptes: 'ignorer' | 'zero';
  a_recompter: ProduitARecompter[];
}

export interface ProduitARecompter {
  produit_id: number;
  reference: string;
  nom: string;
}

const INTROUVABLE = 'Inventaire introuvable.';
const CLOTURE = 'Cet inventaire est clôturé : il n’accepte plus de modification.';

export class InventaireService {
  /** Liste paginée, la plus récente d'abord. */
  async getAll(
    options: { search?: string; statut?: string; location_id?: number; page?: number; limit?: number },
    role?: string | null
  ): Promise<{ data: any[]; total: number }> {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 20));

    let where = ' WHERE 1=1';
    const params: any[] = [];

    if (options.statut) {
      params.push(options.statut);
      where += ` AND i.statut = $${params.length}`;
    }
    if (options.location_id) {
      params.push(options.location_id);
      where += ` AND i.location_id = $${params.length}`;
    }
    for (const word of (options.search ?? '').trim().split(/\s+/).filter(Boolean)) {
      params.push(`%${word}%`);
      const p = `$${params.length}`;
      where += ` AND (i.numero ILIKE ${p} OR sl.nom ILIKE ${p} OR COALESCE(sl.code, '') ILIKE ${p}
                  OR COALESCE(i.categorie, '') ILIKE ${p})`;
    }

    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `${ENTETE_SQL} ${where}
         ORDER BY i.created_at DESC, i.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page - 1) * limit]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM inventaires i JOIN stock_locations sl ON sl.id = i.location_id ${where}`,
        params
      ),
    ]);

    return {
      data: rows.map((r) => pourRole(numerique(r), role, r.comptage_aveugle, r.statut)),
      total: countRows[0].total,
    };
  }

  /** En-tête et synthèse d'un inventaire (sans ses lignes — voir getLignes). */
  async getById(id: number, role?: string | null): Promise<any | null> {
    const { rows } = await pool.query(`${ENTETE_SQL} WHERE i.id = $1`, [id]);
    if (!rows[0]) return null;
    const row = numerique(rows[0]);
    return {
      ...pourRole(row, role, row.comptage_aveugle, row.statut),
      voit_ecarts: voitEcarts(role, row.comptage_aveugle, row.statut),
      voit_valeurs: voitValeurs(role),
    };
  }

  /** Lignes paginées côté serveur : une feuille peut porter plusieurs milliers de produits. */
  async getLignes(
    id: number,
    options: { search?: string; filtre?: FiltreLignes; page?: number; limit?: number },
    role?: string | null,
    userId?: number | null
  ): Promise<{ data: any[]; total: number } | null> {
    const { rows: invRows } = await pool.query(
      'SELECT statut, comptage_aveugle FROM inventaires WHERE id = $1',
      [id]
    );
    if (!invRows[0]) return null;
    const { statut, comptage_aveugle } = invRows[0];
    const ecartsVisibles = voitEcarts(role, comptage_aveugle, statut);

    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 50));
    const filtre: FiltreLignes = options.filtre ?? 'tous';

    if (filtre === 'ecarts' && !ecartsVisibles) {
      throw businessError(403, 'Pendant un comptage à l’aveugle, les écarts sont réservés au gérant.');
    }

    let where = ' WHERE l.inventaire_id = $1';
    const params: any[] = [id];

    if (filtre === 'a_compter') where += ' AND l.quantite_comptee IS NULL';
    if (filtre === 'comptes') where += ' AND l.quantite_comptee IS NOT NULL';
    if (filtre === 'ecarts') {
      where += ' AND l.quantite_comptee IS NOT NULL AND l.quantite_comptee <> l.quantite_theorique';
    }
    for (const word of (options.search ?? '').trim().split(/\s+/).filter(Boolean)) {
      params.push(`%${word}%`);
      const p = `$${params.length}`;
      where += ` AND (p.nom ILIKE ${p} OR p.reference ILIKE ${p} OR COALESCE(p.code_barre, '') ILIKE ${p})`;
    }

    // Les écarts : les plus gros d'abord. Sinon l'ordre de la feuille (nom).
    const orderBy =
      filtre === 'ecarts'
        ? 'ABS(l.quantite_comptee - l.quantite_theorique) DESC, p.nom ASC, l.id ASC'
        : 'p.nom ASC, l.id ASC';

    const from = `FROM inventaire_lignes l
                  JOIN produits p ON p.id = l.produit_id
                  LEFT JOIN utilisateurs u ON u.id = l.compte_par`;

    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(
        `SELECT l.id, l.produit_id, p.nom AS produit_nom, p.reference, p.code_barre, p.categorie,
                l.quantite_theorique, l.quantite_comptee,
                (l.quantite_comptee - l.quantite_theorique) AS ecart,
                l.cmp,
                -- Lot 12-F : une ligne validée vaut son mouvement (coût figé), comme l'en-tête.
                COALESCE((SELECT m.valeur FROM mouvements_stock m WHERE m.id = l.mouvement_id),
                         ((l.quantite_comptee - l.quantite_theorique) * l.cmp))::numeric(15,2) AS valeur_ecart,
                l.ecart_applique, l.compte_le,
                COALESCE(u.nom_complet, u.username) AS compte_par_nom,
                ${DETAIL_COMPTEURS_SQL(`$${params.length + 3}`)}
         ${from} ${where}
         ORDER BY ${orderBy}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page - 1) * limit, userId ?? null]
      ),
      pool.query(`SELECT COUNT(*)::int AS total ${from} ${where}`, params),
    ]);

    return {
      data: rows.map((r) => pourRole(numerique(r), role, comptage_aveugle, statut)),
      total: countRows[0].total,
    };
  }

  /**
   * Ouvre un inventaire : la feuille reçoit chaque produit que le système
   * croit en stock à cet emplacement (dans la catégorie, si elle est donnée).
   * Un produit trouvé en rayon mais absent de la feuille s'y ajoute au
   * comptage.
   */
  async create(input: CreateInventaireInput): Promise<{ id: number; numero: string; nb_lignes: number }> {
    const categorie = input.categorie?.trim() || null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: locRows } = await client.query(
        'SELECT id, nom FROM stock_locations WHERE id = $1 AND actif = true',
        [input.location_id]
      );
      if (!locRows[0]) {
        throw businessError(422, 'Cet emplacement n’existe pas ou n’est plus actif.');
      }

      const { rows: ouverts } = await client.query(
        `SELECT numero FROM inventaires WHERE location_id = $1 AND statut = 'en_cours'`,
        [input.location_id]
      );
      if (ouverts[0]) {
        throw businessError(
          409,
          `Un inventaire est déjà en cours à ${locRows[0].nom} (${ouverts[0].numero}) : validez-le ou annulez-le d’abord.`,
          'INVENTAIRE_EN_COURS'
        );
      }

      const numero = await generateDocumentNumber('inventaire', client);

      const { rows: invRows } = await client.query(
        `INSERT INTO inventaires (numero, location_id, categorie, comptage_aveugle, notes, cree_par)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          numero,
          input.location_id,
          categorie,
          input.comptage_aveugle ?? true,
          input.notes?.trim() || null,
          input.cree_par ?? null,
        ]
      );
      const id = Number(invRows[0].id);

      const { rowCount } = await client.query(
        `INSERT INTO inventaire_lignes (inventaire_id, produit_id, quantite_theorique, cmp)
         SELECT $1, p.id, spl.quantite, COALESCE(NULLIF(spl.cmp, 0), p.prix_achat, 0)
         FROM stock_par_location spl
         JOIN produits p ON p.id = spl.produit_id
         WHERE spl.location_id = $2
           AND spl.quantite > 0
           AND p.deleted_at IS NULL
           AND ($3::text IS NULL OR p.categorie = $3::text)`,
        [id, input.location_id, categorie]
      );

      // Trace dans la transaction : un ROLLBACK l'efface avec l'inventaire.
      await AuditService.trace(client, {
        userId: input.cree_par,
        action: 'create',
        table: 'inventaires',
        recordId: id,
        documentNumero: numero,
        magasinId: await magasinDeLocation(client, input.location_id),
        req: input.req,
        apres: { numero, location_id: input.location_id, categorie, nb_lignes: rowCount ?? 0 },
      });

      await client.query('COMMIT');
      logger.info({ inventaireId: id, numero }, 'Inventaire ouvert');

      return { id, numero, nb_lignes: rowCount ?? 0 };
    } catch (error: any) {
      await client.query('ROLLBACK');
      // Deux ouvertures simultanées : l'index unique partiel tranche.
      if (error?.code === '23505' && error?.constraint === 'uq_inventaires_en_cours_par_emplacement') {
        throw businessError(409, 'Un inventaire est déjà en cours à cet emplacement.', 'INVENTAIRE_EN_COURS');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /** Verrouille l'inventaire et vérifie qu'il est encore ouvert. */
  private async ouvertOuErreur(
    client: PoolClient,
    id: number,
    lock: 'FOR SHARE' | 'FOR UPDATE'
  ): Promise<{
    id: number;
    numero: string;
    location_id: number;
    categorie: string | null;
    comptage_aveugle: boolean;
    statut: InventaireStatut;
  }> {
    const { rows } = await client.query(
      `SELECT id, numero, location_id, categorie, comptage_aveugle, statut FROM inventaires WHERE id = $1 ${lock}`,
      [id]
    );
    if (!rows[0]) throw businessError(404, INTROUVABLE);
    if (rows[0].statut !== 'en_cours') throw businessError(409, CLOTURE, 'INVENTAIRE_CLOTURE');
    return rows[0];
  }

  /**
   * Enregistre un comptage. Le produit est désigné par son id (saisie dans la
   * feuille) ou par un code scanné (code-barres exact, sinon référence). Un
   * produit absent de la feuille y est ajouté — pour un inventaire tournant,
   * seulement s'il est de sa catégorie (422 `PRODUIT_HORS_CATEGORIE` sinon).
   *
   * Plusieurs compteurs peuvent travailler en même temps (verrou partagé sur
   * l'inventaire, l'upsert sérialise les scans d'un même produit) ; la
   * validation, elle, attend la fin des comptages en cours.
   */
  async compter(id: number, input: CompterInput, userId?: number, role?: string | null): Promise<any> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inv = await this.ouvertOuErreur(client, id, 'FOR SHARE');

      // Lots 29-B / 12-C : ce geste a déjà été compté (renvoi après coupure).
      if (input.cle_client) {
        const { rows: deja } = await client.query(
          'SELECT 1 FROM inventaire_comptages WHERE cle_client = $1',
          [input.cle_client]
        );
        if (deja.length > 0) {
          await client.query('ROLLBACK');
          return this.rejouerCle(id, input.cle_client, userId, role);
        }
      }

      let produit:
        | { id: number; nom: string; reference: string; code_barre: string | null; categorie: string | null }
        | undefined;
      if (input.produit_id) {
        const { rows } = await client.query(
          'SELECT id, nom, reference, code_barre, categorie FROM produits WHERE id = $1 AND deleted_at IS NULL',
          [input.produit_id]
        );
        produit = rows[0];
        if (!produit) throw businessError(422, 'Ce produit n’existe plus.');
      } else {
        const code = (input.code ?? '').trim();
        const { rows } = await client.query(
          `SELECT id, nom, reference, code_barre, categorie FROM produits
           WHERE deleted_at IS NULL AND (code_barre = $1 OR UPPER(reference) = UPPER($1))
           ORDER BY (code_barre = $1) DESC, id ASC
           LIMIT 1`,
          [code]
        );
        produit = rows[0];
        if (!produit) {
          // 422 et non 404 : l'inventaire existe, c'est le code saisi qui ne correspond à rien
          // (le client remplace tout 404 par un message générique).
          throw businessError(422, `Aucun produit ne porte le code « ${code} ».`, 'PRODUIT_INCONNU');
        }
      }

      const { rows: avant } = await client.query(
        'SELECT 1 FROM inventaire_lignes WHERE inventaire_id = $1 AND produit_id = $2',
        [id, produit.id]
      );

      // Lot 2 : un inventaire tournant ne compte que sa catégorie. Un produit
      // d'une autre catégorie entrait dans la feuille : jamais compté ensuite,
      // « Les sortir du stock » le vidait à la validation. Même règle que la
      // feuille à l'ouverture (catégorie exacte) ; une ligne déjà sur la feuille
      // (catégorie changée depuis) reste à compter.
      if (inv.categorie && avant.length === 0 && produit.categorie !== inv.categorie) {
        throw businessError(
          422,
          `« ${produit.nom} » ${produit.categorie ? `est de la catégorie « ${produit.categorie} »` : 'n’a pas de catégorie'} : ` +
            `cet inventaire ne compte que « ${inv.categorie} ». Comptez-le dans l’inventaire de sa catégorie ou de tout l’emplacement.`,
          'PRODUIT_HORS_CATEGORIE',
          { produit_id: Number(produit.id), categorie_produit: produit.categorie, categorie_inventaire: inv.categorie }
        );
      }

      const { rows: stockRows } = await client.query(
        `SELECT ${stockCourantSql('$2')} AS stock, ${coutUnitaireSql('$2')} AS cout
         FROM produits p WHERE p.id = $1`,
        [produit.id, inv.location_id]
      );
      const stock = Number(stockRows[0].stock);
      const cout = Number(stockRows[0].cout);

      // La ligne (verrouillée par l'upsert : les comptages d'un même produit
      // se suivent), puis le geste, puis le recalcul — une transaction.
      const { rows: ligneRows } = await client.query(
        `INSERT INTO inventaire_lignes
           (inventaire_id, produit_id, quantite_theorique, cmp, compte_par, compte_le)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         ON CONFLICT (inventaire_id, produit_id) DO UPDATE SET
           quantite_theorique = EXCLUDED.quantite_theorique,
           cmp = EXCLUDED.cmp,
           compte_par = EXCLUDED.compte_par,
           compte_le = CURRENT_TIMESTAMP
         RETURNING id`,
        [id, produit.id, stock, cout, userId ?? null]
      );
      const ligneId: number = ligneRows[0].id;

      const { rows: geste } = await client.query(
        `INSERT INTO inventaire_comptages (ligne_id, utilisateur_id, quantite, mode, cle_client)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (cle_client) WHERE cle_client IS NOT NULL DO NOTHING
         RETURNING id`,
        [ligneId, userId ?? null, input.quantite, input.mode, input.cle_client ?? null]
      );
      if (geste.length === 0) {
        // Même clé arrivée en même temps (le navigateur renvoie la requête) :
        // l'autre envoi a compté. On n'écrit rien et on rend son résultat.
        await client.query('ROLLBACK');
        return this.rejouerCle(id, input.cle_client!, userId, role);
      }

      await this.recalculerLigne(client, ligneId);
      const ligne = await this.lireLigne(client, ligneId, userId);
      await client.query('COMMIT');

      return pourRole(
        { ...ligne, ajoutee_a_la_feuille: avant.length === 0, deja_compte: false },
        role,
        inv.comptage_aveugle,
        inv.statut
      );
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 12-C : efface le comptage d'UN compteur sur une ligne (le sien, ou
   * celui qu'un gérant désigne). Sans autre compteur, la ligne redevient
   * « à compter ».
   */
  async effacerComptage(id: number, ligneId: number, utilisateurId: number | null): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await this.ouvertOuErreur(client, id, 'FOR SHARE');
      const { rows } = await client.query(
        'SELECT id FROM inventaire_lignes WHERE id = $1 AND inventaire_id = $2 FOR UPDATE',
        [ligneId, id]
      );
      if (rows.length === 0) throw businessError(404, 'Cette ligne n’appartient pas à cet inventaire.');
      await client.query(
        'DELETE FROM inventaire_comptages WHERE ligne_id = $1 AND utilisateur_id IS NOT DISTINCT FROM $2::int',
        [ligneId, utilisateurId]
      );
      await this.recalculerLigne(client, ligneId);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 12-C : quantité comptée = somme des compteurs ; auteur et heure du
   * dernier geste. Sans geste, la ligne redevient « à compter ».
   */
  private async recalculerLigne(client: PoolClient, ligneId: number): Promise<void> {
    await client.query(
      `UPDATE inventaire_lignes l SET
         quantite_comptee = t.total,
         compte_par = CASE WHEN t.total IS NULL THEN NULL ELSE d.utilisateur_id END,
         compte_le = CASE WHEN t.total IS NULL THEN NULL ELSE d.cree_le END
       FROM (SELECT SUM(quantite)::int AS total FROM (${COMPTEURS_SQL('$1')}) x) t
       LEFT JOIN LATERAL (
         SELECT c.utilisateur_id, c.cree_le FROM inventaire_comptages c
         WHERE c.ligne_id = $1 ORDER BY c.id DESC LIMIT 1
       ) d ON true
       WHERE l.id = $1`,
      [ligneId]
    );
  }

  /** Une ligne telle que la renvoie un comptage. */
  private async lireLigne(db: PoolClient | typeof pool, ligneId: number, userId?: number | null): Promise<any> {
    const { rows } = await db.query(
      `SELECT l.id, l.produit_id, l.quantite_theorique, l.quantite_comptee,
              (l.quantite_comptee - l.quantite_theorique) AS ecart, l.cmp, l.compte_le,
              p.nom AS produit_nom, p.reference, p.code_barre,
              ${DETAIL_COMPTEURS_SQL('$2')}
       FROM inventaire_lignes l JOIN produits p ON p.id = l.produit_id
       WHERE l.id = $1`,
      [ligneId, userId ?? null]
    );
    return numerique(rows[0]);
  }

  /** Clé déjà comptée : le résultat actuel de sa ligne, rien de plus compté. */
  private async rejouerCle(id: number, cle: string, userId: number | undefined, role?: string | null): Promise<any> {
    const { rows } = await pool.query(
      `SELECT c.ligne_id, l.inventaire_id, i.comptage_aveugle, i.statut
       FROM inventaire_comptages c
       JOIN inventaire_lignes l ON l.id = c.ligne_id
       JOIN inventaires i ON i.id = l.inventaire_id
       WHERE c.cle_client = $1`,
      [cle]
    );
    if (!rows[0] || rows[0].inventaire_id !== id) {
      throw businessError(409, 'Cette clé de comptage appartient à un autre inventaire.', 'CLE_AUTRE_INVENTAIRE');
    }
    const ligne = await this.lireLigne(pool, rows[0].ligne_id, userId);
    return pourRole(
      { ...ligne, ajoutee_a_la_feuille: false, deja_compte: true },
      role,
      rows[0].comptage_aveugle,
      rows[0].statut
    );
  }

  /**
   * Valide l'inventaire : chaque écart devient un mouvement « ajustement »,
   * tous dans la même transaction — un échec n'en laisse aucun.
   *
   * `non_comptes` :
   *  - `ignorer` (défaut) : une ligne jamais comptée garde son stock ;
   *  - `zero` : une ligne jamais comptée est tenue pour absente — son stock
   *    courant est sorti. À réserver à un inventaire complet réellement terminé.
   *
   * Lot 12-B : si des écarts ne tiennent plus dans le stock (vente passée
   * après le comptage), le refus 409 `RECOMPTAGE_REQUIS` les nomme tous
   * (`a_recompter`), pas seulement le premier.
   */
  async valider(
    id: number,
    options: { non_comptes?: 'ignorer' | 'zero' },
    userId?: number,
    req?: Request
  ): Promise<ValidationResult> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId);
      const { result, aRecompter } = await this.appliquerValidation(client, id, options, userId);
      if (aRecompter.length > 0) {
        throw businessError(
          409,
          aRecompter.length === 1
            ? `Le stock de « ${aRecompter[0].nom} » a changé depuis son comptage : recomptez ce produit avant de valider.`
            : `Le stock de ${aRecompter.length} produits a changé depuis leur comptage : recomptez-les avant de valider.`,
          'RECOMPTAGE_REQUIS',
          { a_recompter: aRecompter }
        );
      }

      await client.query(
        `UPDATE inventaires
         SET statut = 'valide', valide_par = $2, date_validation = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [id, userId ?? null]
      );

      // Lot 26-A2 : la validation (écarts, valeur, ce qui est sorti) tracée
      // dans sa transaction, avec le numéro de l'inventaire et sa boutique.
      const { rows: [inv] } = await client.query('SELECT numero, location_id FROM inventaires WHERE id = $1', [id]);
      await AuditService.trace(client, {
        userId: userId ?? null,
        action: 'validate',
        table: 'inventaires',
        recordId: id,
        documentNumero: inv?.numero ?? null,
        montant: result.valeur_ecart,
        magasinId: await magasinDeLocation(client, inv?.location_id ?? null),
        apres: { ...result, non_comptes: options.non_comptes ?? 'ignorer' },
        req,
      });

      await client.query('COMMIT');
      logger.info({ inventaireId: id, lignes: result.lignes_ajustees }, 'Inventaire validé');

      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 12-B : ce que `valider()` ferait, au centime — le même code est joué
   * dans une transaction annulée (rien n'est écrit), donc l'aperçu et la
   * validation ne peuvent pas diverger. Les produits dont l'écart ne tient
   * plus sont listés au lieu de refuser.
   */
  async apercu(id: number, options: { non_comptes?: 'ignorer' | 'zero' }): Promise<ApercuValidation> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { result, aRecompter } = await this.appliquerValidation(client, id, options, undefined);
      return { ...result, non_comptes: options.non_comptes ?? 'ignorer', a_recompter: aRecompter };
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  /**
   * Le calcul et les écritures d'une validation, dans la transaction de
   * l'appelant (qui valide ou annule). Ne change pas le statut.
   */
  private async appliquerValidation(
    client: PoolClient,
    id: number,
    options: { non_comptes?: 'ignorer' | 'zero' },
    userId: number | undefined
  ): Promise<{ result: ValidationResult; aRecompter: ProduitARecompter[] }> {
    const inv = await this.ouvertOuErreur(client, id, 'FOR UPDATE');

    // Avant la mise à zéro (qui date les lignes du jour) : le plus ancien
    // comptage retenu, et ce que « Les sortir du stock » sortirait.
    const { rows: avantRows } = await client.query(
      `SELECT MIN(l.compte_le) FILTER (WHERE l.quantite_comptee IS NOT NULL) AS plus_ancien,
              COUNT(*) FILTER (WHERE l.quantite_comptee IS NULL AND s.stock > 0)::int AS lignes,
              COALESCE(SUM(s.stock) FILTER (WHERE l.quantite_comptee IS NULL AND s.stock > 0), 0)::int AS unites,
              COALESCE(SUM(s.stock * l.cmp) FILTER (WHERE l.quantite_comptee IS NULL AND s.stock > 0), 0)::numeric(15,2) AS valeur
       FROM inventaire_lignes l
       JOIN produits p ON p.id = l.produit_id
       CROSS JOIN LATERAL (SELECT ${stockCourantSql('$2')} AS stock) s
       WHERE l.inventaire_id = $1`,
      [id, inv.location_id]
    );
    const avant = avantRows[0];

    if (options.non_comptes === 'zero') {
      await client.query(
        `UPDATE inventaire_lignes l
         SET quantite_comptee = 0,
             quantite_theorique = ${stockCourantSql('$2')},
             compte_par = $3,
             compte_le = CURRENT_TIMESTAMP
         FROM produits p
         WHERE p.id = l.produit_id AND l.inventaire_id = $1 AND l.quantite_comptee IS NULL`,
        [id, inv.location_id, userId ?? null]
      );
    }

    const { rows: compteRows } = await client.query(
      'SELECT COUNT(quantite_comptee)::int AS n FROM inventaire_lignes WHERE inventaire_id = $1',
      [id]
    );
    if (compteRows[0].n === 0) {
      throw businessError(422, 'Aucun produit n’a été compté : il n’y a rien à valider.', 'INVENTAIRE_VIDE');
    }

    // Ordre stable par produit : deux validations sur des emplacements
    // différents ne peuvent pas se verrouiller en croix.
    const { rows: lignes } = await client.query(
      `SELECT l.id, l.produit_id, p.nom AS produit_nom, p.reference, l.cmp,
              (l.quantite_comptee - l.quantite_theorique) AS ecart
       FROM inventaire_lignes l
       JOIN produits p ON p.id = l.produit_id
       WHERE l.inventaire_id = $1
         AND l.quantite_comptee IS NOT NULL
         AND l.quantite_comptee <> l.quantite_theorique
       ORDER BY l.produit_id`,
      [id]
    );

    let unitesEnPlus = 0;
    let unitesEnMoins = 0;
    const aRecompter: ProduitARecompter[] = [];

    for (const ligne of lignes) {
      const ecart = Number(ligne.ecart);
      const cmp = Number(ligne.cmp);
      let mouvement;
      try {
        mouvement = await applyStockMovement(client, {
          produitId: ligne.produit_id,
          locationId: inv.location_id,
          delta: ecart,
          unitCost: cmp > 0 ? cmp : null,
          type: 'ajustement',
          raison: `Inventaire ${inv.numero}`,
          reference: inv.numero,
          motifCode: 'inventaire',
        });
      } catch (error: any) {
        if (error?.code === 'STOCK_INSUFFISANT') {
          // Le stock a baissé après le comptage au point que l'écart ne
          // « rentre » plus : le comptage de ce produit n'est plus fiable.
          // Le refus est levé avant toute écriture (la transaction reste
          // saine) : on continue pour les nommer tous.
          aRecompter.push({ produit_id: ligne.produit_id, reference: ligne.reference, nom: ligne.produit_nom });
          continue;
        }
        throw error;
      }

      await client.query(
        'UPDATE inventaire_lignes SET ecart_applique = $1, mouvement_id = $2 WHERE id = $3',
        [ecart, mouvement.mouvementId, ligne.id]
      );
      if (ecart > 0) unitesEnPlus += ecart;
      else unitesEnMoins += -ecart;
    }

    const { rows: valeurRows } = await client.query(
      `SELECT COALESCE(SUM(m.valeur), 0)::numeric(15,2) AS valeur,
              COALESCE(SUM(m.valeur) FILTER (WHERE m.quantite < 0), 0)::numeric(15,2) AS manquants,
              COALESCE(SUM(m.valeur) FILTER (WHERE m.quantite > 0), 0)::numeric(15,2) AS surplus
       FROM inventaire_lignes l
       JOIN mouvements_stock m ON m.id = l.mouvement_id
       WHERE l.inventaire_id = $1`,
      [id]
    );

    return {
      aRecompter,
      result: {
        id,
        numero: inv.numero,
        lignes_ajustees: lignes.length - aRecompter.length,
        unites_en_plus: unitesEnPlus,
        unites_en_moins: unitesEnMoins,
        valeur_ecart: Number(valeurRows[0].valeur),
        valeur_manquants: Number(valeurRows[0].manquants),
        valeur_surplus: Number(valeurRows[0].surplus),
        sortie_non_comptes: { lignes: avant.lignes, unites: avant.unites, valeur: Number(avant.valeur) },
        plus_ancien_comptage: avant.plus_ancien ? new Date(avant.plus_ancien).toISOString() : null,
      },
    };
  }

  /** Annule un inventaire en cours. Aucun stock n'a bougé : simple changement d'état. */
  async annuler(id: number, userId?: number, req?: Request): Promise<void> {
    const { rows } = await pool.query(
      `UPDATE inventaires SET statut = 'annule' WHERE id = $1 AND statut = 'en_cours' RETURNING id, numero, location_id`,
      [id]
    );
    if (!rows[0]) {
      const { rows: existe } = await pool.query('SELECT 1 FROM inventaires WHERE id = $1', [id]);
      throw existe[0] ? businessError(409, CLOTURE, 'INVENTAIRE_CLOTURE') : businessError(404, INTROUVABLE);
    }
    // Reste écrit après coup : ce geste n'a ni transaction ni connexion à lui
    // (une seule requête sur le pool) ; aucun stock ni argent ne bouge.
    await AuditService.noter({
      userId: userId,
      action: 'cancel',
      table: 'inventaires',
      recordId: id,
      documentNumero: rows[0].numero,
      magasinId: await magasinDeLocation(pool, rows[0].location_id),
      req,
      avant: { statut: 'en_cours' },
      apres: { statut: 'annule' },
    });
    logger.info({ inventaireId: id }, 'Inventaire annulé');
  }
}

export const inventaireService = new InventaireService();
