import type { Request } from 'express';
import pool from '../db/connection';
import { logger } from '../utils/logger';

/** Ce qu'il faut pour lancer une requête : un client de transaction ou le pool. */
interface Requetable {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
}

const CLES_SENSIBLES = [
  'password',
  'password_hash',
  'mot_de_passe',
  'new_password',
  'old_password',
  'current_password',
  'token',
  'secret',
];

/**
 * Masque les valeurs sensibles (mot de passe, jeton, secret) avant d'écrire
 * un avant/après. Lot 26-A2 (D6) : un oui/non n'est pas un secret —
 * `mot_de_passe_remis: true` reste lisible ; seule une valeur est masquée.
 * Lot 19-A : une date reste une date (`archive_le`, `credit_bloque_le`…) —
 * parcourue comme un objet, elle s'écrivait `{}` au journal.
 */
export const redactSensitive = (value: any): any => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (!value || typeof value !== 'object') return value;
  const clone: any = Array.isArray(value) ? [] : {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val !== 'boolean' && CLES_SENSIBLES.some((k) => key.toLowerCase().includes(k))) {
      clone[key] = '[REDACTED]';
    } else if (val && typeof val === 'object') {
      clone[key] = redactSensitive(val);
    } else {
      clone[key] = val;
    }
  }
  return clone;
};

/**
 * D'où vient le geste (lot 26-A2) : l'écran s'authentifie par le cookie
 * httpOnly, un client d'API par l'en-tête `Authorization: Bearer`.
 */
export const sourceDe = (req?: Request): 'ecran' | 'api' => {
  if (!req) return 'ecran';
  const cookie = req.headers?.cookie ?? '';
  if (cookie.split(';').some((c) => c.trim().startsWith('auth_token='))) return 'ecran';
  return (req.headers?.authorization ?? '').startsWith('Bearer ') ? 'api' : 'ecran';
};

/** La caisse (`magasins.id`) d'un emplacement, s'il est une boutique. */
export async function magasinDeLocation(
  client: Requetable,
  locationId: number | null | undefined
): Promise<number | null> {
  if (locationId === null || locationId === undefined) return null;
  const res = (await client.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])) as {
    rows: Array<{ id: number }>;
  };
  return res.rows[0] ? Number(res.rows[0].id) : null;
}

/**
 * Les champs qui ont changé, avant → après (lot 26-A2). Deux valeurs égales
 * une fois écrites en texte (« 3000 » et 3000.00) ne comptent pas.
 */
export function champsChanges(
  avantObjet: object,
  apresObjet: object,
  champs: string[]
): { avant: Record<string, unknown>; apres: Record<string, unknown> } | null {
  const avant = avantObjet as Record<string, unknown>;
  const apres = apresObjet as Record<string, unknown>;
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = {};
  const norme = (v: unknown) => {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return String(v);
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return String(Number(v));
    if (v instanceof Date) return v.toISOString();
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };
  for (const c of champs) {
    if (norme(avant[c]) !== norme(apres[c])) {
      a[c] = avant[c] ?? null;
      b[c] = apres[c] ?? null;
    }
  }
  return Object.keys(b).length ? { avant: a, apres: b } : null;
}

/**
 * Un geste, tel que le journal le garde (lot 26-A1) : qui, quoi, quelle pièce
 * (numéro imprimé), combien, avant → après, motif, boutique.
 */
export interface Geste {
  userId: number | null | undefined;
  action: string;
  table: string;
  recordId: number | null;
  avant?: object | null;
  apres?: object | null;
  documentNumero?: string | null;
  montant?: number | null;
  motif?: string | null;
  /** magasins.id : la boutique (sa caisse). */
  magasinId?: number | null;
  /** Par défaut : `api` pour un appel par jeton, `ecran` sinon (lot 26-A2). */
  source?: 'ecran' | 'api' | 'systeme';
  req?: Request;
}

/**
 * Lot 26-C2 : le filtre « Quoi » de la page Journal. Chaque catégorie est un
 * fragment SQL fixe sur `audit_log al` ; la requête ne choisit que la clé.
 */
export const CATEGORIES_JOURNAL = {
  annulation: `al.action IN ('cancel', 'retourner', 'annuler')`,
  // Lot 19-A : archiver un contact le fait sortir des listes, comme une suppression ;
  // sa réactivation suit, pour qu'on voie aussi qu'il est revenu.
  suppression: `al.action IN ('delete', 'archiver', 'reactiver')`,
  prix: `al.action IN ('changer_prix', 'corriger_cout')`,
  stock: `(al.action IN ('perte', 'ajuster_stock') OR al.table_name IN ('inventaires', 'stock_transfers'))`,
  argent: `(al.table_name IN ('mouvements_caisse', 'acomptes_clients', 'acomptes_fournisseur', 'paiements', 'paiements_fournisseur', 'sessions_caisse')
            OR al.action IN ('rembourser', 'compensation', 'reimputation_paiements', 'apply_to_facture'))`,
  droits: `(al.table_name = 'utilisateurs' AND al.action <> 'login')`,
  connexions: `al.action = 'login'`,
} as const;
export type CategorieJournal = keyof typeof CATEGORIES_JOURNAL;

/** « 10 % » cherche « 10 % », pas « 10 » suivi de n'importe quoi. */
function echapperLike(texte: string): string {
  return texte.replace(/[\\%_]/g, (c) => '\\' + c);
}

