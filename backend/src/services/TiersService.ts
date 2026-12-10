import type { Request } from 'express';
import type { PoolClient } from 'pg';
import pool from '../db/connection';
import { BaseService, PaginatedResult } from './BaseService';
import { businessError } from '../utils/errors';
import { AuditService } from './AuditService';
import { formatDatePdf } from './PDFService';
import { paymentMethodPhrase, type PaymentMethod } from '../utils/paymentMethods';

/** Qui fait le geste (lot 26-A1) : écrit au journal avec lui. */
export interface ActeurGeste {
  userId?: number | null;
  req?: Request;
}

/** Ce qu'une suppression garde du contact au journal : de quoi le retrouver. */
const CHAMPS_CONTACT = [
  'code', 'raison_sociale', 'prenom', 'telephone', 'email', 'adresse',
  'est_client', 'est_fournisseur', 'credit_max', 'credit_bloque', 'credit_bloque_motif', 'delai_paiement',
] as const;

function choisir(ligne: Record<string, unknown>, champs: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of champs) out[c] = ligne[c] ?? null;
  return out;
}

/** Stable code of the walk-in client (migration 104, ci-ref-data.sql). */
export const WALK_IN_CLIENT_CODE = 'PASS';

/**
 * Lot 19-A : pièces d'un contact, lues dans `tiers_pieces()` (migration 135,
 * seule définition) — une ligne par table qui le désigne, toute ligne compte,
 * plus un solde en cache non nul.
 */
export interface PieceContact {
  piece: string;
  cote: 'client' | 'fournisseur' | 'autre';
  nombre: number;
}

/** Le nom de chaque pièce, au singulier et au pluriel. */
const LIBELLES_PIECES: Record<string, [string, string]> = {
  factures: ['facture', 'factures'],
  devis: ['devis', 'devis'],
  bons_livraison: ['bon de livraison', 'bons de livraison'],
  factures_avoir: ['avoir', 'avoirs'],
  retours: ['retour', 'retours'],
  acomptes_clients: ['acompte client', 'acomptes client'],
  compte_client_lignes: ['ligne de compte client', 'lignes de compte client'],
  commandes_fournisseur: ['commande fournisseur', 'commandes fournisseur'],
  factures_fournisseur: ['facture fournisseur', 'factures fournisseur'],
  acomptes_fournisseur: ['acompte fournisseur', 'acomptes fournisseur'],
  compte_fournisseur_lignes: ['ligne de compte fournisseur', 'lignes de compte fournisseur'],
  produits: ['produit dont il est le fournisseur', 'produits dont il est le fournisseur'],
  depenses: ['dépense', 'dépenses'],
  compensations: ['compensation', 'compensations'],
  ecritures_comptables: ['écriture comptable', 'écritures comptables'],
  crm_interactions: ['note', 'notes'],
  crm_taches: ['tâche', 'tâches'],
};

/** « 2 factures, 1 avoir, un solde client non nul ». */
export function decrirePieces(pieces: PieceContact[]): string {
  return pieces
    .map((p) => {
      if (p.piece === 'solde_client') return 'un solde client non nul';
      if (p.piece === 'solde_fournisseur') return 'un solde fournisseur non nul';
      const [un, plusieurs] = LIBELLES_PIECES[p.piece] ?? [p.piece, p.piece];
      return `${p.nombre} ${p.nombre > 1 ? plusieurs : un}`;
    })
    .join(', ');
}

/** Les pièces d'un contact (lot 19-A), dans la transaction de l'appelant. */
export async function piecesDe(db: Pick<PoolClient, 'query'>, tiersId: number): Promise<PieceContact[]> {
  const { rows } = await db.query('SELECT piece, cote, nombre::int AS nombre FROM tiers_pieces($1)', [tiersId]);
  return rows;
}

/** Le nom affiché d'un contact : « KOUASSI Jean-Marc ». */
function nomContact(t: { raison_sociale?: string | null; prenom?: string | null }): string {
  return [t.raison_sociale, t.prenom].filter((x) => x && String(x).trim()).join(' ').trim() || 'Ce contact';
}

const DEBUT_COMPTOIR = 'Le Client comptoir sert aux ventes de passage : ';
const refusComptoir = (suite: string) => businessError(409, DEBUT_COMPTOIR + suite, 'CLIENT_COMPTOIR_PROTEGE');

/**
 * Lot 19-A (D2) : le Client comptoir, reconnu à son code (jamais à son nom :
 * la migration 104 garde le nom choisi par la boutique), garde son nom, son
 * rôle de client seul et n'a pas de crédit. Seul un vrai changement est
 * refusé : le formulaire renvoie les valeurs inchangées.
 */
