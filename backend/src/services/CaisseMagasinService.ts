import pool from '../db/connection';
import { userLocationIds } from '../middleware/permissions';
import { boutiquesDeVente } from './StockMagasinService';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { checkPeriodIsOpen } from './PeriodService';
import { PaymentMethod } from '../utils/paymentMethods';
import { formatMontantFcfa } from '../utils/money';
import { mouvementCaisseLibelleParDefaut, tiersNomSql } from '../utils/caisseLibelle';

export const CASH_SESSION_MAX_AGE_HOURS = 24;

export function getCashSessionAgeHours(
  openedAt: string | Date,
  now: Date = new Date()
): number {
  const openedTimestamp = new Date(openedAt).getTime();
  if (!Number.isFinite(openedTimestamp)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (now.getTime() - openedTimestamp) / (60 * 60 * 1000));
}

export function isCashSessionStale(
  openedAt: string | Date,
  now: Date = new Date()
): boolean {
  return getCashSessionAgeHours(openedAt, now) >= CASH_SESSION_MAX_AGE_HOURS;
}

export interface CreateSessionInput {
  magasin_id: number;
  fond_initial: number;
  commentaire_ouverture?: string;
  user_id: number;
}

export interface CloseSessionInput {
  session_id: number;
  fond_final_compte: number;
  commentaire_cloture?: string;
  user_id: number;
}

export interface CreateMouvementInput {
  session_caisse_id: number;
  type: 'encaissement' | 'decaissement';
  categorie: string;
  montant: number;
  methode_paiement: PaymentMethod;
  reference_type?: string;
  reference_id?: number;
  libelle: string;
  user_id?: number;
  idempotency_key?: string;
}

export interface SessionMethodTotal {
  methode_paiement: string;
  total_encaissements: number;
  total_decaissements: number;
  nb: number;
}

export interface SessionCashTotals {
  par_methode: SessionMethodTotal[];
  total_encaissements: number;
  total_decaissements: number;
  especes_encaissees: number;
  especes_decaissees: number;
  /** fond + espèces encaissées − espèces décaissées: what the drawer should hold. */
  expected_cash: number;
  hors_especes_encaissees: number;
  hors_especes_decaissees: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Per-method totals of a session and the cash the drawer should hold.
 * Card, cheque, transfer and mobile money never enter the drawer, so only
 * `espece` movements count towards `expected_cash` — the same rule as the
 * closing count (U-03).
 */
export async function computeSessionCashTotals(
  q: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> },
  sessionId: number,
  fondInitial: number
): Promise<SessionCashTotals> {
  const { rows } = await q.query(
    `SELECT methode_paiement,
            COALESCE(SUM(CASE WHEN type = 'encaissement' THEN montant ELSE 0 END), 0) AS total_encaissements,
            COALESCE(SUM(CASE WHEN type = 'decaissement' THEN montant ELSE 0 END), 0) AS total_decaissements,
            COUNT(*) AS nb
     FROM mouvements_caisse
     WHERE session_caisse_id = $1
     GROUP BY methode_paiement
     ORDER BY methode_paiement`,
    [sessionId]
  );
  const parMethode: SessionMethodTotal[] = rows.map((r: any) => ({
    methode_paiement: r.methode_paiement,
    total_encaissements: parseFloat(r.total_encaissements),
    total_decaissements: parseFloat(r.total_decaissements),
    nb: parseInt(r.nb, 10),
  }));
  const cash = parMethode.find((r) => r.methode_paiement === 'espece');
  const totalEnc = round2(parMethode.reduce((s, r) => s + r.total_encaissements, 0));
  const totalDec = round2(parMethode.reduce((s, r) => s + r.total_decaissements, 0));
  const cashEnc = cash?.total_encaissements ?? 0;
  const cashDec = cash?.total_decaissements ?? 0;
  return {
    par_methode: parMethode,
    total_encaissements: totalEnc,
    total_decaissements: totalDec,
    especes_encaissees: cashEnc,
    especes_decaissees: cashDec,
    expected_cash: round2(fondInitial + cashEnc - cashDec),
    hors_especes_encaissees: round2(totalEnc - cashEnc),
    hors_especes_decaissees: round2(totalDec - cashDec),
  };
}

