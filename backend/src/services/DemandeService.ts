import pool from '../db/connection';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { costedStockIn } from './StockCostingService';
import { NotificationService } from './NotificationService';

// ============================================
// TYPES
// ============================================

export interface DemandeLigneInput {
    produit_id: number;
    quantite_demandee: number;
    notes?: string;
}

export interface LigneDecisionInput {
    ligne_id: number;
    quantite_approuvee: number;
}

export interface CreateDemandeInput {
    magasin_id: number;
    depot_id: number;
    lignes: DemandeLigneInput[];
    motif?: string;
    created_by_user_id?: number;
    req?: any;
}

export interface DemandeDecisionInput {
    decision: 'approuvee' | 'refusee';
    lignes_decision?: LigneDecisionInput[];
    raison_refus?: string;
    user_id?: number;
    req?: any;
}

export interface DemandeFilters {
    statut?: string;
    /** Any-of status filter (depot staff default to the actionable states). */
    statuts?: string[];
    /** Statuses never shown (depot staff never see a store's drafts). */
    exclude_statuts?: string[];
    /**
     * Free text, word by word: demande number, store or depot (name or code),
     * creator (username or full name).
     */
    search?: string;
    magasin_id?: number;
    depot_id?: number;
    /** Restrict to a set of stores — a user's assigned magasins. */
    magasin_ids?: number[];
    /** Restrict to a set of depots — a user's assigned depots. */
    depot_ids?: number[];
    created_by_user_id?: number;
    /**
     * Store staff see their own requests OR anything for their stores; the two
     * are OR-ed, so they cannot be expressed as separate filters.
     */
    created_by_or_magasin_ids?: { userId: number; magasinIds: number[] };
    date_from?: Date;
    date_to?: Date;
    page?: number;
    limit?: number;
}

// ============================================
// SERVICE CLASS
// ============================================

export class DemandeService {
    
    // ============================================
    // QUERIES
    // ============================================

    /**
     * Build the WHERE clause once, for both the page query and its count.
     *
     * These were two hand-maintained lists that had already diverged: the data
     * query filtered on date_creation and the count query did not, so any
     * date-filtered page reported a total for the *unfiltered* set — too many
     * pages, the surplus ones empty. DemandeController then hand-built a third
     * copy that honoured no dates at all. One builder makes the two provably
     * agree.
     */
    private buildFilterClause(options: DemandeFilters): { clause: string; params: any[] } {
        const params: any[] = [];
        let clause = '';
        const add = (sql: string, ...values: any[]) => {
            clause += ` AND ${sql}`;
            params.push(...values);
        };

        if (options.statut) add(`d.statut = $${params.length + 1}`, options.statut);
        if (options.statuts?.length) add(`d.statut = ANY($${params.length + 1})`, options.statuts);
        if (options.exclude_statuts?.length) {
            add(`d.statut <> ALL($${params.length + 1})`, options.exclude_statuts);
        }

        // Join-free predicates: the count query has no joins.
        const words = (options.search ?? '').trim().split(/\s+/).filter(Boolean);
        for (const word of words) {
            const p = `$${params.length + 1}`;
            add(
                `(d.numero ILIKE ${p}
                  OR EXISTS (SELECT 1 FROM stock_locations l
                             WHERE l.id IN (d.magasin_id, d.depot_id)
                               AND (l.nom ILIKE ${p} OR COALESCE(l.code, '') ILIKE ${p}))
                  OR EXISTS (SELECT 1 FROM utilisateurs u
                             WHERE u.id = d.created_by_user_id
                               AND (u.username ILIKE ${p} OR COALESCE(u.nom_complet, '') ILIKE ${p})))`,
                `%${word}%`
            );
        }
        if (options.magasin_id) add(`d.magasin_id = $${params.length + 1}`, options.magasin_id);
        if (options.magasin_ids?.length) add(`d.magasin_id = ANY($${params.length + 1})`, options.magasin_ids);
        if (options.depot_id) add(`d.depot_id = $${params.length + 1}`, options.depot_id);
        if (options.depot_ids?.length) add(`d.depot_id = ANY($${params.length + 1})`, options.depot_ids);

        if (options.created_by_or_magasin_ids) {
            const { userId, magasinIds } = options.created_by_or_magasin_ids;
            add(
                `(d.created_by_user_id = $${params.length + 1} OR d.magasin_id = ANY($${params.length + 2}))`,
                userId,
                magasinIds
            );
        } else if (options.created_by_user_id) {
            add(`d.created_by_user_id = $${params.length + 1}`, options.created_by_user_id);
        }

        if (options.date_from) add(`d.date_creation >= $${params.length + 1}`, options.date_from);
        if (options.date_to) add(`d.date_creation <= $${params.length + 1}`, options.date_to);

        return { clause, params };
    }

