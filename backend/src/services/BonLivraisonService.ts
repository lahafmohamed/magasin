import pool from '../db/connection';
import { AuditService, magasinDeLocation } from './AuditService';
import { logger } from '../utils/logger';
import { businessError } from '../utils/errors';
import { assertPositiveSalePrices } from './PricingService';
import { generateDocumentNumber } from './NumberingService';
import { ClientAllocationService } from './ClientAllocationService';
import { convertBlToFactureInTx } from './DocumentConversion';
import { creditService } from './CreditService';
import { listSalesDocuments, salesDocumentStats, SalesDocumentConfig } from './SalesDocumentQuery';
import { costedStockIn, declarerActeur } from './StockCostingService';
import { exigerBoutiqueDeVente } from './StockMagasinService';
import { insererLignesDuBon, lignesDuBon, lignesNettesDuDevis, synchroniserStatutDevis, totalDuBon } from './LivraisonDevis';

export interface BonLivraisonLigneInput {
  produit_id?: number;
  description?: string;
  quantite_commandee: number;
  quantite_livree?: number;
  prix_unitaire: number;
  /** Lot 03-A : ligne du devis livrée (à défaut, la première ligne libre du même produit). */
  devis_ligne_id?: number;
}

export interface CreateBonLivraisonInput {
  tiers_id: number;
  client_id?: number;
  devis_id?: number;
  lignes: BonLivraisonLigneInput[];
  notes?: string;
  adresse_livraison?: string;
  date_livraison_prevue?: string;
  location_id?: number;
  cree_par?: number;
  req?: any;
}

const BL_QUERY_CONFIG: SalesDocumentConfig = {
  table: 'bons_livraison',
  alias: 'bl',
  numeroColumn: 'numero_bl',
  dateColumn: 'date_bl',
  sortColumns: ['numero_bl', 'date_bl', 'total', 'statut', 'client_nom'],
  extraSelect: 'd.numero_devis',
  extraJoins: 'LEFT JOIN devis d ON bl.devis_id = d.id',
};

/**
 * Lot 02-B : changements de statut permis. Le stock ne bouge qu'à deux gestes :
 * « livré » (sortie) et l'annulation d'un bon livré (retour). Un bon livré ne
 * revient jamais « à livrer » : livré → valide → livré sortait le stock deux
 * fois. « Facturé » vient de la conversion seule. `brouillon` est un ancien
 * statut, traité comme « à livrer ».
 */
const TRANSITIONS_BL: Record<string, string[]> = {
  brouillon: ['valide', 'livre', 'annule'],
  valide: ['livre', 'annule'],
  livre: ['annule'],
};

/** Un bon dont les lignes, le client et l'emplacement se modifient encore. */
const BL_MODIFIABLE = ['brouillon', 'valide'];

export class BonLivraisonService {
  private normalizeStatutInput(statut: string): string {
    if (statut === 'en_attente') return 'valide';
    if (statut === 'livre') return 'livre';
    return statut;
  }

  /**
   * Get paginated delivery notes with optional filters
   */
  async getAll(
    search?: string,
    statut?: string,
    client_id?: number,
    page: number = 1,
    limit: number = 20,
    sort: string = 'date_bl',
    order: string = 'DESC'
  ): Promise<any> {
    return listSalesDocuments(BL_QUERY_CONFIG, { search, statut, client_id, page, limit, sort, order });
  }

  /**
   * Aggregate KPIs for the delivery-notes list header.
   */
  async getStats(): Promise<any> {
    return salesDocumentStats({
      table: 'bons_livraison',
      dateColumn: 'date_bl',
      highlightFilter: "statut = 'livre'",
      highlightKey: 'a_facturer',
    });
  }

