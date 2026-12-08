import pool from '../db/connection';
import { businessError } from '../utils/errors';
import { generateDocumentNumber } from './NumberingService';
import { AuditService } from './AuditService';
import { computeLineTotals } from './PricingService';

export interface CommandeLigneInput {
  produit_id: number;
  quantite: number;
  prix_unitaire: number;
}

export interface CreateCommandeInput {
  tiersId: number | undefined;
  lignes: CommandeLigneInput[];
  notes?: string;
  date_livraison_prevue?: string;
  userId: number | null;
}

export interface UpdateCommandeInput {
  tiersId: number | undefined;
  lignes: CommandeLigneInput[];
  notes?: string;
  date_livraison_prevue?: string;
}

export interface CommandeListOptions {
  statut?: string;
  search?: string;
  page?: number;
  limit?: number;
  sort?: string;
  order?: string;
}

/**
 * Lot 16-B : les six états d'une commande fournisseur. `recue_partiel` et
 * `recue` ne sont posés que par une réception (`statutSelonReceptions`) ;
 * `soldee` ferme une commande reçue en partie dont le reste ne viendra pas.
 */
export const STATUTS_COMMANDE = ['brouillon', 'envoyee', 'recue_partiel', 'recue', 'soldee', 'annulee'] as const;
export type StatutCommande = (typeof STATUTS_COMMANDE)[number];

/** Une réception n'entre que sur une commande envoyée ou reçue en partie. */
export const STATUTS_RECEVABLES: readonly StatutCommande[] = ['envoyee', 'recue_partiel'];

/** Passages qu'un geste peut demander (sens unique ; le reste répond 409). */
const TRANSITIONS_COMMANDE: Record<StatutCommande, readonly StatutCommande[]> = {
  brouillon: ['envoyee', 'annulee'],
  envoyee: ['annulee'],
  recue_partiel: ['soldee'],
  recue: [],
  soldee: [],
  annulee: [],
};

const LIBELLES_STATUT: Record<StatutCommande, string> = {
  brouillon: 'brouillon',
  envoyee: 'envoyée',
  recue_partiel: 'reçue en partie',
  recue: 'reçue',
  soldee: 'soldée',
  annulee: 'annulée',
};

/** Pourquoi un passage est refusé, en français (lot 16-B). */
function messageTransitionRefusee(numero: string, de: StatutCommande, vers: StatutCommande): string {
  if (vers === 'recue' || vers === 'recue_partiel') {
    return `La commande ${numero} passe à « reçue » par une réception, jamais à la main.`;
  }
  if (de === 'annulee' || de === 'soldee' || de === 'recue') {
    return `La commande ${numero} est ${LIBELLES_STATUT[de]} : elle ne change plus de statut.`;
  }
  if (vers === 'annulee') {
    return `Des articles de la commande ${numero} ont déjà été reçus : elle ne s’annule plus. Soldez le reste si la suite ne viendra pas.`;
  }
  if (vers === 'soldee') {
    return `Seule une commande reçue en partie se solde. Si rien n’est arrivé, annulez la commande ${numero}.`;
  }
  if (vers === 'brouillon') {
    return `La commande ${numero} est ${LIBELLES_STATUT[de]} : elle ne redevient pas un brouillon.`;
  }
  return `La commande ${numero} est ${LIBELLES_STATUT[de]} : elle ne peut pas passer à « ${LIBELLES_STATUT[vers]} ».`;
}

type Requetable = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

/**
 * Commandé et reçu de chaque produit d'une commande, et le reste à recevoir
 * (lot 16-B). Une réception ne porte pas de ligne de commande : le reçu se
 * compte par produit.
 */