export class CaisseMagasinService {
  /**
   * Get current open session for a magasin, with its totals: the legacy
   * all-methods `solde_theorique` plus `expected_cash` (cash only — what the
   * drawer should hold), the non-cash takings apart, and `par_methode`.
   */
  async getSessionActive(magasinId: number): Promise<any | null> {
    const { rows } = await pool.query(
      `SELECT s.*, 
              m.nom as magasin_nom, m.code as magasin_code,
              ouv.username as ouvert_par_username,
              COALESCE(NULLIF(TRIM(ouv.nom_complet), ''), ouv.username) AS ouvert_par_nom,
              COALESCE(NULLIF(TRIM(fer.nom_complet), ''), fer.username) AS cloture_par_nom,
              fer.username as cloture_par_username
       FROM sessions_caisse s
       JOIN magasins m ON s.magasin_id = m.id
       LEFT JOIN utilisateurs ouv ON s.ouverte_par_user_id = ouv.id
       LEFT JOIN utilisateurs fer ON s.cloturee_par_user_id = fer.id
       WHERE s.magasin_id = $1 AND s.statut = 'ouverte'
       LIMIT 1`,
      [magasinId]
    );

    if (rows.length === 0) return null;

    const session = rows[0];
    const fondInitial = parseFloat(session.fond_initial) || 0;
    const totals = await computeSessionCashTotals(pool, session.id, fondInitial);
    const sessionAgeHours = getCashSessionAgeHours(session.date_ouverture);

    return {
      ...session,
      fond_initial: fondInitial,
      ...totals,
      // Legacy: every method, card and mobile money included — not what the
      // drawer holds. Prefer expected_cash for any till check (U-03).
      solde_theorique: round2(fondInitial + totals.total_encaissements - totals.total_decaissements),
      session_age_hours: sessionAgeHours,
      requires_manager_action:
        sessionAgeHours >= CASH_SESSION_MAX_AGE_HOURS,
    };
  }

  /**
   * Get user location role
   */
  async getUserMagasinRole(userId: number, magasinId: number): Promise<'magasin_staff' | 'admin' | 'none'> {
    // Check if admin
    const { rows: userRows } = await pool.query(
      'SELECT r.nom AS role FROM utilisateurs u LEFT JOIN roles r ON u.role_id = r.id WHERE u.id = $1',
      [userId]
    );
    
    if (userRows.length === 0) return 'none';
    const userRole = userRows[0].role;
    
    if (userRole === 'admin' || userRole === 'manager') return 'admin';
    
    // Lot 13-C : affecté à la boutique de cette caisse (une seule table), et
    // de métier vendeur ou caissier — un compte dépôt affecté à une boutique
    // n'y tient pas la caisse. Lot 13-D1 : même règle que la vente (un compte
    // sans aucune affectation tient la caisse du seul magasin actif).
    if (userRole !== 'magasin_staff' && userRole !== 'caissier') return 'none';
    const { rows } = await pool.query('SELECT location_id FROM magasins WHERE id = $1', [magasinId]);
    if (rows.length === 0) return 'none';
    const boutiques = await boutiquesDeVente({ id: userId, role: userRole });
    return boutiques.some((b) => b.id === Number(rows[0].location_id)) ? 'magasin_staff' : 'none';
  }