function garderComptoir(avant: Record<string, any>, input: UpdateTiersInput): void {
  if (avant.code !== WALK_IN_CLIENT_CODE) return;
  const change = (champ: 'raison_sociale' | 'prenom', valeur: unknown) =>
    valeur !== undefined && String(valeur ?? '').trim() !== String(avant[champ] ?? '').trim();
  if (change('raison_sociale', input.raison_sociale) || change('prenom', input.prenom)) {
    throw refusComptoir('il garde son nom. Pour nommer un client, créez un contact.');
  }
  if (input.est_client === false || (input.est_fournisseur === true && !avant.est_fournisseur)) {
    throw refusComptoir('il reste client, et seulement client.');
  }
  if (input.credit_max !== undefined && (input.credit_max === null || Number(input.credit_max) !== 0)) {
    throw refusComptoir('il paie toujours comptant, sans plafond de crédit.');
  }
  if (input.credit_bloque !== undefined && input.credit_bloque !== Boolean(avant.credit_bloque)) {
    throw refusComptoir('il n’a pas de crédit, il n’y a rien à bloquer.');
  }
}

export interface TiersRecord {
  id: number;
  code: string;
  raison_sociale: string;
  prenom: string | null;
  telephone: string | null;
  email: string | null;
  adresse: string | null;
  nif: string | null;
  rccm: string | null;
  est_client: boolean;
  est_fournisseur: boolean;
  /** Lot 06-A : NULL = sans limite, 0 = pas de crédit, > 0 = plafond. */
  credit_max: number | null;
  credit_bloque: boolean;
  credit_bloque_motif: string | null;
  credit_bloque_le: string | null;
  delai_paiement: string | null;
  delai_livraison: number;
  notes: string | null;
  solde_client_actuel: number;
  acompte_client_disponible: number;
  solde_fournisseur_actuel: number;
  deleted_at: string | null;
  /** Lot 19-A : archivé = absent des listes et des recherches de contacts. */
  archive_le: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateTiersInput {
  raison_sociale: string;
  prenom?: string;
  telephone?: string;
  email?: string;
  adresse?: string;
  nif?: string;
  rccm?: string;
  est_client: boolean;
  est_fournisseur: boolean;
  credit_max?: number | null;
  delai_paiement?: string;
  delai_livraison?: number;
  notes?: string;
}

export interface UpdateTiersInput extends Partial<CreateTiersInput> {
  est_client?: boolean;
  est_fournisseur?: boolean;
  /** Lot 06-A : bloquer (motif obligatoire) ou débloquer le crédit. */
  credit_bloque?: boolean;
  credit_bloque_motif?: string;
}

export class TiersService extends BaseService<TiersRecord> {
  protected tableName = 'tiers';
  protected selectColumns = `id, code, raison_sociale, prenom, telephone, email, adresse,
    nif, rccm, est_client, est_fournisseur, credit_max, credit_bloque, credit_bloque_motif,
    credit_bloque_le, delai_paiement, delai_livraison,
    notes, solde_client_actuel, acompte_client_disponible, solde_fournisseur_actuel,
    deleted_at, archive_le, created_at, updated_at`;
  protected defaultSortColumn = 'raison_sociale';
  protected allowedSortColumns = ['raison_sociale', 'code', 'created_at', 'solde_client_actuel', 'solde_fournisseur_actuel'];

  async getAll(options: {
    search?: string;
    role?: 'client' | 'fournisseur' | 'mixte' | 'all';
    page?: number;
    limit?: number;
    sort?: string;
    order?: 'ASC' | 'DESC';
    statut_solde?: 'debiteur' | 'crediteur' | 'solde';
    /** Lot 19-A : `true` = les contacts archivés seulement ; sinon ils sont cachés. */
    archives?: boolean;
  } = {}): Promise<PaginatedResult<TiersRecord>> {
    const page = options.page || 1;
    const limit = Math.min(options.limit || 20, 100);
    const offset = (page - 1) * limit;
    const sort = this.allowedSortColumns.includes(options.sort || '') ? options.sort! : 'raison_sociale';
    const order = options.order === 'DESC' ? 'DESC' : 'ASC';
    // Lot 04-A : « Solde client » se trie sur le solde affiché (soldes_clients) ;
    // `solde_client_actuel` n'est que le reste dû des factures, mis en cache.
    const tri = sort === 'solde_client_actuel' ? 'sc.solde' : `t.${sort}`;

    const params: any[] = [];
    const conditions: string[] = [
      't.deleted_at IS NULL',
      options.archives ? 't.archive_le IS NOT NULL' : 't.archive_le IS NULL',
    ];

    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(t.raison_sociale ILIKE $${params.length} OR t.telephone ILIKE $${params.length} OR t.email ILIKE $${params.length} OR t.code ILIKE $${params.length} OR t.nif ILIKE $${params.length})`);
    }

    if (options.role === 'client') conditions.push('t.est_client = true');
    else if (options.role === 'fournisseur') conditions.push('t.est_fournisseur = true');
    else if (options.role === 'mixte') conditions.push('t.est_client = true AND t.est_fournisseur = true');

    const where = conditions.join(' AND ');

    const dataQuery = `
      SELECT t.*,
        ROUND(COALESCE(sc.solde, 0)) as solde_client_live,
        ROUND(calculer_solde_fournisseur(t.id)) as solde_fournisseur_live,
        ROUND(COALESCE(sc.solde, 0) - calculer_solde_fournisseur(t.id)) as solde_net
      FROM tiers t
      LEFT JOIN soldes_clients sc ON sc.tiers_id = t.id
      WHERE ${where}
      ORDER BY ${tri} ${order}, t.id ${order}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const countQuery = `SELECT COUNT(*) as total FROM tiers t WHERE ${where}`;

    const [data, count] = await Promise.all([
      pool.query(dataQuery, [...params, limit, offset]),
      pool.query(countQuery, params),
    ]);

    return {
      data: data.rows,
      pagination: {
        page,
        limit,
        total: parseInt(count.rows[0].total),
        totalPages: Math.ceil(parseInt(count.rows[0].total) / limit),
      },
    };
  }