export class AuditService {
  /**
   * Écrit la trace d'un geste DANS la transaction du geste (lot 26-A1) : une
   * erreur d'écriture annule le geste, un ROLLBACK efface la trace avec lui.
   * Rien n'est avalé : un geste d'argent sans trace ne doit pas passer.
   * Les clés sensibles (mot de passe, jeton, secret) sont masquées.
   */
  static async trace(client: Requetable, g: Geste): Promise<void> {
    await client.query(
      `INSERT INTO audit_log
         (user_id, action, table_name, record_id, old_values, new_values,
          document_numero, montant, motif, magasin_id, source, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        g.userId ?? null,
        g.action,
        g.table,
        g.recordId,
        g.avant ? JSON.stringify(redactSensitive(g.avant)) : null,
        g.apres ? JSON.stringify(redactSensitive(g.apres)) : null,
        g.documentNumero ?? null,
        g.montant ?? null,
        g.motif?.trim() ? g.motif.trim() : null,
        g.magasinId ?? null,
        g.source ?? sourceDe(g.req),
        g.req?.ip ?? null,
        g.req?.get('user-agent') ?? null,
      ]
    );
  }

  /**
   * Trace écrite après coup, hors de la transaction du geste : une erreur est
   * notée dans le journal technique et n'annule rien (lot 26-A2). C'est
   * le comportement de l'ancienne fonction du middleware, gardé pour les gestes qui n'ont pas
   * encore leur trace dans leur transaction (connexion, paie, demandes…) ;
   * argent, stock, prix et droits passent par `trace`. Même écriture.
   */
  static async noter(g: Geste): Promise<void> {
    try {
      await AuditService.trace(pool, g);
    } catch (error) {
      logger.error({ error, action: g.action, table: g.table }, 'Trace du journal non écrite');
    }
  }

  static async getLogs(filters: {
    table?: string;
    record_id?: number;
    action?: string;
    date_from?: string;
    date_to?: string;
    user_id?: number;
    q?: string;
    categorie?: CategorieJournal;
    magasin_id?: number;
    connexions?: boolean;
    page?: number;
    limit?: number;
  }): Promise<{ data: any[]; total: number }> {
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    // Lot 26-C1 : colonnes préfixées par `al.`. `created_at` existe aussi dans
    // `utilisateurs` (jointure ci-dessous) : tout filtre de date faisait
    // planter la page Journal (colonne ambiguë, erreur 500).
    if (filters.table) {
      conditions.push(`al.table_name = $${paramIndex++}`);
      params.push(filters.table);
    }
    if (filters.record_id) {
      conditions.push(`al.record_id = $${paramIndex++}`);
      params.push(filters.record_id);
    }
    if (filters.action) {
      conditions.push(`al.action = $${paramIndex++}`);
      params.push(filters.action);
    }
    if (filters.date_from) {
      conditions.push(`al.created_at >= $${paramIndex++}`);
      params.push(filters.date_from);
    }
    if (filters.date_to) {
      // Jusqu'à la fin du jour choisi, sans compter le lendemain à minuit.
      conditions.push(`al.created_at < $${paramIndex++}::date + interval '1 day'`);
      params.push(filters.date_to);
    }
    if (filters.user_id) {
      conditions.push(`al.user_id = $${paramIndex++}`);
      params.push(filters.user_id);
    }
    // Lot 26-C2 : « Quoi » — une catégorie de gestes, définie ici (jamais
    // une chaîne SQL venue de la requête).
    if (filters.categorie) {
      conditions.push(`(${CATEGORIES_JOURNAL[filters.categorie]})`);
    }
    if (filters.magasin_id) {
      conditions.push(`al.magasin_id = $${paramIndex++}`);
      params.push(filters.magasin_id);
    }
    // Les connexions noient le journal (une par ouverture de session) :
    // cachées sauf demandées, ou cherchées par leur catégorie ou leur action.
    if (!filters.connexions && filters.categorie !== 'connexions' && filters.action !== 'login') {
      conditions.push(`al.action <> 'login'`);
    }
    // « 203 », « câble », « Awa » : le numéro de pièce, le motif, la personne,
    // le produit, le contact ou le client de la facture.
    const cherche = filters.q?.trim();
    if (cherche) {
      const p = `$${paramIndex++}`;
      conditions.push(`(al.document_numero ILIKE ${p} OR al.motif ILIKE ${p}
        OR u.nom_complet ILIKE ${p} OR u.username ILIKE ${p}
        OR pr.nom ILIKE ${p} OR pr.reference ILIKE ${p}
        OR ti.raison_sociale ILIKE ${p} OR tf.raison_sociale ILIKE ${p})`);
      params.push(`%${echapperLike(cherche)}%`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 50, 200);
    const offset = (page - 1) * limit;

    // Ce qui nomme la pièce : produit, contact, client d'une facture, boutique.
    const jointures = `
       LEFT JOIN utilisateurs u ON al.user_id = u.id
       LEFT JOIN produits pr ON al.table_name = 'produits' AND pr.id = al.record_id
       LEFT JOIN tiers ti ON al.table_name = 'tiers' AND ti.id = al.record_id
       LEFT JOIN factures fa ON al.table_name = 'factures' AND fa.id = al.record_id
       LEFT JOIN tiers tf ON tf.id = fa.tiers_id
       LEFT JOIN magasins mg ON mg.id = al.magasin_id`;

    const countResult = await pool.query(
      `SELECT COUNT(*) FROM audit_log al ${jointures} ${whereClause}`,
      params
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const dataResult = await pool.query(
      `SELECT al.*, u.username as user_nom, u.nom_complet as user_nom_complet,
              COALESCE(pr.nom, ti.raison_sociale, tf.raison_sociale) AS libelle,
              mg.nom AS magasin_nom
       FROM audit_log al
       ${jointures}
       ${whereClause}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset]
    );

    return { data: dataResult.rows, total };
  }
}
