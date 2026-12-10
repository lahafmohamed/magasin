import pool from '../db/connection';

/**
 * Test database helper utilities
 * Provides isolated test transactions and cleanup
 */

export class TestDB {
  /**
   * Run a test within a transaction that gets rolled back at the end
   * This ensures test isolation - no data persists between tests
   */
  static async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn();
      await client.query('ROLLBACK');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Create a test client and return its ID
   */
  static async createTestClient(
    overrides: Partial<{
      nom: string;
      prenom: string;
      email: string;
      telephone: string;
      /** Lot 06-A : NULL = sans limite (défaut des tests), 0 = pas de crédit. */
      credit_max: number | null;
      solde_actuel: number;
      delai_paiement: string;
    }> = {}
  ): Promise<number> {
    const { rows } = await pool.query(
      `INSERT INTO tiers (raison_sociale, prenom, email, telephone, adresse, nif, credit_max, solde_client_actuel, delai_paiement, est_client, est_fournisseur)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, false)
       RETURNING id`,
      [
        overrides.nom || 'Test Client',
        overrides.prenom || 'Test',
        overrides.email || `test-${Date.now()}@example.com`,
        overrides.telephone || '00000000',
        'Test Address',
        null,
        overrides.credit_max === undefined ? null : overrides.credit_max,
        overrides.solde_actuel ?? 0,
        overrides.delai_paiement || 'immediat',
      ]
    );
    return rows[0].id;
  }

  /**
   * Check whether a column exists in a table
   */
  static async hasColumn(tableName: string, columnName: string): Promise<boolean> {
    const { rows } = await pool.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
      [tableName, columnName]
    );

