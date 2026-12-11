import pool from '../db/connection';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { checkPeriodIsOpen } from './PeriodService';
import { costedStockIn, declarerActeur } from './StockCostingService';
import { businessError } from '../utils/errors';
import { roundMoney } from './PricingService';
import { exigerCreditPossible, refuserFactureAnnulee, verrouillerFacturesDuRetour } from './CreditFacture';
import { lignesVendues, partRendue, type LigneVendue } from './RetourParLigne';
import { formatMontantFcfa } from '../utils/money';
import { acteurDe, boutiquesDeVente, refusHorsBoutique, type BoutiqueVente } from './StockMagasinService';

export interface ReturnLigneInput {
  facture_id: number;
  /** Sans `document_ligne_id`, les lignes de ce produit se rendent dans l'ordre. */
  produit_id?: number;
  /** Lot 05-A/2 : la ligne de facture rendue (prix, quantité et coût de cette ligne). */
  document_ligne_id?: number;
  quantite: number;
  raison: string;
  notes?: string;
  /**
   * Lot 05-C/2 : `revendable` (défaut) rentre en rayon dans la boutique du
   * retour ; `defectueux` rentre dans son emplacement « Défectueux », hors de
   * la vente.
   */
  etat?: EtatArticleRendu;
}

export type EtatArticleRendu = 'revendable' | 'defectueux';

export interface CreateReturnInput {
  tiers_id: number;
  client_id?: number;
  lignes: ReturnLigneInput[];
  notes?: string;
  /**
   * Lot 05-C/1 : la boutique où le client rapporte l'article — l'article y
   * rentre, le remboursement sort de son tiroir. Sans choix : la boutique par
   * défaut de l'utilisateur, sinon celle de la vente, sinon sa première.
   */
  location_id?: number;
  cree_par?: number;
  req?: any;
}

/** The return's active credit note (not cancelled, not deleted), if any. */
const ACTIVE_AVOIR_JOIN = `LEFT JOIN LATERAL (
         SELECT fa.id, fa.numero_avoir FROM factures_avoir fa
         WHERE fa.retour_id = r.id AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule'
         ORDER BY fa.id DESC LIMIT 1
       ) av ON true`;

const STATUT_RETOUR_LABELS: Record<string, string> = {
  en_attente: 'en attente',
  traite: 'approuvé',
  annule: 'annulé',
};