  /**
   * Open a new cash register session
   */
  async ouvrirSession(input: CreateSessionInput): Promise<any> {
    const client = await pool.connect();
    
    try {
      await client.query('BEGIN');

      // Check if user can access this magasin
      const userRole = await this.getUserMagasinRole(input.user_id, input.magasin_id);
      if (userRole === 'none') {
        throw businessError(403, 'Accès refusé : vous n’êtes pas affecté à ce magasin, vous ne pouvez pas ouvrir sa caisse.');
      }

      // Check if a session is already open for this magasin
      const { rows: existingRows } = await client.query(
        'SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = $2',
        [input.magasin_id, 'ouverte']
      );

      if (existingRows.length > 0) {
        throw businessError(409, 'Une session est déjà ouverte pour ce magasin. Veuillez la clôturer avant d\'ouvrir une nouvelle session.');
      }

      // Create session
      const { rows } = await client.query(
        `INSERT INTO sessions_caisse (
          magasin_id, ouverte_par_user_id, fond_initial, 
          commentaire_ouverture, statut, date_ouverture
        ) VALUES ($1, $2, $3, $4, 'ouverte', CURRENT_TIMESTAMP)
        RETURNING id, magasin_id, fond_initial, date_ouverture, statut`,
        [
          input.magasin_id,
          input.user_id,
          input.fond_initial,
          input.commentaire_ouverture || null
        ]
      );

      await client.query('COMMIT');

      // Audit log
      await AuditService.noter({
        userId: input.user_id,
        action: 'create',
        table: 'sessions_caisse',
        recordId: rows[0].id,
        apres: { magasin_id: input.magasin_id, fond_initial: input.fond_initial },
      });

      logger.info({ sessionId: rows[0].id, magasinId: input.magasin_id }, 'Session caisse ouverte');

      return rows[0];
    } catch (error: any) {
      await client.query('ROLLBACK');
      // Lot 29-B : deux ouvertures simultanées (le navigateur renvoie seul une
      // requête coupée) — l'index unique « une ouverte par magasin » arrête la
      // seconde ; c'est le même refus que la vérification ci-dessus, pas un 500.
      if (error?.code === '23505' && error?.constraint === 'idx_sessions_une_ouverte_par_magasin') {
        throw businessError(409, 'Une session est déjà ouverte pour ce magasin. Veuillez la clôturer avant d\'ouvrir une nouvelle session.');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Build day-close preview without committing.
   * Returns expected_cash, per-method totals, orphan list, current variance.
   */
  async getCloturePreview(sessionId: number, fondFinalCompte?: number): Promise<any> {
    const { rows: sessRows } = await pool.query(
      `SELECT * FROM sessions_caisse WHERE id = $1`,
      [sessionId]
    );
    if (sessRows.length === 0) throw businessError(404, 'Session introuvable');
    const session = sessRows[0];

    // Orphans: lines without source link AND not in divers categories
    const { rows: orphans } = await pool.query(
      `SELECT id, type, categorie, montant, libelle, date_mouvement
       FROM mouvements_caisse
       WHERE session_caisse_id = $1
         AND (reference_type IS NULL OR reference_id IS NULL)
         AND categorie NOT IN ('apport','retrait_banque','autre_entree','autre_sortie')`,
      [sessionId]
    );

    const fondInitial = parseFloat(session.fond_initial) || 0;
    const totals = await computeSessionCashTotals(pool, sessionId, fondInitial);
    const expectedCash = totals.expected_cash;

    let ecart: number | null = null;
    if (fondFinalCompte !== undefined && fondFinalCompte !== null) {
      ecart = round2(fondFinalCompte - expectedCash);
    }

    return {
      session_id: sessionId,
      magasin_id: session.magasin_id,
      statut: session.statut,
      fond_initial: fondInitial,
      ...totals,
      expected_cash: expectedCash,
      fond_final_compte: fondFinalCompte ?? null,
      ecart,
      orphan_mouvements: orphans,
      can_close: orphans.length === 0,
    };
  }

  /**
   * Close a cash register session.
   * Refuses if orphan caisse lines exist. Variance computed against cash only.
   */
  async cloturerSession(input: CloseSessionInput): Promise<any> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: sessionRows } = await client.query(
        // Lot 08-A : NO KEY UPDATE — exclusif entre écritures de la session,
        // compatible avec le KEY SHARE que pose chaque paiement qui la référence.
        `SELECT * FROM sessions_caisse WHERE id = $1 AND statut = 'ouverte' FOR NO KEY UPDATE`,
        [input.session_id]
      );

      if (sessionRows.length === 0) {
        throw businessError(409, 'Session non trouvée ou déjà clôturée');
      }

      const session = sessionRows[0];

      const userRole = await this.getUserMagasinRole(input.user_id, session.magasin_id);
      if (userRole === 'none') {
        throw businessError(403, 'Accès refusé : vous n’êtes pas affecté à ce magasin, vous ne pouvez pas clôturer sa caisse.');
      }

      // Refuse if orphan lines exist
      const { rows: orphans } = await client.query(
        `SELECT id FROM mouvements_caisse
         WHERE session_caisse_id = $1
           AND (reference_type IS NULL OR reference_id IS NULL)
           AND categorie NOT IN ('apport','retrait_banque','autre_entree','autre_sortie')`,
        [input.session_id]
      );
      if (orphans.length > 0) {
        // CP-CAI-02: no screen can attach or cancel such a movement yet (U-27),
        // so the message must not prescribe an action the user cannot take.
        throw businessError(409, `Clôture impossible : ${orphans.length} mouvement(s) de caisse sans document d’origine. Signalez-les à votre administrateur.`);
      }

      // Per-method totals
      const { rows: byMethod } = await client.query(
        `SELECT methode_paiement,
                COALESCE(SUM(CASE WHEN type = 'encaissement' THEN montant ELSE 0 END), 0) AS total_encaissements,
                COALESCE(SUM(CASE WHEN type = 'decaissement' THEN montant ELSE 0 END), 0) AS total_decaissements
         FROM mouvements_caisse
         WHERE session_caisse_id = $1
         GROUP BY methode_paiement`,
        [input.session_id]
      );

      const totauxParMethode: Record<string, { in: number; out: number }> = {};
      let totalEnc = 0;
      let totalDec = 0;
      for (const r of byMethod) {
        const inAmt = parseFloat(r.total_encaissements);
        const outAmt = parseFloat(r.total_decaissements);
        totauxParMethode[r.methode_paiement] = { in: inAmt, out: outAmt };
        totalEnc += inAmt;
        totalDec += outAmt;
      }

      const fondInitial = parseFloat(session.fond_initial) || 0;
      const cash = totauxParMethode['espece'] || { in: 0, out: 0 };
      const expectedCash = fondInitial + cash.in - cash.out;
      const soldeTheorique = fondInitial + totalEnc - totalDec; // legacy field
      const ecart = Number((input.fond_final_compte - expectedCash).toFixed(2));

      if (ecart !== 0 && (!input.commentaire_cloture || input.commentaire_cloture.trim() === '')) {
        throw businessError(422, `Écart de ${formatMontantFcfa(ecart)} sur les espèces : expliquez-le dans le commentaire de clôture.`, 'ECART_COMMENT_REQUIRED');
      }

      const { rows } = await client.query(
        `UPDATE sessions_caisse
         SET statut = 'cloturee',
             cloturee_par_user_id = $1,
             date_cloture = CURRENT_TIMESTAMP,
             fond_final_compte = $2,
             solde_theorique_cloture = $3,
             ecart = $4,
             commentaire_cloture = $5,
             expected_cash = $6,
             totaux_par_methode = $7::jsonb
         WHERE id = $8
         RETURNING id, fond_initial, fond_final_compte, expected_cash, solde_theorique_cloture, ecart, statut, totaux_par_methode`,
        [
          input.user_id,
          input.fond_final_compte,
          soldeTheorique,
          ecart,
          input.commentaire_cloture || null,
          expectedCash,
          JSON.stringify(totauxParMethode),
          input.session_id,
        ]
      );

      await client.query('COMMIT');

      await AuditService.noter({
        userId: input.user_id,
        action: 'update',
        table: 'sessions_caisse',
        recordId: input.session_id,
        apres: { statut: 'cloturee', ecart, fond_final_compte: input.fond_final_compte },
      });

      logger.info({ sessionId: input.session_id, ecart, expectedCash }, 'Session caisse clôturée');

      return {
        ...rows[0],
        total_encaissements: totalEnc,
        total_decaissements: totalDec,
        expected_cash: expectedCash,
        par_methode: totauxParMethode,
        message: ecart === 0
          ? 'Caisse clôturée : les espèces comptées correspondent.'
          : ecart < 0
            ? `Caisse clôturée : il manque ${formatMontantFcfa(-ecart)} en espèces.`
            : `Caisse clôturée : ${formatMontantFcfa(ecart)} d’espèces en trop.`,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Create a cash movement (called by other services)
   * Must be called within a transaction
   */
  async enregistrerMouvement(
    client: any,
    input: CreateMouvementInput
  ): Promise<any> {
    if (!input.montant || input.montant <= 0) {
      throw businessError(400, 'Le montant doit être supérieur à 0.');
    }
    if (!input.methode_paiement) {
      throw businessError(400, 'Choisissez un mode de paiement.');
    }

    // Idempotency short-circuit
    if (input.idempotency_key) {
      const { rows: existing } = await client.query(
        'SELECT id, session_caisse_id, type, categorie, montant, solde_apres FROM mouvements_caisse WHERE idempotency_key = $1',
        [input.idempotency_key]
      );
      if (existing.length > 0) return existing[0];
    }

    // Lock session row to serialize concurrent inserts within same session.
    // Lot 08-A : FOR UPDATE entrait en conflit avec le verrou KEY SHARE que la
    // clé étrangère `paiements.session_caisse_id` pose sur la même ligne : deux
    // caissiers qui encaissaient ensemble s'interbloquaient (erreur 500).
    // NO KEY UPDATE reste exclusif entre mouvements, sans ce conflit.
    const { rows: sessionRows } = await client.query(
      'SELECT id, magasin_id, fond_initial, statut, date_ouverture FROM sessions_caisse WHERE id = $1 FOR NO KEY UPDATE',
      [input.session_caisse_id]
    );

    if (sessionRows.length === 0) {
      throw businessError(404, 'Session de caisse non trouvée');
    }

    const session = sessionRows[0];
    if (session.statut !== 'ouverte') {
      throw businessError(409, 'Caisse fermée — ouvrez la caisse du magasin avant d\'enregistrer cette transaction.');
    }

    if (isCashSessionStale(session.date_ouverture)) {
      const userRole = input.user_id
        ? await this.getUserMagasinRole(input.user_id, session.magasin_id)
        : 'none';
      if (userRole !== 'admin') {
        throw businessError(
          409,
          'Cette session de caisse est ouverte depuis plus de 24 heures. Un manager doit la contrôler et la clôturer avant toute nouvelle opération.',
          'STALE_CASH_SESSION'
        );
      }
    }

    // Source-link enforcement at app layer (DB CHECK is the backstop)
    const dversCategories = ['apport', 'retrait_banque', 'autre_entree', 'autre_sortie'];
    if (input.reference_type == null || input.reference_id == null) {
      if (!dversCategories.includes(input.categorie)) {
        throw businessError(400, 'Ce mouvement de caisse doit être rattaché à son document d’origine (paiement, dépense…).');
      }
    }

    // Compute running balance (now safe under FOR UPDATE)
    const { rows: currentMouvements } = await client.query(
      `SELECT
        COALESCE(SUM(CASE WHEN type = 'encaissement' THEN montant ELSE -montant END), 0) as balance_change
       FROM mouvements_caisse
       WHERE session_caisse_id = $1`,
      [input.session_caisse_id]
    );

    const fondInitial = parseFloat(session.fond_initial) || 0;
    const currentChange = parseFloat(currentMouvements[0].balance_change) || 0;
    const thisChange = input.type === 'encaissement' ? input.montant : -input.montant;
    const soldeApres = fondInitial + currentChange + thisChange;

    const { rows } = await client.query(
      `INSERT INTO mouvements_caisse (
        session_caisse_id, date_mouvement, type, categorie,
        montant, methode_paiement, reference_type, reference_id,
        libelle, solde_apres, cree_par, magasin_id, idempotency_key
      ) VALUES ($1, CURRENT_TIMESTAMP, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING id, session_caisse_id, type, categorie, montant, methode_paiement, solde_apres, magasin_id`,
      [
        input.session_caisse_id,
        input.type,
        input.categorie,
        input.montant,
        input.methode_paiement,
        input.reference_type || null,
        input.reference_id || null,
        input.libelle,
        soldeApres,
        input.user_id || null,
        session.magasin_id,
        input.idempotency_key || null,
      ]
    );

    // Lot 26-A1 : une sortie ou un apport de tiroir sans pièce d'origine n'a
    // que cette ligne pour preuve (avant : aucune trace). Les mouvements
    // rattachés à une pièce (paiement, dépense, acompte) sont tracés par elle.
    if (input.reference_type == null || input.reference_id == null) {
      await AuditService.trace(client, {
        userId: input.user_id ?? null,
        action: input.categorie,
        table: 'mouvements_caisse',
        recordId: rows[0].id,
        montant: input.montant,
        motif: input.libelle,
        magasinId: session.magasin_id,
        apres: {
          type: input.type,
          methode_paiement: input.methode_paiement,
          session_caisse_id: input.session_caisse_id,
          solde_apres: soldeApres,
        },
      });
    }

    // Post the cash movement to the general journal (double-entry).
    await this.postMouvementToGL(client, input);

    return rows[0];
  }

  /**
   * Post a cash movement to the general ledger (ecritures_comptables, 069 schema).
   * Cash side = 53 (espèces) or 54 (mobile money); counter-account depends on the
   * movement category. Unmapped categories are skipped (logged), not posted.
   * Runs inside the caller's transaction so a failure rolls back the whole movement.
   */
  private async postMouvementToGL(client: any, input: CreateMouvementInput): Promise<void> {
    // Opt-in per deployment: only post caisse movements to the GL when the chart of
    // accounts has been mapped for this client (set CAISSE_GL_POSTING=true). Default
    // off so it never posts to mismatched/absent accounts on existing installs.
    if (process.env.CAISSE_GL_POSTING !== 'true') return;

    const MOBILE = ['mobile_money', 'orange_money', 'mtn_money', 'wave'];
    const cashAccount = MOBILE.includes(input.methode_paiement) ? '54' : '53';

    // categorie -> counter (non-cash) account number
    const counterByCategorie: Record<string, string> = {
      // encaissements (cash in): Dr cash / Cr counter
      paiement_client: '411',
      acompte_client: '419',
      acompte: '419',
      apport: '75',
      autre_entree: '75',
      // décaissements (cash out): Dr counter / Cr cash
      paiement_fournisseur: '401',
      acompte_fournisseur: '409',
      depense: '604',
      remboursement_client: '411',
      retrait_banque: '51',
      autre_sortie: '65',
    };

    const counter = counterByCategorie[input.categorie];
    if (!counter) {
      logger.warn({ categorie: input.categorie }, 'Caisse→GL: catégorie non mappée, écriture ignorée');
      return;
    }

    // Cash movements post at CURRENT_DATE; refuse if the current period is closed
    // (nice 422 before the ecritures_comptables period-lock trigger fires).
    await checkPeriodIsOpen(new Date(), client);

    // Build the two balanced legs
    const cashLeg = { compte: cashAccount, debit: 0, credit: 0 };
    const counterLeg = { compte: counter, debit: 0, credit: 0, tiers: false as boolean };
    if (input.type === 'encaissement') {
      cashLeg.debit = input.montant;       // cash increases
      counterLeg.credit = input.montant;
    } else {
      counterLeg.debit = input.montant;
      cashLeg.credit = input.montant;      // cash decreases
    }
    const { rows: seqRows } = await client.query("SELECT nextval('piece_comptable_seq') as num");
    const numeroPiece = `PC-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;
    const libelle = input.libelle || mouvementCaisseLibelleParDefaut(input.categorie);

    // tiers_id is left null: reference_id here is the source document id (paiement/
    // depense/…), not a tiers id. reference_type/reference_id capture the link.
    for (const leg of [cashLeg, counterLeg]) {
      await client.query(
        `INSERT INTO ecritures_comptables
           (journal, numero_piece, date_ecriture, compte_numero, tiers_id, libelle, debit, credit, reference_type, reference_id, cree_par)
         VALUES ('TRESORERIE', $1, CURRENT_DATE, $2, NULL, $3, $4, $5, $6, $7, $8)`,
        [
          numeroPiece,
          leg.compte,
          libelle,
          leg.debit,
          leg.credit,
          'caisse_mouvement',
          input.reference_id || null,
          input.user_id || null,
        ]
      );
    }
  }

  /**
   * Get all movements for a session
   */
  async getMouvementsSession(sessionId: number): Promise<any[]> {
    // P-M4: every row says whose money it is and which document it settles,
    // old rows included (their libellé still reads « Paiement facture #113 »,
    // « Acompte client #17 » — database ids). The source document is resolved
    // from reference_type/reference_id; facture_id/numero_facture are the
    // CLIENT invoice only, avoir_id/numero_avoir a credit-note refund.
    const { rows } = await pool.query(
      `SELECT m.*,
              u.username AS cree_par_username,
              f.id AS facture_id,
              f.numero_facture,
              av.id AS avoir_id,
              av.numero_avoir,
              t.id AS tiers_id,
              ${tiersNomSql('t')} AS tiers_nom
       FROM mouvements_caisse m
       LEFT JOIN utilisateurs u ON m.cree_par = u.id
       LEFT JOIN paiements p ON m.reference_type = 'paiement' AND p.id = m.reference_id
       LEFT JOIN factures f ON f.id = COALESCE(p.facture_id, m.facture_id)
       LEFT JOIN acomptes_clients ac ON m.reference_type = 'acompte' AND ac.id = m.reference_id
       LEFT JOIN acomptes_fournisseur af ON m.reference_type = 'acompte_fournisseur' AND af.id = m.reference_id
       LEFT JOIN factures_avoir av ON m.reference_type = 'avoir' AND av.id = m.reference_id
       LEFT JOIN paiements_fournisseur pf ON m.reference_type = 'paiement_fournisseur' AND pf.id = m.reference_id
       LEFT JOIN factures_fournisseur ff ON ff.id = pf.facture_id
       LEFT JOIN tiers t ON t.id = COALESCE(f.tiers_id, ac.tiers_id, af.tiers_id, av.tiers_id, ff.tiers_id)
       WHERE m.session_caisse_id = $1
       ORDER BY m.date_mouvement ASC, m.id ASC`,
      [sessionId]
    );
    return rows;
  }

  /**
   * Get session details with all movements
   */
  async getSessionDetail(sessionId: number): Promise<any> {
    // Get session
    const { rows: sessionRows } = await pool.query(
      `SELECT s.*, 
              m.nom as magasin_nom, m.code as magasin_code,
              ouv.username as ouvert_par_username,
              COALESCE(NULLIF(TRIM(ouv.nom_complet), ''), ouv.username) AS ouvert_par_nom,
              COALESCE(NULLIF(TRIM(fer.nom_complet), ''), fer.username) AS cloture_par_nom,
              fer.username as cloture_par_username
       FROM sessions_caisse s
       JOIN magasins m ON s.magasin_id = m.id
       LEFT JOIN utilisateurs ouv ON s.ouverte_par_user_id = ouv.id
       LEFT JOIN utilisateurs fer ON s.cloturee_par_user_id = fer.id
       WHERE s.id = $1`,
      [sessionId]
    );

    if (sessionRows.length === 0) {
      throw businessError(404, 'Session non trouvée');
    }

    const session = sessionRows[0];

    // Get movements
    const mouvements = await this.getMouvementsSession(sessionId);

    // Calculate totals
    const encaissements = mouvements
      .filter(m => m.type === 'encaissement')
      .reduce((sum, m) => sum + parseFloat(m.montant), 0);
    
    const decaissements = mouvements
      .filter(m => m.type === 'decaissement')
      .reduce((sum, m) => sum + parseFloat(m.montant), 0);

    const fondInitial = parseFloat(session.fond_initial) || 0;
    const soldeTheorique = fondInitial + encaissements - decaissements;

    return {
      ...session,
      fond_initial: fondInitial,
      total_encaissements: encaissements,
      total_decaissements: decaissements,
      solde_theorique: soldeTheorique,
      mouvements: mouvements.map(m => ({
        ...m,
        montant: parseFloat(m.montant),
        solde_apres: parseFloat(m.solde_apres),
      }))
    };
  }

  /**
   * Get list of magasins for a user
   */
  async getMagasinsForUser(userId: number, userRole: string): Promise<any[]> {
    // Admins/managers see every active magasin.
    if (userRole === 'admin' || userRole === 'manager') {
      const { rows } = await pool.query(
        `SELECT m.*, sl.nom as location_nom
         FROM magasins m
         LEFT JOIN stock_locations sl ON m.location_id = sl.id
         WHERE m.actif = true
         ORDER BY m.code`
      );
      return rows;
    }

    // Les autres ne voient que les caisses des boutiques où ils sont affectés
    // (lot 13-C) ; vendeur et caissier : celles où ils vendent (lot 13-D1).
    const locationIds = new Set(
      userRole === 'magasin_staff' || userRole === 'caissier'
        ? (await boutiquesDeVente({ id: userId, role: userRole })).map((b) => b.id)
        : await userLocationIds({ id: userId, role: userRole }, { type: 'magasin' })
    );
    if (locationIds.size === 0) return [];

    const { rows } = await pool.query(
      `SELECT m.*, sl.nom as location_nom
       FROM magasins m
       LEFT JOIN stock_locations sl ON m.location_id = sl.id
       WHERE m.actif = true AND m.location_id = ANY($1::int[])
       ORDER BY m.code`,
      [[...locationIds]]
    );
    return rows;
  }

  /**
   * Get historique des sessions clôturées
   */
  async getHistoriqueSessions(
    magasinId?: number,
    dateDebut?: string,
    dateFin?: string,
    page: number = 1,
    limit: number = 20
  ): Promise<any> {
    const offset = (page - 1) * limit;
    
    let whereClause = 'WHERE s.statut = $1';
    const params: any[] = ['cloturee'];
    let paramIndex = 2;

    if (magasinId) {
      whereClause += ` AND s.magasin_id = $${paramIndex++}`;
      params.push(magasinId);
    }

    // « Du … au … » are whole days. date_ouverture is a timestamp: comparing it
    // with `<= 'YYYY-MM-DD'` meant « before midnight that morning », so every
    // session opened on the « au » day disappeared from the history.
    if (dateDebut) {
      whereClause += ` AND s.date_ouverture >= $${paramIndex++}::date`;
      params.push(dateDebut);
    }

    if (dateFin) {
      whereClause += ` AND s.date_ouverture < ($${paramIndex++}::date + INTERVAL '1 day')`;
      params.push(dateFin);
    }

    const query = `
      SELECT s.*, 
             m.nom as magasin_nom, m.code as magasin_code,
             ouv.username as ouvert_par_username,
              COALESCE(NULLIF(TRIM(ouv.nom_complet), ''), ouv.username) AS ouvert_par_nom,
              COALESCE(NULLIF(TRIM(fer.nom_complet), ''), fer.username) AS cloture_par_nom,
             fer.username as cloture_par_username
      FROM sessions_caisse s
      JOIN magasins m ON s.magasin_id = m.id
      LEFT JOIN utilisateurs ouv ON s.ouverte_par_user_id = ouv.id
      LEFT JOIN utilisateurs fer ON s.cloturee_par_user_id = fer.id
      ${whereClause}
      ORDER BY s.date_ouverture DESC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;
    
    params.push(limit, offset);

    const { rows } = await pool.query(query, params);

    // Count total
    let countQuery = `SELECT COUNT(*) FROM sessions_caisse s ${whereClause}`;
    const countParams = params.slice(0, -2); // Remove limit/offset
    const { rows: countRows } = await pool.query(countQuery, countParams);
    const total = parseInt(countRows[0].count);

    return {
      data: rows.map(r => ({
        ...r,
        fond_initial: parseFloat(r.fond_initial),
        fond_final_compte: r.fond_final_compte ? parseFloat(r.fond_final_compte) : null,
        solde_theorique_cloture: r.solde_theorique_cloture ? parseFloat(r.solde_theorique_cloture) : null,
        ecart: r.ecart ? parseFloat(r.ecart) : null,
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

export const caisseMagasinService = new CaisseMagasinService();
