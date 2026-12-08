import type { PoolClient } from 'pg';
import { WALK_IN_CLIENT_CODE } from './TiersService';
import { businessError } from '../utils/errors';
import { formatMontantFcfa } from '../utils/money';

/**
 * Crédit client (lot 06-A : le crédit se donne, il ne se prend pas).
 *
 * `tiers.credit_max` (migration 132) :
 *   - NULL : sans limite, un choix explicite du gérant ;
 *   - 0    : pas de crédit, le défaut — toute vente impayée est refusée ;
 *   - > 0  : plafond en FCFA.
 * `tiers.credit_bloque` coupe le crédit, plafond libre ou non. Le client
 * comptoir (code `PASS`) n'achète jamais à crédit.
 *
 * L'encours (lot 02-C) est ce que le client doit plus ce qu'il a reçu ou va
 * recevoir sans facture : reste dû des factures vivantes + bons de livraison
 * non facturés (à livrer ou livrés). Depuis le lot 04-A, ses acomptes et ses
 * avoirs pas encore utilisés en sont déduits (solde de `soldes_clients`) : une
 * avance du client n'est pas du crédit. Il est recalculé à chaque contrôle,
 * sous le verrou de la ligne du client (deux documents simultanés ne passent
 * pas tous les deux sous le plafond), jamais lu dans un cache.
 */

/** Ce que le crédit d'un client porte déjà (lot 02-C), en FCFA. */
export interface EncoursClient {
  /** Reste dû des factures non annulées. */
  factures_dues: number;
  /** Bons livrés, pas encore facturés : la marchandise est chez le client. */
  livre_non_facture: number;
  /** Bons à livrer (et anciens brouillons) : la marchandise va partir. */
  a_livrer: number;
  /** Lot 04-A : reste des acomptes du client, déduit. */
  acomptes_disponibles: number;
  /** Lot 04-A : avoirs validés pas encore utilisés, déduits. */
  avoirs_disponibles: number;
  /** Les trois premiers moins les deux derniers : l'encours contrôlé (négatif : le client a une avance). */
  total: number;
}

export interface OptionsCredit {
  /**
   * Bon de livraison à ne pas compter dans l'encours : celui qu'on livre ou
   * qu'on modifie, dont le montant est passé à part (sinon il compterait
   * deux fois).
   */
  exclureBlId?: number | null;
  /** Le document dans le message de refus : « ce bon », « cette facture ». */
  document?: string;
  /**
   * Verrouiller la ligne du client (défaut). Lot 01-A : l'avertissement de la
   * confirmation d'un devis lit sans verrou, hors transaction — il ne décide
   * de rien.
   */
  verrouiller?: boolean;
}

/** Pourquoi un crédit serait refusé : statut HTTP, code, message en français. */
export interface RefusCredit {
  status: 404 | 422;
  code: 'TIERS_NOT_FOUND' | 'CLIENT_COMPTOIR_SANS_CREDIT' | 'CREDIT_BLOQUE' | 'CREDIT_NON_ACCORDE' | 'CREDIT_LIMIT_EXCEEDED';
  message: string;
  /** Plafond dépassé : plafond, encours et son détail, après ce document (pour l'écran de 06-C1). */
  details?: Record<string, number>;
}

type Requetable = Pick<PoolClient, 'query'>;

const arrondi = (n: number) => Math.round(n * 100) / 100;

