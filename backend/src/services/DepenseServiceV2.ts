import { createHash } from 'node:crypto';
import pool from '../db/connection';
import { AuditService, champsChanges } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { caisseMagasinService } from './CaisseMagasinService';
import { checkPeriodIsOpen } from './PeriodService';
import { PaymentMethod, isPaymentMethod, paymentMethodPhrase } from '../utils/paymentMethods';
import { mouvementLibelle } from '../utils/caisseLibelle';

export interface CreateDepenseInputV2 {
  magasin_id: number;
  categorie_id: number;
  montant: number;
  methode_paiement: PaymentMethod;
  date_depense?: string;
  description: string;
  beneficiaire_libre?: string;
  fournisseur_id?: number;
  justificatif_url?: string;
  cree_par?: number;
  /** Lot 09-A : clé créée à l'ouverture du formulaire, gardée après une erreur réseau. */
  cle_saisie?: string;
  req?: any;
}

/** Empreinte du contenu d'une dépense (lot 09-A) : même clé + même contenu = même geste. */
function empreinteDepense(input: CreateDepenseInputV2): string {
  return createHash('sha256')
    .update(JSON.stringify([
      input.magasin_id, input.categorie_id, Number(input.montant), input.methode_paiement,
      input.date_depense || null, (input.description || '').trim(), (input.beneficiaire_libre || '').trim() || null,
      input.fournisseur_id || null,
    ]))
    .digest('hex');
}

export interface UpdateDepenseInputV2 {
  categorie_id?: number;
  montant?: number;
  methode_paiement?: PaymentMethod;
  date_depense?: string;
  description?: string;
  beneficiaire_libre?: string;
  fournisseur_id?: number;
  justificatif_url?: string;
  modifie_par?: number;
}

/**
 * Le jour d'une dépense en date locale, pour lire sa période comptable :
 * `new Date('2026-11-15')` est minuit UTC, la veille sous un fuseau négatif.
 * Sans date, la dépense est du jour.
 */