  async getById(id: number): Promise<TiersRecord & { solde_client_live: number; solde_fournisseur_live: number; solde_net: number } | null> {
    const { rows } = await pool.query(
      `SELECT t.*,
        ROUND(COALESCE(sc.solde, 0)) as solde_client_live,
        ROUND(calculer_solde_fournisseur(t.id)) as solde_fournisseur_live,
        ROUND(COALESCE(sc.solde, 0) - calculer_solde_fournisseur(t.id)) as solde_net
       FROM tiers t
       LEFT JOIN soldes_clients sc ON sc.tiers_id = t.id
       WHERE t.id = $1 AND t.deleted_at IS NULL`,
      [id]
    );
    return rows[0] || null;
  }

  async create(input: CreateTiersInput): Promise<TiersRecord> {
    if (!input.est_client && !input.est_fournisseur) {
      throw businessError(422, 'Cochez au moins un rôle : client ou fournisseur.');
    }
    const { rows } = await pool.query(
      `INSERT INTO tiers (raison_sociale, prenom, telephone, email, adresse, nif, rccm,
         est_client, est_fournisseur, credit_max, delai_paiement, delai_livraison, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        input.raison_sociale,
        input.prenom || null,
        input.telephone || null,
        input.email || null,
        input.adresse || null,
        input.nif || null,
        input.rccm || null,
        input.est_client,
        input.est_fournisseur,
        // Lot 06-A : absent = pas de crédit (0) ; `null` = sans limite, gardé.
        input.credit_max === undefined ? 0 : input.credit_max,
        input.delai_paiement || null,
        input.delai_livraison || 7,
        input.notes || null,
      ]
    );
    return rows[0];
  }

  /**
   * Lot 26-A1 : la modification se fait dans une transaction, l'avant lu sous
   * FOR UPDATE ; seuls les champs qui changent vont au journal, avant → après
   * (un plafond de crédit monté de 3 000 000 à 9 000 000 n'y laissait rien).
   */
  async update(id: number, input: UpdateTiersInput, acteur: ActeurGeste = {}): Promise<TiersRecord | null> {
    const fields: string[] = [];
    const params: any[] = [];
    let i = 1;

    const set = (col: string, val: any) => { fields.push(`${col} = $${i++}`); params.push(val); };

    if (input.raison_sociale !== undefined) set('raison_sociale', input.raison_sociale);
    if (input.prenom !== undefined)         set('prenom', input.prenom || null);
    if (input.telephone !== undefined)      set('telephone', input.telephone || null);
    if (input.email !== undefined)          set('email', input.email || null);
    if (input.adresse !== undefined)        set('adresse', input.adresse || null);
    if (input.nif !== undefined)            set('nif', input.nif || null);
    if (input.rccm !== undefined)           set('rccm', input.rccm || null);
    if (input.est_client !== undefined)     set('est_client', input.est_client);
    if (input.est_fournisseur !== undefined) set('est_fournisseur', input.est_fournisseur);
    if (input.credit_max !== undefined)     set('credit_max', input.credit_max);
    // Lot 06-A : bloquer pose le motif et la date (gardée si le crédit était
    // déjà bloqué : seul le motif change) ; débloquer efface les deux.
    if (input.credit_bloque === true) {
      const motif = String(input.credit_bloque_motif ?? '').trim();
      if (!motif) throw businessError(422, 'Indiquez pourquoi le crédit est bloqué.');
      set('credit_bloque', true);
      set('credit_bloque_motif', motif);
      fields.push('credit_bloque_le = CASE WHEN credit_bloque THEN credit_bloque_le ELSE CURRENT_TIMESTAMP END');
    } else if (input.credit_bloque === false) {
      set('credit_bloque', false);
      fields.push('credit_bloque_motif = NULL', 'credit_bloque_le = NULL');
    }
    if (input.delai_paiement !== undefined) set('delai_paiement', input.delai_paiement || null);
    if (input.delai_livraison !== undefined) set('delai_livraison', input.delai_livraison);
    if (input.notes !== undefined)          set('notes', input.notes || null);

    if (fields.length === 0) throw businessError(400, 'Aucun champ à mettre à jour.');
    fields.push('updated_at = CURRENT_TIMESTAMP');
    params.push(id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: avantRows } = await client.query(
        'SELECT * FROM tiers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (avantRows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const avant = avantRows[0];
      // Lot 19-A : contrôles sur la fiche verrouillée, telle qu'elle sera après.
      garderComptoir(avant, input);
      if (!(input.est_client ?? avant.est_client) && !(input.est_fournisseur ?? avant.est_fournisseur)) {
        throw businessError(422, 'Cochez au moins un rôle : client ou fournisseur.');
      }
      if (avant.est_client && input.est_client === false) {
        const pieces = (await piecesDe(client, id)).filter((p) => p.cote === 'client');
        if (pieces.length > 0) {
          throw businessError(
            409,
            `« ${nomContact(avant)} » a des pièces client (${decrirePieces(pieces)}) : il reste client. ` +
              'Archivez-le s’il ne doit plus apparaître dans les listes.',
            'CLIENT_AVEC_PIECES',
            { pieces }
          );
        }
      }
      const { rows } = await client.query(
        `UPDATE tiers SET ${fields.join(', ')} WHERE id = $${i} AND deleted_at IS NULL RETURNING *`,
        params
      );
      const apres = rows[0];
      const champs = Object.keys(input);
      if (input.credit_bloque !== undefined) champs.push('credit_bloque_motif', 'credit_bloque_le');
      const changes = [...new Set(champs)].filter(
        (c) => c in apres && String(avant[c] ?? '') !== String(apres[c] ?? '')
      );
      if (changes.length > 0) {
        await AuditService.trace(client, {
          userId: acteur.userId,
          req: acteur.req,
          action: 'update',
          table: 'tiers',
          recordId: id,
          documentNumero: apres.code ?? null,
          // Sans limite (NULL) n'est pas un plafond de 0.
          montant: changes.includes('credit_max') && apres.credit_max !== null ? Number(apres.credit_max) : null,
          motif: changes.includes('credit_bloque') && apres.credit_bloque ? apres.credit_bloque_motif : null,
          avant: choisir(avant, changes),
          apres: choisir(apres, changes),
        });
      }
      await client.query('COMMIT');
      return apres;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Suppression (douce) d'un contact, tracée avec ce qu'il était (lot 26-A1 :
   * avant, DELETE /tiers/14 répondait 200 sans aucune ligne au journal).
   *
   * Lot 19-A (D1, D2) : un contact qui a des pièces ne se supprime pas (409
   * `CONTACT_AVEC_PIECES`, avec ce qui le retient) — il s'archive ; le Client
   * comptoir jamais (409 `CLIENT_COMPTOIR_PROTEGE`).
   */
  async supprimer(id: number, acteur: ActeurGeste = {}): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM tiers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      if (rows[0].code === WALK_IN_CLIENT_CODE) throw refusComptoir('il ne se supprime pas et ne s’archive pas.');
      const pieces = await piecesDe(client, id);
      if (pieces.length > 0) {
        throw businessError(
          409,
          `« ${nomContact(rows[0])} » a des pièces (${decrirePieces(pieces)}) : il ne se supprime pas. ` +
            'Archivez-le : il sort des listes et des recherches, et reste dans « Crédit clients » tant qu’il doit.',
          'CONTACT_AVEC_PIECES',
          { pieces }
        );
      }
      await client.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      await AuditService.trace(client, {
        userId: acteur.userId,
        req: acteur.req,
        action: 'delete',
        table: 'tiers',
        recordId: id,
        documentNumero: rows[0].code ?? null,
        avant: choisir(rows[0], CHAMPS_CONTACT),
      });
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 19-A : archiver un contact le sort des listes et des recherches de
   * contacts ; sa fiche, son compte, ses pièces et ses paiements restent, et
   * « Crédit clients » le garde tant qu'il doit. Réactiver le ramène. Le
   * Client comptoir ne s'archive pas. Tracé dans la transaction ; refaire le
   * geste déjà fait ne change rien et n'écrit rien.
   */
  async archiver(id: number, acteur: ActeurGeste = {}): Promise<TiersRecord | null> {
    return this.changerArchive(id, true, acteur);
  }

  async reactiver(id: number, acteur: ActeurGeste = {}): Promise<TiersRecord | null> {
    return this.changerArchive(id, false, acteur);
  }

  private async changerArchive(id: number, archiver: boolean, acteur: ActeurGeste): Promise<TiersRecord | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM tiers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const avant = rows[0];
      if (archiver && avant.code === WALK_IN_CLIENT_CODE) {
        throw refusComptoir('il ne se supprime pas et ne s’archive pas.');
      }
      if ((avant.archive_le !== null) === archiver) {
        await client.query('COMMIT');
        return avant;
      }
      const { rows: [apres] } = await client.query(
        `UPDATE tiers SET archive_le = ${archiver ? 'CURRENT_TIMESTAMP' : 'NULL'}, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 RETURNING *`,
        [id]
      );
      await AuditService.trace(client, {
        userId: acteur.userId,
        req: acteur.req,
        action: archiver ? 'archiver' : 'reactiver',
        table: 'tiers',
        recordId: id,
        documentNumero: avant.code ?? null,
        avant: { archive_le: avant.archive_le },
        apres: { archive_le: apres.archive_le },
      });
      await client.query('COMMIT');
      return apres;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Compte d'un contact : totaux, mouvements de la période et (lot 04-A) solde
   * d'ouverture et de clôture du relevé client.
   *
   * Côté client, tout vient de deux définitions en base : `soldes_clients`
   * (le solde = factures dues − acomptes − avoirs à utiliser, celui de la liste,
   * du plafond, de Crédit clients et de l'accueil) et `mouvements_client()` (les
   * mouvements dont la somme refait ce solde : un acompte est un crédit à son
   * arrivée, son application n'est qu'une mention, `montant_mention`). Le
   * vérificateur signale un client dont les deux ne s'accordent pas.
   */
  async getCompte(tiersId: number, options: { from?: string; to?: string } = {}): Promise<any> {
    const tiers = await this.getById(tiersId);
    if (!tiers) return null;
    const from = options.from || null;
    const to = options.to || null;

    const totauxClientQ = `
      SELECT s.factures_dues, s.acomptes_disponibles, s.avoirs_disponibles, ROUND(s.solde) AS solde_client
        FROM soldes_clients s
       WHERE s.tiers_id = $1`;

    const releveClientQ = `
      SELECT
        CASE WHEN $2::date IS NULL THEN NULL
             ELSE ROUND(COALESCE(SUM(m.debit - m.credit) FILTER (WHERE m.date::date < $2::date), 0), 2) END AS solde_ouverture,
        ROUND(COALESCE(SUM(m.debit - m.credit) FILTER (WHERE $3::date IS NULL OR m.date::date <= $3::date), 0), 2) AS solde_cloture
      FROM mouvements_client($1) m`;

    // Lot 1 (achats) : un paiement supprimé ne compte plus — la migration 141
    // supprime les applications d'acompte des factures qu'elle annule et rend
    // l'acompte disponible : compté ici en plus, il l'était deux fois.
    const totauxFournQ = `
      WITH
        ff AS (SELECT COALESCE(SUM(total),0) as v FROM factures_fournisseur WHERE tiers_id=$1 AND statut!='annulee'),
        pf AS (SELECT COALESCE(SUM(pf.montant),0) as v FROM paiements_fournisseur pf JOIN factures_fournisseur ff2 ON ff2.id=pf.facture_id WHERE ff2.tiers_id=$1 AND pf.deleted_at IS NULL),
        af AS (SELECT COALESCE(SUM(montant_restant),0) as v FROM acomptes_fournisseur WHERE tiers_id=$1 AND statut IN ('disponible','partiellement_utilise') AND deleted_at IS NULL)
      SELECT ff.v as total_facture_fourn, pf.v as total_paye_fourn, af.v as total_acompte_fourn,
        ROUND(ff.v - pf.v - af.v) as solde_fournisseur
      FROM ff,pf,af`;

    const mouvementsQ = `
      WITH mouvements AS (
        SELECT m.date, m.type, m.reference AS ref, m.libelle, m.debit, m.credit, m.montant_mention,
          m.document_id AS id, m.facture_id, 'Client'::text AS role, m.ordre, m.ligne_id
        FROM mouvements_client($1) m

        UNION ALL
        SELECT ff.date_facture::timestamp, 'facture_fourn', ff.numero_facture_fournisseur,
          'Facture fourn. ' || ff.numero_facture_fournisseur, 0, ff.total, NULL::numeric, ff.id, NULL::integer,
          'Fournisseur', 11, ff.id
        FROM factures_fournisseur ff WHERE ff.tiers_id=$1 AND ff.statut!='annulee'

        UNION ALL
        SELECT pf.date_paiement::timestamp, 'paiement_fourn', COALESCE(pf.reference,'PF-'||pf.id),
          'Paiement fourn.', pf.montant, 0, NULL::numeric, pf.id, NULL::integer, 'Fournisseur', 12, pf.id
        FROM paiements_fournisseur pf JOIN factures_fournisseur ff2 ON ff2.id=pf.facture_id
        WHERE ff2.tiers_id=$1 AND pf.source != 'acompte_application' AND pf.deleted_at IS NULL

        UNION ALL
        SELECT date_acompte::timestamp,
          CASE WHEN methode_paiement = 'compensation' THEN 'compensation_fourn' ELSE 'acompte_fourn' END,
          COALESCE(reference_number, 'AF-'||id),
          CASE WHEN methode_paiement = 'compensation' THEN 'Compensation fournisseur' ELSE 'Acompte fourn.' END,
          montant, 0, NULL::numeric, id, NULL::integer, 'Fournisseur', 13, id
        -- Lot 04-J : l'acompte d'une compensation annulée est supprimé : il ne
        -- figure plus au relevé (comme côté client, mouvements_client).
        FROM acomptes_fournisseur WHERE tiers_id=$1 AND statut IN ('disponible','partiellement_utilise','utilise')
          AND deleted_at IS NULL
      )
      SELECT date::text, type, ref as reference, libelle, debit, credit, montant_mention, id as document_id, facture_id, role
      FROM mouvements
      WHERE ($2::date IS NULL OR date::date >= $2::date)
        AND ($3::date IS NULL OR date::date <= $3::date)
      ORDER BY date::date ASC, ordre ASC, date ASC, ligne_id ASC`;

    const [totauxClient, releveClient, totauxFourn, mouvements] = await Promise.all([
      pool.query(totauxClientQ, [tiersId]),
      pool.query(releveClientQ, [tiersId, from, to]),
      pool.query(totauxFournQ, [tiersId]),
      pool.query(mouvementsQ, [tiersId, from, to]),
    ]);

    const tc = totauxClient.rows[0] ?? {};
    const rc = releveClient.rows[0] ?? {};
    const tf = totauxFourn.rows[0];
    const solde_client = parseFloat(tc.solde_client) || 0;
    const solde_net = solde_client - parseFloat(tf.solde_fournisseur);

    return {
      tiers,
      totaux: {
        client: {
          factures_dues: parseFloat(tc.factures_dues) || 0,
          acomptes_disponibles: parseFloat(tc.acomptes_disponibles) || 0,
          avoirs_disponibles: parseFloat(tc.avoirs_disponibles) || 0,
          solde_client,
        },
        fournisseur: {
          total_facture_fourn: parseFloat(tf.total_facture_fourn),
          total_paye_fourn: parseFloat(tf.total_paye_fourn),
          total_acompte_fourn: parseFloat(tf.total_acompte_fourn),
          solde_fournisseur: parseFloat(tf.solde_fournisseur),
        },
        solde_net,
        statut_net: solde_net > 0 ? 'debiteur' : solde_net < 0 ? 'crediteur' : 'solde',
      },
      // Relevé client de la période : d'où il part (null sans date de début) et où il arrive.
      releve: {
        client: {
          solde_ouverture: rc.solde_ouverture == null ? null : parseFloat(rc.solde_ouverture),
          solde_cloture: parseFloat(rc.solde_cloture) || 0,
        },
      },
      mouvements: mouvements.rows.map((r: any) => ({
        date: r.date,
        type: r.type,
        reference: r.reference,
        libelle: r.libelle,
        debit: parseFloat(r.debit),
        credit: parseFloat(r.credit),
        // Application d'un acompte, imputation d'un avoir : montant cité, ni débit ni crédit.
        montant_mention: r.montant_mention == null ? null : parseFloat(r.montant_mention),
        document_id: r.document_id,
        facture_id: r.facture_id ?? null,
        role: r.role,
      })),
    };
  }

  /**
   * Relevé de compte détaillé (client), celui du PDF : une ligne par article
   * facturé, une ligne par autre mouvement, dans l'ordre chronologique, avec
   * le solde cumulé. Format « grand livre client » (date, pièce, désignation,
   * qté, PU, montant, versement, solde).
   *
   * Lot 04-A : les mouvements sont ceux de `mouvements_client()` — le relevé à
   * l'écran et le PDF disent le même solde, celui de la fiche. Une facture dont
   * les lignes ne font pas le total (ancienne remise sur le total) reçoit une
   * ligne d'écart ; l'application d'un acompte ou d'un avoir est une mention
   * (aucun montant) ; avec une date de début, la première ligne est le solde de
   * la veille.
   *
   * Lot 27-B1 : un jour se lit dans l'ordre des pièces (factures, paiements,
   * acomptes, avoirs, déductions, remboursements — comme à l'écran) : un avoir,
   * daté du jour sans heure, ne passe plus avant la facture du matin ; un
   * paiement se lit « Paiement par virement · réf. … » ; la ligne d'ouverture
   * porte `ouverture` ; `a_des_mouvements` dit si le contact a un mouvement
   * client, toutes périodes confondues.
   */
  async getReleveDetaille(tiersId: number, options: { from?: string; to?: string } = {}): Promise<any> {
    const tiers = await this.getById(tiersId);
    if (!tiers) return null;
    const from = options.from || null;
    const to = options.to || null;

    const q = `
      WITH m AS (SELECT * FROM mouvements_client($1)),
      lignes AS (
        -- Les articles de chaque facture : son débit, détaillé.
        SELECT m.date, m.reference AS piece,
               COALESCE(p.nom, dl.description, '-') AS designation,
               dl.quantite::numeric AS quantite, dl.prix_unitaire AS prix_unitaire,
               dl.total_ligne AS montant, 0::numeric AS versement, NULL::numeric AS mention,
               m.ordre, m.ligne_id, 1 AS sous_ordre, dl.id AS sous_id,
               'article'::text AS type, NULL::text AS methode, NULL::text AS reference_paiement,
               NULL::boolean AS facture_annulee
          FROM m
          JOIN document_lignes dl ON dl.document_type = 'facture' AND dl.document_id = m.document_id
          LEFT JOIN produits p ON p.id = dl.produit_id
         WHERE m.type = 'facture_client'

        UNION ALL

        -- Une facture dont les lignes ne font pas le total : l'écart, pour que le solde reste juste.
        SELECT m.date, m.reference,
               CASE WHEN m.debit < s.somme THEN 'Remise sur la facture' ELSE 'Montant hors lignes' END,
               NULL::numeric, NULL::numeric, m.debit - s.somme, 0::numeric, NULL::numeric,
               m.ordre, m.ligne_id, 2, 0,
               'ecart'::text, NULL::text, NULL::text, NULL::boolean
          FROM m
          CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(dl.total_ligne), 0) AS somme
              FROM document_lignes dl
             WHERE dl.document_type = 'facture' AND dl.document_id = m.document_id
          ) s
         WHERE m.type = 'facture_client' AND m.debit <> s.somme

        UNION ALL

        -- Paiements, acomptes, avoirs, remboursements ; applications et imputations en mention.
        SELECT m.date,
               CASE WHEN m.type IN ('paiement_client', 'application_client') THEN fm.numero_facture ELSE m.reference END,
               m.libelle,
               NULL::numeric, NULL::numeric, m.debit, m.credit, m.montant_mention,
               m.ordre, m.ligne_id, 1, 0,
               m.type, pay.methode_paiement::text, pay.reference::text, fm.statut = 'annulee'
          FROM m
          LEFT JOIN factures fm ON fm.id = m.facture_id
          LEFT JOIN paiements pay ON m.type = 'paiement_client' AND pay.id = m.document_id
         WHERE m.type <> 'facture_client'
      )
      SELECT date::date::text AS date, piece, designation, quantite, prix_unitaire, montant, versement, mention,
             type, methode, reference_paiement, facture_annulee
        FROM lignes
       WHERE ($2::date IS NULL OR date::date >= $2::date)
         AND ($3::date IS NULL OR date::date <= $3::date)
       ORDER BY lignes.date::date ASC, ordre ASC, lignes.date ASC, ligne_id ASC, sous_ordre ASC, sous_id ASC`;

    const ouvertureQ = `
      SELECT ROUND(COALESCE(SUM(m.debit - m.credit), 0), 2) AS solde
        FROM mouvements_client($1) m
       WHERE m.date::date < $2::date`;

    const [{ rows }, ouverture, existe] = await Promise.all([
      pool.query(q, [tiersId, from, to]),
      from ? pool.query(ouvertureQ, [tiersId, from]) : Promise.resolve(null),
      pool.query('SELECT EXISTS (SELECT 1 FROM mouvements_client($1)) AS existe', [tiersId]),
    ]);

    const arrondi = (v: number) => Math.round(v * 100) / 100;
    const solde_ouverture = ouverture ? parseFloat(ouverture.rows[0].solde) || 0 : null;
    let solde = solde_ouverture ?? 0;
    const lignes: any[] = [];
    if (from && solde_ouverture !== null) {
      const veille = new Date(`${from}T00:00:00Z`);
      veille.setUTCDate(veille.getUTCDate() - 1);
      const iso = veille.toISOString().slice(0, 10);
      lignes.push({
        date: iso,
        facture: '',
        // Lot 27-B1 : la ligne d'ouverture se reconnaît (`ouverture`), sa date à la française.
        ouverture: true,
        type: 'ouverture',
        designation: `Solde au ${formatDatePdf(iso)}`,
        quantite: null,
        prix_unitaire: null,
        montant: 0,
        versement: 0,
        mention: null,
        solde: arrondi(solde),
      });
    }
    let total_facture = 0;
    let total_versement = 0;
    for (const r of rows) {
      const montant = parseFloat(r.montant) || 0;
      const versement = parseFloat(r.versement) || 0;
      solde += montant - versement;
      total_facture += montant;
      total_versement += versement;
      lignes.push({
        date: r.date,
        facture: r.piece ?? '',
        type: r.type,
        // Lot 27-B1 : un paiement se lit en français (« Paiement par virement · réf. … »).
        designation:
          r.type === 'paiement_client'
            ? `Paiement ${paymentMethodPhrase(r.methode as PaymentMethod)}` +
              (r.reference_paiement ? ` · réf. ${r.reference_paiement}` : '') +
              (r.facture_annulee ? ' (facture annulée)' : '')
            : r.designation,
        quantite: r.quantite != null ? parseFloat(r.quantite) : null,
        prix_unitaire: r.prix_unitaire != null ? parseFloat(r.prix_unitaire) : null,
        montant,
        versement,
        mention: r.mention != null ? parseFloat(r.mention) : null,
        solde: arrondi(solde),
      });
    }

    return {
      tiers,
      from,
      to,
      // Lot 27-B1 : un contact sans aucun mouvement client (toute période) n'a pas de relevé client.
      a_des_mouvements: Boolean(existe.rows[0]?.existe),
      solde_ouverture,
      lignes,
      total_facture: arrondi(total_facture),
      total_versement: arrondi(total_versement),
      solde_final: arrondi(solde),
    };
  }

  async promouvoirEnClient(id: number, acteur: ActeurGeste = {}): Promise<TiersRecord | null> {
    return this.promouvoir(id, 'est_client', acteur);
  }

  async promouvoirEnFournisseur(id: number, acteur: ActeurGeste = {}): Promise<TiersRecord | null> {
    return this.promouvoir(id, 'est_fournisseur', acteur);
  }

  /**
   * Lot 19-A (D13) : ajouter un rôle est un changement de rôle comme un autre —
   * verrou, garde du Client comptoir (jamais fournisseur), trace dans la
   * transaction. Le rôle déjà là ne change rien et n'écrit rien.
   */
  private async promouvoir(id: number, champ: 'est_client' | 'est_fournisseur', acteur: ActeurGeste): Promise<TiersRecord | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT * FROM tiers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const avant = rows[0];
      garderComptoir(avant, { [champ]: true });
      if (avant[champ] === true) {
        await client.query('COMMIT');
        return avant;
      }
      const { rows: [apres] } = await client.query(
        `UPDATE tiers SET ${champ} = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
        [id]
      );
      await AuditService.trace(client, {
        userId: acteur.userId,
        req: acteur.req,
        action: 'update',
        table: 'tiers',
        recordId: id,
        documentNumero: avant.code ?? null,
        avant: { [champ]: false },
        apres: { [champ]: true },
      });
      await client.query('COMMIT');
      return apres;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Walk-in client (« Client comptoir », decision D4) — the tiers coded PASS
   * (migration 104 / ci-ref-data). Same columns as `search`, so the
   * frontend TiersPicker can preselect it as is. Null when none is configured.
   */
  async getComptoir(): Promise<Pick<TiersRecord, 'id' | 'code' | 'raison_sociale' | 'prenom' | 'telephone' | 'email' | 'est_client' | 'est_fournisseur'> | null> {
    const { rows } = await pool.query(
      `SELECT id, code, raison_sociale, prenom, telephone, email, est_client, est_fournisseur
       FROM tiers
       WHERE code = $1 AND deleted_at IS NULL AND est_client = true
       LIMIT 1`,
      [WALK_IN_CLIENT_CODE]
    );
    return rows[0] || null;
  }

  async search(query: string, role?: 'client' | 'fournisseur'): Promise<TiersRecord[]> {
    const params: any[] = [`%${query}%`];
    let roleFilter = '';
    if (role === 'client') roleFilter = 'AND est_client = true';
    else if (role === 'fournisseur') roleFilter = 'AND est_fournisseur = true';

    const { rows } = await pool.query(
      `SELECT id, code, raison_sociale, prenom, telephone, email, est_client, est_fournisseur
       FROM tiers
       WHERE deleted_at IS NULL AND archive_le IS NULL ${roleFilter}
         AND (raison_sociale ILIKE $1 OR telephone ILIKE $1 OR email ILIKE $1 OR code ILIKE $1 OR nif ILIKE $1)
       ORDER BY raison_sociale ASC
       LIMIT 20`,
      params
    );
    return rows;
  }
}

export const tiersService = new TiersService();