    return rows.length > 0;
  }

  /**
   * Create a test product and return its ID
   */
  static async createTestProduct(overrides: Partial<{ reference: string; nom: string; prix_vente: number; stock: number }> = {}): Promise<number> {
    const timestamp = Date.now();
    const randomSuffix = Math.floor(Math.random() * 1000000);
    const reference = overrides.reference
      ? `${overrides.reference}-${timestamp}-${randomSuffix}`
      : `TEST-REF-${timestamp}-${randomSuffix}`;

    // Lot 10-A : produits.stock n'est plus écrit en direct (migration 122) —
    // le produit naît à 0 et son stock est posé à l'emplacement principal ;
    // trg_sync_produits_stock en tient le total.
    const { rows } = await pool.query(
      `INSERT INTO produits (reference, nom, description, categorie, prix_achat, prix_vente, stock_min)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        reference,
        overrides.nom || 'Test Product',
        'Test description',
        'Test Category',
        1000,
        overrides.prix_vente || 5000,
        5,
      ]
    );
    const stock = overrides.stock ?? 100;
    if (stock > 0) {
      const { rowCount } = await pool.query(
        `INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp)
         SELECT $1, id, $2, 1000 FROM stock_locations
         WHERE est_principal = true AND actif = true
         ORDER BY id LIMIT 1`,
        [rows[0].id, stock]
      );
      if (rowCount !== 1) throw new Error('createTestProduct : aucun emplacement principal actif');
    }
    return rows[0].id;
  }

  /**
   * Soft-delete all test clients (cleanup)
   */
  static async cleanupClients(): Promise<void> {
    await pool.query("UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE raison_sociale LIKE 'Test Client%' AND deleted_at IS NULL");
  }

  /**
   * Soft-delete all test products (cleanup)
   */
  static async cleanupProducts(): Promise<void> {
    await pool.query("UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE reference LIKE 'TEST-REF%' AND deleted_at IS NULL");
  }

  /**
   * Delete all test invoices and related data
   */
  static async cleanupInvoices(): Promise<void> {
    // Delete payments for test invoices
    await pool.query(`DELETE FROM paiements WHERE facture_id IN (SELECT id FROM factures WHERE numero_facture LIKE 'TEST-FAC%')`);
    // Delete invoice lines for test invoices
    await pool.query(`DELETE FROM document_lignes WHERE document_type = 'facture' AND document_id IN (SELECT id FROM factures WHERE numero_facture LIKE 'TEST-FAC%')`);
    // Delete test invoices
    await pool.query("DELETE FROM factures WHERE numero_facture LIKE 'TEST-FAC%'");
  }

  /**
   * Remove specific invoices and everything pointing at them.
   *
   * `cleanupInvoices` only matches the hand-written `TEST-FAC%` numbers, so
   * invoices produced through FactureService — which numbers them `FAC-YYYY-#####`
   * via NumberingService — were never deleted. They survived into every later
   * suite, and any assertion about global receivables then depended on whether
   * those leftovers happened to be settled: a suite that asserts "3 debtors"
   * silently relied on it. Suites that create invoices through the service must
   * pass their tracked ids here.
   *
   * Deletion order follows the ON DELETE RESTRICT chain from migration 089.
   */
  static async deleteInvoicesByIds(ids: number[]): Promise<void> {
    if (!ids.length) return;

    await pool.query('DELETE FROM acompte_applications WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query('UPDATE acomptes_clients SET facture_id_applique = NULL WHERE facture_id_applique = ANY($1::int[])', [ids]);
    await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query('DELETE FROM commissions_ventes WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query('DELETE FROM retour_lignes WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query('UPDATE bons_livraison SET facture_id = NULL WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query('UPDATE devis SET facture_id = NULL WHERE facture_id = ANY($1::int[])', [ids]);
    await pool.query(
      `DELETE FROM document_lignes WHERE document_type = 'facture' AND document_id = ANY($1::int[])`,
      [ids]
    );
    await pool.query('DELETE FROM factures WHERE id = ANY($1::int[])', [ids]);
  }
}

/**
 * Lot 08-D : tout argent (Wave, virement, carte compris) entre dans la session
 * de caisse ouverte de sa boutique. Ouvre une session — en SQL, ouverte par
 * l'admin, fonds 0 — pour chaque caisse active qui n'en a pas : les tests qui
 * encaissent autre chose que des espèces n'ont pas à ouvrir la caisse
 * eux-mêmes. Renvoie les sessions ouvertes par magasin.
 */
export async function assurerCaissesOuvertes(): Promise<Map<number, number>> {
  await pool.query(
    `INSERT INTO sessions_caisse (magasin_id, ouverte_par_user_id, fond_initial, statut, date_ouverture)
     SELECT m.id, (SELECT u.id FROM utilisateurs u WHERE u.username = 'admin' LIMIT 1), 0, 'ouverte', CURRENT_TIMESTAMP
       FROM magasins m
      WHERE m.actif = true
        AND NOT EXISTS (SELECT 1 FROM sessions_caisse s WHERE s.magasin_id = m.id AND s.statut = 'ouverte')
     ON CONFLICT DO NOTHING`
  );
  // Une session de plus de 24 heures (base de test réutilisée) refuse tout
  // mouvement hors gérant : elle est rajeunie.
  await pool.query(
    `UPDATE sessions_caisse SET date_ouverture = CURRENT_TIMESTAMP
      WHERE statut = 'ouverte' AND date_ouverture < CURRENT_TIMESTAMP - INTERVAL '20 hours'`
  );
  const { rows } = await pool.query(`SELECT magasin_id, id FROM sessions_caisse WHERE statut = 'ouverte'`);
  return new Map(rows.map((r: { magasin_id: number; id: number }) => [Number(r.magasin_id), Number(r.id)]));
}

/** La caisse (`magasins.id`) de la boutique principale de la base de test. */
export async function magasinPrincipal(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT m.id FROM magasins m JOIN stock_locations sl ON sl.id = m.location_id
      WHERE sl.est_principal = true AND sl.actif = true AND m.actif = true
      ORDER BY m.id LIMIT 1`
  );
  return Number(rows[0].id);
}

/**
 * Lot 08-D : une boutique de test qui a encaissé (Wave, virement…) garde ses
 * mouvements de caisse, en ajout seul — elle ne se supprime plus. Ses sessions
 * ouvertes sont closes, puis elle est désactivée ; sans mouvement, elle est
 * supprimée comme avant.
 */
export async function retirerBoutiqueDeTest(locationId: number): Promise<void> {
  const { rows } = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM mouvements_caisse mc JOIN magasins m ON m.id = mc.magasin_id WHERE m.location_id = $1
     ) AS a_mouvements`,
    [locationId]
  );
  await pool.query(
    `UPDATE sessions_caisse
        SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP, fond_final_compte = COALESCE(fond_final_compte, 0)
      WHERE statut = 'ouverte' AND magasin_id IN (SELECT id FROM magasins WHERE location_id = $1)`,
    [locationId]
  );
  if (rows[0].a_mouvements) {
    await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [locationId]);
  } else {
    await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
  }
}

/**
 * Lot 08-B : met des espèces dans le tiroir d'une session de test (un apport),
 * pour qu'une sortie d'espèces n'y dépasse pas ce qu'il contient.
 */
export async function approvisionnerCaisse(sessionId: number, montant: number): Promise<void> {
  await pool.query(
    `INSERT INTO mouvements_caisse (session_caisse_id, type, categorie, montant, methode_paiement, libelle, magasin_id)
     SELECT s.id, 'encaissement', 'apport', $2, 'espece', 'Apport de test', s.magasin_id
       FROM sessions_caisse s WHERE s.id = $1`,
    [sessionId, montant]
  );
}