    async getAll(options: DemandeFilters = {}): Promise<{ data: any[]; total: number }> {
        const page = options.page || 1;
        const limit = options.limit || 20;
        const offset = (page - 1) * limit;

        const { clause, params } = this.buildFilterClause(options);

        const query = `
            SELECT d.*,
                   m.nom AS magasin_nom, m.code AS magasin_code,
                   dp.nom AS depot_nom, dp.code AS depot_code,
                   u1.username AS created_by_username, u1.nom_complet AS created_by_nom,
                   u2.username AS decided_by_username, u2.nom_complet AS decided_by_nom,
                   u3.username AS executed_by_username, u3.nom_complet AS executed_by_nom,
                   u4.username AS closed_by_username, u4.nom_complet AS closed_by_nom,
                   st.numero_transfer
            FROM demandes_reapprovisionnement d
            JOIN stock_locations m ON d.magasin_id = m.id
            JOIN stock_locations dp ON d.depot_id = dp.id
            LEFT JOIN utilisateurs u1 ON d.created_by_user_id = u1.id
            LEFT JOIN utilisateurs u2 ON d.decided_by_user_id = u2.id
            LEFT JOIN utilisateurs u3 ON d.executed_by_user_id = u3.id
            LEFT JOIN utilisateurs u4 ON d.closed_by_user_id = u4.id
            LEFT JOIN stock_transfers st ON d.transfert_id = st.id
            WHERE 1=1${clause}
            ORDER BY d.date_creation DESC
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `;

        // The count needs no joins: magasin_id and depot_id are NOT NULL foreign
        // keys, so the inner joins above can never drop a row.
        const countQuery = `
            SELECT COUNT(*) AS total
            FROM demandes_reapprovisionnement d
            WHERE 1=1${clause}
        `;

        const [{ rows }, { rows: countRows }] = await Promise.all([
            pool.query(query, [...params, limit, offset]),
            pool.query(countQuery, params),
        ]);

        return { data: rows, total: parseInt(countRows[0].total, 10) };
    }

    async getById(id: number): Promise<any | null> {
        const { rows: demandeRows } = await pool.query(
            `SELECT d.*,
                    m.nom AS magasin_nom, m.code AS magasin_code,
                    dp.nom AS depot_nom, dp.code AS depot_code,
                    u1.username AS created_by_username, u1.nom_complet AS created_by_nom,
                    u2.username AS decided_by_username, u2.nom_complet AS decided_by_nom,
                    u3.username AS executed_by_username, u3.nom_complet AS executed_by_nom,
                    u4.username AS closed_by_username, u4.nom_complet AS closed_by_nom,
                    st.numero_transfer, st.statut AS transfert_statut
             FROM demandes_reapprovisionnement d
             JOIN stock_locations m ON d.magasin_id = m.id
             JOIN stock_locations dp ON d.depot_id = dp.id
             LEFT JOIN utilisateurs u1 ON d.created_by_user_id = u1.id
             LEFT JOIN utilisateurs u2 ON d.decided_by_user_id = u2.id
             LEFT JOIN utilisateurs u3 ON d.executed_by_user_id = u3.id
             LEFT JOIN utilisateurs u4 ON d.closed_by_user_id = u4.id
             LEFT JOIN stock_transfers st ON d.transfert_id = st.id
             WHERE d.id = $1`,
            [id]
        );

        if (demandeRows.length === 0) {
            return null;
        }

        const demande = demandeRows[0];

        // Get lines with product info
        const { rows: lignesRows } = await pool.query(
            `SELECT dl.*, p.nom AS produit_nom, p.reference, p.prix_vente
             FROM demandes_reapprovisionnement_lignes dl
             JOIN produits p ON dl.produit_id = p.id
             WHERE dl.demande_id = $1
             ORDER BY dl.id ASC`,
            [id]
        );

        // Get history
        const { rows: historyRows } = await pool.query(
            `SELECT h.*, u.username, u.nom_complet
             FROM demandes_reapprovisionnement_history h
             LEFT JOIN utilisateurs u ON h.user_id = u.id
             WHERE h.demande_id = $1
             ORDER BY h.timestamp DESC, h.id DESC`,
            [id]
        );

        return {
            ...demande,
            lignes: lignesRows,
            historique: historyRows,
        };
    }