  /**
   * Get delivery note by ID with lines
   */
  async getById(id: number): Promise<any> {
    // Facture résolue dans les deux sens (bl.facture_id OU factures.bl_id) —
    // même logique que FactureService.getById ; `f.id as facture_id` aliasé
    // après bl.* pour que l'id résolu remplace une colonne éventuellement NULL.
    const { rows: blRows } = await pool.query(
      `SELECT bl.*, t.raison_sociale as client_nom, t.prenom as client_prenom, t.email, t.telephone, t.adresse, t.nif,
              sl.nom as location_nom, sl.code as location_code,
              d.numero_devis as devis_numero,
              f.id as facture_id, f.numero_facture as facture_numero,
              av.id as avoir_id, av.numero_avoir
       FROM bons_livraison bl
       LEFT JOIN tiers t ON bl.tiers_id = t.id
       LEFT JOIN stock_locations sl ON bl.location_id = sl.id
       LEFT JOIN devis d ON bl.devis_id = d.id
       LEFT JOIN LATERAL (
         SELECT fx.id, fx.numero_facture
         FROM factures fx
         WHERE (fx.id = bl.facture_id OR fx.bl_id = bl.id)
           AND fx.deleted_at IS NULL
         ORDER BY (fx.id = bl.facture_id) DESC NULLS LAST, fx.id DESC
         LIMIT 1
       ) f ON true
       LEFT JOIN LATERAL (
         SELECT fa.id, fa.numero_avoir
         FROM factures_avoir fa
         WHERE fa.facture_origine_id = f.id AND fa.statut <> 'annule'
         ORDER BY fa.id DESC
         LIMIT 1
       ) av ON true
       WHERE bl.id = $1 AND bl.deleted_at IS NULL`,
      [id]
    );

    if (blRows.length === 0) return null;

    const { rows: lignesRows } = await pool.query(
      `SELECT dl.*, p.nom as produit_nom, p.reference as produit_reference
       FROM document_lignes dl
       LEFT JOIN produits p ON dl.produit_id = p.id
       WHERE dl.document_type = 'bl' AND dl.document_id = $1
       ORDER BY dl.id`,
      [id]
    );

    return {
      ...blRows[0],
      lignes: lignesRows,
    };
  }

