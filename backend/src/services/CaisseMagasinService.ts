import pool from '../db/connection';
import { userLocationIds } from '../middleware/permissions';
import { acteurDe, boutiquesDeVente } from './StockMagasinService';
import { AuditService } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { checkPeriodIsOpen } from './PeriodService';
import { PaymentMethod, MOBILE_MONEY_METHODS, isPaymentMethod, paymentMethodPhrase } from '../utils/paymentMethods';
import { formatMontantFcfa } from '../utils/money';
import { mouvementCaisseLibelleParDefaut, tiersNomSql } from '../utils/caisseLibelle';

export const CASH_SESSION_MAX_AGE_HOURS = 24;

/** Lot 08-C : une opération de caisse en mots (refus d'une clôture pendant laquelle elle est passée). */
const LIBELLE_OPERATION: Record<string, string> = {
  paiement_client: 'un encaissement',
  acompte_client: 'un acompte',
  depense: 'une dépense',
  paiement_fournisseur: 'un paiement fournisseur',
  remboursement_client: 'un remboursement',
  apport: 'un apport',
  retrait_banque: 'un dépôt en banque',
  autre_entree: 'une entrée d’argent',
  autre_sortie: 'une sortie d’argent',
  correction: 'une correction d’une journée close',
};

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
  /** Lot 08-B : obligatoire quand le fonds compté diffère du fonds laissé la veille. */
  motif_ecart_ouverture?: string;
  user_id: number;
}

export interface CloseSessionInput {
  session_id: number;
  fond_final_compte: number;
  commentaire_cloture?: string;
  /** Lot 08-B : laissé dans le tiroir pour la session suivante (absent : tout le compté). */
  fond_laisse?: number;
  /** Lot 08-B : à qui le reste (compté − laissé) est remis. */
  remis_a?: string;
  /**
   * Lot 08-C : dernier mouvement que l'écran a lu (`null` : aucun) ; un autre
   * passé depuis → 409. `undefined` : pas de contrôle (ancien écran).
   */
  dernier_mouvement_id?: number | null;
  /** Lot 08-C : clé de la fenêtre de clôture — un renvoi rend la même clôture. */
  cle_cloture?: string;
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
  /**
   * Lot 07-F : référence de la transaction (numéro Wave, Orange, chèque…),
   * recopiée de la pièce. `null` sans référence.
   */
  reference_externe?: string | null;
  /** Lot 08-K : mouvement que celui-ci contre-passe. */
  reverses_mouvement_id?: number | null;
}

export interface SessionMethodTotal {
  methode_paiement: string;
  total_encaissements: number;
  total_decaissements: number;
  nb: number;
  /**
   * Lot 07-F, paiements mobiles seulement (Wave, Orange, MTN, Moov, ancien
   * Mobile Money) : encaissements saisis sans référence de transaction — le
   * soir, ceux que le relevé de l'opérateur ne permet pas de retrouver.
   */
  nb_sans_reference?: number;
  montant_sans_reference?: number;
  /**
   * Lot 23-C : l'argent reçu des clients dans ce mode (paiements, acomptes),
   * net des contre-mouvements de la session (paiement supprimé ou corrigé) —
   * la définition d'« Encaissé » de `ChiffresService`, que l'accueil et les
   * rapports lisent. Les corrections d'une journée close n'y entrent pas.
   */
  encaisse_clients: number;
  /** Les autres entrées du mode (apport, autre entrée), nettes de leurs annulations. */
  autres_entrees: number;
  /**
   * Les sorties du mode, nettes de leurs annulations (dépense supprimée).
   * Toujours : encaissé + autres entrées − sorties = entrées − sorties brutes.
   */
  sorties: number;
}