    // ============================================
    // COMMANDS - State Machine
    // ============================================

    /**
     * Declare who performs the transition for the history trigger
     * (`log_demande_state_change`, migration 108): transaction-local, so it
     * never leaks to the next user of the pooled connection.
     */
    private async declareActeur(client: any, userId?: number | null): Promise<void> {
        await client.query(`SELECT set_config('hitek.acteur_id', $1, true)`, [
            userId ? String(userId) : '',
        ]);
    }

    async create(input: CreateDemandeInput): Promise<{ id: number; numero: string }> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            const { magasin_id, depot_id, lignes, motif, created_by_user_id, req } = input;

            // Validation
            if (magasin_id === depot_id) {
                throw businessError(422, 'Le magasin et le dépôt doivent être différents');
            }

            if (!lignes || lignes.length === 0) {
                throw businessError(422, 'La demande doit contenir au moins une ligne');
            }

            // Verify locations exist and are correct types
            const { rows: locationRows } = await client.query(
                `SELECT id, location_type, actif FROM stock_locations WHERE id IN ($1, $2)`,
                [magasin_id, depot_id]
            );

            if (locationRows.length !== 2) {
                throw businessError(422, 'Magasin ou dépôt invalide');
            }

            const magasin = locationRows.find((r) => r.id === magasin_id);
            const depot = locationRows.find((r) => r.id === depot_id);

            if (magasin?.location_type !== 'magasin') {
                throw businessError(422, 'La location source doit être un magasin');
            }
            if (depot?.location_type !== 'depot') {
                throw businessError(422, 'La location destination doit être un dépôt');
            }
            if (!magasin.actif || !depot.actif) {
                throw businessError(422, 'Une des locations est inactive');
            }

