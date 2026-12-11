import pool from '../db/connection';
import { BaseService } from './BaseService';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { checkPeriodIsOpen } from './PeriodService';
import { costedStockIn, declarerActeur } from './StockCostingService';
import { businessError, businessStatusOf } from '../utils/errors';
import { createHash } from 'crypto';
import { STATUTS_RECEVABLES, StatutCommande, synchroniserStatutCommande } from './CommandeService';

export interface ReceptionLigneInput {
  produit_id: number;
  quantite_commandee: number;
  quantite_recue: number;
  /** Omitted (or not trusted, see `trustCouts`): the order's unit price. */
  cout_unitaire?: number;
  notes?: string;
}

export interface CreateReceptionInput {
  commande_id: number;
  location_id?: number;
  lignes: ReceptionLigneInput[];
  notes?: string;
  receptionne_par?: number;
  /**
   * False for a role that does not see prices (E2, depot_staff): any
   * `cout_unitaire` it sends is ignored and the order's unit price is used.
   * Defaults to true (a cost sent by admin/manager is kept as before).
   */
  trustCouts?: boolean;
  /**
   * Lot 17-A : clé créée à l'ouverture du formulaire, gardée après une erreur
   * réseau. Même clé et même contenu : la réception existante est rendue.
   */
  cle_saisie?: string;
  /**
   * Lot 17-A : la plus récente réception de la commande que l'écran
   * connaissait (`null` : aucune). Si une autre est arrivée depuis, 409.
   */
  derniere_reception_id?: number | null;
  req?: any;
}

/** Pourquoi une commande ne se réceptionne pas (lot 16-B), en français. */
const REFUS_RECEPTION: Partial<Record<StatutCommande, string>> = {
  brouillon: 'est un brouillon : envoyez-la au fournisseur avant de la réceptionner.',
  recue: 'est entièrement reçue : il ne reste rien à réceptionner.',
  soldee: 'est soldée : le reste ne viendra pas, elle ne se réceptionne plus.',
  annulee: 'est annulée : elle ne se réceptionne pas.',
};

export interface ReceptionRecord {
  id: number;
  commande_id: number;
  numero_reception: string;
  date_reception: string;
  receptionne_par: number | null;
  notes: string | null;
  created_at: string;
}

/**
 * Empreinte du contenu d'une réception (lot 17-A) : même clé + même contenu =
 * même geste. Le coût n'y entre que s'il est pris en compte (admin, gérant).
 */