  /**
   * Create a new delivery note
   */
  async create(input: CreateBonLivraisonInput): Promise<{ id: number; numero_bl: string; total: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const tiers_id = input.tiers_id ?? input.client_id!;
      const { lignes, devis_id, notes, adresse_livraison, date_livraison_prevue, location_id, cree_par, req } = input;

      if (!lignes || lignes.length === 0) {
        throw new Error('Le bon de livraison doit contenir au moins un produit');
      }

      if (!devis_id) {
        throw new Error('Un bon de livraison doit toujours être lié à un devis confirmé');
      }

      const { rows: devisRows } = await client.query(
        `SELECT id, numero_devis, tiers_id, statut, location_id
         FROM devis
         WHERE id = $1
         FOR UPDATE`,
        [devis_id]
      );

      if (devisRows.length === 0) {
        throw new Error('Devis non trouvé');
      }

      // Lot 01-A : un devis « Facturé » a tout livré et tout facturé.
      if (devisRows[0].statut === 'converti') {
        throw businessError(
          409,
          `Le devis ${devisRows[0].numero_devis} est facturé : tout ce qu’il prévoyait a été livré et facturé. ` +
            'Pour livrer davantage, faites un nouveau devis.',
          'DEVIS_FACTURE'
        );
      }

      if (devisRows[0].statut !== 'accepte') {
        throw new Error('Le devis doit être confirmé avant de créer un bon de livraison');
      }

      if (Number(devisRows[0].tiers_id) !== Number(tiers_id)) {
        throw new Error('Le tiers du bon de livraison doit correspondre au tiers du devis');
      }

      // The BL ships from its devis' location unless the form names one — the
      // same source as the BL created when a devis is confirmed. A manual BL
      // used to keep location_id NULL, so delivery always drew on the
      // principal location, whatever shop the devis was made in.
      const effectiveLocationId: number | null = location_id || devisRows[0].location_id || null;
      // Lot 13-D1 : un vendeur ne livre que depuis ses boutiques.
      await exigerBoutiqueDeVente(cree_par ?? req?.user?.id, effectiveLocationId, client);

      // Lot 03-A : chaque ligne vient de sa ligne de devis — prix du devis,
      // remises reprises, part de la remise sur le total au prorata de ce qui
      // est livré. Une ligne livrée à 0 vaut 0 ; un bon tout à 0 est refusé.
      const lignesCalculees = lignesDuBon(lignes, await lignesNettesDuDevis(client, devis_id));
      assertPositiveSalePrices(lignesCalculees);
      const total = totalDuBon(lignesCalculees);

      // Le bon avance la marchandise à crédit (la facture suit) : contrôle du
      // crédit, encours compris les bons non facturés (lot 02-C), sous le
      // verrou du client contre les documents simultanés.
      await creditService.assertWithinCreditLimit(client, tiers_id, total, { document: 'ce bon' });

      // Generate BL number
      const numeroBL = await generateDocumentNumber('bl', client);

      // Insert delivery note (la remise sur le total est dans les lignes : sous-total = total)
      const { rows: blResult } = await client.query(
        'INSERT INTO bons_livraison (numero_bl, tiers_id, devis_id, date_bl, sous_total, tva, total, notes, adresse_livraison, date_livraison_prevue, location_id, statut, cree_par) VALUES ($1, $2, $3, CURRENT_DATE, $4, 0, $5, $6, $7, $8, $9, $10, $11) RETURNING id',
        [numeroBL, tiers_id, devis_id, total, total, notes || null, adresse_livraison || null, date_livraison_prevue || null, effectiveLocationId, 'valide', cree_par || null]
      );

      const blId = blResult[0].id;
      await insererLignesDuBon(client, blId, lignesCalculees);

      // Trace dans la transaction (lot 26-A2) : numéro, montant, boutique.
      if (cree_par) {
        await AuditService.trace(client, {
          userId: cree_par,
          action: 'create',
          table: 'bons_livraison',
          recordId: blId,
          documentNumero: numeroBL,
          montant: total,
          magasinId: await magasinDeLocation(client, effectiveLocationId),
          req,
          apres: { numero_bl: numeroBL, tiers_id, total },
        });
      }

      await client.query('COMMIT');

      logger.info({ blId, numero_bl: numeroBL }, 'Delivery note created successfully');
      return { id: blId, numero_bl: numeroBL, total };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error creating delivery note');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update delivery note
   */
  async update(
    id: number,
    input: Partial<CreateBonLivraisonInput>,
    req?: any
  ): Promise<{ id: number }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Check if BL exists and is editable
      const { rows: existingRows } = await client.query(
        'SELECT id, numero_bl, statut, location_id, devis_id, tiers_id, total FROM bons_livraison WHERE id = $1 FOR UPDATE',
        [id]
      );

      if (existingRows.length === 0) {
        throw businessError(404, 'Bon de livraison introuvable.');
      }
      // Lot 13-D1 : un vendeur ne modifie que les bons de ses boutiques…
      await exigerBoutiqueDeVente(req?.user?.id, existingRows[0].location_id, client);

      if (['facture', 'annule'].includes(existingRows[0].statut)) {
        throw businessError(409, 'Impossible de modifier un bon de livraison facturé ou annulé.');
      }
      // Lot 02-B : un bon livré est figé, ses notes exceptées. Le modifier
      // (livré 1 au lieu de 5, emplacement dépôt) puis l'annuler rendait le
      // stock au mauvais endroit et dans la mauvaise quantité.
      if (!BL_MODIFIABLE.includes(existingRows[0].statut)) {
        const champs = Object.entries(input)
          .filter(([cle, valeur]) => valeur !== undefined && cle !== 'notes' && cle !== 'cree_par')
          .map(([cle]) => cle);
        if (champs.length > 0) {
          throw businessError(
            409,
            'Ce bon est livré : seules ses notes se modifient encore. Si la livraison est fausse, annulez le bon (la marchandise revient en stock) et refaites-en un.',
            'BL_LIVRE_FIGE',
            { champs }
          );
        }
      }

      const upd_tiers_id = input.tiers_id ?? input.client_id;
      const { lignes, notes, adresse_livraison, date_livraison_prevue, location_id, cree_par } = input;

      const updates: string[] = [];
      const params: any[] = [];

      if (upd_tiers_id !== undefined) {
        params.push(upd_tiers_id);
        updates.push(`tiers_id = $${params.length}`);
      }
      if (notes !== undefined) {
        params.push(notes);
        updates.push(`notes = $${params.length}`);
      }
      if (adresse_livraison !== undefined) {
        params.push(adresse_livraison);
        updates.push(`adresse_livraison = $${params.length}`);
      }
      if (date_livraison_prevue !== undefined) {
        params.push(date_livraison_prevue);
        updates.push(`date_livraison_prevue = $${params.length}`);
      }
      if (location_id !== undefined) {
        // … et ne le déplace pas hors d'elles (le stock sortira de là).
        await exigerBoutiqueDeVente(req?.user?.id, location_id, client);
        params.push(location_id);
        updates.push(`location_id = $${params.length}`);
      }

      if (updates.length > 0) {
        params.push(id);
        await client.query(
          `UPDATE bons_livraison SET ${updates.join(', ')} WHERE id = $${params.length}`,
          params
        );
      }

      // Recalculate totals if lines provided
      let nouveauTotal = Number(existingRows[0].total);
      if (lignes && lignes.length > 0) {
        // Lot 03-A : même calcul qu'à la création, devis verrouillé (le « déjà
        // livré » des autres bons ne bouge pas pendant le calcul), sans compter
        // ce bon-ci.
        const devisId = existingRows[0].devis_id;
        if (!devisId) {
          throw businessError(409, 'Ce bon de livraison n’a pas de devis : ses lignes ne peuvent pas être recalculées.');
        }
        await client.query('SELECT id FROM devis WHERE id = $1 FOR UPDATE', [devisId]);
        const lignesCalculees = lignesDuBon(lignes, await lignesNettesDuDevis(client, devisId, { exclureBlId: id }));
        assertPositiveSalePrices(lignesCalculees);
        const total = totalDuBon(lignesCalculees);
        nouveauTotal = total;

        await client.query("DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = $1", [id]);
        await client.query(
          'UPDATE bons_livraison SET sous_total = $1, tva = 0, total = $1 WHERE id = $2',
          [total, id]
        );
        await insererLignesDuBon(client, id, lignesCalculees);
      }

      // Lot 02-C : un bon qui grossit, ou qui passe à un autre client, avance
      // plus de crédit : contrôlé comme à la création, sans compter ce bon-ci
      // dans l'encours. Un bon qui diminue, ou dont seules les notes changent,
      // ne l'est jamais (même client bloqué : il réduit ce qui est dû).
      const ancienTiers = Number(existingRows[0].tiers_id);
      const nouveauTiers = upd_tiers_id !== undefined ? Number(upd_tiers_id) : ancienTiers;
      if (nouveauTiers !== ancienTiers || nouveauTotal > Number(existingRows[0].total)) {
        await creditService.assertWithinCreditLimit(client, nouveauTiers, nouveauTotal, {
          exclureBlId: id,
          document: 'ce bon',
        });
      }

      // Trace dans la transaction (l'auteur est l'appelant : le schéma ne transmet pas `cree_par`).
      const auteur = cree_par ?? req?.user?.id;
      if (auteur) {
        await AuditService.trace(client, {
          userId: auteur,
          action: 'update',
          table: 'bons_livraison',
          recordId: id,
          documentNumero: existingRows[0].numero_bl,
          montant: nouveauTotal,
          magasinId: await magasinDeLocation(client, location_id ?? existingRows[0].location_id),
          req,
          apres: input,
        });
      }

      await client.query('COMMIT');

      logger.info({ blId: id }, 'Delivery note updated');
      return { id };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error updating delivery note');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Update delivery note status
   */
  async updateStatut(id: number, statut: string, req?: any): Promise<void> {
    const normalizedStatut = this.normalizeStatutInput(statut);
    const validStatuts = ['valide', 'livre', 'facture', 'annule'];
    if (normalizedStatut === 'brouillon') {
      throw businessError(400, 'Un bon de livraison ne revient pas en brouillon.');
    }
    if (!validStatuts.includes(normalizedStatut)) {
      throw businessError(400, 'Statut de bon de livraison inconnu.');
    }

    if (normalizedStatut === 'facture') {
      throw businessError(400, 'Le statut « Facturé » est attribué automatiquement lors de la conversion en facture.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      await declarerActeur(client, req?.user?.id);

      const { rows: blRows } = await client.query(
        'SELECT id, devis_id, statut, location_id, numero_bl, tiers_id, total FROM bons_livraison WHERE id = $1 FOR UPDATE',
        [id]
      );

      if (blRows.length === 0) {
        throw businessError(404, 'Bon de livraison introuvable.');
      }

      const bl = blRows[0];
      const oldStatut = bl.statut;
      // Lot 13-D1 : livrer ou annuler un bon se fait dans sa boutique.
      await exigerBoutiqueDeVente(req?.user?.id, bl.location_id, client);

      if (oldStatut === 'facture' || oldStatut === 'annule') {
        throw businessError(409, 'Impossible de modifier le statut d’un bon de livraison facturé ou annulé.');
      }

      // Lot 02-B : redemander le statut actuel ne fait rien (un double clic sur
      // « Marquer comme livré » ne sort pas le stock deux fois).
      if (normalizedStatut === oldStatut) {
        await client.query('COMMIT');
        return;
      }

      if (!(TRANSITIONS_BL[oldStatut] ?? []).includes(normalizedStatut)) {
        throw businessError(
          409,
          oldStatut === 'livre'
            ? 'Un bon livré ne revient pas « à livrer » : sa marchandise est sortie du stock. Si elle est revenue, annulez le bon.'
            : 'Ce changement de statut n’est pas permis pour ce bon de livraison.',
          'TRANSITION_BL_INTERDITE',
          { de: oldStatut, vers: normalizedStatut }
        );
      }

      if (bl.devis_id) {
        const { rows: devisRows } = await client.query(
          'SELECT statut FROM devis WHERE id = $1',
          [bl.devis_id]
        );

        if (devisRows.length === 0) {
          throw businessError(404, 'Devis d’origine introuvable.');
        }

        if (devisRows[0].statut === 'annule') {
          throw businessError(409, 'Impossible de modifier ce bon de livraison : son devis est annulé.');
        }
      }

      // Lot 02-C : livrer, c'est remettre la marchandise à crédit. Le bon est
      // dans l'encours depuis sa création ; il est recontrôlé ici, sans lui
      // dans l'encours, avant toute sortie de stock : le plafond a pu baisser,
      // le crédit être bloqué ou retiré depuis, ou le bon dater d'avant ce lot
      // (les bons ne comptaient pas). L'annulation n'est jamais contrôlée.
      if (normalizedStatut === 'livre') {
        await creditService.assertWithinCreditLimit(client, Number(bl.tiers_id), Number(bl.total), {
          exclureBlId: Number(bl.id),
          document: 'ce bon',
        });
      }

      // Resolve location ID
      let effectiveLocationId = bl.location_id;
      if (!effectiveLocationId) {
        const { rows: mainLocRows } = await client.query(
          'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true LIMIT 1'
        );
        effectiveLocationId = mainLocRows[0]?.id;
      }

      // 1. Sortie du stock au passage à « livré ». Verrou, coût, sortie et
      //    mouvements : une requête chacun, quel que soit le nombre de lignes
      //    (modèle de `FactureService.create`).
      if (normalizedStatut === 'livre' && oldStatut !== 'livre') {
        const { rows: lignesRows } = await client.query(
          `SELECT id, produit_id, quantite_livree, quantite as quantite_commandee 
           FROM document_lignes 
           WHERE document_type = 'bl' AND document_id = $1
           ORDER BY id`,
          [id]
        );
        // Lot 03-A : une ligne livrée à 0 ne sort rien (`||` la livrait en entier).
        const aLivrer = lignesRows
          .filter((ligne: any) => ligne.produit_id)
          .map((ligne: any) => ({
            id: Number(ligne.id),
            produitId: Number(ligne.produit_id),
            quantite: Number(ligne.quantite_livree ?? ligne.quantite_commandee ?? 0),
          }))
          .filter((ligne: { quantite: number }) => ligne.quantite > 0);

        if (aLivrer.length > 0) {
          // Lignes de stock verrouillées en une passe, dans l'ordre des produits.
          const { rows: splRows } = await client.query(
            `SELECT produit_id, COALESCE(quantite, 0) AS quantite, COALESCE(cmp, 0) AS cmp
             FROM stock_par_location
             WHERE produit_id = ANY($1::int[]) AND location_id = $2
             ORDER BY produit_id
             FOR UPDATE`,
            [[...new Set(aLivrer.map((l: { produitId: number }) => l.produitId))], effectiveLocationId]
          );
          // Lot 10-A : pas de ligne à cet emplacement = 0 en stock (plus de repli sur produits.stock).
          const stock = new Map<number, number>(splRows.map((r: any) => [Number(r.produit_id), parseInt(r.quantite, 10)]));
          const cmps = new Map<number, number>(splRows.map((r: any) => [Number(r.produit_id), Number(r.cmp)]));

          // Contrôle dans l'ordre des lignes, sur un solde courant : même premier refus
          // qu'avant ; le nom du produit n'est lu qu'en cas de refus.
          const sorties = new Map<number, number>();
          const avants: number[] = [];
          for (const ligne of aLivrer) {
            const currentStock = stock.get(ligne.produitId) ?? 0;
            if (currentStock < ligne.quantite) {
              const { rows: nomRows } = await client.query('SELECT nom FROM produits WHERE id = $1', [ligne.produitId]);
              const nom = nomRows[0]?.nom ?? `n° ${ligne.produitId}`;
              throw businessError(409, `Stock insuffisant pour « ${nom} » : ${currentStock} disponible(s), ${ligne.quantite} à livrer.`);
            }
            avants.push(currentStock);
            stock.set(ligne.produitId, currentStock - ligne.quantite);
            sorties.set(ligne.produitId, (sorties.get(ligne.produitId) ?? 0) + ligne.quantite);
          }

          // Lot 15-B : le bon garde le coût du jour de sa livraison — le coût
          // moyen du site qui livre, lu sous verrou avant la sortie (même source
          // que la vente directe, lot 10-B, et que la valeur du mouvement, lot
          // 15-C) ; à défaut de coût à ce site, le prix d'achat de la fiche. La
          // facture du bon le recopie : une réception arrivée entre la livraison
          // et la facture ne change plus la marge.
          const sansCout = [...sorties.keys()].filter((produitId) => !((cmps.get(produitId) ?? 0) > 0));
          const prixAchat = new Map<number, number>();
          if (sansCout.length > 0) {
            const { rows: ficheRows } = await client.query(
              'SELECT id, COALESCE(prix_achat, 0) AS prix_achat FROM produits WHERE id = ANY($1::int[])',
              [sansCout]
            );
            for (const r of ficheRows) prixAchat.set(Number(r.id), Number(r.prix_achat));
          }
          const coutDe = (produitId: number) => {
            const cmp = cmps.get(produitId) ?? 0;
            return cmp > 0 ? cmp : prixAchat.get(produitId) ?? 0;
          };
          await client.query(
            `UPDATE document_lignes dl SET prix_achat_unitaire = v.cout
               FROM unnest($1::int[], $2::numeric[]) AS v(id, cout)
              WHERE dl.id = v.id`,
            [aLivrer.map((l: { id: number }) => l.id), aLivrer.map((l: { produitId: number }) => coutDe(l.produitId))]
          );

          // Le stock d'abord, les mouvements ensuite (valeur du mouvement, 15-C).
          await client.query(
            `UPDATE stock_par_location spl SET quantite = spl.quantite - v.qte
               FROM unnest($1::int[], $2::int[]) AS v(pid, qte)
              WHERE spl.produit_id = v.pid AND spl.location_id = $3`,
            [[...sorties.keys()], [...sorties.values()], effectiveLocationId]
          );
          await client.query(
            `INSERT INTO mouvements_stock 
               (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id) 
             SELECT v.produit_id, 'vente', v.quantite, v.avant, v.apres, $5, $6, $7
               FROM unnest($1::int[], $2::int[], $3::int[], $4::int[]) WITH ORDINALITY AS v(produit_id, quantite, avant, apres, rang)
              ORDER BY v.rang`,
            [
              aLivrer.map((l: { produitId: number }) => l.produitId),
              aLivrer.map((l: { quantite: number }) => -l.quantite),
              avants,
              aLivrer.map((l: { quantite: number }, i: number) => avants[i] - l.quantite),
              `Livraison — BL ${bl.numero_bl}`,
              bl.numero_bl,
              effectiveLocationId,
            ]
          );
        }
      }

      // 2. Retour en stock quand un bon livré est annulé : l'entrée valorisée
      //    reste ligne par ligne (costedStockIn), ses mouvements partent en une
      //    requête après elle.
      if (normalizedStatut === 'annule' && oldStatut === 'livre') {
        const { rows: lignesRows } = await client.query(
          `SELECT produit_id, quantite_livree, quantite as quantite_commandee 
           FROM document_lignes 
           WHERE document_type = 'bl' AND document_id = $1
           ORDER BY id`,
          [id]
        );
        const aRendre = lignesRows
          .filter((ligne: any) => ligne.produit_id)
          .map((ligne: any) => ({
            produitId: Number(ligne.produit_id),
            quantite: Number(ligne.quantite_livree ?? ligne.quantite_commandee ?? 0),
          }))
          .filter((ligne: { quantite: number }) => ligne.quantite > 0);

        if (aRendre.length > 0) {
          // Lignes existantes verrouillées d'abord, dans l'ordre des produits : pas d'interblocage.
          await client.query(
            `SELECT 1 FROM stock_par_location
              WHERE produit_id = ANY($1::int[]) AND location_id = $2
              ORDER BY produit_id
              FOR UPDATE`,
            [[...new Set(aRendre.map((l: { produitId: number }) => l.produitId))], effectiveLocationId]
          );
          const avants: number[] = [];
          const apres: number[] = [];
          for (const ligne of aRendre) {
            // Remise en stock au coût moyen de l'emplacement (ligne créée au besoin).
            const entree = await costedStockIn(client, {
              produitId: ligne.produitId,
              locationId: effectiveLocationId,
              quantite: ligne.quantite,
              unitCost: null,
            });
            avants.push(entree.stockAvant);
            apres.push(entree.stockApres);
          }
          await client.query(
            `INSERT INTO mouvements_stock 
               (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, reference_liee, location_id) 
             SELECT v.produit_id, 'vente', v.quantite, v.avant, v.apres, $5, $6, $7
               FROM unnest($1::int[], $2::int[], $3::int[], $4::int[]) WITH ORDINALITY AS v(produit_id, quantite, avant, apres, rang)
              ORDER BY v.rang`,
            [
              aRendre.map((l: { produitId: number }) => l.produitId),
              aRendre.map((l: { quantite: number }) => l.quantite),
              avants,
              apres,
              `Annulation livraison — BL ${bl.numero_bl}`,
              bl.numero_bl,
              effectiveLocationId,
            ]
          );
        }
      }

      await client.query(
        'UPDATE bons_livraison SET statut = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [normalizedStatut, id]
      );

      // Trace dans la transaction : un bon livré ou annulé sans trace ne passe pas.
      if (req?.user?.id) {
        await AuditService.trace(client, {
          userId: req.user.id,
          action: 'update',
          table: 'bons_livraison',
          recordId: id,
          documentNumero: bl.numero_bl,
          montant: Number(bl.total),
          magasinId: await magasinDeLocation(client, effectiveLocationId),
          req,
          avant: { statut: oldStatut },
          apres: { statut: normalizedStatut },
        });
      }

      await client.query('COMMIT');

      logger.info({ blId: id, statut: normalizedStatut }, 'Delivery note statut updated');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Convert delivery note to invoice
   */
  async convertToFacture(id: number, userId: number, req?: any): Promise<{ facture_id: number; numero_facture: string }> {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows: blRows } = await client.query(
        `SELECT id, numero_bl, statut, devis_id, facture_id, location_id
         FROM bons_livraison
         WHERE id = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [id]
      );

      if (blRows.length === 0) {
        throw businessError(404, 'Bon de livraison introuvable.');
      }

      const bl = blRows[0];
      // Lot 13-D1 : facturer un bon se fait dans sa boutique.
      await exigerBoutiqueDeVente(userId, bl.location_id, client);

      // Lot 03-A : un bon annulé (par exemple avec sa facture) ne se facture
      // plus. Avant, il renvoyait sa facture annulée comme une facture créée.
      if (bl.statut === 'annule') {
        throw businessError(
          409,
          `Le bon de livraison ${bl.numero_bl} est annulé : il ne se facture plus.`,
          'BL_ANNULE'
        );
      }

      if (bl.facture_id) {
        const { rows: existingFactureRows } = await client.query(
          'SELECT numero_facture FROM factures WHERE id = $1',
          [bl.facture_id]
        );

        await client.query('COMMIT');
        return {
          facture_id: bl.facture_id,
          numero_facture: existingFactureRows[0]?.numero_facture || '',
        };
      }

      if (bl.statut !== 'livre') {
        throw businessError(409, 'La facture ne peut être créée que pour un bon de livraison marqué comme livré.');
      }

      if (!bl.devis_id) {
        throw businessError(409, 'Un bon de livraison doit être lié à un devis pour être facturé.');
      }

      const { rows: devisRows } = await client.query(
        `SELECT d.id, d.statut, d.facture_id, f.numero_facture,
                EXISTS (SELECT 1 FROM bons_livraison b
                         WHERE b.facture_id = d.facture_id AND b.deleted_at IS NULL)
                  OR f.bl_id IS NOT NULL AS facture_liee_a_un_bon
         FROM devis d
         LEFT JOIN factures f ON f.id = d.facture_id
         WHERE d.id = $1
         FOR UPDATE OF d`,
        [bl.devis_id]
      );

      if (devisRows.length === 0) {
        throw businessError(404, 'Devis d’origine introuvable.');
      }

      const devis = devisRows[0];
      // Lot 03-A : un devis « converti » par l'ancienne conversion directe
      // (POST /devis/:id/convert, supprimée) n'avait facturé que son dernier bon
      // livré : ses autres bons livrés se facturent désormais. Une facture
      // d'avant, rattachée à aucun bon, couvrait tout le devis : refus.
      // Lot 01-A : « Facturé » posé tout seul n'a pas de `facture_id` : il ne
      // relève pas de ce refus.
      if (devis.statut === 'converti' && devis.facture_id && !devis.facture_liee_a_un_bon) {
        throw businessError(
          409,
          `Ce devis a été facturé en entier${devis.numero_facture ? ` par ${devis.numero_facture}` : ''} : ce bon de livraison y est compris.`,
          'DEVIS_DEJA_FACTURE'
        );
      }
      if (!['accepte', 'converti'].includes(devis.statut)) {
        throw businessError(409, 'On ne peut pas facturer sans devis confirmé.');
      }

      const { rows: conversionLines } = await client.query(
        `SELECT prix_unitaire
         FROM document_lignes
         WHERE document_type = 'bl' AND document_id = $1
         ORDER BY id`,
        [id]
      );
      assertPositiveSalePrices(conversionLines);

      // Chemin applicatif unique : la fonction SQL legacy convert_bl_to_facture
      // hardcodait 'net_30' sans échéance, auteur ni coût d'achat (migration 113).
      const { facture_id: factureId, numero_facture: numeroFacture } =
        await convertBlToFactureInTx(client, id, userId);
      // Lot 01-A : tout le livré facturé et rien qui attend → devis « Facturé ».
      await synchroniserStatutDevis(client, Number(bl.devis_id));

      // Get the created invoice details to insert into compte_client_lignes
      const { rows: factRows } = await client.query(
        'SELECT total, notes, tiers_id FROM factures WHERE id = $1',
        [factureId]
      );
      if (factRows.length === 0) {
        throw new Error('Facture non trouvée après conversion');
      }
      const { total, notes: invoiceNotes, tiers_id: tiersId } = factRows[0];

      // Insert into compte_client_lignes (customer ledger)
      await client.query(
        `INSERT INTO compte_client_lignes
           (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit, notes, cree_par)
         VALUES ($1, 'facture', $2, $3, $4, 0, $5, $6)`,
        [tiersId, factureId, numeroFacture, total, invoiceNotes || null, userId || null]
      );

      // Recompute Client Allocations (updates tiers.solde_client_actuel). Lot
      // 04-B (question 13) : l'acompte du client se propose, il n'est plus
      // déduit d'office de la facture d'un bon — seul l'argent déjà compté par
      // les factures entre dans le calcul.
      await ClientAllocationService.recomputeClientAllocations(tiersId, {
        transaction: client,
        acomptePoolCap: await ClientAllocationService.countedAcompteMoney(tiersId, client),
      });

      // Trace dans la transaction : le bon, sa facture et son montant.
      if (userId) {
        await AuditService.trace(client, {
          userId: userId,
          action: 'update',
          table: 'bons_livraison',
          recordId: id,
          documentNumero: bl.numero_bl,
          montant: Number(total),
          magasinId: await magasinDeLocation(client, bl.location_id),
          req,
          avant: { statut: bl.statut },
          apres: { statut: 'facture', facture_id: factureId, numero_facture: numeroFacture },
        });
      }

      await client.query('COMMIT');

      logger.info({ blId: id, factureId }, 'Delivery note converted to invoice');
      return { facture_id: factureId, numero_facture: numeroFacture };
    } catch (error) {
      await client.query('ROLLBACK');
      logger.error({ err: error }, 'Error converting delivery note to invoice');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Delete delivery note (soft delete)
   */
  async delete(id: number, req?: any): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: blRows } = await client.query(
        'SELECT id, statut, location_id, numero_bl, total FROM bons_livraison WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id]
      );
      if (blRows.length === 0) {
        throw businessError(404, 'Bon de livraison introuvable.');
      }
      // Lot 02-B : seul un bon encore « à livrer » se supprime. Un bon livré
      // s'annule (la marchandise revient en stock par ce geste-là) ; un bon
      // facturé ou annulé reste dans l'historique (la suppression d'un bon
      // facturé laissait une facture sans bon).
      if (!BL_MODIFIABLE.includes(blRows[0].statut)) {
        throw businessError(
          409,
          blRows[0].statut === 'livre'
            ? 'Un bon livré ne se supprime pas : annulez-le, la marchandise revient en stock.'
            : 'Un bon facturé ou annulé ne se supprime pas : il reste dans l’historique.',
          'BL_NON_SUPPRIMABLE',
          { statut: blRows[0].statut }
        );
      }

      await client.query(
        'UPDATE bons_livraison SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1 AND deleted_at IS NULL',
        [id]
      );

      // Trace dans la transaction : ce qu'était le bon supprimé.
      if (req?.user?.id) {
        await AuditService.trace(client, {
          userId: req.user.id,
          action: 'delete',
          table: 'bons_livraison',
          recordId: id,
          documentNumero: blRows[0].numero_bl,
          montant: Number(blRows[0].total),
          magasinId: await magasinDeLocation(client, blRows[0].location_id),
          req,
          avant: { numero_bl: blRows[0].numero_bl, statut: blRows[0].statut, total: blRows[0].total },
        });
      }

      await client.query('COMMIT');

      logger.info({ blId: id }, 'Delivery note soft-deleted');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export default new BonLivraisonService();