export class ReturnService {
  /**
   * Create customer return with stock restocking (transactional)
   */
  async create(input: CreateReturnInput): Promise<{ id: number; numero_retour: string; total: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await checkPeriodIsOpen(new Date(), client);

      const { lignes, notes, cree_par, req } = input;
      const client_id = input.tiers_id ?? input.client_id;

      if (!lignes || lignes.length === 0) {
        throw businessError(400, 'Le retour doit contenir au moins un produit');
      }

      // Lot 05-A/1 : un retour porte sur une seule facture. Son avoir a alors
      // toujours sa facture d'origine, et le plafond « jamais plus que la
      // vente » se contrôle sur elle (un ancien retour à plusieurs factures
      // donnait un avoir sans facture, hors de tout plafond).
      const factureIds = [...new Set(lignes.map((l) => Number(l.facture_id)))];
      if (factureIds.length > 1) {
        throw businessError(422, 'Un retour porte sur une seule facture : faites un retour par facture.', 'RETOUR_UNE_FACTURE');
      }

      // La facture est verrouillée avant de compter ce qui reste à rendre
      // (D10 : trois envois simultanés pour une basket vendue en acceptaient
      // deux). Facture d'abord, puis retour, puis avoir : le même ordre partout.
      const { rows: factureRows } = await client.query(
        `SELECT id, numero_facture, statut, location_id FROM factures
          WHERE id = $1 AND tiers_id = $2 AND deleted_at IS NULL
            FOR UPDATE`,
        [factureIds[0], client_id]
      );
      if (factureRows.length === 0) {
        throw businessError(404, `Facture ${factureIds[0]} non trouvée ou n'appartient pas à ce client`);
      }
      // D2 : une facture annulée a déjà rendu ses articles au stock.
      refuserFactureAnnulee(factureRows[0], 'retour');

      const boutique = await this.boutiqueDuRetour(
        client,
        input.location_id,
        cree_par,
        factureRows[0].location_id == null ? null : Number(factureRows[0].location_id)
      );

      // Lot 05-A/2 : chaque ligne de retour rend une ligne vendue. Le rendu de
      // chaque ligne vient de `retours_par_ligne()` (seule définition, retours
      // en attente compris), sous le verrou de la facture posé plus haut.
      const vendues = await lignesVendues(client, factureIds[0]);
      const numeroFacture: string = factureRows[0].numero_facture;
      const rendu = new Map(vendues.map((v) => [v.ligne_id, v.rendu]));
      const nomProduit = async (produitId: number) => {
        const { rows: nomRows } = await client.query('SELECT nom FROM produits WHERE id = $1', [produitId]);
        return nomRows[0]?.nom ?? `n° ${produitId}`;
      };

      // Montant rendu (lot 03-B) : le prix payé de la ligne, remise comprise, au
      // franc, par arrondi cumulé sur les unités déjà rendues de cette ligne —
      // rendre 1 puis 1 puis 1 article d'une ligne de 7 004 F donne 2 335 +
      // 2 334 + 2 335, jamais un franc de plus que ce qui a été payé.
      const aEcrire: Array<{ source: ReturnLigneInput; vendue: LigneVendue; quantite: number; prixUnitaire: number; total: number }> = [];
      const rendre = (source: ReturnLigneInput, vendue: LigneVendue, quantite: number) => {
        const avant = rendu.get(vendue.ligne_id) ?? 0;
        rendu.set(vendue.ligne_id, avant + quantite);
        aEcrire.push({
          source,
          vendue,
          quantite,
          prixUnitaire: vendue.quantite > 0 ? roundMoney(vendue.montant_vendu / vendue.quantite) : 0,
          total:
            partRendue(vendue.montant_vendu, vendue.quantite, avant + quantite) -
            partRendue(vendue.montant_vendu, vendue.quantite, avant),
        });
      };

      for (const ligne of lignes) {
        if (ligne.document_ligne_id != null) {
          const vendue = vendues.find((v) => v.ligne_id === Number(ligne.document_ligne_id));
          if (
            !vendue ||
            vendue.produit_id == null ||
            (ligne.produit_id != null && Number(ligne.produit_id) !== vendue.produit_id)
          ) {
            throw businessError(
              422,
              `Cette ligne n’est pas une ligne de produit de la facture ${numeroFacture}.`,
              'LIGNE_HORS_FACTURE'
            );
          }
          const deja = rendu.get(vendue.ligne_id) ?? 0;
          const reste = vendue.quantite - deja;
          if (ligne.quantite > reste) {
            // Le produit sur plusieurs lignes : le message dit laquelle.
            const plusieurs = vendues.filter((v) => v.produit_id === vendue.produit_id).length > 1;
            throw businessError(
              400,
              `Quantité retournée trop élevée pour « ${await nomProduit(vendue.produit_id)} »` +
                `${plusieurs ? ` (ligne à ${formatMontantFcfa(vendue.prix_unitaire)})` : ''} : ` +
                `${Math.max(0, reste)} retournable(s) (facturé ${vendue.quantite}, déjà retourné ${deja}).`
            );
          }
          rendre(ligne, vendue, ligne.quantite);
          continue;
        }

        // Sans ligne désignée (appel d'avant le lot) : les lignes du produit,
        // dans leur ordre, chacune jusqu'à sa quantité — une ligne de retour
        // par ligne vendue.
        const duProduit = vendues.filter((v) => v.produit_id != null && v.produit_id === Number(ligne.produit_id));
        const facture = duProduit.reduce((t, v) => t + v.quantite, 0);
        const deja = duProduit.reduce((t, v) => t + (rendu.get(v.ligne_id) ?? 0), 0);
        if (ligne.quantite > facture - deja) {
          throw businessError(
            400,
            `Quantité retournée trop élevée pour « ${await nomProduit(Number(ligne.produit_id))} » : ` +
              `${Math.max(0, facture - deja)} retournable(s) (facturé ${facture}, déjà retourné ${deja}).`
          );
        }
        let aRendre = ligne.quantite;
        for (const vendue of duProduit) {
          const place = vendue.quantite - (rendu.get(vendue.ligne_id) ?? 0);
          if (aRendre <= 0) break;
          if (place <= 0) continue;
          const quantite = Math.min(place, aRendre);
          rendre(ligne, vendue, quantite);
          aRendre -= quantite;
        }
      }

      // Refund total: the sum of what each line gives back (computed above).
      const totalRemboursement = aEcrire.reduce((t, m) => t + m.total, 0);

      // D3 : le retour réserve sa part du crédit de la facture dès sa
      // création ; avoirs déjà faits compris, il ne la dépasse jamais. Refusé
      // ici, avant que rien ne bouge — approuvé, son avoir serait impossible.
      await exigerCreditPossible(client, factureIds[0], totalRemboursement, { piece: 'retour' });

      // Generate return number from a dedicated sequence (race-safe under concurrency)
      const { rows: seqRows } = await client.query("SELECT nextval('retour_numero_seq') as num");
      const numeroRetour = `RET-${new Date().getFullYear()}-${String(seqRows[0].num).padStart(5, '0')}`;

      // Insert return
      const { rows: returnResult } = await client.query(
        `INSERT INTO retours (numero_retour, tiers_id, total_remboursement, notes, cree_par, statut, location_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [numeroRetour, client_id, totalRemboursement, notes || null, cree_par || null, 'en_attente', boutique]
      );

      const returnId = returnResult[0].id;

      // Insert return lines only. Stock is NOT restocked here: a return starts in
      // 'en_attente' and is only restocked once approved (updateStatut -> 'traite').
      // This prevents pending/rejected returns from inflating inventory.
      for (const ligne of aEcrire) {
        await client.query(
          `INSERT INTO retour_lignes
             (retour_id, facture_id, produit_id, quantite, raison, prix_unitaire, total_ligne, notes, document_ligne_id, etat)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            returnId,
            factureIds[0],
            ligne.vendue.produit_id,
            ligne.quantite,
            ligne.source.raison,
            ligne.prixUnitaire,
            ligne.total,
            ligne.source.notes || null,
            ligne.vendue.ligne_id,
            ligne.source.etat ?? 'revendable',
          ]
        );
      }

      // Trace dans la transaction : un ROLLBACK l'efface avec le retour.
      if (cree_par) {
        await AuditService.trace(client, {
          userId: cree_par,
          action: 'create',
          table: 'retours',
          recordId: returnId,
          documentNumero: numeroRetour,
          montant: totalRemboursement,
          motif: notes || null,
          magasinId: await magasinDeLocation(client, boutique),
          req,
          apres: { numero_retour: numeroRetour, tiers_id: client_id, total: totalRemboursement, location_id: boutique },
        });
      }

      await client.query('COMMIT');

      return { id: returnId, numero_retour: numeroRetour, total: totalRemboursement };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating return');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Get all returns
   */
  async getAll(page: number = 1, limit: number = 20, statut?: string): Promise<any> {
    const offset = (page - 1) * limit;

    // One WHERE for the page and its count: the statut chip used to be
    // ignored, so « En attente » listed every return and paginated the total.
    const where = statut ? 'WHERE r.statut = $1' : '';
    const filterParams = statut ? [statut] : [];

    const { rows } = await pool.query(
      `SELECT r.*, t.raison_sociale as client_nom,
        u.username as cree_par_username,
        av.id as avoir_id, av.numero_avoir,
        sl.nom AS boutique_nom,
        -- Lot 05-C/2 : l'approbation depuis la liste dit où vont les articles défectueux.
        rl_etat.articles, rl_etat.articles_defectueux
       FROM retours r
       LEFT JOIN tiers t ON r.tiers_id = t.id
       LEFT JOIN utilisateurs u ON r.cree_par = u.id
       LEFT JOIN stock_locations sl ON sl.id = r.location_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(rl.quantite), 0)::int AS articles,
                COALESCE(SUM(rl.quantite) FILTER (WHERE rl.etat = 'defectueux'), 0)::int AS articles_defectueux
           FROM retour_lignes rl
          WHERE rl.retour_id = r.id
       ) rl_etat ON true
       ${ACTIVE_AVOIR_JOIN}
       ${where}
       ORDER BY r.created_at DESC
       LIMIT $${filterParams.length + 1} OFFSET $${filterParams.length + 2}`,
      [...filterParams, limit, offset]
    );

    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*) as total FROM retours r ${where}`,
      filterParams
    );
    const total = parseInt(countRows[0].total);

    return {
      data: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get return by ID
   */
  async getById(id: number): Promise<any | null> {
    const { rows: returnRows } = await pool.query(
      `SELECT r.*, t.raison_sociale as client_nom,
        av.id as avoir_id, av.numero_avoir,
        sl.nom AS boutique_nom
       FROM retours r
       LEFT JOIN tiers t ON r.tiers_id = t.id
       LEFT JOIN stock_locations sl ON sl.id = r.location_id
       ${ACTIVE_AVOIR_JOIN}
       WHERE r.id = $1`,
      [id]
    );

    if (returnRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT rl.*, p.nom as produit_nom, p.reference as produit_reference,
        f.numero_facture, sl.nom AS emplacement_nom
       FROM retour_lignes rl
       LEFT JOIN produits p ON rl.produit_id = p.id
       LEFT JOIN factures f ON rl.facture_id = f.id
       LEFT JOIN stock_locations sl ON sl.id = rl.location_id
       WHERE rl.retour_id = $1
       ORDER BY rl.id`,
      [id]
    );

    return {
      ...returnRows[0],
      lignes: lignesRows,
    };
  }

  /**
   * Lot 05-C/1 : la boutique du retour. Une boutique demandée doit être une
   * boutique active où l'utilisateur travaille (422 / 403) ; sans demande :
   * sa boutique par défaut, sinon celle de la vente s'il y travaille, sinon
   * sa première boutique.
   */
  private async boutiqueDuRetour(
    client: any,
    demandee: number | null | undefined,
    userId: number | null | undefined,
    boutiqueVente: number | null
  ): Promise<number> {
    let boutiques: BoutiqueVente[];
    if (userId) {
      boutiques = await boutiquesDeVente(await acteurDe(userId, client), client);
    } else {
      const { rows } = await client.query(
        `SELECT id, code, nom, est_principal, false AS est_defaut FROM stock_locations
          WHERE actif = true AND location_type = 'magasin'
          ORDER BY est_principal DESC, id ASC`
      );
      boutiques = rows.map((r: BoutiqueVente) => ({ ...r, id: Number(r.id) }));
    }
    if (demandee != null) {
      const id = Number(demandee);
      if (boutiques.some((b) => b.id === id)) return id;
      const { rows } = await client.query(
        `SELECT 1 FROM stock_locations WHERE id = $1 AND actif = true AND location_type = 'magasin'`,
        [id]
      );
      if (rows.length === 0) {
        throw businessError(
          422,
          'Un retour se fait dans une boutique : choisissez la boutique où le client rapporte l’article.',
          'RETOUR_HORS_BOUTIQUE'
        );
      }
      throw await refusHorsBoutique(id, boutiques, client);
    }
    const choisie =
      boutiques.find((b) => b.est_defaut) ??
      (boutiqueVente != null ? boutiques.find((b) => b.id === boutiqueVente) : undefined) ??
      boutiques[0];
    if (!choisie) {
      throw businessError(
        422,
        'Aucune boutique active ne peut recevoir ce retour : activez une boutique dans « Emplacements ».',
        'RETOUR_SANS_BOUTIQUE'
      );
    }
    return choisie.id;
  }

  /**
   * Emplacement d'un retour d'avant le lot 05-C/1 (sans boutique) : celui de
   * la facture, sinon l'emplacement principal actif — l'ancienne règle.
   */
  private async resolveReturnLocation(client: any, factureId: number): Promise<number | null> {
    const { rows } = await client.query(
      `SELECT COALESCE(location_id,
         (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true LIMIT 1)
       ) as location_id FROM factures WHERE id = $1`,
      [factureId]
    );
    return rows[0]?.location_id || null;
  }

  /**
   * Lot 05-C/2 : l'emplacement « Défectueux » de la boutique du retour. Une
   * boutique en a toujours un (trigger `trg_sync_emplacement_defectueux`) ;
   * un ancien retour sans boutique qui tomberait sur un dépôt n'en a pas :
   * refusé plutôt que de remettre l'article en rayon.
   */
  private async defectueuxDe(client: any, boutiqueId: number, numeroRetour: string): Promise<number> {
    const { rows } = await client.query(
      `SELECT d.id FROM stock_locations d
        WHERE d.boutique_id = $1 AND d.location_type = 'defectueux'`,
      [boutiqueId]
    );
    if (rows.length === 0) {
      const { rows: lieu } = await client.query('SELECT nom FROM stock_locations WHERE id = $1', [boutiqueId]);
      throw businessError(
        422,
        `${lieu[0]?.nom ?? 'Cet emplacement'} n’a pas d’emplacement « Défectueux » : l’article défectueux du retour ${numeroRetour} doit rentrer dans une boutique.`,
        'RETOUR_SANS_DEFECTUEUX'
      );
    }
    return Number(rows[0].id);
  }

  /**
   * Apply a stock delta (+restock on approval, -reverse on cancel-after-approval)
   * for every line of a return, with mouvements_stock audit rows. valeur_stock is
   * kept correct automatically by trigger trg_stock_valeur_invariant (076).
   */
  private async applyReturnStock(
    client: any,
    retourId: number,
    numeroRetour: string,
    direction: 1 | -1
  ): Promise<void> {
    const { rows: lignes } = await client.query(
      `SELECT rl.id, rl.facture_id, rl.produit_id, rl.quantite, rl.document_ligne_id, rl.location_id,
              rl.etat, r.location_id AS boutique_id
         FROM retour_lignes rl
         JOIN retours r ON r.id = rl.retour_id
        WHERE rl.retour_id = $1
        ORDER BY rl.id`,
      [retourId]
    );
    for (const ligne of lignes) {
      // Lot 05-C/1 : l'article rentre dans la boutique du retour ; l'annulation
      // d'un retour approuvé le reprend là où il est rentré.
      // Lot 05-C/2 : un article défectueux rentre dans le « Défectueux » de
      // cette boutique, jamais en rayon.
      let locationId: number | null;
      if (direction === 1) {
        const boutique: number | null =
          ligne.boutique_id ?? (await this.resolveReturnLocation(client, ligne.facture_id));
        locationId =
          ligne.etat === 'defectueux' && boutique != null
            ? await this.defectueuxDe(client, boutique, numeroRetour)
            : boutique;
      } else {
        locationId =
          ligne.location_id ?? ligne.boutique_id ?? (await this.resolveReturnLocation(client, ligne.facture_id));
      }
      const qty = direction * ligne.quantite;
      if (locationId && direction === 1) {
        const { rows: lieu } = await client.query('SELECT nom, actif FROM stock_locations WHERE id = $1', [locationId]);
        if (!lieu[0]?.actif) {
          throw businessError(
            422,
            `${lieu[0]?.nom ?? 'L’emplacement du retour'} est désactivé : réactivez-le avant d’approuver le retour ${numeroRetour}.`,
            'RETOUR_EMPLACEMENT_INACTIF'
          );
        }
      }
      if (locationId) {
        const { rows: stockBefore } = await client.query(
          `SELECT COALESCE(quantite, 0) as quantite FROM stock_par_location
           WHERE produit_id = $1 AND location_id = $2 FOR UPDATE`,
          [ligne.produit_id, locationId]
        );
        const stockAvant = stockBefore.length > 0 ? parseInt(stockBefore[0].quantite) : 0;
        // Lot 2 : l'annulation reprend ce que l'approbation avait remis. Si ce
        // stock est déjà reparti (revendu, transféré, sorti en perte), le retrait
        // ferait passer l'emplacement sous zéro : la base le refusait en 500
        // (23514 `stock_par_location_quantite_check`) — et, sans ligne de stock,
        // le retrait ne touchait rien mais écrivait quand même son mouvement.
        // La ligne est verrouillée ci-dessus : le contrôle tient jusqu'au COMMIT.
        if (direction === -1 && stockAvant < ligne.quantite) {
          const { rows: noms } = await client.query(
            `SELECT (SELECT nom FROM produits WHERE id = $1) AS produit,
                    (SELECT nom FROM stock_locations WHERE id = $2) AS lieu`,
            [ligne.produit_id, locationId]
          );
          const quoi =
            ligne.etat === 'defectueux'
              ? 'l’article rangé au Défectueux en est déjà sorti'
              : 'le stock remis en rayon a déjà été vendu ou sorti';
          throw businessError(
            409,
            `Impossible d’annuler ce retour : ${quoi} (${noms[0]?.produit ?? 'article'} : ` +
              `${Math.max(0, stockAvant)} en stock à ${noms[0]?.lieu ?? 'l’emplacement du retour'}, ` +
              `${ligne.quantite} à reprendre).`,
            'RETOUR_STOCK_SORTI',
            {
              produit_id: Number(ligne.produit_id),
              location_id: Number(locationId),
              en_stock: stockAvant,
              a_reprendre: Number(ligne.quantite),
            }
          );
        }
        if (direction === 1) {
          // Restock at the sale-time unit cost when the facture line recorded
          // it (061), else the location's current cmp (costed stock-in).
          // Lot 05-A/2 : le coût de la ligne rendue ; une ligne d'avant le lot,
          // non rattachée, prend la première ligne du produit (avant : une
          // ligne au hasard, `LIMIT 1` sans ordre).
          const { rows: costRows } =
            ligne.document_ligne_id != null
              ? await client.query(
                  `SELECT prix_achat_unitaire FROM document_lignes
                    WHERE id = $1 AND prix_achat_unitaire IS NOT NULL AND prix_achat_unitaire > 0`,
                  [ligne.document_ligne_id]
                )
              : await client.query(
                  `SELECT prix_achat_unitaire FROM document_lignes
                    WHERE document_type = 'facture' AND document_id = $1 AND produit_id = $2
                      AND prix_achat_unitaire IS NOT NULL AND prix_achat_unitaire > 0
                    ORDER BY id
                    LIMIT 1`,
                  [ligne.facture_id, ligne.produit_id]
                );
          const saleCost = costRows.length > 0 ? Number(costRows[0].prix_achat_unitaire) : null;
          await costedStockIn(client, {
            produitId: ligne.produit_id,
            locationId,
            quantite: ligne.quantite,
            unitCost: saleCost,
          });
        } else {
          // Cancel-of-approved: removal at cmp — plain decrement keeps cmp,
          // 076 keeps valeur_stock in sync.
          //
          // Must be a straight UPDATE, not an upsert: the row always exists
          // (approval created it), and the upsert's proposed tuple carried the
          // negative delta as an absolute quantity, tripping
          // stock_par_location_quantite_check before the conflict could resolve.
          // Cancelling an approved return therefore always failed.
          await client.query(
            `UPDATE stock_par_location
             SET quantite = quantite + $3
             WHERE produit_id = $1 AND location_id = $2`,
            [ligne.produit_id, locationId, qty]
          );
        }
        await client.query(
          `INSERT INTO mouvements_stock
             (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            ligne.produit_id,
            direction === 1 ? 'retour' : 'ajustement',
            qty,
            stockAvant,
            stockAvant + qty,
            direction === 1
              ? `Retour client — ${numeroRetour}${ligne.etat === 'defectueux' ? ' · défectueux' : ''}`
              : `Annulation retour #${retourId}`,
            direction === 1 ? numeroRetour : `RET-ANNUL-${retourId}`,
            locationId,
          ]
        );
        if (direction === 1) {
          await client.query('UPDATE retour_lignes SET location_id = $2 WHERE id = $1', [ligne.id, locationId]);
        }
      } else {
        // Lot 10-A : le stock est toujours à un emplacement — sans emplacement
        // (facture sans boutique, aucun emplacement principal actif), refuser
        // plutôt que remettre un stock qui ne serait nulle part.
        throw businessError(
          422,
          'Aucun emplacement pour remettre ce retour en stock : activez un emplacement principal.',
          'EMPLACEMENT_REQUIS'
        );
      }
    }
  }

  /**
   * Update return status. Stock is restocked on approval ('traite') and the
   * restock is reversed only if a previously-approved return is cancelled.
   * Allowed transitions: en_attente -> traite | annule ; traite -> annule.
   */
  async updateStatut(id: number, statut: string, userId?: number, req?: any): Promise<boolean> {
    const ALLOWED = ['en_attente', 'traite', 'annule'];
    if (!ALLOWED.includes(statut)) {
      throw businessError(400, 'Statut de retour inconnu.');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await declarerActeur(client, userId);

      // Lot 05-A/1 : approuver remet en stock et ouvre la voie à l'avoir — la
      // facture est verrouillée d'abord (facture, puis retour, puis avoir).
      const facturesDuRetour = statut === 'traite' ? await verrouillerFacturesDuRetour(client, id) : [];

      const { rows: retRows } = await client.query(
        'SELECT statut, numero_retour, total_remboursement, location_id FROM retours WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (retRows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const previousStatut = retRows[0].statut;
      const numeroRetour = retRows[0].numero_retour;

      if (statut === previousStatut) {
        await client.query('ROLLBACK');
        return true; // no-op
      }

      // Guard the state machine: terminal states and illegal transitions.
      const legal: Record<string, string[]> = {
        en_attente: ['traite', 'annule'],
        traite: ['annule'],
        annule: [],
      };
      if (!legal[previousStatut]?.includes(statut)) {
        const from = STATUT_RETOUR_LABELS[previousStatut] ?? previousStatut;
        const to = STATUT_RETOUR_LABELS[statut] ?? statut;
        throw businessError(409, `Un retour ${from} ne peut pas passer à « ${to} ».`);
      }

      // An approved return whose credit note was issued cannot be cancelled
      // behind the avoir's back: the client would keep the credit while the
      // goods leave the stock again.
      if (statut === 'annule' && previousStatut === 'traite') {
        const { rows: avoirRows } = await client.query(
          `SELECT numero_avoir FROM factures_avoir
           WHERE retour_id = $1 AND deleted_at IS NULL AND statut IS DISTINCT FROM 'annule'
           LIMIT 1`,
          [id]
        );
        if (avoirRows[0]) {
          throw businessError(
            409,
            `L’avoir ${avoirRows[0].numero_avoir} a été émis pour ce retour : annulez d’abord l’avoir.`
          );
        }
      }

      // Approval restocks; the return becomes an accounting/inventory event.
      if (statut === 'traite') {
        // D2 et D3 sur les données d'avant le lot (un retour créé depuis est
        // déjà contrôlé) : facture annulée après le retour, ou déjà créditée
        // au-delà de son total par d'anciens avoirs.
        for (const f of facturesDuRetour) {
          refuserFactureAnnulee(f, 'approbation');
          await exigerCreditPossible(client, f.id, f.part_retour, { exclureRetourId: id, piece: 'retour' });
        }
        await checkPeriodIsOpen(new Date(), client);
        await this.applyReturnStock(client, id, numeroRetour, 1);
      }

      // Cancelling an already-approved return reverses the restock.
      // Cancelling a pending (en_attente) return touches no stock.
      if (statut === 'annule' && previousStatut === 'traite') {
        await this.applyReturnStock(client, id, numeroRetour, -1);
      }

      const { rowCount } = await client.query(
        'UPDATE retours SET statut = $1 WHERE id = $2',
        [statut, id]
      );

      if ((rowCount ?? 0) > 0 && userId) {
        await AuditService.trace(client, {
          userId: userId,
          action: 'update',
          table: 'retours',
          recordId: id,
          documentNumero: numeroRetour,
          montant: retRows[0].total_remboursement != null ? Number(retRows[0].total_remboursement) : null,
          magasinId: await magasinDeLocation(client, retRows[0].location_id),
          req,
          avant: { statut: previousStatut },
          apres: { statut },
        });
      }

      await client.query('COMMIT');
      return (rowCount ?? 0) > 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Get return statistics
   */
  async getStats(): Promise<any> {
    // montant_total_rembourse counts approved returns only: it used to add up
    // pending and cancelled ones too, so « Total remboursé » announced money
    // nobody had been promised (U-08).
    const { rows } = await pool.query(
      `SELECT
        COUNT(*) as total_retours,
        COUNT(*) FILTER (WHERE statut = 'en_attente') as en_attente,
        COUNT(*) FILTER (WHERE statut = 'traite') as traites,
        COUNT(*) FILTER (WHERE statut = 'annule') as annules,
        COALESCE(SUM(total_remboursement) FILTER (WHERE statut = 'traite'), 0) as montant_total_rembourse,
        COALESCE(SUM(total_remboursement) FILTER (WHERE statut = 'en_attente'), 0) as montant_en_attente
       FROM retours`
    );
    return rows[0];
  }
}

export const returnService = new ReturnService();