export class CreditService {
  /**
   * Encours d'un client (lot 02-C) : seule définition, lue par le contrôle de
   * crédit et par le vérificateur de base. Un bon compte tant qu'il n'est ni
   * facturé (statut `facture`, ou relié à une facture d'un côté ou de
   * l'autre), ni annulé, ni supprimé ; à sa facturation, son montant passe
   * dans le reste dû de sa facture, l'encours ne bouge pas. Lot 04-A : factures
   * dues, acomptes et avoirs à utiliser viennent de `soldes_clients`, la seule
   * définition du solde client.
   */
  async encours(db: Requetable, tiersId: number, options: Pick<OptionsCredit, 'exclureBlId'> = {}): Promise<EncoursClient> {
    const { rows } = await db.query(
      `SELECT
         (SELECT s.factures_dues FROM soldes_clients s WHERE s.tiers_id = $1) AS factures_dues,
         (SELECT s.acomptes_disponibles FROM soldes_clients s WHERE s.tiers_id = $1) AS acomptes_disponibles,
         (SELECT s.avoirs_disponibles FROM soldes_clients s WHERE s.tiers_id = $1) AS avoirs_disponibles,
         COALESCE(SUM(bl.total) FILTER (WHERE bl.statut = 'livre'), 0) AS livre_non_facture,
         COALESCE(SUM(bl.total) FILTER (WHERE bl.statut IN ('brouillon', 'valide')), 0) AS a_livrer
         FROM bons_livraison bl
        WHERE bl.tiers_id = $1
          AND bl.deleted_at IS NULL
          AND bl.statut IN ('brouillon', 'valide', 'livre')
          AND bl.facture_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM factures fb WHERE fb.bl_id = bl.id AND fb.deleted_at IS NULL)
          AND ($2::int IS NULL OR bl.id <> $2::int)`,
      [tiersId, options.exclureBlId ?? null]
    );
    const factures_dues = arrondi(parseFloat(rows[0]?.factures_dues) || 0);
    const livre_non_facture = arrondi(parseFloat(rows[0]?.livre_non_facture) || 0);
    const a_livrer = arrondi(parseFloat(rows[0]?.a_livrer) || 0);
    const acomptes_disponibles = arrondi(parseFloat(rows[0]?.acomptes_disponibles) || 0);
    const avoirs_disponibles = arrondi(parseFloat(rows[0]?.avoirs_disponibles) || 0);
    return {
      factures_dues,
      livre_non_facture,
      a_livrer,
      acomptes_disponibles,
      avoirs_disponibles,
      total: arrondi(factures_dues + livre_non_facture + a_livrer - acomptes_disponibles - avoirs_disponibles),
    };
  }

  /**
   * Ce que le contrôle de crédit dirait d'avancer `additionalAmount` à crédit
   * à `tiersId`, sans rien lever : `null` si c'est accepté, sinon le refus.
   * Dans l'ordre : client comptoir, crédit bloqué, pas de crédit (0), plafond
   * dépassé (encours de 02-C + ce document) ; sans limite (NULL) : accepté
   * sans lire l'encours. Seule règle, lue par `assertWithinCreditLimit` (qui
   * refuse) et par la confirmation d'un devis (qui avertit, lot 01-A).
   * Lot 04-A : l'encours est net des acomptes et des avoirs du client ; sans
   * crédit (0), une vente que son avance couvre passe. Un crédit bloqué reste
   * refusé, avance ou non (le gérant le débloque).
   */
  async evaluer(
    db: Requetable,
    tiersId: number,
    additionalAmount: number,
    options: OptionsCredit = {}
  ): Promise<RefusCredit | null> {
    const { rows: tiersRows } = await db.query(
      `SELECT code, raison_sociale, prenom, credit_max, credit_bloque, credit_bloque_motif
         FROM tiers
        WHERE id = $1 AND deleted_at IS NULL${options.verrouiller === false ? '' : '\n        FOR UPDATE'}`,
      [tiersId]
    );

    if (tiersRows.length === 0) {
      return { status: 404, code: 'TIERS_NOT_FOUND', message: `Tiers ID ${tiersId} non trouvé` };
    }

    // Rien n'est avancé à crédit : rien à contrôler.
    const montant = Number(additionalAmount);
    if (!(montant > 0)) return null;

    const tiers = tiersRows[0];
    const nom = `${tiers.raison_sociale || ''} ${tiers.prenom || ''}`.trim();

    if (tiers.code === WALK_IN_CLIENT_CODE) {
      return {
        status: 422,
        code: 'CLIENT_COMPTOIR_SANS_CREDIT',
        message: 'Le client comptoir n’achète pas à crédit : choisissez ou créez le client.',
      };
    }

    if (tiers.credit_bloque) {
      return {
        status: 422,
        code: 'CREDIT_BLOQUE',
        message:
          `Le crédit de ${nom} est bloqué : ${String(tiers.credit_bloque_motif ?? '').trim()}. ` +
          'Le gérant peut le débloquer sur sa fiche.',
      };
    }

    if (tiers.credit_max === null || tiers.credit_max === undefined) {
      return null; // sans limite : le gérant l'a choisi
    }

    const plafond = Number(tiers.credit_max);
    const encours = await this.encours(db, tiersId, { exclureBlId: options.exclureBlId });
    const apres = arrondi(encours.total + montant);
    const deductions = arrondi(encours.acomptes_disponibles + encours.avoirs_disponibles);

    if (!(plafond > 0)) {
      // Sans crédit : l'avance du client (acomptes, avoirs) peut couvrir la vente.
      if (apres <= 0) return null;
      return {
        status: 422,
        code: 'CREDIT_NON_ACCORDE',
        message:
          deductions > 0
            ? messageAvanceInsuffisante(nom, encours, deductions, montant, options.document ?? 'ce document')
            : `Pas de crédit accordé à ${nom} ; le gérant peut en ouvrir un.`,
      };
    }

    if (apres > plafond) {
      return {
        status: 422,
        code: 'CREDIT_LIMIT_EXCEEDED',
        message: messagePlafondDepasse(nom, plafond, encours, apres, options.document ?? 'ce document'),
        details: {
          plafond,
          encours: encours.total,
          factures_dues: encours.factures_dues,
          livre_non_facture: encours.livre_non_facture,
          a_livrer: encours.a_livrer,
          acomptes_disponibles: encours.acomptes_disponibles,
          avoirs_disponibles: encours.avoirs_disponibles,
          apres,
        },
      };
    }
    return null;
  }

