import pool from '../db/connection';
import { BaseService } from './BaseService';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { costedStockIn, declarerActeur } from './StockCostingService';
import { acteurDe, boutiquesDeVente } from './StockMagasinService';
import { ROLES_TOUS_EMPLACEMENTS, userLocationIds } from '../middleware/permissions';

/** Qui lit ou agit (lot 13-E) : le rôle décide de ce qu'il voit et reçoit. */
export interface LecteurTransfert {
  id: number;
  role?: string | null;
}

/** Réception d'une ligne : la quantité réellement arrivée (lot 13-E). */
export interface LigneRecue {
  produit_id: number;
  quantite_recue: number;
}

export interface ManquantTransfert {
  produit_id: number;
  produit_nom: string;
  quantite: number;
}

/** Un mouvement de stock d'un transfert, avant son écriture groupée. */
interface MouvementTransfert {
  produitId: number;
  type: 'transfert' | 'perte';
  quantite: number;
  avant: number;
  apres: number;
  raison: string;
  reference: string;
  locationId: number;
  transferId: number;
  motif?: string | null;
}

const VENDEURS = ['magasin_staff', 'caissier'];
const partout = (l?: LecteurTransfert | null) => !l || !l.role || ROLES_TOUS_EMPLACEMENTS.includes(l.role);

export interface TransferLigneInput {
  produit_id: number;
  quantite_demandee: number;
}

export interface CreateTransferInput {
  location_source_id: number;
  location_destination_id: number;
  lignes: TransferLigneInput[];
  notes?: string;
  cree_par?: number;
  req?: any;
}

export interface TransferRecord {
  id: number;
  numero_transfer: string;
  location_source_id: number;
  location_destination_id: number;
  date_transfer: string;
  statut: string;
  notes: string | null;
  cree_par: number | null;
  created_at: string;
}

export class StockTransferService extends BaseService<TransferRecord> {
  protected tableName = 'stock_transfers';
  protected selectColumns =
    'st.id, st.numero_transfer, st.location_source_id, st.location_destination_id, st.date_transfer, st.statut, st.notes, st.cree_par, st.created_at, ls.nom as source_nom, ld.nom as destination_nom, ' +
    'st.expedie_le, st.recu_le, ue.nom_complet AS expedie_par_nom, ur.nom_complet AS recu_par_nom';
  protected defaultSortColumn = 'created_at';
  protected allowedSortColumns = ['created_at', 'date_transfer', 'statut'];

  /**
   * FROM clause shared by the list, its count and the detail: source and
   * destination names plus the demande the transfer executes (linked either
   * way — stock_transfers.demande_id, or demandes.transfert_id set by the
   * sync trigger).
   */
  private readonly fromClause = `
      FROM stock_transfers st
      LEFT JOIN stock_locations ls ON st.location_source_id = ls.id
      LEFT JOIN stock_locations ld ON st.location_destination_id = ld.id
      LEFT JOIN utilisateurs ue ON ue.id = st.expedie_par
      LEFT JOIN utilisateurs ur ON ur.id = st.recu_par
      LEFT JOIN LATERAL (
        SELECT d.id, d.numero
        FROM demandes_reapprovisionnement d
        WHERE d.id = st.demande_id OR d.transfert_id = st.id
        ORDER BY (d.id = st.demande_id) DESC NULLS LAST, d.id DESC
        LIMIT 1
      ) dem ON true`;

  private readonly demandeColumns = 'dem.id AS demande_id, dem.numero AS demande_numero';