function jourDeDepense(value?: string | null): Date {
  if (!value) return new Date();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

/**
 * Lot 08-D : session ouverte de la boutique d'une dépense, verrouillée
 * (`FOR NO KEY UPDATE`, comme un mouvement), pour tout mode de paiement — une
 * dépense payée par Wave sort du Wave de la session : le soir, Wave attendu =
 * Wave réel. Fermée : 409 `CAISSE_FERMEE`, qui nomme la boutique.
 */
async function sessionOuverteDuMagasin(
  client: { query: (t: string, p?: any[]) => Promise<{ rows: any[] }> },
  magasinId: number,
  methode: PaymentMethod
): Promise<number> {
  const { rows } = await client.query(
    `SELECT s.id FROM sessions_caisse s
      WHERE s.magasin_id = $1 AND s.statut = 'ouverte'
      ORDER BY s.date_ouverture DESC LIMIT 1 FOR NO KEY UPDATE`,
    [magasinId]
  );
  if (rows[0]) return Number(rows[0].id);
  const { rows: mag } = await client.query('SELECT nom FROM magasins WHERE id = $1', [magasinId]);
  const caisse = mag[0]?.nom ? `La caisse de ${mag[0].nom}` : 'La caisse de ce magasin';
  throw businessError(
    409,
    `${caisse} est fermée : ouvrez-la avant d’enregistrer une dépense payée ${paymentMethodPhrase(methode)}.`,
    'CAISSE_FERMEE'
  );
}

/**
 * Lot 21-A (absorbe 09-D) : une dépense se saisit le jour où l'argent sort.
 * Une date future en ferait une « dépense prévue » que rien ne paie : refusée,
 * jugée sur la date de la base (le fuseau du serveur ne décale rien).
 */
async function refuserDateFuture(client: { query: (t: string, p?: any[]) => Promise<{ rows: any[] }> }, date?: string | null) {
  if (!date) return;
  const { rows } = await client.query('SELECT $1::date > CURRENT_DATE AS future', [date]);
  if (rows[0]?.future) {
    throw businessError(
      422,
      'Une dépense se saisit le jour où l’argent sort : sa date ne peut pas être dans le futur.',
      'DATE_DEPENSE_FUTURE'
    );
  }
}

export class DepenseServiceV2 {
  async getCategories(): Promise<Record<string, unknown>[]> {
    const { rows } = await pool.query(
      'SELECT * FROM categories_depenses WHERE actif = true ORDER BY nom',
    );
    return rows;
  }

  /**
   * Check if user can create expense at this magasin
   */
  async canAccessMagasin(userId: number, userRole: string, magasinId: number): Promise<boolean> {
    if (userRole === 'admin') return true;

    const role = await caisseMagasinService.getUserMagasinRole(userId, magasinId);
    return role !== 'none';
  }

  /**
   * Magasins a user may see: every active magasin for admin/manager, otherwise
   * only the ones they are assigned to. Used to scope the unfiltered list.
   */
  async getAccessibleMagasins(userId: number, userRole: string): Promise<{ id: number }[]> {
    return caisseMagasinService.getMagasinsForUser(userId, userRole);
  }

  /**
   * Create a new expense with cash register integration
   */
  async create(input: CreateDepenseInputV2): Promise<{ id: number; numero_depense: string; mouvement_caisse_id?: number; idempotent?: boolean }> {
    const client = await pool.connect();
    const cle = input.cle_saisie?.trim() || null;
    const empreinte = cle ? empreinteDepense(input) : null;

    try {
      await client.query('BEGIN');

      // Lot 09-A : même clé = même dépense. Verrou par clé dans la transaction :
      // un renvoi arrivé pendant le premier envoi attend, puis le retrouve.
      if (cle) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 9))', [`depense:${cle}`]);
        const { rows: deja } = await client.query(
          'SELECT id, numero_depense, mouvement_caisse_id, empreinte_saisie, montant FROM depenses WHERE cle_saisie = $1',
          [cle]
        );
        if (deja[0]) {
          await client.query('ROLLBACK');
          if (deja[0].empreinte_saisie && deja[0].empreinte_saisie !== empreinte) {
            throw businessError(
              409,
              `La dépense ${deja[0].numero_depense} est déjà enregistrée avec cette saisie, pour un autre contenu. Rouvrez le formulaire pour une nouvelle dépense.`,
              'DEPENSE_CLE_AUTRE_CONTENU'
            );
          }
          return {
            id: deja[0].id,
            numero_depense: deja[0].numero_depense,
            mouvement_caisse_id: deja[0].mouvement_caisse_id || undefined,
            idempotent: true,
          };
        }
      }

      const {
        magasin_id, categorie_id, montant, methode_paiement,
        date_depense, description, beneficiaire_libre, fournisseur_id,
        justificatif_url, cree_par
      } = input;

      await refuserDateFuture(client, date_depense);

      // Reject postings into a closed accounting period
      await checkPeriodIsOpen(jourDeDepense(date_depense), client);

      // Verify category exists
      const { rows: catRows } = await client.query(
        'SELECT id, nom FROM categories_depenses WHERE id = $1 AND actif = true',
        [categorie_id]
      );

      if (catRows.length === 0) {
        throw businessError(422, 'Catégorie de dépense invalide');
      }
      const categorieNom = catRows[0].nom;

      // La session ouverte est lue ET verrouillée dans la transaction, avant
      // l'insertion (lot 09-A ; elle était lue hors transaction, et deux écrans
      // pouvaient sortir l'argent d'une caisse qu'on clôturait). Lot 08-D :
      // pour tout mode, plus seulement les espèces.
      const sessionCaisseId = await sessionOuverteDuMagasin(client, magasin_id, methode_paiement);

      // Numéro pris après les contrôles : une dépense refusée ne brûle plus de numéro.
      const { rows: seqRows } = await client.query("SELECT nextval('depense_seq') as num");
      const numeroDepense = `DEP-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

      // Insert expense first to get its real ID
      const { rows: depResult } = await client.query(
        `INSERT INTO depenses (
          numero_depense, magasin_id, session_caisse_id, mouvement_caisse_id,
          categorie_id, montant, methode_paiement, date_depense, description,
          beneficiaire_libre, tiers_id, justificatif_url, cree_par, cle_saisie, empreinte_saisie
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        RETURNING id`,
        [
          numeroDepense, magasin_id, sessionCaisseId, null,
          categorie_id, montant, methode_paiement,
          date_depense || new Date().toISOString().split('T')[0],
          description, beneficiaire_libre || null, fournisseur_id || null,
          justificatif_url || null, cree_par || null, cle, empreinte
        ]
      );

      const depenseId = depResult[0].id;

      // Le mouvement de caisse, pour tout mode (lot 08-D), rattaché à la dépense.
      const mouvement = await caisseMagasinService.enregistrerMouvement(client, {
        session_caisse_id: sessionCaisseId,
        type: 'decaissement',
        categorie: 'depense',
        montant,
        methode_paiement,
        reference_type: 'depense',
        reference_id: depenseId,
        libelle: mouvementLibelle(`Dépense ${numeroDepense}`, categorieNom),
        user_id: cree_par
      });
      const mouvementCaisseId: number = mouvement.id;

      await client.query(
        'UPDATE depenses SET mouvement_caisse_id = $1 WHERE id = $2',
        [mouvementCaisseId, depenseId]
      );

      // Trace dans la transaction : un ROLLBACK l'efface avec la dépense.
      if (cree_par) {
        await AuditService.trace(client, {
          userId: cree_par,
          action: 'create',
          table: 'depenses',
          recordId: depenseId,
          documentNumero: numeroDepense,
          montant: Number(montant),
          motif: description || null,
          magasinId: Number(magasin_id),
          req: input.req,
          apres: { numero_depense: numeroDepense, montant, categorie_id, magasin_id, methode_paiement },
        });
      }

      await client.query('COMMIT');

      logger.info({ depenseId, numeroDepense, mouvementCaisseId }, 'Dépense créée');
      
      return { 
        id: depenseId, 
        numero_depense: numeroDepense,
        mouvement_caisse_id: mouvementCaisseId || undefined
      };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating expense');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update expense (only allowed if session still open)
   */
  async update(id: number, input: UpdateDepenseInputV2, userId: number, userRole: string): Promise<{ id: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Check if expense exists and is editable
      const { rows: existingRows } = await client.query(
        `SELECT d.*, to_char(d.date_depense, 'YYYY-MM-DD') AS jour_depense, s.statut as session_statut
         FROM depenses d
         LEFT JOIN sessions_caisse s ON d.session_caisse_id = s.id
         WHERE d.id = $1 AND d.deleted_at IS NULL
         FOR UPDATE OF d`,
        [id]
      );

      if (existingRows.length === 0) {
        throw businessError(404, 'Dépense non trouvée');
      }

      const existing = existingRows[0];
      await refuserDateFuture(client, input.date_depense);

      // Check permission
      const canAccess = await this.canAccessMagasin(userId, userRole, existing.magasin_id);
      if (!canAccess) {
        throw businessError(403, 'Accès refusé : vous ne pouvez pas modifier cette dépense.');
      }

      // Même garde que la création : une dépense d'une période close ne se
      // modifie plus, et une dépense ne se déplace pas dans une période close.
      await checkPeriodIsOpen(jourDeDepense(existing.jour_depense), client);
      if (input.date_depense && input.date_depense !== existing.jour_depense) {
        await checkPeriodIsOpen(jourDeDepense(input.date_depense), client);
      }

      // If linked to closed session, reject
      if (existing.session_statut === 'cloturee') {
        throw businessError(422, 'Cette dépense est dans une session clôturée - modification impossible.', 'SESSION_CLOTUREE');
      }

      const oldMontant = parseFloat(existing.montant);
      const oldMethode: PaymentMethod = existing.methode_paiement;
      const newMontant = input.montant !== undefined ? Number(input.montant) : oldMontant;
      const newMethode: PaymentMethod = input.methode_paiement || oldMethode;

      // Lot 08-D : tout mode passe par la session. Un changement de montant ou
      // de mode contre-passe l'ancien mouvement (avec son mode à lui) et écrit
      // le nouveau, dans la session encore ouverte de la dépense ; une ancienne
      // dépense hors caisse (payée autrement qu'en espèces avant le lot, sans
      // session) prend la session ouverte de sa boutique. Avant : seules les
      // espèces bougeaient, une dépense Wave corrigée laissait l'ancien Wave.
      if (newMontant !== oldMontant || newMethode !== oldMethode) {
        const sessionId = existing.session_caisse_id
          ? Number(existing.session_caisse_id)
          : await sessionOuverteDuMagasin(client, existing.magasin_id, newMethode);

        if (existing.mouvement_caisse_id) {
          const inverse = await caisseMagasinService.enregistrerMouvement(client, {
            session_caisse_id: Number(existing.session_caisse_id ?? sessionId),
            type: 'encaissement',
            categorie: 'depense',
            montant: oldMontant,
            methode_paiement: oldMethode,
            reference_type: 'depense',
            reference_id: id,
            reverses_mouvement_id: Number(existing.mouvement_caisse_id),
            libelle:
              newMethode !== oldMethode
                ? `Dépense ${existing.numero_depense} désormais payée ${isPaymentMethod(newMethode) ? paymentMethodPhrase(newMethode) : 'par un autre mode de paiement'} : sortie ${isPaymentMethod(oldMethode) ? paymentMethodPhrase(oldMethode) : ''} annulée`
                : `Correction de la dépense ${existing.numero_depense} — ancien montant`,
            user_id: input.modifie_par,
          });
          await client.query('UPDATE mouvements_caisse SET reversed_by_mouvement_id = $1 WHERE id = $2', [
            inverse.id,
            existing.mouvement_caisse_id,
          ]);
        }

        const nouveau = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: sessionId,
          type: 'decaissement',
          categorie: 'depense',
          montant: newMontant,
          methode_paiement: newMethode,
          reference_type: 'depense',
          reference_id: id,
          libelle:
            newMethode !== oldMethode
              ? `Dépense ${existing.numero_depense} désormais payée ${isPaymentMethod(newMethode) ? paymentMethodPhrase(newMethode) : 'par un autre mode de paiement'}`
              : `Dépense ${existing.numero_depense} — montant corrigé`,
          user_id: input.modifie_par,
        });

        await client.query(
          'UPDATE depenses SET session_caisse_id = $1, mouvement_caisse_id = $2 WHERE id = $3',
          [sessionId, nouveau.id, id]
        );
      }

      // Build update query
      const updates: string[] = [];
      const params: any[] = [];
      let paramIndex = 1;

      if (input.categorie_id !== undefined) {
        params.push(input.categorie_id);
        updates.push(`categorie_id = $${paramIndex++}`);
      }
      if (input.montant !== undefined) {
        params.push(input.montant);
        updates.push(`montant = $${paramIndex++}`);
      }
      if (input.methode_paiement !== undefined) {
        params.push(input.methode_paiement);
        updates.push(`methode_paiement = $${paramIndex++}`);
      }
      if (input.date_depense !== undefined) {
        params.push(input.date_depense);
        updates.push(`date_depense = $${paramIndex++}`);
      }
      if (input.description !== undefined) {
        params.push(input.description);
        updates.push(`description = $${paramIndex++}`);
      }
      if (input.beneficiaire_libre !== undefined) {
        params.push(input.beneficiaire_libre);
        updates.push(`beneficiaire_libre = $${paramIndex++}`);
      }
      if (input.fournisseur_id !== undefined) {
        params.push(input.fournisseur_id);
        updates.push(`tiers_id = $${paramIndex++}`);
      }
      if (input.justificatif_url !== undefined) {
        params.push(input.justificatif_url);
        updates.push(`justificatif_url = $${paramIndex++}`);
      }

      if (updates.length > 0) {
        params.push(id);
        await client.query(
          `UPDATE depenses SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${paramIndex}`,
          params
        );
      }

      // Trace dans la transaction : seuls les champs envoyés et changés.
      // L'auteur est celui qui modifie (le contrôleur n'envoie pas
      // `modifie_par` : la modification n'était jamais tracée).
      const auteur = input.modifie_par ?? userId;
      if (auteur) {
        const avantDepense: Record<string, unknown> = {
          categorie_id: existing.categorie_id,
          montant: existing.montant,
          methode_paiement: existing.methode_paiement,
          date_depense: existing.jour_depense,
          description: existing.description,
          beneficiaire_libre: existing.beneficiaire_libre,
          fournisseur_id: existing.tiers_id,
          justificatif_url: existing.justificatif_url,
        };
        const envoyes = Object.keys(avantDepense).filter(
          (c) => (input as unknown as Record<string, unknown>)[c] !== undefined
        );
        const changes = champsChanges(avantDepense, input, envoyes);
        if (changes) {
          await AuditService.trace(client, {
            userId: auteur,
            action: 'update',
            table: 'depenses',
            recordId: id,
            documentNumero: existing.numero_depense,
            montant: newMontant,
            magasinId: existing.magasin_id != null ? Number(existing.magasin_id) : null,
            avant: changes.avant,
            apres: changes.apres,
          });
        }
      }

      await client.query('COMMIT');

      logger.info({ depenseId: id }, 'Dépense mise à jour');
      return { id };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error updating expense');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Delete expense (soft delete with reverse movement if cash)
   */
  async delete(id: number, userId: number, userRole: string, req?: any): Promise<void> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Get expense
      const { rows } = await client.query(
        `SELECT d.*, to_char(d.date_depense, 'YYYY-MM-DD') AS jour_depense, s.statut as session_statut
         FROM depenses d
         LEFT JOIN sessions_caisse s ON d.session_caisse_id = s.id
         WHERE d.id = $1 AND d.deleted_at IS NULL
         FOR UPDATE OF d`,
        [id]
      );

      if (rows.length === 0) {
        throw businessError(404, 'Dépense non trouvée');
      }

      const expense = rows[0];

      // Check permission
      const canAccess = await this.canAccessMagasin(userId, userRole, expense.magasin_id);
      if (!canAccess) {
        throw businessError(403, 'Accès refusé : vous ne pouvez pas supprimer cette dépense.');
      }

      // Même garde que la création : une dépense d'une période close reste.
      await checkPeriodIsOpen(jourDeDepense(expense.jour_depense), client);

      // Check if linked to closed session
      if (expense.session_statut === 'cloturee') {
        throw businessError(422, 'Cette dépense est dans une session clôturée - suppression impossible.', 'SESSION_CLOTUREE');
      }

      // Lot 08-D : le mouvement de la dépense est contre-passé, quel que soit
      // son mode (avant : espèces seulement — une dépense Wave supprimée
      // laissait sa sortie dans la session).
      if (expense.mouvement_caisse_id && expense.session_caisse_id) {
        const inverse = await caisseMagasinService.enregistrerMouvement(client, {
          session_caisse_id: expense.session_caisse_id,
          type: 'encaissement', // Reverse the decaissement
          categorie: 'depense',
          montant: parseFloat(expense.montant),
          methode_paiement: expense.methode_paiement,
          reference_type: 'depense',
          reference_id: id,
          reverses_mouvement_id: Number(expense.mouvement_caisse_id),
          libelle: `Annulation de la dépense ${expense.numero_depense}`,
          user_id: userId
        });
        await client.query('UPDATE mouvements_caisse SET reversed_by_mouvement_id = $1 WHERE id = $2', [
          inverse.id,
          expense.mouvement_caisse_id,
        ]);
      }

      // Soft delete
      await client.query(
        'UPDATE depenses SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1',
        [id]
      );

      // Trace dans la transaction, avec ce qu'était la dépense.
      await AuditService.trace(client, {
        userId: userId,
        action: 'delete',
        table: 'depenses',
        recordId: id,
        documentNumero: expense.numero_depense,
        montant: parseFloat(expense.montant),
        magasinId: expense.magasin_id != null ? Number(expense.magasin_id) : null,
        avant: {
          numero_depense: expense.numero_depense,
          montant: expense.montant,
          methode_paiement: expense.methode_paiement,
          categorie_id: expense.categorie_id,
          date_depense: expense.jour_depense,
        },
        req,
      });

      await client.query('COMMIT');

      logger.info({ depenseId: id }, 'Dépense supprimée');
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error deleting expense');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get expense with full details. `sessions_caisse` n'a pas de numéro de
   * session ni `utilisateurs` de colonne `nom` : la fiche répondait 500.
   */
  async getById(id: number): Promise<any> {
    const { rows } = await pool.query(
      `SELECT d.*,
              cd.nom as categorie_nom, cd.code as categorie_code,
              m.nom as magasin_nom, m.code as magasin_code,
              t.raison_sociale as fournisseur_nom,
              sc.statut as session_statut,
              sc.date_ouverture as session_date_ouverture,
              sc.date_cloture as session_date_cloture,
              u.nom_complet as createur_nom,
              u.username as createur_username,
              mc.date_mouvement as date_mouvement_caisse,
              mc.solde_apres as solde_caisse_apres
       FROM depenses d
       LEFT JOIN categories_depenses cd ON d.categorie_id = cd.id
       LEFT JOIN magasins m ON d.magasin_id = m.id
       LEFT JOIN tiers t ON d.tiers_id = t.id
       LEFT JOIN sessions_caisse sc ON d.session_caisse_id = sc.id
       LEFT JOIN utilisateurs u ON d.cree_par = u.id
       LEFT JOIN mouvements_caisse mc ON d.mouvement_caisse_id = mc.id
       WHERE d.id = $1 AND d.deleted_at IS NULL`,
      [id]
    );

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * List expenses with filters
   */
  async getAll(filters: {
    magasin_id?: number;
    magasin_ids?: number[];
    categorie_id?: number;
    methode_paiement?: string;
    date_debut?: string;
    date_fin?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<any> {
    const {
      magasin_id, magasin_ids, categorie_id, methode_paiement,
      date_debut, date_fin, search,
      page = 1, limit = 20
    } = filters;

    const offset = (page - 1) * limit;

    let whereClause = 'WHERE d.deleted_at IS NULL';
    const params: any[] = [];
    let paramIndex = 1;

    if (magasin_id) {
      whereClause += ` AND d.magasin_id = $${paramIndex++}`;
      params.push(magasin_id);
    }

    // Location scoping: when no single magasin is requested, a non-privileged
    // caller is confined to the magasins they are assigned to. An empty list
    // means "assigned to none" and must match zero rows, never all of them.
    if (!magasin_id && magasin_ids) {
      whereClause += ` AND d.magasin_id = ANY($${paramIndex++}::int[])`;
      params.push(magasin_ids);
    }

    if (categorie_id) {
      whereClause += ` AND d.categorie_id = $${paramIndex++}`;
      params.push(categorie_id);
    }

    if (methode_paiement) {
      whereClause += ` AND d.methode_paiement = $${paramIndex++}`;
      params.push(methode_paiement);
    }

    if (date_debut) {
      whereClause += ` AND d.date_depense >= $${paramIndex++}`;
      params.push(date_debut);
    }

    if (date_fin) {
      whereClause += ` AND d.date_depense <= $${paramIndex++}`;
      params.push(date_fin);
    }

    if (search) {
      whereClause += ` AND (d.numero_depense ILIKE $${paramIndex++} OR d.description ILIKE $${paramIndex++})`;
      params.push(`%${search}%`, `%${search}%`);
    }

    const query = `
      SELECT d.*, 
             cd.nom as categorie_nom,
             m.nom as magasin_nom, m.code as magasin_code,
             t.raison_sociale as fournisseur_nom,
             u.username as createur_username
      FROM depenses d
      LEFT JOIN categories_depenses cd ON d.categorie_id = cd.id
      LEFT JOIN magasins m ON d.magasin_id = m.id
      LEFT JOIN tiers t ON d.tiers_id = t.id
      LEFT JOIN utilisateurs u ON d.cree_par = u.id
      ${whereClause}
      ORDER BY d.date_depense DESC, d.created_at DESC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;

    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Count
    const countQuery = `SELECT COUNT(*) FROM depenses d ${whereClause}`;
    const countParams = params.slice(0, -2);
    const { rows: countRows } = await pool.query(countQuery, countParams);
    const total = parseInt(countRows[0].count);

    return {
      data: rows.map(r => ({
        ...r,
        montant: parseFloat(r.montant)
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }
}

export const depenseServiceV2 = new DepenseServiceV2();