function empreinteReception(input: CreateReceptionInput, locationId: number): string {
  const trustCouts = input.trustCouts !== false;
  const lignes = [...(input.lignes ?? [])]
    .map((l) => [
      Number(l.produit_id),
      Number(l.quantite_recue),
      trustCouts && l.cout_unitaire !== undefined && l.cout_unitaire !== null ? Number(l.cout_unitaire) : null,
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash('sha256')
    .update(JSON.stringify([
      Number(input.commande_id), Number(locationId),
      lignes, (input.notes || '').trim(),
    ]))
    .digest('hex');
}

export class ReceptionService extends BaseService<ReceptionRecord> {
  protected tableName = 'receptions';
  protected selectColumns = 'r.id, r.commande_id, r.numero_reception, r.date_reception, r.receptionne_par, r.notes, r.created_at, c.numero_commande, f.nom as fournisseur_nom';
  protected defaultSortColumn = 'created_at';
  protected allowedSortColumns = ['created_at', 'date_reception', 'numero_reception'];

  private async getPrincipalLocationId(client: any): Promise<number> {
    const { rows } = await client.query(
      'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true LIMIT 1'
    );

    if (rows.length === 0) {
      throw businessError(400, 'Aucune location principale active configuree');
    }

    return rows[0].id;
  }

  /**
   * Get all receptions with supplier info and pagination
   */
  async getAll(options?: { search?: string; page?: number; limit?: number }): Promise<{ data: any[]; total: number }> {
    const page = options?.page || 1;
    const limit = options?.limit || 20;
    const offset = (page - 1) * limit;
    
    let query = `
      SELECT r.*, c.numero_commande, t.raison_sociale as fournisseur_nom, t.id as fournisseur_id
      FROM receptions r
      LEFT JOIN commandes_fournisseur c ON r.commande_id = c.id
      LEFT JOIN tiers t ON c.tiers_id = t.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (options?.search) {
      query += ' AND (r.numero_reception ILIKE $1 OR c.numero_commande ILIKE $2 OR t.raison_sociale ILIKE $3)';
      params.push(`%${options.search}%`, `%${options.search}%`, `%${options.search}%`);
    }

    query += ' ORDER BY r.created_at DESC';
    query += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Get total count
    let countQuery = `
      SELECT COUNT(*) as total
      FROM receptions r
      LEFT JOIN commandes_fournisseur c ON r.commande_id = c.id
      LEFT JOIN tiers t ON c.tiers_id = t.id
      WHERE 1=1
    `;
    const countParams: any[] = [];
    if (options?.search) {
      countQuery += ' AND (r.numero_reception ILIKE $1 OR c.numero_commande ILIKE $2 OR t.raison_sociale ILIKE $3)';
      countParams.push(`%${options.search}%`, `%${options.search}%`, `%${options.search}%`);
    }
    const { rows: countRows } = await pool.query(countQuery, countParams);
    const total = parseInt(countRows[0].total);

    return { data: rows, total };
  }

  /**
   * Get reception with line items
   */
  async getById(id: number): Promise<any | null> {
    const { rows: receptionRows } = await pool.query(
      `SELECT r.*, c.numero_commande, t.raison_sociale as fournisseur_nom, t.id as fournisseur_id
       FROM receptions r
       LEFT JOIN commandes_fournisseur c ON r.commande_id = c.id
       LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE r.id = $1`,
      [id]
    );

    if (receptionRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT rl.*, p.nom as produit_nom, p.reference as produit_reference, p.code_barre
       FROM reception_lignes rl
       LEFT JOIN produits p ON rl.produit_id = p.id
       WHERE rl.reception_id = $1`,
      [id]
    );

    return {
      ...receptionRows[0],
      lignes: lignesRows,
    };
  }

  /**
   * Create reception with stock update (transactional).
   *
   * Lot 17-A — une réception n'entre qu'une fois :
   * - la clé de saisie (`cle_saisie`) est verrouillée puis cherchée : un
   *   renvoi (double clic, coupure, Chrome qui rejoue) rend la réception déjà
   *   écrite, une clé réutilisée pour un autre contenu est refusée (409) ;
   * - la commande est verrouillée (`FOR UPDATE`) AVANT toute lecture du reste
   *   à recevoir : deux validations simultanées passent l'une après l'autre et
   *   la seconde voit ce que la première a reçu ;
   * - commande inexistante : 404 ; ni envoyée ni reçue en partie : 409 ;
   *   rien de reçu : 422 ; une réception arrivée depuis que l'écran a lu la
   *   commande (`derniere_reception_id`) : 409, l'écran relit le déjà reçu.
   * Lot 17-B — le coût d'entrée ne dépend pas de qui reçoit : celui envoyé
   * par l'admin ou le gérant, sinon le prix moyen pondéré du produit sur la
   * commande ; un 0 est un vrai 0 (article offert), jamais « coût inconnu ».
   * Lot 16-B — la commande passe « reçue en partie » ou « reçue ».
   */
  async create(input: CreateReceptionInput): Promise<{ id: number; numero_reception: string; deja_enregistree?: boolean }> {
    const client = await pool.connect();
    const cle = input.cle_saisie?.trim() || null;
    let empreinte: string | null = null;
    let enTransaction = false;

    try {
      await client.query('BEGIN');
      enTransaction = true;

      // L'emplacement effectif d'abord : la même saisie, avec ou sans
      // l'emplacement principal écrit, est le même geste (empreinte).
      const effectiveLocationId = input.location_id || await this.getPrincipalLocationId(client);
      empreinte = cle ? empreinteReception(input, effectiveLocationId) : null;

      // Lot 17-A : même clé = même réception. Verrou par clé dans la
      // transaction : un renvoi arrivé pendant le premier envoi attend, puis
      // le retrouve.
      if (cle) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 17))', [`reception:${cle}`]);
        const { rows: deja } = await client.query(
          'SELECT id, numero_reception, empreinte_saisie FROM receptions WHERE cle_saisie = $1',
          [cle]
        );
        if (deja[0]) {
          await client.query('ROLLBACK');
          enTransaction = false;
          if (deja[0].empreinte_saisie && deja[0].empreinte_saisie !== empreinte) {
            throw businessError(
              409,
              `La réception ${deja[0].numero_reception} est déjà enregistrée avec cette saisie, pour un autre contenu. Rouvrez le formulaire pour une nouvelle réception.`,
              'RECEPTION_CLE_AUTRE_CONTENU'
            );
          }
          return { id: deja[0].id, numero_reception: deja[0].numero_reception, deja_enregistree: true };
        }
      }

      await checkPeriodIsOpen(new Date(), client);

      const { commande_id, notes, receptionne_par, req } = input;
      await declarerActeur(client, receptionne_par);

      // Lot 17-A : la commande d'abord, verrouillée.
      const { rows: commandeRows } = await client.query(
        'SELECT id, statut, numero_commande FROM commandes_fournisseur WHERE id = $1 FOR UPDATE',
        [commande_id]
      );
      if (commandeRows.length === 0) {
        throw businessError(404, 'Commande fournisseur introuvable', 'COMMANDE_INTROUVABLE');
      }
      const commande = commandeRows[0];
      const statutCommande = commande.statut as StatutCommande;
      if (!STATUTS_RECEVABLES.includes(statutCommande)) {
        throw businessError(
          409,
          `La commande ${commande.numero_commande} ${REFUS_RECEPTION[statutCommande] ?? 'ne se réceptionne pas.'}`,
          'COMMANDE_NON_RECEVABLE'
        );
      }

      if (input.derniere_reception_id !== undefined) {
        const { rows: derniere } = await client.query(
          'SELECT MAX(id) AS id FROM receptions WHERE commande_id = $1',
          [commande_id]
        );
        const enBase = derniere[0]?.id != null ? Number(derniere[0].id) : null;
        const lue = input.derniere_reception_id != null ? Number(input.derniere_reception_id) : null;
        if (enBase !== lue) {
          throw businessError(
            409,
            `Une réception de la commande ${commande.numero_commande} a été enregistrée entre-temps : relisez le déjà reçu avant de valider.`,
            'RECEPTION_MODIFIEE'
          );
        }
      }

      if (!input.lignes || input.lignes.length === 0) {
        throw businessError(400, 'La réception doit contenir au moins un produit');
      }
      if (!input.lignes.some((l) => Number(l.quantite_recue) > 0)) {
        throw businessError(422, 'Rien n’est reçu : saisissez au moins une quantité.', 'RECEPTION_VIDE');
      }

      // L'emplacement de destination existe, est actif, et n'est pas le
      // « Défectueux » d'une boutique (lot 05-C/2 : il ne garde que des
      // articles rendus abîmés ; la marchandise d'un fournisseur se range en
      // boutique ou au dépôt).
      const { rows: locRows } = await client.query(
        'SELECT id, nom, actif, location_type FROM stock_locations WHERE id = $1',
        [effectiveLocationId]
      );
      const destination = locRows[0];
      if (!destination) {
        throw businessError(422, 'Emplacement de réception introuvable : choisissez une boutique ou un dépôt.', 'EMPLACEMENT_INTROUVABLE');
      }
      if (!destination.actif) {
        throw businessError(422, `L’emplacement « ${destination.nom} » est désactivé : choisissez un emplacement actif.`, 'EMPLACEMENT_INACTIF');
      }
      if (destination.location_type === 'defectueux') {
        throw businessError(
          422,
          `« ${destination.nom} » garde les articles rendus défectueux : la marchandise d’un fournisseur se range dans une boutique ou un dépôt.`,
          'EMPLACEMENT_DEFECTUEUX'
        );
      }

      // Lot 17-B : coût de chaque ligne — celui envoyé par un rôle qui voit
      // les prix, sinon le prix moyen pondéré du produit sur la commande (0
      // compris : un article offert entre à coût zéro). Le dépôt ne voit
      // aucun prix (E2) : son coût envoyé est ignoré.
      const { rows: prixRows } = await client.query(
        `SELECT produit_id,
                ROUND(SUM(quantite * prix_unitaire) / NULLIF(SUM(quantite), 0), 2) AS prix
         FROM commande_lignes WHERE commande_id = $1 GROUP BY produit_id`,
        [commande_id]
      );
      const prixCommande = new Map<number, number>(
        prixRows.map((r: any) => [Number(r.produit_id), r.prix != null ? Number(r.prix) : 0])
      );
      const trustCouts = input.trustCouts !== false;
      const lignes = input.lignes.map((ligne) => ({
        ...ligne,
        produit_id: Number(ligne.produit_id),
        quantite_recue: Number(ligne.quantite_recue),
        quantite_commandee: Number(ligne.quantite_commandee),
        cout_unitaire: trustCouts && ligne.cout_unitaire !== undefined && ligne.cout_unitaire !== null
          ? Number(ligne.cout_unitaire)
          : prixCommande.get(Number(ligne.produit_id)) ?? 0,
      }));

      // --- 3-way match control: block over-receipt beyond what was ordered. ---
      // Read AFTER the order lock: a concurrent reception of the same order
      // has committed by now and is counted.
      const { rows: orderedRows } = await client.query(
        'SELECT produit_id, SUM(quantite) AS qte FROM commande_lignes WHERE commande_id = $1 GROUP BY produit_id',
        [commande_id]
      );
      const orderedMap = new Map<number, number>(orderedRows.map((r: any) => [Number(r.produit_id), Number(r.qte)]));
      const { rows: receivedRows } = await client.query(
        `SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte
         FROM reception_lignes rl JOIN receptions r ON rl.reception_id = r.id
         WHERE r.commande_id = $1 GROUP BY rl.produit_id`,
        [commande_id]
      );
      const receivedMap = new Map<number, number>(receivedRows.map((r: any) => [Number(r.produit_id), Number(r.qte)]));
      // Aggregate this reception's quantities per product (a product may repeat across lines).
      const incomingMap = new Map<number, number>();
      for (const ligne of lignes) {
        incomingMap.set(ligne.produit_id, (incomingMap.get(ligne.produit_id) || 0) + ligne.quantite_recue);
      }
      // Product names for the messages: the depot user must read which
      // product is over, not an internal id (U-20).
      const { rows: nomRows } = await client.query(
        'SELECT id, nom FROM produits WHERE id = ANY($1::int[])',
        [[...incomingMap.keys()]]
      );
      const nomByProduit = new Map<number, string>(nomRows.map((r: any) => [Number(r.id), r.nom]));
      for (const [produitId, incoming] of incomingMap) {
        const ordered = orderedMap.get(produitId) || 0;
        const already = receivedMap.get(produitId) || 0;
        const nom = nomByProduit.get(produitId) ?? `n° ${produitId}`;
        if (!orderedMap.has(produitId)) {
          throw businessError(422, `Le produit « ${nom} » ne figure pas dans cette commande.`, 'OVER_RECEIPT');
        }
        if (already + incoming > ordered) {
          throw businessError(
            422,
            `Réception excessive pour « ${nom} » : reste à recevoir ${Math.max(0, ordered - already)} ` +
            `(commandé ${ordered}, déjà reçu ${already}).`,
            'OVER_RECEIPT'
          );
        }
      }

      // Generate reception number via sequence
      const { rows: seqRows } = await client.query("SELECT nextval('reception_numero_seq') as num");
      const numeroReception = `REC-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

      const { rows: receptionResult } = await client.query(
        `INSERT INTO receptions (numero_reception, commande_id, notes, receptionne_par, location_id, cle_saisie, empreinte_saisie)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [numeroReception, commande_id, notes || null, receptionne_par || null, effectiveLocationId, cle, empreinte]
      );
      const receptionId = receptionResult[0].id;

      // Insert line items in one statement; the costed stock-in stays a
      // per-line call — it owns the weighted-average CMP math (same-product
      // lines must compound sequentially). Movements and prix_achat sync are
      // collected during the loop and written set-based afterwards.
      const rlProduits: number[] = [];
      const rlQtesCmd: number[] = [];
      const rlQtesRecues: number[] = [];
      const rlCouts: number[] = [];
      const rlTotaux: number[] = [];
      const rlEcarts: number[] = [];
      const rlNotes: (string | null)[] = [];
      for (const ligne of lignes) {
        rlProduits.push(ligne.produit_id);
        rlQtesCmd.push(ligne.quantite_commandee);
        rlQtesRecues.push(ligne.quantite_recue);
        rlCouts.push(ligne.cout_unitaire);
        rlTotaux.push(ligne.quantite_recue * ligne.cout_unitaire);
        rlEcarts.push(ligne.quantite_recue - ligne.quantite_commandee);
        rlNotes.push(ligne.notes || null);
      }
      await client.query(
        `INSERT INTO reception_lignes
           (reception_id, produit_id, quantite_commandee, quantite_recue, cout_unitaire, total_ligne, ecart, notes)
         SELECT $1, unnest($2::int[]), unnest($3::int[]), unnest($4::int[]), unnest($5::numeric[]), unnest($6::numeric[]), unnest($7::int[]), unnest($8::text[])`,
        [receptionId, rlProduits, rlQtesCmd, rlQtesRecues, rlCouts, rlTotaux, rlEcarts, rlNotes]
      );

      // Stable-order lock (produit_id ASC) on the rows costedStockIn will
      // touch — removes deadlock exposure between concurrent receptions.
      await client.query(
        `SELECT produit_id FROM stock_par_location
         WHERE location_id = $2 AND produit_id = ANY($1::int[])
         ORDER BY produit_id
         FOR UPDATE`,
        [[...new Set(rlProduits)], effectiveLocationId]
      );

      const mvtProduits: number[] = [];
      const mvtQtes: number[] = [];
      const mvtAvant: number[] = [];
      const mvtApres: number[] = [];
      const prixAchatByProduit = new Map<number, number>();
      for (const ligne of lignes) {
        // Single costed stock-in recomputes the weighted-average CMP from the
        // pre-inflow row. Lot 17-B : le coût est toujours connu ici (0 compris).
        if (ligne.quantite_recue > 0) {
          const stockIn = await costedStockIn(client, {
            produitId: ligne.produit_id,
            locationId: effectiveLocationId,
            quantite: ligne.quantite_recue,
            unitCost: ligne.cout_unitaire,
          });
          mvtProduits.push(ligne.produit_id);
          mvtQtes.push(ligne.quantite_recue);
          mvtAvant.push(stockIn.stockAvant);
          mvtApres.push(stockIn.stockApres);
          // last same-product line wins — identical to the sequential loop
          prixAchatByProduit.set(ligne.produit_id, stockIn.cmpApres);
        }
      }

      if (mvtProduits.length > 0) {
        await client.query(
          `INSERT INTO mouvements_stock
             (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
           SELECT unnest($1::int[]), 'commande', unnest($2::int[]), unnest($3::int[]), unnest($4::int[]), $5, $6, $7`,
          [mvtProduits, mvtQtes, mvtAvant, mvtApres, `Réception — ${numeroReception}`, numeroReception, effectiveLocationId]
        );
      }
      if (prixAchatByProduit.size > 0) {
        const ids = [...prixAchatByProduit.keys()];
        const cmps = ids.map((id) => prixAchatByProduit.get(id)!);
        await client.query(
          `UPDATE produits p
           SET prix_achat = v.cmp
           FROM (SELECT unnest($1::int[]) AS pid, unnest($2::numeric[]) AS cmp) v
           WHERE p.id = v.pid`,
          [ids, cmps]
        );
      }

      // Lot 16-B : « reçue » quand rien ne reste, « reçue en partie » sinon.
      await synchroniserStatutCommande(client, commande_id);

      // Trace dans la transaction : un ROLLBACK l'efface avec la réception.
      // Un renvoi de la même clé est rendu plus haut, sans seconde trace.
      if (receptionne_par) {
        await AuditService.trace(client, {
          userId: receptionne_par,
          action: 'create',
          table: 'receptions',
          recordId: receptionId,
          documentNumero: numeroReception,
          montant: Math.round(rlTotaux.reduce((s, t) => s + t, 0) * 100) / 100,
          magasinId: await magasinDeLocation(client, effectiveLocationId),
          req,
          apres: {
            numero_reception: numeroReception,
            commande_id,
            numero_commande: commande.numero_commande,
            location_id: effectiveLocationId,
          },
        });
      }

      await client.query('COMMIT');

      logger.info({ receptionId, numeroReception, commande_id }, 'Reception created');

      return { id: receptionId, numero_reception: numeroReception };
    } catch (error) {
      if (enTransaction) await client.query('ROLLBACK');
      // Filet : l'index unique a refusé une clé déjà écrite (le verrou par
      // clé rend ce cas improbable) — même contenu : la réception existante.
      if (cle && (error as any)?.code === '23505' && String((error as any)?.constraint || '').includes('cle_saisie')) {
        const { rows } = await pool.query(
          'SELECT id, numero_reception, empreinte_saisie FROM receptions WHERE cle_saisie = $1',
          [cle]
        );
        if (rows[0] && (!rows[0].empreinte_saisie || rows[0].empreinte_saisie === empreinte)) {
          return { id: rows[0].id, numero_reception: rows[0].numero_reception, deja_enregistree: true };
        }
        if (rows[0]) {
          throw businessError(
            409,
            `La réception ${rows[0].numero_reception} est déjà enregistrée avec cette saisie, pour un autre contenu. Rouvrez le formulaire pour une nouvelle réception.`,
            'RECEPTION_CLE_AUTRE_CONTENU'
          );
        }
      }
      if (!businessStatusOf(error)) logger.error({ err: error }, 'Error creating reception');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get pending orders (available for reception)
   */
  async getPendingOrders(): Promise<any[]> {
    // Lot 16-B : à recevoir = envoyée ou reçue en partie.
    const { rows } = await pool.query(
      `SELECT c.*, t.raison_sociale as fournisseur_nom,
        (SELECT COUNT(*) FROM receptions r WHERE r.commande_id = c.id) as receptions_count
       FROM commandes_fournisseur c
       LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE c.statut = ANY($1::text[]) AND c.deleted_at IS NULL
       ORDER BY c.date_commande ASC`,
      [STATUTS_RECEVABLES]
    );
    return rows;
  }

  /**
   * Get order details for reception creation
   */
  async getOrderDetails(commandeId: number, locationId?: number | null): Promise<any | null> {
    // Lot 17-A : `derniere_reception_id` — l'écran le renvoie à la validation ;
    // une réception arrivée entre-temps est refusée (409) au lieu de doubler.
    const { rows: commandeRows } = await pool.query(
      `SELECT c.*, t.raison_sociale as fournisseur_nom, t.id as fournisseur_id,
              (SELECT MAX(r.id) FROM receptions r WHERE r.commande_id = c.id) AS derniere_reception_id
       FROM commandes_fournisseur c
       LEFT JOIN tiers t ON c.tiers_id = t.id
       WHERE c.id = $1`,
      [commandeId]
    );

    if (commandeRows.length === 0) return null;

    // Lot 17-B : stock et coût moyen de l'emplacement de destination (choisi,
    // sinon le principal), pour l'aperçu « coût moyen avant → après ».
    let destination: number | null = null;
    if (locationId) {
      const { rows } = await pool.query(
        `SELECT id FROM stock_locations WHERE id = $1 AND actif = true AND location_type <> 'defectueux'`,
        [locationId]
      );
      destination = rows[0]?.id ?? null;
    }
    if (!destination) {
      const { rows } = await pool.query(
        'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
      );
      destination = rows[0]?.id ?? null;
    }

    // Already-received quantities are recorded per product (reception_lignes
    // carry no commande_ligne id), so a product ordered on two lines gets its
    // received total spread over them in line order.
    const { rows: lignesRows } = await pool.query(
      `WITH recu AS (
         SELECT rl.produit_id, SUM(rl.quantite_recue)::int AS qte
         FROM reception_lignes rl
         JOIN receptions r ON r.id = rl.reception_id
         WHERE r.commande_id = $1
         GROUP BY rl.produit_id
       )
       SELECT cl.*, p.nom as produit_nom, p.reference as produit_reference, p.code_barre, p.stock as stock_actuel,
              LEAST(cl.quantite, GREATEST(0,
                COALESCE(recu.qte, 0)
                - COALESCE(SUM(cl.quantite) OVER (
                    PARTITION BY cl.produit_id ORDER BY cl.id
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
              ))::int AS quantite_deja_recue,
              COALESCE(spl.quantite, 0)::int AS stock_emplacement,
              COALESCE(spl.cmp, 0) AS cmp_emplacement
       FROM commande_lignes cl
       LEFT JOIN produits p ON cl.produit_id = p.id
       LEFT JOIN recu ON recu.produit_id = cl.produit_id
       LEFT JOIN stock_par_location spl ON spl.produit_id = cl.produit_id AND spl.location_id = $2
       WHERE cl.commande_id = $1
       ORDER BY cl.id`,
      [commandeId, destination]
    );

    return {
      ...commandeRows[0],
      destination_location_id: destination,
      lignes: lignesRows.map((l: any) => ({
        ...l,
        quantite_restante: Math.max(0, Number(l.quantite) - Number(l.quantite_deja_recue)),
      })),
    };
  }

  /**
   * Get reception statistics
   */
  async getStats(): Promise<any> {
    const { rows } = await pool.query(
      `SELECT 
        COUNT(*) as total_receptions,
        COALESCE(SUM(rl.total_ligne), 0) as valeur_totale,
        COALESCE(AVG(rl.ecart), 0) as ecart_moyen,
        COUNT(DISTINCT r.commande_id) as commandes_traitees
       FROM receptions r
       LEFT JOIN reception_lignes rl ON r.id = rl.reception_id`
    );
    return rows[0];
  }

  /**
   * Delete reception (and reverse stock changes)
   */
  async delete(id: number, userId?: number, req?: any): Promise<boolean> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId);

      // La réception verrouillée : deux suppressions simultanées passent
      // l'une après l'autre, la seconde ne la trouve plus (404).
      const { rows: receptionRows } = await client.query('SELECT * FROM receptions WHERE id = $1 FOR UPDATE', [id]);
      if (receptionRows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      // Lot 16-B : une commande soldée ou annulée est close ; ses réceptions
      // restent (sinon « soldée » sans rien de reçu).
      const { rows: cmdRows } = await client.query(
        'SELECT id, statut, numero_commande FROM commandes_fournisseur WHERE id = $1 FOR UPDATE',
        [receptionRows[0].commande_id]
      );
      const cmd = cmdRows[0];
      if (cmd && (cmd.statut === 'soldee' || cmd.statut === 'annulee')) {
        throw businessError(
          409,
          `La commande ${cmd.numero_commande} est ${cmd.statut === 'soldee' ? 'soldée' : 'annulée'} : ses réceptions ne se suppriment plus.`,
          'COMMANDE_CLOTUREE'
        );
      }

      // Reverse stock changes
      const { rows: receptionLocationRows } = await client.query(
        'SELECT COALESCE(location_id, (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true LIMIT 1)) as effective_location_id FROM receptions WHERE id = $1',
        [id]
      );
      const effectiveLocationId = receptionLocationRows[0]?.effective_location_id;

      const { rows: lignesRows } = await client.query(
        'SELECT produit_id, quantite_recue, total_ligne FROM reception_lignes WHERE reception_id = $1',
        [id]
      );
      const montantReception =
        Math.round(lignesRows.reduce((s: number, l: any) => s + (Number(l.total_ligne) || 0), 0) * 100) / 100;
      // Même ordre de verrous que la réception (produit_id croissant).
      await client.query(
        `SELECT produit_id FROM stock_par_location
         WHERE location_id = $2 AND produit_id = ANY($1::int[])
         ORDER BY produit_id
         FOR UPDATE`,
        [[...new Set(lignesRows.map((l: any) => Number(l.produit_id)))], effectiveLocationId]
      );

      for (const ligne of lignesRows) {
        const { rows: stockBefore } = await client.query(
          'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
          [ligne.produit_id, effectiveLocationId]
        );
        const stockAvant = stockBefore.length > 0 ? parseInt(stockBefore[0].quantite) : 0;
        const stockApres = Math.max(0, stockAvant - ligne.quantite_recue);

        await client.query(
          `UPDATE stock_par_location
           SET quantite = GREATEST(0, quantite - $1)
           WHERE produit_id = $2 AND location_id = $3`,
          [ligne.quantite_recue, ligne.produit_id, effectiveLocationId]
        );

        // Record a compensating stock movement so the ledger matches stock_par_location.
        await client.query(
          `INSERT INTO mouvements_stock
             (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
           VALUES ($1, 'ajustement', $2, $3, $4, $5, $6, $7)`,
          [
            ligne.produit_id,
            stockApres - stockAvant,
            stockAvant,
            stockApres,
            `Annulation réception #${id}`,
            `RECEPTION-DELETE-${id}`,
            effectiveLocationId,
          ]
        );
      }

      // Delete reception lines and reception
      await client.query('DELETE FROM reception_lignes WHERE reception_id = $1', [id]);
      await client.query('DELETE FROM receptions WHERE id = $1', [id]);

      // Lot 16-B : le statut suit ce qui reste reçu ; une commande soldée ou
      // annulée n'est jamais rouverte.
      await synchroniserStatutCommande(client, receptionRows[0].commande_id);

      // Trace dans la transaction, avec ce qu'était la réception.
      if (userId) {
        await AuditService.trace(client, {
          userId: userId,
          action: 'delete',
          table: 'receptions',
          recordId: id,
          documentNumero: receptionRows[0].numero_reception,
          montant: montantReception,
          magasinId: await magasinDeLocation(client, effectiveLocationId),
          req,
          avant: {
            numero_reception: receptionRows[0].numero_reception,
            commande_id: receptionRows[0].commande_id,
            numero_commande: cmd?.numero_commande ?? null,
            lignes: lignesRows.map((l: any) => ({ produit_id: l.produit_id, quantite_recue: l.quantite_recue })),
          },
        });
      }

      await client.query('COMMIT');

      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export const receptionService = new ReceptionService();