  /**
   * Get all transfers with pagination. `search` matches, word by word, the
   * transfer number, the source or destination (name or code) and the linked
   * demande number.
   */
  async getAll(
    options?: { search?: string; statut?: string; page?: number; limit?: number },
    lecteur?: LecteurTransfert | null
  ): Promise<{ data: any[]; total: number }> {
    // Lot 2 : bornes de sûreté (le contrôleur borne déjà) — un LIMIT ou un
    // OFFSET négatif finissait en 500.
    const page = Math.max(1, Math.trunc(Number(options?.page) || 1));
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(options?.limit) || 20)));
    const offset = (page - 1) * limit;

    let where = ' WHERE 1=1';
    const params: any[] = [];

    // Lot 13-E : vendeur et caissier voient les transferts de leurs boutiques
    // (départ ou arrivée) ; les autres rôles, comme avant (le dépôt chez soi : 13-D2).
    const visibles = await this.emplacementsVisibles(lecteur);
    if (visibles) {
      where += ` AND (st.location_source_id = ANY($${params.length + 1}::int[]) OR st.location_destination_id = ANY($${params.length + 1}::int[]))`;
      params.push(visibles);
    }

    if (options?.statut) {
      where += ` AND st.statut::text = $${params.length + 1}`;
      params.push(options.statut);
    }

    const words = (options?.search ?? '').trim().split(/\s+/).filter(Boolean);
    for (const word of words) {
      const p = `$${params.length + 1}`;
      where += ` AND (st.numero_transfer ILIKE ${p}
                  OR COALESCE(ls.nom, '') ILIKE ${p} OR COALESCE(ls.code, '') ILIKE ${p}
                  OR COALESCE(ld.nom, '') ILIKE ${p} OR COALESCE(ld.code, '') ILIKE ${p}
                  OR COALESCE(dem.numero, '') ILIKE ${p})`;
      params.push(`%${word}%`);
    }

    const query = `
      SELECT ${this.selectColumns}, ${this.demandeColumns}
      ${this.fromClause}
      ${where}
      ORDER BY st.created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(query, [...params, limit, offset]),
      pool.query(`SELECT COUNT(*) AS total ${this.fromClause} ${where}`, params),
    ]);
    const total = parseInt(countRows[0].total);

    const recevables = await this.emplacementsRecevables(lecteur);
    return { data: rows.map((r: any) => ({ ...r, peut_recevoir: this.peutRecevoir(r, recevables) })), total };
  }

  /** Emplacements dont le lecteur voit les transferts ; null = tous. */
  private async emplacementsVisibles(lecteur?: LecteurTransfert | null, db?: any): Promise<number[] | null> {
    if (partout(lecteur) || !VENDEURS.includes(lecteur!.role!)) return null;
    return (await boutiquesDeVente({ id: lecteur!.id, role: lecteur!.role }, db)).map((b) => b.id);
  }

  /**
   * Emplacements où le lecteur réceptionne ; null = partout (admin, gérant).
   * Vendeur et caissier : leurs boutiques de vente (13-D1) ; dépôt : ses
   * emplacements affectés ; lecteur : nulle part.
   */
  private async emplacementsRecevables(lecteur?: LecteurTransfert | null, db?: any): Promise<number[] | null> {
    if (partout(lecteur)) return null;
    if (VENDEURS.includes(lecteur!.role!)) return (await boutiquesDeVente({ id: lecteur!.id, role: lecteur!.role }, db)).map((b) => b.id);
    if (lecteur!.role === 'depot_staff') return userLocationIds({ id: lecteur!.id, role: lecteur!.role }, { db });
    return [];
  }

  private peutRecevoir(t: any, recevables: number[] | null): boolean {
    if (t.statut !== 'en_cours' || !t.expedie_le) return false;
    return recevables === null || recevables.includes(Number(t.location_destination_id));
  }

  /**
   * Get transfer with line items
   */
  async getById(id: number, lecteur?: LecteurTransfert | null): Promise<any | null> {
    const { rows: transferRows } = await pool.query(
      `SELECT ${this.selectColumns}, ${this.demandeColumns}
       ${this.fromClause}
       WHERE st.id = $1`,
      [id]
    );

    if (transferRows.length === 0) return null;
    const transfert = transferRows[0];
    const visibles = await this.emplacementsVisibles(lecteur);
    if (
      visibles &&
      !visibles.includes(Number(transfert.location_source_id)) &&
      !visibles.includes(Number(transfert.location_destination_id))
    ) {
      return null;
    }

    // Colonnes nommées : le coût figé à l'expédition ne va qu'à l'admin et au
    // gérant (le dépôt et la boutique ne voient que des quantités).
    const { rows: lignesRows } = await pool.query(
      `SELECT stl.id, stl.transfer_id, stl.produit_id, stl.quantite_demandee, stl.quantite_transferee,
              stl.quantite_recue, stl.demande_ligne_id, stl.created_at,
              ${partout(lecteur) ? 'stl.cout_unitaire,' : ''}
              p.nom as produit_nom, p.reference
       FROM stock_transfer_lignes stl
       LEFT JOIN produits p ON stl.produit_id = p.id
       WHERE stl.transfer_id = $1
       ORDER BY stl.id`,
      [id]
    );

    return {
      ...transfert,
      peut_recevoir: this.peutRecevoir(transfert, await this.emplacementsRecevables(lecteur)),
      lignes: lignesRows,
    };
  }

  /**
   * Create transfer
   */
  /**
   * « Stock insuffisant pour « Souris USB » à Dépôt central : 3 disponible(s),
   * 5 demandé(s). » — the product and the location by name, never an id.
   */
  private async insufficientStockMessage(
    client: any,
    produitId: number,
    locationId: number,
    disponible: number,
    demande: number
  ): Promise<string> {
    const { rows } = await client.query(
      `SELECT (SELECT nom FROM produits WHERE id = $1) AS produit,
              (SELECT nom FROM stock_locations WHERE id = $2) AS emplacement`,
      [produitId, locationId]
    );
    const produit = rows[0]?.produit ?? `n° ${produitId}`;
    const emplacement = rows[0]?.emplacement ? ` à ${rows[0].emplacement}` : '';
    return `Stock insuffisant pour « ${produit} »${emplacement} : ${disponible} disponible(s), ${demande} demandé(s).`;
  }

  async create(input: CreateTransferInput): Promise<{ id: number; numero_transfer: string }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { location_source_id, location_destination_id, lignes, notes, cree_par, req } = input;

      if (location_source_id === location_destination_id) {
        throw businessError(422, 'Choisissez deux emplacements différents.');
      }

      if (!lignes || lignes.length === 0) {
        throw businessError(422, 'Ajoutez au moins un produit au transfert.');
      }

      // Lot 13-A : un produit une seule fois par transfert (deux lignes du
      // même produit faisaient deux sorties contrôlées séparément).
      if (new Set(lignes.map((l) => Number(l.produit_id))).size !== lignes.length) {
        throw businessError(422, 'Un même produit apparaît deux fois : regroupez ses quantités sur une seule ligne.');
      }

      // Lot 13-A : sites existants et actifs (un site inconnu finissait en 500).
      const { rows: sites } = await client.query(
        'SELECT id, nom, location_type FROM stock_locations WHERE id = ANY($1::int[]) AND actif = true',
        [[location_source_id, location_destination_id]]
      );
      const actifs = new Map<number, { nom: string; location_type: string | null }>(
        sites.map((r: { id: number; nom: string; location_type: string | null }) => [Number(r.id), r])
      );
      const depart = actifs.get(Number(location_source_id));
      const arrivee = actifs.get(Number(location_destination_id));
      if (!depart) {
        throw businessError(422, 'L’emplacement de départ n’existe pas ou n’est plus actif.');
      }
      if (!arrivee) {
        throw businessError(422, 'L’emplacement d’arrivée n’existe pas ou n’est plus actif.');
      }
      // Lot 2 : un « Défectueux » (lot 05-C/2) n'envoie ni ne reçoit de
      // transfert — l'API l'acceptait alors que l'écran ne le propose pas :
      // l'article rendu défectueux repartait en rayon, ou un bon article
      // sortait du stock vendable.
      if (depart.location_type === 'defectueux') {
        throw businessError(
          422,
          `« ${depart.nom} » ne part pas en transfert : un article défectueux en sort par une perte (casse, don…).`,
          'EMPLACEMENT_DEFECTUEUX'
        );
      }
      if (arrivee.location_type === 'defectueux') {
        throw businessError(
          422,
          `« ${arrivee.nom} » ne reçoit que les articles rendus défectueux par un retour : choisissez une boutique ou un dépôt d’arrivée.`,
          'EMPLACEMENT_DEFECTUEUX'
        );
      }

      // Stock disponible au départ, lignes verrouillées contre une sortie
      // concurrente — en une requête, dans l'ordre des produits (pas
      // d'interblocage). Contrôle dans l'ordre des lignes : même premier refus.
      const { rows: stockRows } = await client.query(
        `SELECT produit_id, quantite FROM stock_par_location
          WHERE produit_id = ANY($1::int[]) AND location_id = $2
          ORDER BY produit_id
          FOR UPDATE`,
        [lignes.map((l) => Number(l.produit_id)), location_source_id]
      );
      const disponibles = new Map<number, number>(
        stockRows.map((r: { produit_id: number; quantite: string }) => [Number(r.produit_id), parseInt(r.quantite)])
      );
      for (const ligne of lignes) {
        const availableStock = disponibles.get(Number(ligne.produit_id)) ?? 0;
        if (ligne.quantite_demandee > availableStock) {
          throw businessError(409, await this.insufficientStockMessage(client, ligne.produit_id, location_source_id, availableStock, ligne.quantite_demandee));
        }
      }

      // Numéro pris après les contrôles : un transfert refusé ne brûle plus de numéro.
      const { rows: seqRows } = await client.query("SELECT nextval('transfer_numero_seq') as num");
      const numeroTransfer = `TRF-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

      const { rows: transferResult } = await client.query(
        'INSERT INTO stock_transfers (numero_transfer, location_source_id, location_destination_id, notes, cree_par) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [numeroTransfer, location_source_id, location_destination_id, notes || null, cree_par || null]
      );

      const transferId = transferResult[0].id;

      await client.query(
        `INSERT INTO stock_transfer_lignes (transfer_id, produit_id, quantite_demandee)
         SELECT $1, v.produit_id, v.quantite
           FROM unnest($2::int[], $3::int[]) WITH ORDINALITY AS v(produit_id, quantite, rang)
          ORDER BY v.rang`,
        [transferId, lignes.map((l) => l.produit_id), lignes.map((l) => l.quantite_demandee)]
      );

      await AuditService.trace(client, {
        userId: cree_par || (req?.user?.id),
        action: 'create',
        table: 'stock_transfers',
        recordId: transferId,
        documentNumero: numeroTransfer,
        req,
        apres: { location_source_id, location_destination_id, lignes },
      });

      await client.query('COMMIT');

      logger.info({ transferId, numeroTransfer }, 'Stock transfer created');

      return { id: transferId, numero_transfer: numeroTransfer };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating stock transfer');
      throw error;
    } finally {
      client.release();
    }
  }

  // -------------------------------------------------------------------------
  // Lot 13-E : expédier, puis réceptionner.
  //
  //   en_preparation ─ expédier ─▶ en_cours ─ réceptionner ─▶ livre
  //         │                          └──── annuler ─────▶ retourne (stock revenu au départ)
  //         └────────── annuler ─────────────────────────▶ annule
  //
  // Chaque geste verrouille la ligne du transfert, relit son état et refuse
  // (409) ce qui n'est plus possible : deux « Réceptionner » simultanés ne
  // font entrer le stock qu'une fois. Chaque variation de stock est faite
  // avant son mouvement, dans la même transaction (valeur du mouvement, 15-C).
  // -------------------------------------------------------------------------

  private async verrouiller(client: any, transferId: number): Promise<any> {
    const { rows } = await client.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [transferId]);
    if (rows.length === 0) throw businessError(404, 'Transfert introuvable.');
    return rows[0];
  }

  /**
   * Lot 26-A2 : la trace d'un geste de transfert, dans sa transaction —
   * numéro, état avant → après, valeur au coût figé (ce qui est parti, arrivé
   * ou revenu), boutique concernée.
   */
  private async tracer(
    client: any,
    t: any,
    action: string,
    statutApres: string,
    userId: number | null | undefined,
    req: any,
    lieu: 'source' | 'destination',
    apres: Record<string, unknown> = {}
  ): Promise<void> {
    const { rows: [v] } = await client.query(
      `SELECT COALESCE(SUM(quantite_transferee * COALESCE(cout_unitaire, 0)), 0)::float AS valeur
         FROM stock_transfer_lignes WHERE transfer_id = $1`,
      [t.id]
    );
    await AuditService.trace(client, {
      userId: userId ?? null,
      action,
      table: 'stock_transfers',
      recordId: Number(t.id),
      documentNumero: t.numero_transfer,
      montant: v?.valeur ?? null,
      magasinId: await magasinDeLocation(client, lieu === 'source' ? t.location_source_id : t.location_destination_id),
      avant: { statut: t.statut },
      apres: { statut: statutApres, ...apres },
      req,
    });
  }

  /** « Ce transfert est déjà réceptionné. » — l'état réel, jamais un code. */
  private etatDeja(t: any): string {
    switch (t.statut) {
      case 'en_cours':
        return t.expedie_le
          ? 'Ce transfert est déjà expédié : il attend sa réception.'
          : 'Ce transfert date d’avant l’expédition en deux temps : il ne se réceptionne pas ici.';
      case 'livre':
        return 'Ce transfert est déjà réceptionné.';
      case 'annule':
        return 'Ce transfert a été annulé.';
      case 'retourne':
        return 'Ce transfert est revenu à son départ.';
      default:
        return 'Ce transfert n’est pas encore expédié.';
    }
  }

  /**
   * Les mouvements d'un geste, en une requête, dans l'ordre donné. Le stock a
   * déjà bougé dans la transaction : `trg_mouvement_valeur` donne à chacun sa
   * part de la variation en attente (au prorata quand deux lignes partagent un
   * produit, lot 15-C).
   */
  private async ecrireMouvements(
    client: any,
    mouvements: MouvementTransfert[]
  ): Promise<void> {
    if (mouvements.length === 0) return;
    await client.query(
      `INSERT INTO mouvements_stock
         (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id, transfer_id, motif_code)
       SELECT v.produit_id, v.type_mouvement, v.quantite, v.avant, v.apres, v.raison, v.reference, v.location_id, v.transfer_id, v.motif
         FROM unnest($1::int[], $2::text[], $3::int[], $4::int[], $5::int[], $6::text[], $7::text[], $8::int[], $9::int[], $10::text[])
              WITH ORDINALITY AS v(produit_id, type_mouvement, quantite, avant, apres, raison, reference, location_id, transfer_id, motif, rang)
        ORDER BY v.rang`,
      [
        mouvements.map((m) => m.produitId),
        mouvements.map((m) => m.type),
        mouvements.map((m) => m.quantite),
        mouvements.map((m) => m.avant),
        mouvements.map((m) => m.apres),
        mouvements.map((m) => m.raison),
        mouvements.map((m) => m.reference),
        mouvements.map((m) => m.locationId),
        mouvements.map((m) => m.transferId),
        mouvements.map((m) => m.motif ?? null),
      ]
    );
  }

  /**
   * Sortie du départ au coût moyen, figé sur la ligne. Verrou, sortie,
   * mouvements et lignes : une requête chacun, quel que soit le nombre de
   * lignes (modèle de `FactureService.create`).
   */
  private async expedierDans(client: any, t: any, userId?: number | null): Promise<void> {
    const { rows: lignes } = await client.query(
      'SELECT id, produit_id, quantite_demandee FROM stock_transfer_lignes WHERE transfer_id = $1 ORDER BY produit_id, id',
      [t.id]
    );
    if (lignes.length === 0) throw businessError(422, 'Ce transfert n’a aucun produit.');

    // Lignes du départ verrouillées en une passe, dans l'ordre des produits : pas d'interblocage.
    const { rows: src } = await client.query(
      `SELECT produit_id, quantite, COALESCE(cmp, 0) AS cmp FROM stock_par_location
        WHERE produit_id = ANY($1::int[]) AND location_id = $2
        ORDER BY produit_id
        FOR UPDATE`,
      [[...new Set(lignes.map((l: any) => Number(l.produit_id)))], t.location_source_id]
    );
    const stock = new Map<number, number>(src.map((r: any) => [Number(r.produit_id), Number(r.quantite)]));
    const cmps = new Map<number, number>(src.map((r: any) => [Number(r.produit_id), Number(r.cmp)]));

    // Contrôle ligne à ligne sur un solde courant (une ligne voit le stock laissé par la précédente).
    const sorties = new Map<number, number>();
    const mouvements: MouvementTransfert[] = [];
    for (const ligne of lignes) {
      const produitId = Number(ligne.produit_id);
      const quantite = Number(ligne.quantite_demandee);
      const avant = stock.get(produitId) ?? 0;
      if (quantite > avant) {
        throw businessError(409, await this.insufficientStockMessage(client, produitId, t.location_source_id, avant, quantite));
      }
      stock.set(produitId, avant - quantite);
      sorties.set(produitId, (sorties.get(produitId) ?? 0) + quantite);
      mouvements.push({
        produitId,
        type: 'transfert',
        quantite: -quantite,
        avant,
        apres: avant - quantite,
        raison: `Transfert ${t.numero_transfer} — expédié`,
        reference: t.numero_transfer,
        locationId: t.location_source_id,
        transferId: t.id,
      });
    }

    // Le stock d'abord, les mouvements ensuite (valeur du mouvement, 15-C).
    await client.query(
      `UPDATE stock_par_location spl
          SET quantite = spl.quantite - v.qte, updated_at = CURRENT_TIMESTAMP
         FROM unnest($1::int[], $2::int[]) AS v(pid, qte)
        WHERE spl.produit_id = v.pid AND spl.location_id = $3`,
      [[...sorties.keys()], [...sorties.values()], t.location_source_id]
    );
    await this.ecrireMouvements(client, mouvements);
    await client.query(
      `UPDATE stock_transfer_lignes l
          SET quantite_transferee = v.quantite, cout_unitaire = v.cout
         FROM unnest($1::int[], $2::int[], $3::numeric[]) AS v(id, quantite, cout)
        WHERE l.id = v.id`,
      [
        lignes.map((l: any) => l.id),
        lignes.map((l: any) => Number(l.quantite_demandee)),
        lignes.map((l: any) => {
          const cmp = cmps.get(Number(l.produit_id)) ?? 0;
          return cmp > 0 ? cmp : null;
        }),
      ]
    );

    await client.query(
      `UPDATE stock_transfers SET statut = 'en_cours', expedie_par = $2, expedie_le = CURRENT_TIMESTAMP WHERE id = $1`,
      [t.id, userId ?? null]
    );
  }

  /**
   * Entrée à l'arrivée au coût figé. Tout l'expédié entre, puis le manquant
   * sort en perte « manquant au transfert » reliée au transfert : chaque ligne
   * de stock reste justifiée par ses mouvements (15-C). L'entrée valorisée
   * reste ligne par ligne (`costedStockIn`) ; le reste se fait en deux temps
   * groupés — entrées puis leurs mouvements, manquants puis leurs mouvements —
   * pour que chaque mouvement retrouve sa variation en attente.
   */
  private async recevoirDans(
    client: any,
    t: any,
    userId: number | null | undefined,
    recues?: LigneRecue[] | null
  ): Promise<ManquantTransfert[]> {
    const { rows: lignes } = await client.query(
      `SELECT l.id, l.produit_id, l.quantite_transferee, l.cout_unitaire, p.nom AS produit_nom
         FROM stock_transfer_lignes l LEFT JOIN produits p ON p.id = l.produit_id
        WHERE l.transfer_id = $1 ORDER BY l.produit_id`,
      [t.id]
    );
    const parProduit = new Map<number, number>();
    for (const r of recues ?? []) {
      if (!lignes.some((l: any) => Number(l.produit_id) === Number(r.produit_id))) {
        throw businessError(422, 'Un produit reçu ne fait pas partie de ce transfert : retirez-le de la réception.');
      }
      if (parProduit.has(Number(r.produit_id))) {
        throw businessError(422, 'Un même produit apparaît deux fois dans la réception.');
      }
      parProduit.set(Number(r.produit_id), Number(r.quantite_recue));
    }

    const manquants: ManquantTransfert[] = [];
    const entrees: MouvementTransfert[] = [];
    const pertes: MouvementTransfert[] = [];
    const sorties = new Map<number, number>();
    // Manquant déjà retiré d'un produit par une ligne précédente (même produit sur deux lignes).
    const dejaRetire = new Map<number, number>();
    const recuesParLigne: number[] = [];
    for (const ligne of lignes) {
      const produitId = Number(ligne.produit_id);
      const expedie = Number(ligne.quantite_transferee);
      const recu = parProduit.get(produitId) ?? expedie;
      const nom = ligne.produit_nom ?? `n° ${produitId}`;
      if (recu > expedie) {
        throw businessError(
          422,
          `« ${nom} » : ${recu} reçu(s) pour ${expedie} expédié(s). On ne reçoit pas plus que l’expédié : recomptez.`
        );
      }
      recuesParLigne.push(recu);
      if (expedie > 0) {
        const cout = ligne.cout_unitaire != null ? Number(ligne.cout_unitaire) : null;
        const entree = await costedStockIn(client, {
          produitId,
          locationId: t.location_destination_id,
          quantite: expedie,
          unitCost: cout && cout > 0 ? cout : null,
        });
        const retire = dejaRetire.get(produitId) ?? 0;
        const apres = entree.stockApres - retire;
        entrees.push({
          produitId,
          type: 'transfert',
          quantite: expedie,
          avant: entree.stockAvant - retire,
          apres,
          raison: `Transfert ${t.numero_transfer} — réceptionné`,
          reference: t.numero_transfer,
          locationId: t.location_destination_id,
          transferId: t.id,
        });
        const manque = expedie - recu;
        if (manque > 0) {
          sorties.set(produitId, (sorties.get(produitId) ?? 0) + manque);
          dejaRetire.set(produitId, retire + manque);
          pertes.push({
            produitId,
            type: 'perte',
            quantite: -manque,
            avant: apres,
            apres: apres - manque,
            raison: `Manquant au transfert ${t.numero_transfer} : ${recu} reçu(s) sur ${expedie}`,
            reference: t.numero_transfer,
            locationId: t.location_destination_id,
            transferId: t.id,
            motif: 'manquant_transfert',
          });
          manquants.push({ produit_id: produitId, produit_nom: nom, quantite: manque });
        }
      }
    }

    await this.ecrireMouvements(client, entrees);
    if (sorties.size > 0) {
      await client.query(
        `UPDATE stock_par_location spl
            SET quantite = spl.quantite - v.qte, updated_at = CURRENT_TIMESTAMP
           FROM unnest($1::int[], $2::int[]) AS v(pid, qte)
          WHERE spl.produit_id = v.pid AND spl.location_id = $3`,
        [[...sorties.keys()], [...sorties.values()], t.location_destination_id]
      );
      await this.ecrireMouvements(client, pertes);
    }
    await client.query(
      `UPDATE stock_transfer_lignes l SET quantite_recue = v.recu
         FROM unnest($1::int[], $2::int[]) AS v(id, recu)
        WHERE l.id = v.id`,
      [lignes.map((l: any) => l.id), recuesParLigne]
    );

    await client.query(
      `UPDATE stock_transfers SET statut = 'livre', recu_par = $2, recu_le = CURRENT_TIMESTAMP WHERE id = $1`,
      [t.id, userId ?? null]
    );
    return manquants;
  }

  /** Annulé après l'expédition : la marchandise revient au départ, au coût figé. */
  private async retournerDans(client: any, t: any): Promise<void> {
    const { rows: lignes } = await client.query(
      `SELECT produit_id, quantite_transferee, cout_unitaire FROM stock_transfer_lignes
        WHERE transfer_id = $1 AND quantite_transferee > 0 ORDER BY produit_id`,
      [t.id]
    );
    const mouvements: MouvementTransfert[] = [];
    for (const ligne of lignes) {
      const quantite = Number(ligne.quantite_transferee);
      const cout = ligne.cout_unitaire != null ? Number(ligne.cout_unitaire) : null;
      const entree = await costedStockIn(client, {
        produitId: Number(ligne.produit_id),
        locationId: t.location_source_id,
        quantite,
        unitCost: cout && cout > 0 ? cout : null,
      });
      mouvements.push({
        produitId: Number(ligne.produit_id),
        type: 'transfert',
        quantite,
        avant: entree.stockAvant,
        apres: entree.stockApres,
        raison: `Transfert ${t.numero_transfer} — revenu au départ`,
        reference: t.numero_transfer,
        locationId: t.location_source_id,
        transferId: t.id,
      });
    }
    await this.ecrireMouvements(client, mouvements);
    await client.query(`UPDATE stock_transfers SET statut = 'retourne' WHERE id = $1`, [t.id]);
  }

  private async enTransaction<T>(userId: number | null | undefined, fn: (client: any) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId ?? undefined);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** « Expédier » (dépôt, gérant, admin) : la marchandise quitte le départ. */
  async expedier(transferId: number, userId?: number, req?: any): Promise<void> {
    await this.enTransaction(userId, async (client) => {
      const t = await this.verrouiller(client, transferId);
      if (t.statut !== 'en_preparation') throw businessError(409, this.etatDeja(t));
      await this.expedierDans(client, t, userId);
      await this.tracer(client, t, 'expedier', 'en_cours', userId, req, 'source');
    });
    logger.info({ transferId }, 'Stock transfer shipped');
  }

  /**
   * « Réceptionner » (équipe de l'arrivée, gérant, admin) : la quantité reçue
   * entre, le manquant devient une perte reliée au transfert. Sans lignes :
   * tout l'expédié est arrivé.
   */
  async recevoir(
    transferId: number,
    userId?: number,
    lignes?: LigneRecue[] | null,
    req?: any
  ): Promise<{ manquants: ManquantTransfert[] }> {
    const manquants = await this.enTransaction(userId, async (client) => {
      const t = await this.verrouiller(client, transferId);
      if (t.statut !== 'en_cours' || !t.expedie_le) {
        throw businessError(409, t.statut === 'en_preparation' ? 'Ce transfert n’est pas encore expédié : le départ doit l’expédier avant la réception.' : this.etatDeja(t));
      }
      if (userId) {
        const acteur = await acteurDe(userId, client);
        const recevables = await this.emplacementsRecevables(acteur, client);
        if (recevables && !recevables.includes(Number(t.location_destination_id))) {
          const { rows } = await client.query('SELECT nom FROM stock_locations WHERE id = $1', [t.location_destination_id]);
          throw businessError(
            403,
            `Vous n’êtes pas affecté à ${rows[0]?.nom ?? 'l’emplacement d’arrivée'} : seule son équipe réceptionne ce transfert.`,
            'HORS_AFFECTATION'
          );
        }
      }
      const manquantsRecus = await this.recevoirDans(client, t, userId, lignes);
      await this.tracer(client, t, 'recevoir', 'livre', userId, req, 'destination',
        manquantsRecus.length ? { manquants: manquantsRecus } : {});
      return manquantsRecus;
    });
    logger.info({ transferId, manquants: manquants.length }, 'Stock transfer received');
    return { manquants };
  }

  /**
   * « Exécuter » d'un coup (gérant, admin) : expédier puis tout recevoir,
   * dans une transaction. Un second « Exécuter » simultané attend le verrou,
   * relit l'état et reçoit 409.
   */
  async complete(transferId: number, userId?: number, req?: any): Promise<void> {
    await this.enTransaction(userId, async (client) => {
      const t = await this.verrouiller(client, transferId);
      if (t.statut !== 'en_preparation') {
        throw businessError(409, 'Ce transfert n’est plus en préparation : il a déjà été expédié, exécuté ou annulé.');
      }
      await this.expedierDans(client, t, userId);
      await this.recevoirDans(client, t, userId, null);
      await this.tracer(client, t, 'complete', 'livre', userId, req, 'destination');
    });
    logger.info({ transferId }, 'Stock transfer completed');
  }

  /**
   * « Annuler » : en préparation, rien n'a bougé (→ annule) ; expédié et pas
   * encore reçu, la marchandise revient au départ (→ retourne). Reçu : refusé.
   */
  async cancel(transferId: number, userId?: number, req?: any): Promise<'annule' | 'retourne'> {
    const etat = await this.enTransaction(userId, async (client) => {
      const t = await this.verrouiller(client, transferId);
      if (t.statut === 'en_preparation') {
        await client.query(`UPDATE stock_transfers SET statut = 'annule' WHERE id = $1`, [t.id]);
        await this.tracer(client, t, 'cancel', 'annule', userId, req, 'source');
        return 'annule' as const;
      }
      if (t.statut === 'en_cours' && t.expedie_le) {
        await this.retournerDans(client, t);
        await this.tracer(client, t, 'retourner', 'retourne', userId, req, 'source');
        return 'retourne' as const;
      }
      throw businessError(409, this.etatDeja(t));
    });
    logger.info({ transferId, etat }, 'Stock transfer cancelled');
    return etat;
  }
}

export const stockTransferService = new StockTransferService();
