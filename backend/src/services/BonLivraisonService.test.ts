import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pool from '../db/connection';
import bonLivraisonService from './BonLivraisonService';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Le bon de livraison est le point où la marchandise sort réellement et où le
 * crédit client est engagé — la facture suit. Le service était à 0 % de
 * couverture alors qu'il porte à la fois le stock et l'argent.
 *
 * Couvre : lien obligatoire au devis confirmé, sortie de stock à la livraison
 * uniquement, restitution à l'annulation, états terminaux, conversion en
 * facture et son idempotence.
 */
describe('BonLivraisonService (intégration)', () => {
  let locationId: number;
  let tiersId: number;
  const createdBlIds: number[] = [];
  const createdDevisIds: number[] = [];
  const createdFactureIds: number[] = [];
  const createdProduitIds: number[] = [];

  beforeAll(async () => {
    const suffix = `${Date.now() % 1000000}`;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif)
       VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`TBL-${suffix}`.slice(0, 20), `Test BL ${suffix}`]
    );
    locationId = loc.id;

    const { rows: [tiers] } = await pool.query(
      `INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur, credit_max)
       VALUES ($1, $2, true, false, NULL) RETURNING id`,
      [`TBLC-${suffix}`.slice(0, 20), `TEST BL CLIENT ${suffix}`]
    );
    tiersId = tiers.id;
  });

  afterEach(async () => {
    if (createdFactureIds.length) {
      await TestDB.deleteInvoicesByIds(createdFactureIds);
      createdFactureIds.length = 0;
    }
    if (createdBlIds.length) {
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [createdBlIds]);
      await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [createdBlIds]);
      createdBlIds.length = 0;
    }
    if (createdDevisIds.length) {
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [createdDevisIds]);
      await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [createdDevisIds]);
      createdDevisIds.length = 0;
    }
    if (createdProduitIds.length) {
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [createdProduitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [createdProduitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [createdProduitIds]);
      createdProduitIds.length = 0;
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
    await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
    await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
    await pool.end();
  });

  async function stockedProduct(qty: number): Promise<number> {
    const produitId = await TestDB.createTestProduct({
      reference: `TEST-REF-BL-${Date.now() % 1000000}-${createdProduitIds.length}`,
      prix_vente: 1000,
      stock: 0,
    });
    createdProduitIds.push(produitId);
    if (qty > 0) {
      await costedStockIn(pool, { produitId, locationId, quantite: qty, unitCost: 600 });
    }
    return produitId;
  }

  /** A quote in the given status, with one line for the product. */
  async function makeDevis(produitId: number, quantite: number, statut = 'accepte'): Promise<number> {
    const { rows: [devis] } = await pool.query(
      `INSERT INTO devis (numero_devis, tiers_id, sous_total, total, statut, location_id)
       VALUES ($1, $2, $3, $3, $4, $5) RETURNING id`,
      [`DEV-TEST-${Date.now()}-${createdDevisIds.length}`.slice(0, 50), tiersId, quantite * 1000, statut, locationId]
    );
    createdDevisIds.push(devis.id);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, total_ligne)
       VALUES ('devis', $1, $2, $3, 1000, $4)`,
      [devis.id, produitId, quantite, quantite * 1000]
    );
    return devis.id;
  }

  async function makeBl(produitId: number, quantite: number): Promise<number> {
    const devisId = await makeDevis(produitId, quantite);
    const bl = await bonLivraisonService.create({
      tiers_id: tiersId,
      devis_id: devisId,
      location_id: locationId,
      lignes: [{ produit_id: produitId, quantite_commandee: quantite, quantite_livree: quantite, prix_unitaire: 1000 }],
    });
    createdBlIds.push(bl.id);
    return bl.id;
  }

  async function stockAt(produitId: number): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  }

  it('un BL saisi sans emplacement prend celui de son devis', async () => {
    const produitId = await stockedProduct(10);
    const devisId = await makeDevis(produitId, 2);
    const bl = await bonLivraisonService.create({
      tiers_id: tiersId,
      devis_id: devisId,
      lignes: [{ produit_id: produitId, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 1000 }],
    });
    createdBlIds.push(bl.id);

    const { rows } = await pool.query('SELECT location_id FROM bons_livraison WHERE id = $1', [bl.id]);
    expect(rows[0].location_id).toBe(locationId);

    // La livraison sort donc le stock du magasin du devis.
    await bonLivraisonService.updateStatut(bl.id, 'livre');
    expect(await stockAt(produitId)).toBe(8);
  });

  it('exige un devis confirmé', async () => {
    const produitId = await stockedProduct(10);
    const brouillon = await makeDevis(produitId, 2, 'brouillon');

    await expect(
      bonLivraisonService.create({
        tiers_id: tiersId,
        devis_id: brouillon,
        location_id: locationId,
        lignes: [{ produit_id: produitId, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 1000 }],
      })
    ).rejects.toThrow(/confirmé/);
  });

  it('refuse un bon de livraison sans devis', async () => {
    const produitId = await stockedProduct(10);

    await expect(
      bonLivraisonService.create({
        tiers_id: tiersId,
        location_id: locationId,
        lignes: [{ produit_id: produitId, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 1000 }],
      })
    ).rejects.toThrow(/lié à un devis/);
  });

  it('refuse un bon de livraison sans ligne', async () => {
    const produitId = await stockedProduct(10);
    const devisId = await makeDevis(produitId, 2);

    await expect(
      bonLivraisonService.create({ tiers_id: tiersId, devis_id: devisId, location_id: locationId, lignes: [] })
    ).rejects.toThrow(/au moins un produit/);
  });

  it('refuse un devis appartenant à un autre tiers', async () => {
    const produitId = await stockedProduct(10);
    const devisId = await makeDevis(produitId, 2);

    const { rows: [autre] } = await pool.query(
      `INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur, credit_max)
       VALUES ($1, $2, true, false, NULL) RETURNING id`,
      [`TBX-${Date.now() % 1000000}`.slice(0, 20), `TEST BL AUTRE ${Date.now()}`]
    );
    try {
      await expect(
        bonLivraisonService.create({
          tiers_id: autre.id,
          devis_id: devisId,
          location_id: locationId,
          lignes: [{ produit_id: produitId, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 1000 }],
        })
      ).rejects.toThrow(/doit correspondre/);
    } finally {
      await pool.query('DELETE FROM tiers WHERE id = $1', [autre.id]);
    }
  });

  it('ne sort pas le stock à la création', async () => {
    const produitId = await stockedProduct(10);
    await makeBl(produitId, 4);

    // La marchandise ne part qu'au passage en 'livre'.
    expect(await stockAt(produitId)).toBe(10);
  });

  it('sort le stock au passage en livré, avec mouvement tracé', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await bonLivraisonService.updateStatut(blId, 'livre');
    expect(await stockAt(produitId)).toBe(6);

    const { rows } = await pool.query(
      `SELECT type_mouvement, quantite, stock_avant, stock_apres
       FROM mouvements_stock WHERE produit_id = $1 ORDER BY id DESC LIMIT 1`,
      [produitId]
    );
    expect(rows[0].type_mouvement).toBe('vente');
    expect(Number(rows[0].quantite)).toBe(-4);
    expect(Number(rows[0].stock_avant)).toBe(10);
    expect(Number(rows[0].stock_apres)).toBe(6);
  });

  it('refuse la livraison si le stock est insuffisant', async () => {
    const produitId = await stockedProduct(2);
    const blId = await makeBl(produitId, 2);

    // Le stock disparaît avant la livraison.
    await pool.query(
      'UPDATE stock_par_location SET quantite = 1 WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );

    await expect(bonLivraisonService.updateStatut(blId, 'livre')).rejects.toThrow(/Stock insuffisant/);
    expect(await stockAt(produitId)).toBe(1); // rollback, rien de déduit
  });

  it('lot 10-A : le stock d’un autre emplacement ne se livre pas d’ici', async () => {
    const produitId = await stockedProduct(0);
    const { rows: [depot] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif)
       VALUES ($1, 'Dépôt 10-A', 'depot', true) RETURNING id`,
      [`TBLD-${Date.now() % 1000000}`]
    );
    try {
      await costedStockIn(pool, { produitId, locationId: depot.id, quantite: 10, unitCost: 600 });
      const blId = await makeBl(produitId, 3);

      // Avant 10-A : 0 ligne ici → repli sur produits.stock (10), livraison
      // acceptée, et le dépôt gardait ses 10.
      await expect(bonLivraisonService.updateStatut(blId, 'livre')).rejects.toThrow(/Stock insuffisant .*0 disponible/);
      const { rows: [p] } = await pool.query('SELECT stock FROM produits WHERE id = $1', [produitId]);
      expect(Number(p.stock)).toBe(10);
      expect(await stockAt(produitId)).toBe(0);
    } finally {
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = $1', [produitId]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [depot.id]);
    }
  });

  it('lot 10-A : annuler un bon livré remet le stock même si la ligne a disparu', async () => {
    const produitId = await stockedProduct(4);
    const blId = await makeBl(produitId, 4);
    await bonLivraisonService.updateStatut(blId, 'livre');
    // Ligne à 0 retirée (nettoyage) : la remise en stock la recrée au lieu de
    // se perdre dans produits.stock.
    await pool.query('DELETE FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, locationId]);
    await bonLivraisonService.updateStatut(blId, 'annule');
    expect(await stockAt(produitId)).toBe(4);
    const { rows: [p] } = await pool.query('SELECT stock FROM produits WHERE id = $1', [produitId]);
    expect(Number(p.stock)).toBe(4);
  });

  it('ne sort pas le stock deux fois', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await bonLivraisonService.updateStatut(blId, 'livre');
    await bonLivraisonService.updateStatut(blId, 'livre');
    expect(await stockAt(produitId)).toBe(6);
  });

  it('restitue le stock en annulant un bon livré', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await bonLivraisonService.updateStatut(blId, 'livre');
    expect(await stockAt(produitId)).toBe(6);

    await bonLivraisonService.updateStatut(blId, 'annule');
    expect(await stockAt(produitId)).toBe(10);
  });

  it('annuler un bon non livré ne touche pas au stock', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await bonLivraisonService.updateStatut(blId, 'annule');
    expect(await stockAt(produitId)).toBe(10);
  });

  it('un bon annulé est terminal', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await bonLivraisonService.updateStatut(blId, 'annule');
    await expect(bonLivraisonService.updateStatut(blId, 'livre')).rejects.toThrow(/facturé ou annulé/);
  });

  it('refuse de poser le statut facture à la main', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await expect(bonLivraisonService.updateStatut(blId, 'facture')).rejects.toThrow(/automatiquement/);
  });

  it('rejette un statut inconnu', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await expect(bonLivraisonService.updateStatut(blId, 'expedie')).rejects.toMatchObject({ statusCode: 400, message: 'Statut de bon de livraison inconnu.' });
  });

  it('ne facture que depuis un bon livré', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);

    await expect(bonLivraisonService.convertToFacture(blId, 1)).rejects.toThrow(/livré/);
  });

  it('convertit un bon livré en facture et marque le bon facturé', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);
    await bonLivraisonService.updateStatut(blId, 'livre');

    const { facture_id, numero_facture } = await bonLivraisonService.convertToFacture(blId, 1);
    createdFactureIds.push(facture_id);

    expect(numero_facture).toMatch(/^FAC-/);

    const { rows } = await pool.query('SELECT statut, facture_id FROM bons_livraison WHERE id = $1', [blId]);
    expect(rows[0].statut).toBe('facture');
    expect(rows[0].facture_id).toBe(facture_id);

    const { rows: fac } = await pool.query('SELECT total, tiers_id FROM factures WHERE id = $1', [facture_id]);
    expect(Number(fac[0].total)).toBe(4000);
    expect(fac[0].tiers_id).toBe(tiersId);
  });

  it('convertir deux fois renvoie la même facture', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);
    await bonLivraisonService.updateStatut(blId, 'livre');

    const first = await bonLivraisonService.convertToFacture(blId, 1);
    createdFactureIds.push(first.facture_id);
    const second = await bonLivraisonService.convertToFacture(blId, 1);

    expect(second.facture_id).toBe(first.facture_id);

    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM factures WHERE tiers_id = $1 AND deleted_at IS NULL',
      [tiersId]
    );
    expect(rows[0].n).toBe(1);
  });

  // ---- Read paths, now served by the shared SalesDocumentQuery engine ----

  it('liste, filtre et compte de façon cohérente', async () => {
    const produitId = await stockedProduct(30);
    const a = await makeBl(produitId, 1);
    const b = await makeBl(produitId, 2);
    await makeBl(produitId, 3);
    await bonLivraisonService.updateStatut(a, 'livre');
    await bonLivraisonService.updateStatut(b, 'annule');

    const all = await bonLivraisonService.getAll(undefined, undefined, tiersId);
    expect(all.data).toHaveLength(3);
    expect(all.pagination.total).toBe(3);

    const livres = await bonLivraisonService.getAll(undefined, 'livre', tiersId);
    expect(livres.data).toHaveLength(1);
    expect(livres.pagination.total).toBe(1);

    // Le total doit suivre le filtre : c'est exactement la dérive que le moteur
    // partagé rend impossible (une seule clause WHERE pour page et comptage).
    const annules = await bonLivraisonService.getAll(undefined, 'annule', tiersId);
    expect(annules.pagination.total).toBe(1);
  });

  it('pagine sans fausser le total', async () => {
    const produitId = await stockedProduct(30);
    await makeBl(produitId, 1);
    await makeBl(produitId, 2);
    await makeBl(produitId, 3);

    const page1 = await bonLivraisonService.getAll(undefined, undefined, tiersId, 1, 2);
    expect(page1.data).toHaveLength(2);
    expect(page1.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });

    const page2 = await bonLivraisonService.getAll(undefined, undefined, tiersId, 2, 2);
    expect(page2.data).toHaveLength(1);
    expect(page2.pagination.total).toBe(3);
  });

  it('recherche par numéro de bon', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 1);
    const { rows } = await pool.query('SELECT numero_bl FROM bons_livraison WHERE id = $1', [blId]);

    const found = await bonLivraisonService.getAll(rows[0].numero_bl, undefined, tiersId);
    expect(found.data).toHaveLength(1);
    expect(found.pagination.total).toBe(1);
    expect(found.data[0].id).toBe(blId);
  });

  it('expose le numéro de devis lié dans la liste', async () => {
    const produitId = await stockedProduct(10);
    await makeBl(produitId, 1);

    const list = await bonLivraisonService.getAll(undefined, undefined, tiersId);
    expect(list.data[0].numero_devis).toMatch(/^DEV-TEST-/);
    expect(list.data[0].client_nom).toContain('TEST BL CLIENT');
  });

  it('ignore une clé de tri hors liste blanche', async () => {
    const produitId = await stockedProduct(10);
    await makeBl(produitId, 1);

    // Ne doit pas lever : la clé inconnue retombe sur la date du document.
    const list = await bonLivraisonService.getAll(undefined, undefined, tiersId, 1, 20, 'DROP TABLE', 'asc');
    expect(list.data).toHaveLength(1);
  });

  it('getStats renvoie les compteurs du bon de livraison', async () => {
    const produitId = await stockedProduct(30);
    const a = await makeBl(produitId, 1);
    await makeBl(produitId, 2);
    await bonLivraisonService.updateStatut(a, 'livre');

    const stats = await bonLivraisonService.getStats();
    expect(stats.total.count).toBeGreaterThanOrEqual(2);
    expect(stats.a_facturer.count).toBeGreaterThanOrEqual(1);
    expect(stats.mois).toHaveProperty('montant');
  });

  it('la conversion ne re-sort pas le stock', async () => {
    const produitId = await stockedProduct(10);
    const blId = await makeBl(produitId, 4);
    await bonLivraisonService.updateStatut(blId, 'livre');
    expect(await stockAt(produitId)).toBe(6);

    const { facture_id } = await bonLivraisonService.convertToFacture(blId, 1);
    createdFactureIds.push(facture_id);

    // La sortie a eu lieu à la livraison ; la facturation ne doit pas la refaire.
    expect(await stockAt(produitId)).toBe(6);
  });
  /** Un devis à deux lignes du même produit (2 et 3 à 1 000), et son bon qui livre les deux. */
  async function blDeuxLignes(produitId: number): Promise<number> {
    const devisId = await makeDevis(produitId, 2);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, total_ligne)
       VALUES ('devis', $1, $2, 3, 1000, 3000)`,
      [devisId, produitId]
    );
    await pool.query('UPDATE devis SET sous_total = 5000, total = 5000 WHERE id = $1', [devisId]);
    const { rows: lignesDevis } = await pool.query(
      `SELECT id, quantite FROM document_lignes WHERE document_type = 'devis' AND document_id = $1 ORDER BY id`,
      [devisId]
    );
    const bl = await bonLivraisonService.create({
      tiers_id: tiersId,
      devis_id: devisId,
      location_id: locationId,
      lignes: lignesDevis.map((l) => ({
        produit_id: produitId,
        quantite_commandee: Number(l.quantite),
        quantite_livree: Number(l.quantite),
        prix_unitaire: 1000,
        devis_ligne_id: Number(l.id),
      })),
    });
    createdBlIds.push(bl.id);
    return bl.id;
  }

  it('W2 : même produit sur deux lignes — sortie groupée, solde courant, valeur et trace dans la transaction', async () => {
    const adminId = Number((await pool.query(`SELECT id FROM utilisateurs WHERE username = 'admin'`)).rows[0].id);
    const req = { user: { id: adminId }, get: () => undefined };
    const produitId = await stockedProduct(10);
    const blId = await blDeuxLignes(produitId);
    const { rows: [bl] } = await pool.query('SELECT numero_bl FROM bons_livraison WHERE id = $1', [blId]);

    await bonLivraisonService.updateStatut(blId, 'livre', req);
    expect(await stockAt(produitId)).toBe(5);
    const mouvements = async () =>
      (
        await pool.query(
          `SELECT quantite, stock_avant, stock_apres, valeur::float AS valeur
             FROM mouvements_stock WHERE produit_id = $1 AND reference_liee = $2 ORDER BY id`,
          [produitId, bl.numero_bl]
        )
      ).rows;
    // Chaque ligne voit le stock laissé par la précédente ; chaque mouvement a sa part de valeur.
    expect(await mouvements()).toEqual([
      { quantite: -2, stock_avant: 10, stock_apres: 8, valeur: -1200 },
      { quantite: -3, stock_avant: 8, stock_apres: 5, valeur: -1800 },
    ]);
    const { rows: couts } = await pool.query(
      `SELECT prix_achat_unitaire::float AS cout FROM document_lignes WHERE document_type = 'bl' AND document_id = $1 ORDER BY id`,
      [blId]
    );
    expect(couts).toEqual([{ cout: 600 }, { cout: 600 }]);

    await bonLivraisonService.updateStatut(blId, 'annule', req);
    expect(await stockAt(produitId)).toBe(10);
    expect((await mouvements()).slice(2)).toEqual([
      { quantite: 2, stock_avant: 5, stock_apres: 7, valeur: 1200 },
      { quantite: 3, stock_avant: 7, stock_apres: 10, valeur: 1800 },
    ]);

    const { rows: traces } = await pool.query(
      `SELECT document_numero, montant::float AS montant, old_values->>'statut' AS avant, new_values->>'statut' AS apres
         FROM audit_log WHERE table_name = 'bons_livraison' AND record_id = $1 ORDER BY id`,
      [blId]
    );
    expect(traces).toEqual([
      { document_numero: bl.numero_bl, montant: 5000, avant: 'valide', apres: 'livre' },
      { document_numero: bl.numero_bl, montant: 5000, avant: 'livre', apres: 'annule' },
    ]);
  });

  it('W2 : créer, modifier, facturer et supprimer un bon laissent leur trace avec numéro et montant', async () => {
    const adminId = Number((await pool.query(`SELECT id FROM utilisateurs WHERE username = 'admin'`)).rows[0].id);
    const req = { user: { id: adminId }, get: () => undefined } as any;
    const traces = async (blId: number) =>
      (
        await pool.query(
          `SELECT action, document_numero, montant::float AS montant
             FROM audit_log WHERE table_name = 'bons_livraison' AND record_id = $1 ORDER BY id`,
          [blId]
        )
      ).rows;
    const numero = async (blId: number) =>
      (await pool.query('SELECT numero_bl FROM bons_livraison WHERE id = $1', [blId])).rows[0].numero_bl;

    // Créer, modifier les notes, supprimer.
    const produitA = await stockedProduct(10);
    const devisA = await makeDevis(produitA, 3);
    const a = await bonLivraisonService.create({
      tiers_id: tiersId,
      devis_id: devisA,
      location_id: locationId,
      cree_par: adminId,
      req,
      lignes: [{ produit_id: produitA, quantite_commandee: 3, quantite_livree: 3, prix_unitaire: 1000 }],
    });
    createdBlIds.push(a.id);
    await bonLivraisonService.update(a.id, { notes: 'Livrer avant midi' }, req);
    await bonLivraisonService.delete(a.id, req);
    const numA = await numero(a.id);
    expect(await traces(a.id)).toEqual([
      { action: 'create', document_numero: numA, montant: 3000 },
      { action: 'update', document_numero: numA, montant: 3000 },
      { action: 'delete', document_numero: numA, montant: 3000 },
    ]);

    // Livrer puis facturer.
    const produitB = await stockedProduct(10);
    const b = await makeBl(produitB, 2);
    await bonLivraisonService.updateStatut(b, 'livre', req);
    const facture = await bonLivraisonService.convertToFacture(b, adminId, req);
    createdFactureIds.push(facture.facture_id);
    const numB = await numero(b);
    expect((await traces(b)).slice(-1)).toEqual([{ action: 'update', document_numero: numB, montant: 2000 }]);
  });

  it('W2 : même produit sur deux lignes au-delà du stock — refus de la deuxième ligne sur le solde courant, rien ne sort', async () => {
    const produitId = await stockedProduct(4);
    const blId = await blDeuxLignes(produitId);
    await expect(bonLivraisonService.updateStatut(blId, 'livre')).rejects.toThrow(
      /Stock insuffisant pour « .+ » : 2 disponible\(s\), 3 à livrer\./
    );
    expect(await stockAt(produitId)).toBe(4);
    const { rows } = await pool.query('SELECT statut FROM bons_livraison WHERE id = $1', [blId]);
    expect(rows[0].statut).toBe('valide');
  });
});