export async function quantitesCommande(
  db: Requetable,
  commandeId: number
): Promise<{ commandee: number; recue: number; reste: number }> {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(o.qte), 0)::int AS commandee,
            COALESCE(SUM(LEAST(o.qte, COALESCE(r.qte, 0))), 0)::int AS recue,
            COALESCE(SUM(GREATEST(o.qte - COALESCE(r.qte, 0), 0)), 0)::int AS reste
       FROM (SELECT produit_id, SUM(quantite) AS qte
               FROM commande_lignes WHERE commande_id = $1 GROUP BY produit_id) o
       LEFT JOIN (SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte
                    FROM reception_lignes rl JOIN receptions r ON r.id = rl.reception_id
                   WHERE r.commande_id = $1 GROUP BY rl.produit_id) r
         ON r.produit_id = o.produit_id`,
    [commandeId]
  );
  return {
    commandee: Number(rows[0]?.commandee ?? 0),
    recue: Number(rows[0]?.recue ?? 0),
    reste: Number(rows[0]?.reste ?? 0),
  };
}

/**
 * Lot 16-B : remet le statut d'une commande ouverte d'accord avec ses
 * réceptions — `recue` quand rien ne reste, `recue_partiel` quand une partie
 * est arrivée, `envoyee` sinon. Une commande soldée, annulée ou en brouillon
 * ne bouge pas. À appeler dans la transaction qui a écrit ou retiré la
 * réception, la commande déjà verrouillée.
 */
export async function synchroniserStatutCommande(db: Requetable, commandeId: number): Promise<StatutCommande | null> {
  const { rows } = await db.query('SELECT statut FROM commandes_fournisseur WHERE id = $1', [commandeId]);
  const actuel = rows[0]?.statut as StatutCommande | undefined;
  if (!actuel || !['envoyee', 'recue_partiel', 'recue'].includes(actuel)) return actuel ?? null;

  const q = await quantitesCommande(db, commandeId);
  const voulu: StatutCommande = q.reste === 0 && q.commandee > 0 ? 'recue' : q.recue > 0 ? 'recue_partiel' : 'envoyee';
  if (voulu !== actuel) {
    await db.query(
      `UPDATE commandes_fournisseur
          SET statut = $2,
              date_livraison_reelle = CASE WHEN $3::boolean THEN CURRENT_DATE ELSE NULL END
        WHERE id = $1`,
      [commandeId, voulu, voulu === 'recue']
    );
  }
  return voulu;
}

/**
 * Commande fournisseur : lectures (liste, fiche, rapprochement, compteurs) et
 * écritures transactionnelles.
 *
 * Lot 16-A : une commande n'est pas une dette. Elle ne crée, ne modifie ni ne
 * supprime plus de facture fournisseur (ni donc d'écriture 601/401) : la dette
 * naît de la facture du fournisseur, saisie à part.
 * Lot 16-B : six états en sens unique (`TRANSITIONS_COMMANDE`) ; seule une
 * commande en brouillon se modifie ou se supprime.
 */
export class CommandeService {

  /** Allow-listed sort keys (frontend key → SQL column). Never interpolate raw input. */
  private static readonly SORT_COLUMNS: Record<string, string> = {
    numero: 'c.numero_commande',
    date: 'c.date_commande',
    montant: 'c.sous_total',
    livraison: 'c.date_livraison_prevue',
  };

  /**
   * Paginated order list. Chaque commande porte son commandé, son reçu et son
   * reste à recevoir (lot 16-B) — le reste ne vaut que pour une commande
   * envoyée ou reçue en partie : une commande soldée n'attend plus rien.
   */
  async getAll(options: CommandeListOptions = {}): Promise<{
    data: any[]; total: number; page: number; limit: number;
  }> {
    const limit = Math.min(200, Math.max(1, options.limit || 20));
    const page = Math.max(1, options.page || 1);
    const offset = (page - 1) * limit;

    const sortColumn = CommandeService.SORT_COLUMNS[options.sort || ''] || 'c.date_commande';
    const sortOrder = options.order?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const filters: string[] = ['c.deleted_at IS NULL'];
    const params: any[] = [];

    if (options.statut) {
      filters.push(`c.statut = $${params.length + 1}`);
      params.push(options.statut);
    }
    if (options.search) {
      filters.push(
        `(c.numero_commande ILIKE $${params.length + 1} OR t.raison_sociale ILIKE $${params.length + 2})`
      );
      params.push(`%${options.search}%`, `%${options.search}%`);
    }
    const whereClause = filters.join(' AND ');

    const dataParams = [...params, limit, offset];
    const [{ rows: countRows }, { rows }] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM commandes_fournisseur c
         LEFT JOIN tiers t ON c.tiers_id = t.id
         WHERE ${whereClause}`,
        params
      ),
      pool.query(
        `SELECT c.*, t.raison_sociale as fournisseur_nom,
                q.quantite_commandee, q.quantite_recue,
                CASE WHEN c.statut IN ('envoyee', 'recue_partiel') THEN q.reste ELSE 0 END AS reste_a_recevoir
         FROM commandes_fournisseur c
         LEFT JOIN tiers t ON c.tiers_id = t.id
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(o.qte), 0)::int AS quantite_commandee,
                  COALESCE(SUM(LEAST(o.qte, COALESCE(r.qte, 0))), 0)::int AS quantite_recue,
                  COALESCE(SUM(GREATEST(o.qte - COALESCE(r.qte, 0), 0)), 0)::int AS reste
             FROM (SELECT produit_id, SUM(quantite) AS qte
                     FROM commande_lignes WHERE commande_id = c.id GROUP BY produit_id) o
             LEFT JOIN (SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte
                          FROM reception_lignes rl JOIN receptions r ON r.id = rl.reception_id
                         WHERE r.commande_id = c.id GROUP BY rl.produit_id) r
               ON r.produit_id = o.produit_id
         ) q ON true
         WHERE ${whereClause}
         ORDER BY ${sortColumn} ${sortOrder} NULLS LAST, c.id DESC
         LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
        dataParams
      ),
    ]);

    return { data: rows, total: countRows[0]?.total ?? 0, page, limit };
  }

  /**
   * One order with its lines, or null when it does not exist. Chaque ligne
   * porte son reçu (réparti par produit dans l'ordre des lignes, comme à la
   * réception) ; l'en-tête, son commandé, son reçu et son reste (lot 16-B).
   */
  async getById(id: number): Promise<any | null> {
    const { rows: commandeRows } = await pool.query(
      `SELECT c.*, t.raison_sociale as fournisseur_nom, t.telephone as fournisseur_telephone, t.email as fournisseur_email,
              (SELECT COUNT(*)::int FROM receptions r WHERE r.commande_id = c.id) AS nb_receptions,
              (SELECT COUNT(*)::int FROM factures_fournisseur ff
                WHERE ff.commande_id = c.id AND ff.statut <> 'annulee') AS nb_factures
       FROM commandes_fournisseur c
       LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE c.id = $1 AND c.deleted_at IS NULL`,
      [id]
    );
    if (commandeRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `WITH recu AS (
         SELECT rl.produit_id, SUM(rl.quantite_recue)::int AS qte
         FROM reception_lignes rl
         JOIN receptions r ON r.id = rl.reception_id
         WHERE r.commande_id = $1
         GROUP BY rl.produit_id
       )
       SELECT cl.*, p.nom as produit_nom, p.reference as produit_reference, p.stock as stock, p.stock_min as stock_min,
              LEAST(cl.quantite, GREATEST(0,
                COALESCE(recu.qte, 0)
                - COALESCE(SUM(cl.quantite) OVER (
                    PARTITION BY cl.produit_id ORDER BY cl.id
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
              ))::int AS quantite_recue
       FROM commande_lignes cl
       LEFT JOIN produits p ON cl.produit_id = p.id
       LEFT JOIN recu ON recu.produit_id = cl.produit_id
       WHERE cl.commande_id = $1
       ORDER BY cl.id`,
      [id]
    );

    const q = await quantitesCommande(pool, id);
    const ouverte = STATUTS_RECEVABLES.includes(commandeRows[0].statut);
    return {
      ...commandeRows[0],
      quantite_commandee: q.commandee,
      quantite_recue: q.recue,
      reste_a_recevoir: ouverte ? q.reste : 0,
      lignes: lignesRows,
    };
  }

  /** Order header fields needed alongside a 3-way match result. */
  async getMatchHeader(id: number): Promise<any | null> {
    const { rows } = await pool.query(
      `SELECT c.id, c.numero_commande, c.statut, t.raison_sociale as fournisseur_nom
       FROM commandes_fournisseur c
       LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE c.id = $1`,
      [id]
    );
    return rows[0] ?? null;
  }

  /** Order number for a live (non-deleted) order — used for the PDF filename. */
  async getNumero(id: number): Promise<string | null> {
    const { rows } = await pool.query(
      'SELECT numero_commande FROM commandes_fournisseur WHERE id = $1 AND deleted_at IS NULL',
      [id]
    );
    return rows[0]?.numero_commande ?? null;
  }

  /** Order counts per status (lot 16-B : les six états). */
  async getStats(): Promise<any> {
    const { rows } = await pool.query(
      `SELECT
        COUNT(*) FILTER (WHERE statut = 'brouillon')::int as brouillon,
        COUNT(*) FILTER (WHERE statut = 'envoyee')::int as envoyee,
        COUNT(*) FILTER (WHERE statut = 'recue_partiel')::int as recue_partiel,
        COUNT(*) FILTER (WHERE statut = 'recue')::int as recue,
        COUNT(*) FILTER (WHERE statut = 'soldee')::int as soldee,
        COUNT(*) FILTER (WHERE statut = 'annulee')::int as annulee
       FROM commandes_fournisseur
       WHERE deleted_at IS NULL`
    );
    return rows[0];
  }

  /** Bulk-insert order lines from totals already computed for the header. */
  private async insertCommandeLignes(
    client: any, commandeId: number, lignes: CommandeLigneInput[], totalLignes: number[]
  ): Promise<void> {
    await client.query(
      `INSERT INTO commande_lignes (commande_id, produit_id, quantite, prix_unitaire, total_ligne)
       SELECT $1, unnest($2::int[]), unnest($3::int[]), unnest($4::numeric[]), unnest($5::numeric[])`,
      [commandeId, lignes.map((l) => l.produit_id), lignes.map((l) => l.quantite),
        lignes.map((l) => l.prix_unitaire), totalLignes]
    );
  }

  private assertLignes(lignes: CommandeLigneInput[] | undefined): asserts lignes is CommandeLigneInput[] {
    if (!lignes || lignes.length === 0) {
      throw businessError(400, 'La commande doit contenir au moins un produit');
    }
  }

  /**
   * Create an order (brouillon). Lot 16-A : rien d'autre — ni facture
   * fournisseur, ni écriture, ni dette.
   */
  async create(input: CreateCommandeInput): Promise<{
    id: number;
    numero_commande: string;
    message: string;
  }> {
    const { tiersId, lignes, notes, date_livraison_prevue } = input;
    this.assertLignes(lignes);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const numeroCommande = await generateDocumentNumber('commande', client);
      const { totalLignes, sousTotal } = computeLineTotals(lignes);

      const { rows: commandeResult } = await client.query(
        `INSERT INTO commandes_fournisseur (numero_commande, tiers_id, sous_total, notes, date_livraison_prevue, statut)
         VALUES ($1, $2, $3, $4, $5, 'brouillon') RETURNING id`,
        [numeroCommande, tiersId, sousTotal, notes || null, date_livraison_prevue || null]
      );
      const commandeId = commandeResult[0].id;

      await this.insertCommandeLignes(client, commandeId, lignes, totalLignes);

      await client.query('COMMIT');

      return { id: commandeId, numero_commande: numeroCommande, message: 'Commande créée' };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update a brouillon (lines replaced). Lot 16-B : une commande envoyée,
   * reçue, soldée ou annulée ne se modifie plus (409).
   */
  async update(id: number, input: UpdateCommandeInput): Promise<void> {
    const { tiersId, lignes, notes, date_livraison_prevue } = input;
    this.assertLignes(lignes);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: commandeRows } = await client.query(
        'SELECT statut, numero_commande FROM commandes_fournisseur WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (commandeRows.length === 0) {
        throw businessError(404, 'Commande non trouvée', 'COMMANDE_INTROUVABLE');
      }
      const statut = commandeRows[0].statut as StatutCommande;
      if (statut !== 'brouillon') {
        throw businessError(
          409,
          `La commande ${commandeRows[0].numero_commande} est ${LIBELLES_STATUT[statut] ?? statut} : seul un brouillon se modifie.`,
          'COMMANDE_NON_MODIFIABLE'
        );
      }

      const { totalLignes, sousTotal } = computeLineTotals(lignes);

      await client.query(
        `UPDATE commandes_fournisseur
         SET tiers_id = $1, sous_total = $2, notes = $3, date_livraison_prevue = $4
         WHERE id = $5`,
        [tiersId, sousTotal, notes || null, date_livraison_prevue || null, id]
      );

      await client.query('DELETE FROM commande_lignes WHERE commande_id = $1', [id]);
      await this.insertCommandeLignes(client, id, lignes, totalLignes);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lot 16-B : changer le statut, en sens unique.
   * - brouillon → envoyée ; brouillon ou envoyée sans rien de reçu → annulée ;
   *   reçue en partie → soldée (« Solder le reste ») ;
   * - redemander le statut actuel ne fait rien ;
   * - tout autre passage : 409 `TRANSITION_COMMANDE_INTERDITE`, rien d'écrit.
   * Annuler et solder notent qui, quand et pourquoi (`cloture_*`), et le
   * geste est tracé dans la transaction.
   */
  async updateStatut(
    id: number,
    statut: string,
    options: { motif?: string | null; userId?: number | null; req?: any } = {}
  ): Promise<{ statut: StatutCommande; inchange: boolean }> {
    const vers = statut as StatutCommande;
    if (!STATUTS_COMMANDE.includes(vers)) {
      throw businessError(400, 'Statut de commande inconnu', 'STATUT_INCONNU');
    }
    const motif = options.motif?.trim() || null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: commandeRows } = await client.query(
        'SELECT id, statut, numero_commande, sous_total FROM commandes_fournisseur WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (commandeRows.length === 0) {
        throw businessError(404, 'Commande non trouvée', 'COMMANDE_INTROUVABLE');
      }
      const commande = commandeRows[0];
      const de = commande.statut as StatutCommande;

      if (de === vers) {
        await client.query('COMMIT');
        return { statut: de, inchange: true };
      }

      let autorise = TRANSITIONS_COMMANDE[de]?.includes(vers) ?? false;
      if (autorise && vers === 'annulee') {
        // Une commande qui a reçu quelque chose ne s'annule pas : on la solde.
        const q = await quantitesCommande(client, id);
        if (q.recue > 0) autorise = false;
      }
      if (!autorise) {
        const deVu: StatutCommande = vers === 'annulee' && de === 'envoyee' ? 'recue_partiel' : de;
        throw businessError(409, messageTransitionRefusee(commande.numero_commande, deVu, vers), 'TRANSITION_COMMANDE_INTERDITE');
      }

      const cloture = vers === 'annulee' || vers === 'soldee';
      await client.query(
        `UPDATE commandes_fournisseur
            SET statut = $2,
                cloture_par = CASE WHEN $3::boolean THEN $4::int ELSE cloture_par END,
                cloture_le = CASE WHEN $3::boolean THEN CURRENT_TIMESTAMP ELSE cloture_le END,
                motif_cloture = CASE WHEN $3::boolean THEN $5::text ELSE motif_cloture END
          WHERE id = $1`,
        [id, vers, cloture, options.userId ?? null, motif]
      );

      const action = vers === 'envoyee' ? 'send' : vers === 'annulee' ? 'cancel' : 'solder';
      const apres: Record<string, unknown> = { statut: vers };
      if (vers === 'soldee') apres.reste_non_recu = (await quantitesCommande(client, id)).reste;
      await AuditService.trace(client, {
        userId: options.userId ?? null,
        action,
        table: 'commandes_fournisseur',
        recordId: id,
        documentNumero: commande.numero_commande,
        montant: Number(commande.sous_total),
        motif,
        avant: { statut: de },
        apres,
        req: options.req,
      });

      await client.query('COMMIT');
      return { statut: vers, inchange: false };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Delete a brouillon (lot 16-B). Une commande envoyée ou au-delà a pu être
   * reçue ou facturée : elle s'annule ou se solde, elle ne se supprime pas.
   */
  async delete(id: number, userId: number | null, req?: any): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: cmdRows } = await client.query(
        'SELECT id, statut, numero_commande, sous_total, tiers_id FROM commandes_fournisseur WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (cmdRows.length === 0) {
        throw businessError(404, 'Commande non trouvée', 'COMMANDE_INTROUVABLE');
      }
      const commande = cmdRows[0];
      if (commande.statut !== 'brouillon') {
        throw businessError(
          409,
          `La commande ${commande.numero_commande} est ${LIBELLES_STATUT[commande.statut as StatutCommande] ?? commande.statut} : seul un brouillon se supprime. Annulez-la ou soldez-la.`,
          'COMMANDE_NON_SUPPRIMABLE'
        );
      }

      const { rows: liees } = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM receptions WHERE commande_id = $1) AS receptions,
           (SELECT COUNT(*)::int FROM factures_fournisseur WHERE commande_id = $1 AND statut <> 'annulee') AS factures`,
        [id]
      );
      if (liees[0].receptions > 0 || liees[0].factures > 0) {
        throw businessError(
          409,
          `La commande ${commande.numero_commande} a une réception ou une facture fournisseur : elle ne se supprime pas.`,
          'COMMANDE_NON_SUPPRIMABLE'
        );
      }

      const { rows: lignes } = await client.query(
        'SELECT produit_id, quantite, prix_unitaire FROM commande_lignes WHERE commande_id = $1 ORDER BY id',
        [id]
      );
      await client.query('DELETE FROM commande_lignes WHERE commande_id = $1', [id]);
      await client.query('DELETE FROM commandes_fournisseur WHERE id = $1', [id]);

      await AuditService.trace(client, {
        userId,
        action: 'delete',
        table: 'commandes_fournisseur',
        recordId: id,
        documentNumero: commande.numero_commande,
        montant: Number(commande.sous_total),
        avant: {
          statut: commande.statut,
          tiers_id: commande.tiers_id,
          lignes: lignes.map((l: any) => ({
            produit_id: l.produit_id,
            quantite: l.quantite,
            prix_unitaire: Number(l.prix_unitaire),
          })),
        },
        req,
      });

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const commandeService = new CommandeService();