            // Generate demande number
            const { rows: seqRows } = await client.query(
                "SELECT nextval('demande_reappro_numero_seq') AS num"
            );
            const numero = `DEM-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

            // Insert demande
            const { rows: demandeRows } = await client.query(
                `INSERT INTO demandes_reapprovisionnement (
                    numero, magasin_id, depot_id, statut,
                    created_by_user_id, motif, date_creation
                ) VALUES ($1, $2, $3, 'brouillon', $4, $5, CURRENT_TIMESTAMP)
                RETURNING id`,
                [numero, magasin_id, depot_id, created_by_user_id, motif || null]
            );

            const demandeId = demandeRows[0].id;

            // Insert lines
            for (const ligne of lignes) {
                if (!ligne.produit_id || !ligne.quantite_demandee || ligne.quantite_demandee <= 0) {
                    throw businessError(422, 'Chaque ligne doit avoir un produit et une quantité > 0');
                }

                await client.query(
                    `INSERT INTO demandes_reapprovisionnement_lignes (
                        demande_id, produit_id, quantite_demandee, notes
                    ) VALUES ($1, $2, $3, $4)`,
                    [demandeId, ligne.produit_id, ligne.quantite_demandee, ligne.notes || null]
                );
            }

            // Log initial state
            await client.query(
                `INSERT INTO demandes_reapprovisionnement_history (
                    demande_id, from_statut, to_statut, user_id, payload
                ) VALUES ($1, NULL, 'brouillon', $2, $3)`,
                [demandeId, created_by_user_id, JSON.stringify({ motif })]
            );

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('create'));

            await AuditService.noter({
                userId: created_by_user_id,
                action: 'create',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req,
                apres: { numero, magasin_id, depot_id, lignes_count: lignes.length },
            });

            logger.info({ demandeId, numero }, 'Demande de réapprovisionnement créée');

            return { id: demandeId, numero };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async update(demandeId: number, updates: Partial<CreateDemandeInput>, userId?: number): Promise<void> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            // Check current state - can only edit in brouillon
            const { rows: checkRows } = await client.query(
                `SELECT statut, created_by_user_id FROM demandes_reapprovisionnement 
                 WHERE id = $1 FOR UPDATE`,
                [demandeId]
            );

            if (checkRows.length === 0) {
                throw businessError(404, 'Demande non trouvée');
            }

            const current = checkRows[0];
            if (current.statut !== 'brouillon') {
                throw businessError(409, 'Une demande ne peut être modifiée qu\'en état brouillon');
            }

            // Update motif if provided
            if (updates.motif !== undefined) {
                await client.query(
                    `UPDATE demandes_reapprovisionnement SET motif = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
                    [updates.motif, demandeId]
                );
            }

            // Update lignes if provided (delete and recreate)
            if (updates.lignes && updates.lignes.length > 0) {
                // Delete existing lines
                await client.query(
                    `DELETE FROM demandes_reapprovisionnement_lignes WHERE demande_id = $1`,
                    [demandeId]
                );

                // Insert new lines
                for (const ligne of updates.lignes) {
                    await client.query(
                        `INSERT INTO demandes_reapprovisionnement_lignes (
                            demande_id, produit_id, quantite_demandee, notes
                        ) VALUES ($1, $2, $3, $4)`,
                        [demandeId, ligne.produit_id, ligne.quantite_demandee, ligne.notes || null]
                    );
                }
            }

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('update'));

            await AuditService.noter({
                userId: userId,
                action: 'update',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                apres: updates,
            });
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async send(demandeId: number, userId?: number, req?: any): Promise<void> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await this.declareActeur(client, userId);

            const { rows } = await client.query(
                `UPDATE demandes_reapprovisionnement
                 SET statut = 'envoyee',
                     date_envoi = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND statut = 'brouillon'
                 RETURNING id`,
                [demandeId]
            );

            if (rows.length === 0) {
                throw businessError(409, 'Demande non trouvée ou déjà envoyée');
            }

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('send'));

            await AuditService.noter({
                userId: userId,
                action: 'send',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req,
            });

            logger.info({ demandeId }, 'Demande envoyée au dépôt');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async decide(demandeId: number, input: DemandeDecisionInput): Promise<void> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await this.declareActeur(client, input.user_id);

            // Lock demande
            const { rows: demandeRows } = await client.query(
                `SELECT * FROM demandes_reapprovisionnement 
                 WHERE id = $1 AND statut = 'envoyee'
                 FOR UPDATE`,
                [demandeId]
            );

            if (demandeRows.length === 0) {
                throw businessError(409, 'Demande non trouvée ou non envoyée');
            }

            // Get current lines
            const { rows: lignesRows } = await client.query(
                `SELECT id, produit_id, quantite_demandee FROM demandes_reapprovisionnement_lignes 
                 WHERE demande_id = $1`,
                [demandeId]
            );

            if (input.decision === 'refusee') {
                // Refuse all - set all approved to 0
                await client.query(
                    `UPDATE demandes_reapprovisionnement_lignes 
                     SET quantite_approuvee = 0, updated_at = CURRENT_TIMESTAMP
                     WHERE demande_id = $1`,
                    [demandeId]
                );

                await client.query(
                    `UPDATE demandes_reapprovisionnement
                     SET statut = 'refusee',
                         decided_by_user_id = $1,
                         raison_refus = $2,
                         date_decision = CURRENT_TIMESTAMP,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $3`,
                    [input.user_id, input.raison_refus || 'Demande refusée', demandeId]
                );
            } else {
                // Approval - process line decisions
                const decisionMap = new Map<number, number>();
                for (const d of input.lignes_decision || []) {
                    decisionMap.set(d.ligne_id, d.quantite_approuvee);
                }

                let anyPartial = false;
                let allZero = true;

                for (const ligne of lignesRows) {
                    const ligneId = ligne.id;
                    const requested = parseInt(ligne.quantite_demandee, 10);
                    const approved = decisionMap.has(ligneId) 
                        ? decisionMap.get(ligneId)! 
                        : requested; // Default to full approval if not specified

                    if (approved < 0 || approved > requested) {
                        throw businessError(422, `Quantité approuvée invalide pour ligne ${ligneId}: ${approved}`);
                    }

                    await client.query(
                        `UPDATE demandes_reapprovisionnement_lignes 
                         SET quantite_approuvee = $1, updated_at = CURRENT_TIMESTAMP
                         WHERE id = $2`,
                        [approved, ligneId]
                    );

                    if (approved < requested) anyPartial = true;
                    if (approved > 0) allZero = false;
                }

                // Determine status
                let newStatus: string;
                if (allZero) {
                    newStatus = 'refusee';
                } else if (anyPartial) {
                    newStatus = 'partiellement_approuvee';
                } else {
                    newStatus = 'approuvee';
                }

                await client.query(
                    `UPDATE demandes_reapprovisionnement
                     SET statut = $1,
                         decided_by_user_id = $2,
                         raison_refus = $3,
                         date_decision = CURRENT_TIMESTAMP,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $4`,
                    [newStatus, input.user_id, allZero ? (input.raison_refus || 'Toutes les lignes refusées') : null, demandeId]
                );
            }

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('decide'));

            await AuditService.noter({
                userId: input.user_id,
                action: input.decision,
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req: input.req,
                apres: { decision: input.decision, raison_refus: input.raison_refus },
            });

            logger.info({ demandeId, decision: input.decision }, 'Décision prise sur demande');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async execute(demandeId: number, userId?: number, req?: any): Promise<{ transfert_id: number; numero_transfer: string }> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            // The en_cours and livree steps are written by the stock_transfers
            // trigger, before executed_by_user_id is set: the declared actor is
            // what credits them to the executor (migration 108).
            await this.declareActeur(client, userId);

            // Lock demande
            const { rows: demandeRows } = await client.query(
                `SELECT * FROM demandes_reapprovisionnement 
                 WHERE id = $1 AND statut IN ('approuvee', 'partiellement_approuvee')
                 FOR UPDATE`,
                [demandeId]
            );

            if (demandeRows.length === 0) {
                throw businessError(409, 'Demande non trouvée ou non approuvée');
            }

            const demande = demandeRows[0];

            // Get approved lines
            const { rows: lignesRows } = await client.query(
                `SELECT id, produit_id, quantite_demandee, quantite_approuvee
                 FROM demandes_reapprovisionnement_lignes 
                 WHERE demande_id = $1
                 ORDER BY id ASC`,
                [demandeId]
            );

            // Calculate effective quantities
            const effectiveLines = lignesRows
                .map((l) => ({
                    id: l.id,
                    produit_id: parseInt(l.produit_id, 10),
                    quantite: l.quantite_approuvee !== null 
                        ? parseInt(l.quantite_approuvee, 10) 
                        : parseInt(l.quantite_demandee, 10),
                }))
                .filter((l) => l.quantite > 0);

            if (effectiveLines.length === 0) {
                throw businessError(422, 'Aucune ligne à transférer');
            }

            // Generate transfer number
            const { rows: seqRows } = await client.query(
                "SELECT nextval('transfer_numero_seq') AS num"
            );
            const numeroTransfer = `TRA-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

            // Create transfer
            const { rows: transferRows } = await client.query(
                `INSERT INTO stock_transfers (
                    numero_transfer, location_source_id, location_destination_id,
                    demande_id, notes, statut, cree_par
                ) VALUES ($1, $2, $3, $4, $5, 'en_cours', $6)
                RETURNING id`,
                [
                    numeroTransfer,
                    demande.depot_id,
                    demande.magasin_id,
                    demandeId,
                    `Créé depuis demande ${demande.numero}`,
                    userId,
                ]
            );

            const transfertId = transferRows[0].id;

            // Process lines set-based: one ordered lock pass per location,
            // per-line validation on a running balance, then bulk writes.
            // costedStockIn stays per line — it owns the CMP math.
            const ligneProduitIds = [...new Set(effectiveLines.map((l: any) => l.produit_id))];

            // Stable lock order (produit_id ASC), source then destination —
            // concurrent executions can no longer deadlock on interleaved rows.
            const { rows: depotRows } = await client.query(
                `SELECT produit_id, quantite, COALESCE(cmp, 0) AS cmp
                 FROM stock_par_location
                 WHERE location_id = $2 AND produit_id = ANY($1::int[])
                 ORDER BY produit_id
                 FOR UPDATE`,
                [ligneProduitIds, demande.depot_id]
            );
            const depotByProduit = new Map(depotRows.map((r: any) => [Number(r.produit_id), r]));
            await client.query(
                `SELECT produit_id FROM stock_par_location
                 WHERE location_id = $2 AND produit_id = ANY($1::int[])
                 ORDER BY produit_id
                 FOR UPDATE`,
                [ligneProduitIds, demande.magasin_id]
            );

            const runningDepot = new Map<number, number>();
            for (const [pid, row] of depotByProduit) {
                runningDepot.set(pid, parseInt((row as any).quantite, 10));
            }
            // Product names for the insufficient-stock message: the depot user
            // must learn WHICH product is short, not an internal id.
            const { rows: nomRows } = await client.query(
                'SELECT id, nom FROM produits WHERE id = ANY($1::int[])',
                [ligneProduitIds]
            );
            const nomByProduit = new Map<number, string>(nomRows.map((r: any) => [Number(r.id), r.nom]));

            const tlProduits: number[] = [];
            const tlQuantites: number[] = [];
            const tlDemandeLigneIds: number[] = [];
            const decrement = new Map<number, number>();
            for (const ligne of effectiveLines) {
                const available = runningDepot.get(ligne.produit_id) ?? 0;
                if (available < ligne.quantite) {
                    const nom = nomByProduit.get(ligne.produit_id) ?? `n° ${ligne.produit_id}`;
                    throw businessError(422,
                        `Stock du dépôt insuffisant pour « ${nom} » : ` +
                        `${available} disponible(s), ${ligne.quantite} demandé(s).`
                    );
                }
                runningDepot.set(ligne.produit_id, available - ligne.quantite);
                decrement.set(ligne.produit_id, (decrement.get(ligne.produit_id) ?? 0) + ligne.quantite);
                tlProduits.push(ligne.produit_id);
                tlQuantites.push(ligne.quantite);
                tlDemandeLigneIds.push(ligne.id);
            }

            // Transfer lines with demande_ligne_id link (one statement). Lot
            // 13-E : une demande s'exécute encore d'un geste (expédiée et reçue
            // en entier, fiche 14 pour la suite) — coût figé et quantité reçue
            // écrits comme pour un transfert expédié puis réceptionné.
            const tlCouts = tlProduits.map((pid) => {
                const cmp = Number((depotByProduit.get(pid) as any)?.cmp ?? 0);
                return cmp > 0 ? cmp : null;
            });
            await client.query(
                `INSERT INTO stock_transfer_lignes (
                    transfer_id, produit_id, quantite_demandee, quantite_transferee, quantite_recue, demande_ligne_id, cout_unitaire
                ) SELECT $1, unnest($2::int[]), unnest($3::int[]), unnest($3::int[]), unnest($3::int[]), unnest($4::int[]), unnest($5::numeric[])`,
                [transfertId, tlProduits, tlQuantites, tlDemandeLigneIds, tlCouts]
            );

            // Decrement depot stock (validated above under lock — no guard needed)
            {
                const ids = [...decrement.keys()];
                const qtes = ids.map((id) => decrement.get(id)!);
                await client.query(
                    `UPDATE stock_par_location spl
                     SET quantite = spl.quantite - v.qte, updated_at = CURRENT_TIMESTAMP
                     FROM (SELECT unnest($1::int[]) AS pid, unnest($2::int[]) AS qte) v
                     WHERE spl.produit_id = v.pid AND spl.location_id = $3`,
                    [ids, qtes, demande.depot_id]
                );
            }

            // Increment magasin stock at the depot's unit cost so the
            // transferred value arrives with the goods (costed stock-in).
            // cmp is unaffected by the decrement above, so reading it from the
            // lock pass matches the old per-line re-read.
            //
            // K-M2: one stock movement out of the depot and one into the shop
            // per line, like a manual transfer (StockTransferService.complete).
            // Without them « Historique du stock » skipped the main depot→shop
            // flow: the shop balance jumped between two sales and the depot
            // loss had no line at all.
            const raison = `Transfert ${numeroTransfer} — demande ${demande.numero}`;
            const depotLevel = new Map<number, number>();
            for (const [pid, row] of depotByProduit) {
                depotLevel.set(pid, parseInt((row as any).quantite, 10));
            }
            const mvtProduits: number[] = [];
            const mvtQuantites: number[] = [];
            const mvtAvant: number[] = [];
            const mvtApres: number[] = [];
            const mvtLocations: number[] = [];
            for (const ligne of effectiveLines) {
                const depotAvant = depotLevel.get(ligne.produit_id) ?? 0;
                depotLevel.set(ligne.produit_id, depotAvant - ligne.quantite);
                mvtProduits.push(ligne.produit_id);
                mvtQuantites.push(-ligne.quantite);
                mvtAvant.push(depotAvant);
                mvtApres.push(depotAvant - ligne.quantite);
                mvtLocations.push(demande.depot_id);

                const depotCmp = Number((depotByProduit.get(ligne.produit_id) as any)?.cmp ?? 0);
                const stockIn = await costedStockIn(client, {
                    produitId: ligne.produit_id,
                    locationId: demande.magasin_id,
                    quantite: ligne.quantite,
                    unitCost: depotCmp > 0 ? depotCmp : null,
                });
                mvtProduits.push(ligne.produit_id);
                mvtQuantites.push(ligne.quantite);
                mvtAvant.push(stockIn.stockAvant);
                mvtApres.push(stockIn.stockApres);
                mvtLocations.push(demande.magasin_id);
            }
            await client.query(
                `INSERT INTO mouvements_stock
                   (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id, transfer_id)
                 SELECT unnest($1::int[]), 'transfert', unnest($2::int[]), unnest($3::int[]), unnest($4::int[]),
                        $5, $6, unnest($7::int[]), $8`,
                [mvtProduits, mvtQuantites, mvtAvant, mvtApres, raison, numeroTransfer, mvtLocations, transfertId]
            );

            // Delivered quantities (one statement — demande_ligne ids are unique)
            await client.query(
                `UPDATE demandes_reapprovisionnement_lignes dl
                 SET quantite_livree = v.qte, updated_at = CURRENT_TIMESTAMP
                 FROM (SELECT unnest($1::int[]) AS id, unnest($2::int[]) AS qte) v
                 WHERE dl.id = v.id`,
                [tlDemandeLigneIds, tlQuantites]
            );

            // Update transfer to delivered
            await client.query(
                `UPDATE stock_transfers
                 SET statut = 'livre', expedie_par = $2, expedie_le = CURRENT_TIMESTAMP,
                     recu_par = $2, recu_le = CURRENT_TIMESTAMP
                 WHERE id = $1`,
                [transfertId, userId ?? null]
            );

            // Update demande to livree (executed)
            await client.query(
                `UPDATE demandes_reapprovisionnement
                 SET statut = 'livree',
                     transfert_id = $1,
                     executed_by_user_id = $2,
                     date_execution = CURRENT_TIMESTAMP,
                     date_livraison = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $3`,
                [transfertId, userId, demandeId]
            );

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('execute'));

            await AuditService.noter({
                userId: userId,
                action: 'execute',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req,
                apres: { transfert_id: transfertId, numero_transfer: numeroTransfer },
            });

            logger.info({ demandeId, transfertId, numeroTransfer }, 'Demande exécutée et stock transféré');

            return { transfert_id: transfertId, numero_transfer: numeroTransfer };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async close(demandeId: number, userId?: number, req?: any): Promise<void> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await this.declareActeur(client, userId);

            const { rows } = await client.query(
                `UPDATE demandes_reapprovisionnement
                 SET statut = 'cloturee',
                     closed_by_user_id = $1,
                     date_cloture = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2 AND statut = 'livree'
                 RETURNING id`,
                [userId, demandeId]
            );

            if (rows.length === 0) {
                throw businessError(409, 'Demande non trouvée ou non livrée');
            }

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('close'));

            await AuditService.noter({
                userId: userId,
                action: 'close',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req,
            });

            logger.info({ demandeId }, 'Demande clôturée par le magasin');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async cancel(demandeId: number, userId?: number, role?: string, req?: any): Promise<void> {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            await this.declareActeur(client, userId);

            // Can only cancel in brouillon or envoyee
            const { rows: checkRows } = await client.query(
                `SELECT statut, created_by_user_id FROM demandes_reapprovisionnement
                 WHERE id = $1 FOR UPDATE`,
                [demandeId]
            );

            if (checkRows.length === 0) {
                throw businessError(404, 'Demande non trouvée');
            }

            const current = checkRows[0];
            if (!['brouillon', 'envoyee'].includes(current.statut)) {
                throw businessError(409, 'Une demande ne peut être annulée qu\'en état brouillon ou envoyée');
            }

            // Ownership: only the creator or a supervisor (admin, manager) may cancel.
            if (role !== 'admin' && role !== 'manager' && current.created_by_user_id !== userId) {
                throw businessError(403, 'Vous ne pouvez annuler que vos propres demandes', 'FORBIDDEN');
            }

            // Soft delete approach: mark as cancelled
            // Note: 'annulee' is not in the main enum, so we use 'refusee' with a flag
            // Or add 'annulee' to the enum. Let's use a different approach - set to 'refusee' with cancellation note
            await client.query(
                `UPDATE demandes_reapprovisionnement
                 SET statut = 'refusee',
                     raison_refus = COALESCE(raison_refus, '') || ' [Annulée par le magasin]',
                     decided_by_user_id = $1,
                     date_decision = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2`,
                [userId, demandeId]
            );

            await client.query('COMMIT');

            // Invalide la cloche des demandes chez les postes connectés : sans ce
            // signal, la liste ne bougeait que sur le sondage de 30 s. Après le
            // COMMIT et non bloquant, comme les autres notifications.
            NotificationService.safely(() => NotificationService.demandeChanged('cancel'));

            await AuditService.noter({
                userId: userId,
                action: 'cancel',
                table: 'demandes_reapprovisionnement',
                recordId: demandeId,
                req,
            });

            logger.info({ demandeId }, 'Demande annulée');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    // ============================================
    // UTILITY
    // ============================================

    async getDepotStockForDemande(depotId: number, search?: string): Promise<any[]> {
        let query = `
            SELECT 
                p.id AS produit_id,
                p.reference,
                p.nom AS produit_nom,
                p.prix_vente,
                COALESCE(spl.quantite, 0) AS quantite_disponible
            FROM produits p
            LEFT JOIN stock_par_location spl ON p.id = spl.produit_id AND spl.location_id = $1
            WHERE p.deleted_at IS NULL
        `;
        
        const params: any[] = [depotId];

        if (search) {
            query += ` AND (p.nom ILIKE $2 OR p.reference ILIKE $2)`;
            params.push(`%${search}%`);
        }

        // Bounded: this feeds a type-ahead picker; 200 rows is plenty and keeps
        // an all-products pull off every keystroke.
        query += ` ORDER BY p.nom ASC LIMIT 200`;

        const { rows } = await pool.query(query, params);
        return rows;
    }
}

export const demandeService = new DemandeService();