  /**
   * Refuse d'avancer `additionalAmount` à crédit à `tiersId` quand ce crédit
   * n'a pas été donné (règle d'`evaluer`). À appeler dans la transaction de
   * l'appelant (création d'un bon ou d'une facture directe, bon qui passe à
   * « livré » ou qui grossit) : le FOR UPDATE sur le client sérialise les
   * documents simultanés.
   *
   * Erreurs : 404 `TIERS_NOT_FOUND` ; 422 `CLIENT_COMPTOIR_SANS_CREDIT`,
   * `CREDIT_BLOQUE`, `CREDIT_NON_ACCORDE`, `CREDIT_LIMIT_EXCEEDED` (avec
   * plafond, encours et son détail dans la réponse).
   */
  async assertWithinCreditLimit(
    dbClient: Requetable,
    tiersId: number,
    additionalAmount: number,
    options: OptionsCredit = {}
  ): Promise<void> {
    const refus = await this.evaluer(dbClient, tiersId, additionalAmount, { ...options, verrouiller: true });
    if (refus) throw businessError(refus.status, refus.message, refus.code, refus.details);
  }
}

/**
 * « Plafond de crédit dépassé pour KONE : encours 1 747 220 FCFA, dont
 * 1 395 000 FCFA livrés non facturés ; avec ce bon, 2 444 720 FCFA pour un
 * plafond de 1 500 000 FCFA. » — en francs, sans décimales. Lot 04-A : quand
 * le client a une avance, « après 10 000 FCFA d’acomptes et d’avoirs
 * déduits » ; sans avance, le message ne change pas.
 */
function messagePlafondDepasse(nom: string, plafond: number, encours: EncoursClient, apres: number, document: string): string {
  const dont = [
    encours.livre_non_facture > 0 ? `${formatMontantFcfa(encours.livre_non_facture)} livrés non facturés` : null,
    encours.a_livrer > 0 ? `${formatMontantFcfa(encours.a_livrer)} à livrer` : null,
  ].filter(Boolean);
  const deductions = arrondi(encours.acomptes_disponibles + encours.avoirs_disponibles);
  return (
    `Plafond de crédit dépassé pour ${nom} : encours ${formatMontantFcfa(encours.total)}` +
    (dont.length ? `, dont ${dont.join(' et ')}` : '') +
    (deductions > 0 ? `, après ${formatMontantFcfa(deductions)} d’acomptes et d’avoirs déduits` : '') +
    ` ; avec ${document}, ${formatMontantFcfa(apres)} pour un plafond de ${formatMontantFcfa(plafond)}.`
  );
}

/**
 * Sans crédit accordé, l'avance du client ne couvre pas la vente (lot 04-A) :
 * « Pas de crédit accordé à X : ses acomptes et avoirs (20 000 FCFA) ne
 * couvrent pas cette facture (80 000 FCFA) ; le gérant peut ouvrir un crédit. »
 */
function messageAvanceInsuffisante(nom: string, encours: EncoursClient, deductions: number, montant: number, document: string): string {
  const dejaDu = arrondi(encours.factures_dues + encours.livre_non_facture + encours.a_livrer);
  return (
    `Pas de crédit accordé à ${nom} : ses acomptes et avoirs (${formatMontantFcfa(deductions)}) ne couvrent pas ` +
    (dejaDu > 0 ? `ce qu’il doit déjà (${formatMontantFcfa(dejaDu)}) et ` : '') +
    `${document} (${formatMontantFcfa(montant)}) ; le gérant peut ouvrir un crédit.`
  );
}

export const creditService = new CreditService();