export interface SessionCashTotals {
  par_methode: SessionMethodTotal[];
  total_encaissements: number;
  total_decaissements: number;
  /** Lot 23-C : Σ `encaisse_clients` des modes. */
  encaisse_clients: number;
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
    `SELECT m.methode_paiement,
            COALESCE(SUM(CASE WHEN m.type = 'encaissement' THEN m.montant ELSE 0 END), 0) AS total_encaissements,
            COALESCE(SUM(CASE WHEN m.type = 'decaissement' THEN m.montant ELSE 0 END), 0) AS total_decaissements,
            COUNT(*) AS nb,
            -- Lot 07-F : l'argent reçu des clients (paiements, acomptes) saisi sans
            -- référence ; jamais un contre-mouvement (dépense annulée, correction),
            -- ni un encaissement annulé dans la session (paiement supprimé ou dont
            -- le mode a été corrigé : lot 23-C, comme « encaissé »).
            COUNT(*) FILTER (WHERE m.type = 'encaissement' AND m.reference_externe IS NULL
                               AND m.reverses_mouvement_id IS NULL
                               AND m.categorie IN ('paiement_client', 'acompte_client')
                               AND NOT EXISTS (SELECT 1 FROM mouvements_caisse r
                                                WHERE r.reverses_mouvement_id = m.id
                                                  AND r.session_caisse_id = m.session_caisse_id
                                                  AND r.categorie <> 'correction')) AS nb_sans_reference,
            COALESCE(SUM(m.montant) FILTER (WHERE m.type = 'encaissement' AND m.reference_externe IS NULL
                                              AND m.reverses_mouvement_id IS NULL
                                              AND m.categorie IN ('paiement_client', 'acompte_client')
                                              AND NOT EXISTS (SELECT 1 FROM mouvements_caisse r
                                                               WHERE r.reverses_mouvement_id = m.id
                                                                 AND r.session_caisse_id = m.session_caisse_id
                                                                 AND r.categorie <> 'correction')), 0) AS montant_sans_reference,
            -- Lot 23-C : chaque mouvement de la session compte une fois, du côté
            -- de ce qu'il est ; un contre-mouvement de la même session se
            -- retranche du côté du mouvement qu'il annule (paiement supprimé ou
            -- corrigé, dépense supprimée) :
            --   encaissé (clients) + autres entrées − sorties = entrées − sorties.
            COALESCE(SUM(CASE
              WHEN o.id IS NULL AND m.type = 'encaissement'
                   AND m.categorie IN ('paiement_client', 'acompte_client') THEN m.montant
              WHEN o.id IS NOT NULL AND o.type = 'encaissement'
                   AND o.categorie IN ('paiement_client', 'acompte_client') THEN -m.montant
              ELSE 0 END), 0) AS encaisse_clients,
            COALESCE(SUM(CASE
              WHEN o.id IS NULL AND m.type = 'encaissement'
                   AND m.categorie NOT IN ('paiement_client', 'acompte_client') THEN m.montant
              WHEN o.id IS NOT NULL AND o.type = 'encaissement'
                   AND o.categorie NOT IN ('paiement_client', 'acompte_client') THEN -m.montant
              ELSE 0 END), 0) AS autres_entrees,
            COALESCE(SUM(CASE
              WHEN o.id IS NULL AND m.type = 'decaissement' THEN m.montant
              WHEN o.id IS NOT NULL AND o.type = 'decaissement' THEN -m.montant
              ELSE 0 END), 0) AS sorties
     FROM mouvements_caisse m
     -- Le mouvement annulé, s'il est dans cette session (une annulation venue
     -- d'ailleurs reste un mouvement comme un autre).
     LEFT JOIN mouvements_caisse o ON o.id = m.reverses_mouvement_id AND o.session_caisse_id = m.session_caisse_id
                                  AND o.categorie <> 'correction'
     WHERE m.session_caisse_id = $1
       -- Lot 08-K : une correction d'une journée close appartient à cette
       -- journée-là : ni espèces attendues ni totaux par mode d'aujourd'hui.
       AND m.categorie <> 'correction'
     GROUP BY m.methode_paiement
     ORDER BY m.methode_paiement`,
    [sessionId]
  );
  const parMethode: SessionMethodTotal[] = rows.map((r: any) => ({
    methode_paiement: r.methode_paiement,
    total_encaissements: parseFloat(r.total_encaissements),
    total_decaissements: parseFloat(r.total_decaissements),
    nb: parseInt(r.nb, 10),
    encaisse_clients: parseFloat(r.encaisse_clients),
    autres_entrees: parseFloat(r.autres_entrees),
    sorties: parseFloat(r.sorties),
    ...(MOBILE_MONEY_METHODS.includes(r.methode_paiement)
      ? {
          nb_sans_reference: parseInt(r.nb_sans_reference, 10),
          montant_sans_reference: parseFloat(r.montant_sans_reference),
        }
      : {}),
  }));
  // Lot 23-C : les totaux de la session sont nets — un paiement supprimé ou
  // corrigé, une dépense supprimée ne gonflent ni les entrées ni les sorties.
  // Entrées nettes − sorties nettes = entrées − sorties brutes : les espèces
  // attendues ne changent pas.
  const entrees = (r: SessionMethodTotal) => r.encaisse_clients + r.autres_entrees;
  const cash = parMethode.find((r) => r.methode_paiement === 'espece');
  const totalEnc = round2(parMethode.reduce((s, r) => s + entrees(r), 0));
  const totalDec = round2(parMethode.reduce((s, r) => s + r.sorties, 0));
  const cashEnc = cash ? round2(entrees(cash)) : 0;
  const cashDec = cash?.sorties ?? 0;
  return {
    par_methode: parMethode,
    total_encaissements: totalEnc,
    total_decaissements: totalDec,
    encaisse_clients: round2(parMethode.reduce((s, r) => s + r.encaisse_clients, 0)),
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

    // Lot 08-B : plafond d'une sortie sans accord du gérant, pour l'écran.
    const { rows: reglages } = await pool.query('SELECT plafond_sortie_caisse FROM company_settings ORDER BY id LIMIT 1');

    return {
      ...session,
      fond_initial: fondInitial,
      ...totals,
      plafond_sortie_caisse:
        reglages[0]?.plafond_sortie_caisse != null ? parseFloat(reglages[0].plafond_sortie_caisse) : 25000,
      // Legacy: every method, card and mobile money included — not what the
      // drawer holds. Prefer expected_cash for any till check (U-03).
      solde_theorique: round2(fondInitial + totals.total_encaissements - totals.total_decaissements),
      session_age_hours: sessionAgeHours,
      requires_manager_action:
        sessionAgeHours >= CASH_SESSION_MAX_AGE_HOURS,
    };
  }

  /**
   * Lots 08-D / 18-B : la session ouverte où passe un argent, quel que soit le
   * mode. `session_caisse_id` (ouverte, sinon 409), sinon la caisse
   * `magasin_id`, sinon la boutique par défaut d'un caissier ou d'un vendeur,
   * sinon la seule caisse active (plusieurs : 422 `MAGASIN_REQUIS`). Caisse
   * fermée : 409 `CAISSE_FERMEE`, qui nomme la boutique.
   */
  async resoudreSessionOuverte(
    client: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> },
    opts: {
      sessionCaisseId?: number | null;
      magasinId?: number | null;
      userId?: number | null;
      methode: PaymentMethod;
      /** Fin de phrase du refus : « payer ce fournisseur », « encaisser »… */
      geste: string;
      /** Message quand plusieurs caisses sont possibles et aucune n'est désignée. */
      messageMagasinRequis: string;
    }
  ): Promise<{ sessionId: number; magasinId: number; magasinNom: string }> {
    if (opts.sessionCaisseId) {
      const { rows } = await client.query(
        `SELECT s.id, s.statut, s.magasin_id, m.nom AS magasin_nom
           FROM sessions_caisse s JOIN magasins m ON m.id = s.magasin_id
          WHERE s.id = $1`,
        [opts.sessionCaisseId]
      );
      if (!rows[0]) throw businessError(404, 'Session de caisse introuvable.');
      if (rows[0].statut !== 'ouverte') {
        throw businessError(
          409,
          `La caisse de ${rows[0].magasin_nom} est clôturée : pour ${opts.geste}, choisissez une caisse ouverte.`,
          'CAISSE_FERMEE'
        );
      }
      return { sessionId: Number(rows[0].id), magasinId: Number(rows[0].magasin_id), magasinNom: rows[0].magasin_nom };
    }

    let magasinId = opts.magasinId ?? null;
    if (!magasinId && opts.userId) {
      const acteur = await acteurDe(opts.userId, client);
      if (acteur.role !== 'admin' && acteur.role !== 'manager') {
        const boutiques = await boutiquesDeVente(acteur, client);
        if (boutiques[0]) {
          const { rows } = await client.query('SELECT id FROM magasins WHERE location_id = $1 AND actif = true LIMIT 1', [
            boutiques[0].id,
          ]);
          if (rows[0]) magasinId = Number(rows[0].id);
        }
      }
    }
    if (!magasinId) {
      const { rows } = await client.query('SELECT id FROM magasins WHERE actif = true ORDER BY id LIMIT 2');
      if (rows.length !== 1) throw businessError(422, opts.messageMagasinRequis, 'MAGASIN_REQUIS');
      magasinId = Number(rows[0].id);
    }

    const { rows } = await client.query(
      `SELECT m.nom AS magasin_nom, s.id AS session_id
         FROM magasins m
         LEFT JOIN sessions_caisse s ON s.magasin_id = m.id AND s.statut = 'ouverte'
        WHERE m.id = $1`,
      [magasinId]
    );
    if (!rows[0]) throw businessError(404, 'Caisse introuvable.');
    if (!rows[0].session_id) {
      throw businessError(
        409,
        `La caisse de ${rows[0].magasin_nom} est fermée : ouvrez-la avant ${/^[aeiouyéèêàâh]/i.test(opts.geste) ? 'd’' : 'de '}${opts.geste} ${paymentMethodPhrase(opts.methode)}.`,
        'CAISSE_FERMEE'
      );
    }
    return { sessionId: Number(rows[0].session_id), magasinId, magasinNom: rows[0].magasin_nom };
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
   * Lot 08-B : ce que le tiroir doit contenir à l'ouverture. La dernière
   * session clôturée de la caisse et son fonds laissé ; une session d'avant le
   * lot (sans `fond_laisse`) a laissé tout son compté. Premier jour : `null`.
   */
  async getOuverture(
    magasinId: number,
    q: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool
  ): Promise<{
    magasin_id: number;
    fond_attendu: number | null;
    session_precedente: {
      id: number;
      date_cloture: string | null;
      fond_final_compte: number | null;
      fond_laisse: number | null;
      montant_remis: number | null;
      remis_a: string | null;
      cloture_par_nom: string | null;
    } | null;
  }> {
    const { rows } = await q.query(
      `SELECT s.id, s.date_cloture, s.fond_final_compte, s.fond_laisse, s.montant_remis, s.remis_a,
              COALESCE(NULLIF(TRIM(u.nom_complet), ''), u.username) AS cloture_par_nom
         FROM sessions_caisse s
         LEFT JOIN utilisateurs u ON u.id = s.cloturee_par_user_id
        WHERE s.magasin_id = $1 AND s.statut = 'cloturee'
        ORDER BY s.date_cloture DESC NULLS LAST, s.id DESC
        LIMIT 1`,
      [magasinId]
    );
    const p = rows[0];
    const num = (v: unknown) => (v === null || v === undefined ? null : parseFloat(String(v)));
    if (!p) return { magasin_id: magasinId, fond_attendu: null, session_precedente: null };
    const precedente = {
      id: Number(p.id),
      date_cloture: p.date_cloture,
      fond_final_compte: num(p.fond_final_compte),
      fond_laisse: num(p.fond_laisse),
      montant_remis: num(p.montant_remis),
      remis_a: p.remis_a ?? null,
      cloture_par_nom: p.cloture_par_nom ?? null,
    };
    return {
      magasin_id: magasinId,
      fond_attendu: precedente.fond_laisse ?? precedente.fond_final_compte,
      session_precedente: precedente,
    };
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

      // Lot 08-B : le tiroir du matin est celui du soir. Un fonds compté
      // différent de celui laissé à la dernière clôture demande un motif
      // (D2 : 483 700 comptés, rouvert à 20 000, sans question ni trace).
      const { fond_attendu: fondAttendu, session_precedente: precedente } = await this.getOuverture(
        input.magasin_id,
        client
      );
      const fondInitial = Number(input.fond_initial);
      const ecartOuverture = fondAttendu === null ? null : Math.round((fondInitial - fondAttendu) * 100) / 100;
      const motif = input.motif_ecart_ouverture?.trim() || null;
      if (ecartOuverture !== null && ecartOuverture !== 0 && (!motif || motif.length < 3)) {
        throw businessError(
          422,
          `Le tiroir devait contenir ${formatMontantFcfa(fondAttendu!)} (laissé à la dernière clôture${
            precedente?.cloture_par_nom ? ` par ${precedente.cloture_par_nom}` : ''
          }) ; vous comptez ${formatMontantFcfa(fondInitial)} : indiquez la raison de l’écart.`,
          'MOTIF_ECART_OUVERTURE'
        );
      }

      // Create session
      const { rows } = await client.query(
        `INSERT INTO sessions_caisse (
          magasin_id, ouverte_par_user_id, fond_initial,
          commentaire_ouverture, statut, date_ouverture,
          session_precedente_id, ecart_ouverture, motif_ecart_ouverture
        ) VALUES ($1, $2, $3, $4, 'ouverte', CURRENT_TIMESTAMP, $5, $6, $7)
        RETURNING id, magasin_id, fond_initial, date_ouverture, statut,
                  session_precedente_id, ecart_ouverture, motif_ecart_ouverture`,
        [
          input.magasin_id,
          input.user_id,
          input.fond_initial,
          input.commentaire_ouverture || null,
          precedente?.id ?? null,
          ecartOuverture,
          ecartOuverture ? motif : null,
        ]
      );

      // Trace dans la transaction : un ROLLBACK l'efface avec la session.
      await AuditService.trace(client, {
        userId: input.user_id,
        action: 'create',
        table: 'sessions_caisse',
        recordId: rows[0].id,
        montant: fondInitial,
        motif: ecartOuverture ? motif : null,
        magasinId: Number(input.magasin_id),
        apres: {
          magasin_id: input.magasin_id,
          fond_initial: input.fond_initial,
          fond_attendu: fondAttendu,
          ecart_ouverture: ecartOuverture,
          motif_ecart_ouverture: ecartOuverture ? motif : null,
        },
      });

      await client.query('COMMIT');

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

    // Lot 08-C : le dernier mouvement que l'écran a vu — renvoyé à la clôture,
    // il dit si une vente est passée pendant le comptage.
    const { rows: dernier } = await pool.query(
      'SELECT MAX(id) AS id FROM mouvements_caisse WHERE session_caisse_id = $1',
      [sessionId]
    );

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
      dernier_mouvement_id: dernier[0]?.id != null ? Number(dernier[0].id) : null,
    };
  }

  /**
   * Résultat d'une clôture, relu de la session clôturée : la réponse d'une
   * clôture et celle de son renvoi (même clé, lot 08-C) sont les mêmes.
   */
  private resultatCloture(row: any, extra: Record<string, unknown> = {}): any {
    const totaux: Record<string, { in: number; out: number; encaisse?: number; autres?: number; sorties?: number }> =
      row.totaux_par_methode ?? {};
    let totalEnc = 0;
    let totalDec = 0;
    for (const v of Object.values(totaux)) {
      // Lot 23-C : nets quand la clôture les a gardés (après le lot), bruts avant.
      totalEnc += v?.encaisse !== undefined ? (Number(v.encaisse) || 0) + (Number(v.autres) || 0) : Number(v?.in) || 0;
      totalDec += v?.sorties !== undefined ? Number(v.sorties) || 0 : Number(v?.out) || 0;
    }
    const ecart = parseFloat(row.ecart) || 0;
    const remis = row.montant_remis != null ? parseFloat(row.montant_remis) : 0;
    const laisse = row.fond_laisse != null ? parseFloat(row.fond_laisse) : null;
    const remise =
      remis > 0
        ? ` ${formatMontantFcfa(remis)} remis à ${row.remis_a}${laisse !== null ? `, ${formatMontantFcfa(laisse)} laissés dans le tiroir` : ''}.`
        : laisse !== null
          ? ` ${formatMontantFcfa(laisse)} laissés dans le tiroir.`
          : '';
    return {
      id: row.id,
      fond_initial: row.fond_initial,
      fond_final_compte: row.fond_final_compte,
      expected_cash: parseFloat(row.expected_cash),
      solde_theorique_cloture: row.solde_theorique_cloture,
      ecart: row.ecart,
      statut: row.statut,
      totaux_par_methode: totaux,
      fond_laisse: laisse,
      montant_remis: row.montant_remis != null ? remis : null,
      remis_a: row.remis_a ?? null,
      total_encaissements: round2(totalEnc),
      total_decaissements: round2(totalDec),
      par_methode: totaux,
      message:
        (ecart === 0
          ? 'Caisse clôturée : les espèces comptées correspondent.'
          : ecart < 0
            ? `Caisse clôturée : il manque ${formatMontantFcfa(-ecart)} en espèces.`
            : `Caisse clôturée : ${formatMontantFcfa(ecart)} d’espèces en trop.`) + remise,
      ...extra,
    };
  }

  /** Lot 08-C : la clôture déjà enregistrée sous cette clé, ou `null`. */
  private async clotureParCle(
    q: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> },
    sessionId: number,
    cle: string | undefined
  ): Promise<any | null> {
    if (!cle) return null;
    const { rows } = await q.query('SELECT * FROM sessions_caisse WHERE cloture_cle = $1', [cle]);
    if (!rows[0]) return null;
    if (Number(rows[0].id) !== Number(sessionId)) {
      throw businessError(409, 'Cette clôture a déjà été enregistrée pour une autre session de caisse.', 'CLE_CLOTURE_AUTRE_SESSION');
    }
    return this.resultatCloture(rows[0], { deja_cloturee: true });
  }

  /**
   * Close a cash register session.
   * Refuses if orphan caisse lines exist. Variance computed against cash only.
   */
  async cloturerSession(input: CloseSessionInput): Promise<any> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Lot 08-C (D5) : la réponse d'une clôture s'est perdue, l'écran renvoie
      // la même clé — la clôture déjà faite est rendue telle quelle.
      const deja = await this.clotureParCle(client, input.session_id, input.cle_cloture);
      if (deja) {
        await client.query('COMMIT');
        return deja;
      }

      const { rows: sessionRows } = await client.query(
        // Lot 08-A : NO KEY UPDATE — exclusif entre écritures de la session,
        // compatible avec le KEY SHARE que pose chaque paiement qui la référence.
        `SELECT * FROM sessions_caisse WHERE id = $1 AND statut = 'ouverte' FOR NO KEY UPDATE`,
        [input.session_id]
      );

      if (sessionRows.length === 0) {
        // Deux envois de la même clé au même moment : le second a attendu le
        // premier ; la clôture enregistrée entre-temps est rendue.
        const rejeu = await this.clotureParCle(client, input.session_id, input.cle_cloture);
        if (rejeu) {
          await client.query('COMMIT');
          return rejeu;
        }
        throw businessError(409, 'Session non trouvée ou déjà clôturée');
      }

      const session = sessionRows[0];

      // Lot 08-C (D4) : l'écart enregistré est celui que le caissier a vu. Un
      // mouvement arrivé depuis l'aperçu (une vente pendant le comptage)
      // change les espèces attendues : on recompte, rien n'est clôturé.
      if (input.dernier_mouvement_id !== undefined) {
        const { rows: nouveaux } = await client.query(
          `SELECT id, type, categorie, montant, methode_paiement, reverses_mouvement_id
             FROM mouvements_caisse
            WHERE session_caisse_id = $1 AND id > COALESCE($2::int, 0)
            ORDER BY id`,
          [input.session_id, input.dernier_mouvement_id]
        );
        if (nouveaux.length > 0) {
          const d = nouveaux[nouveaux.length - 1];
          // Un contre-mouvement (paiement supprimé, mode corrigé, dépense
          // supprimée) est dit comme l'annulation de ce qu'il annule.
          const operation = LIBELLE_OPERATION[d.categorie] ?? 'une opération';
          const annulation = d.reverses_mouvement_id && d.categorie !== 'correction';
          const quoi = `${annulation ? `l’annulation d’${operation}` : operation} de ${formatMontantFcfa(parseFloat(d.montant))} ${
            isPaymentMethod(d.methode_paiement) ? paymentMethodPhrase(d.methode_paiement) : ''
          }`.trim();
          throw businessError(
            409,
            nouveaux.length === 1
              ? `Pendant le comptage : ${quoi}. Recomptez le tiroir avant de clôturer.`
              : `Pendant le comptage : ${nouveaux.length} opérations, dont ${quoi}. Recomptez le tiroir avant de clôturer.`,
            'MOUVEMENT_PENDANT_COMPTAGE',
            {
              nouveaux_mouvements: nouveaux.map((m: any) => ({
                id: Number(m.id),
                type: m.type,
                categorie: m.categorie,
                montant: parseFloat(m.montant),
                methode_paiement: m.methode_paiement,
              })),
            }
          );
        }
      }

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

      // Per-method totals — the same computation as the live till and its
      // preview (lot 23-C: the closed day keeps « encaissé », « autres
      // entrées », « sorties » beside the gross flows).
      const fondInitial = parseFloat(session.fond_initial) || 0;
      const sessionTotals = await computeSessionCashTotals(client, input.session_id, fondInitial);
      const totauxParMethode: Record<string, { in: number; out: number; encaisse: number; autres: number; sorties: number }> = {};
      let totalEnc = 0;
      let totalDec = 0;
      for (const r of sessionTotals.par_methode) {
        totauxParMethode[r.methode_paiement] = {
          in: r.total_encaissements,
          out: r.total_decaissements,
          encaisse: r.encaisse_clients,
          autres: r.autres_entrees,
          sorties: r.sorties,
        };
        totalEnc += r.total_encaissements;
        totalDec += r.total_decaissements;
      }

      const cash = totauxParMethode['espece'] || { in: 0, out: 0 };
      const expectedCash = fondInitial + cash.in - cash.out;
      const soldeTheorique = fondInitial + totalEnc - totalDec; // legacy field
      const ecart = Number((input.fond_final_compte - expectedCash).toFixed(2));

      if (ecart !== 0 && (!input.commentaire_cloture || input.commentaire_cloture.trim() === '')) {
        throw businessError(422, `Écart de ${formatMontantFcfa(ecart)} sur les espèces : expliquez-le dans le commentaire de clôture.`, 'ECART_COMMENT_REQUIRED');
      }

      // Lot 08-B : compté = laissé dans le tiroir + remis (à qui). Sans
      // précision, tout le compté reste dans le tiroir.
      const compte = Number(input.fond_final_compte);
      const laisse = input.fond_laisse === undefined || input.fond_laisse === null ? compte : Number(input.fond_laisse);
      if (!(laisse >= 0) || laisse > compte + 0.005) {
        throw businessError(
          422,
          `Vous ne pouvez pas laisser dans le tiroir plus que ce que vous avez compté (${formatMontantFcfa(compte)}).`,
          'FOND_LAISSE_INVALIDE'
        );
      }
      const remis = round2(compte - laisse);
      const remisA = input.remis_a?.trim() || null;
      if (remis > 0 && (!remisA || remisA.length < 3)) {
        throw businessError(
          422,
          `Vous remettez ${formatMontantFcfa(remis)} : dites à qui (patron, gérant…).`,
          'REMIS_A_REQUIS'
        );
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
             totaux_par_methode = $7::jsonb,
             fond_laisse = $9,
             montant_remis = $10,
             remis_a = $11,
             cloture_cle = $12
         WHERE id = $8
         RETURNING *`,
        [
          input.user_id,
          input.fond_final_compte,
          soldeTheorique,
          ecart,
          input.commentaire_cloture || null,
          expectedCash,
          JSON.stringify(totauxParMethode),
          input.session_id,
          laisse,
          remis,
          remis > 0 ? remisA : null,
          input.cle_cloture || null,
        ]
      );

      // Trace dans la transaction ; un renvoi de la même clé de clôture est
      // rendu plus haut (`clotureParCle`), sans seconde trace.
      await AuditService.trace(client, {
        userId: input.user_id,
        action: 'update',
        table: 'sessions_caisse',
        recordId: input.session_id,
        montant: Number(input.fond_final_compte),
        motif: input.commentaire_cloture?.trim() || null,
        magasinId: Number(session.magasin_id),
        avant: { statut: 'ouverte' },
        apres: {
          statut: 'cloturee',
          ecart,
          fond_final_compte: input.fond_final_compte,
          fond_laisse: laisse,
          montant_remis: remis,
          remis_a: remis > 0 ? remisA : null,
        },
      });

      await client.query('COMMIT');

      logger.info({ sessionId: input.session_id, ecart, expectedCash }, 'Session caisse clôturée');

      return this.resultatCloture(rows[0]);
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
      `SELECT s.id, s.magasin_id, s.fond_initial, s.statut, s.date_ouverture, m.nom AS magasin_nom
         FROM sessions_caisse s JOIN magasins m ON m.id = s.magasin_id
        WHERE s.id = $1
        FOR NO KEY UPDATE OF s`,
      [input.session_caisse_id]
    );

    if (sessionRows.length === 0) {
      throw businessError(404, 'Session de caisse non trouvée');
    }

    const session = sessionRows[0];
    if (session.statut !== 'ouverte') {
      throw businessError(
        409,
        `La caisse de ${session.magasin_nom} est clôturée : ouvrez-la avant d’enregistrer cette opération.`,
        'CAISSE_FERMEE'
      );
    }

    if (isCashSessionStale(session.date_ouverture)) {
      const userRole = input.user_id
        ? await this.getUserMagasinRole(input.user_id, session.magasin_id)
        : 'none';
      if (userRole !== 'admin') {
        throw businessError(
          409,
          'Cette session de caisse est ouverte depuis plus de 24 heures. Un gérant doit la contrôler et la clôturer avant toute nouvelle opération.',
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
        -- Lot 08-K : une correction d'une journée close ne bouge ni le solde
        -- de la session ni le tiroir du jour.
        COALESCE(SUM(CASE WHEN categorie = 'correction' THEN 0
                          WHEN type = 'encaissement' THEN montant ELSE -montant END), 0) as balance_change,
        COALESCE(SUM(CASE WHEN methode_paiement <> 'espece' OR categorie = 'correction' THEN 0
                          WHEN type = 'encaissement' THEN montant ELSE -montant END), 0) as especes_change
       FROM mouvements_caisse
       WHERE session_caisse_id = $1`,
      [input.session_caisse_id]
    );

    const fondInitial = parseFloat(session.fond_initial) || 0;
    const currentChange = parseFloat(currentMouvements[0].balance_change) || 0;

    // Lot 08-B (D3) : une sortie d'espèces ne dépasse pas ce que le tiroir
    // contient à cet instant (fonds + espèces entrées − espèces sorties), quel
    // que soit le chemin — sortie, dépense, remboursement, paiement
    // fournisseur. Hors espèces (Wave, virement…), rien ne sort du tiroir.
    if (input.type === 'decaissement' && input.methode_paiement === 'espece' && input.categorie !== 'correction') {
      const tiroir = round2(fondInitial + (parseFloat(currentMouvements[0].especes_change) || 0));
      if (input.montant > tiroir + 0.005) {
        throw businessError(
          422,
          `Il n’y a que ${formatMontantFcfa(Math.max(0, tiroir))} d’espèces dans la caisse de ${session.magasin_nom} : impossible d’en sortir ${formatMontantFcfa(input.montant)}.`,
          'SORTIE_SUPERIEURE_AU_TIROIR',
          { especes_tiroir: tiroir }
        );
      }
    }
    const thisChange = input.categorie === 'correction' ? 0 : input.type === 'encaissement' ? input.montant : -input.montant;
    const soldeApres = fondInitial + currentChange + thisChange;

    const { rows } = await client.query(
      `INSERT INTO mouvements_caisse (
        session_caisse_id, date_mouvement, type, categorie,
        montant, methode_paiement, reference_type, reference_id,
        libelle, solde_apres, cree_par, magasin_id, idempotency_key,
        reference_externe, reverses_mouvement_id
      ) VALUES ($1, CURRENT_TIMESTAMP, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING id, session_caisse_id, type, categorie, montant, methode_paiement, solde_apres, magasin_id, reference_externe`,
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
        input.reference_externe?.trim() ? input.reference_externe.trim().slice(0, 100) : null,
        input.reverses_mouvement_id ?? null,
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

    // Lot 07-F : la liste des paiements mobiles vient d'un seul endroit (Moov
    // Money tombait sur le compte des espèces).
    const cashAccount = MOBILE_MONEY_METHODS.includes(input.methode_paiement) ? '54' : '53';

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

    // Totaux : le même calcul que la caisse ouverte (lot 08-K : sans les
    // corrections d'une journée close ; lot 23-C : nets des annulations).
    const fondInitial = parseFloat(session.fond_initial) || 0;
    const totals = await computeSessionCashTotals(pool, sessionId, fondInitial);
    const soldeTheorique = round2(fondInitial + totals.total_encaissements - totals.total_decaissements);

    return {
      ...session,
      fond_initial: fondInitial,
      total_encaissements: totals.total_encaissements,
      total_decaissements: totals.total_decaissements,
      encaisse_clients: totals.encaisse_clients,
      par_methode: totals.par_methode,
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
