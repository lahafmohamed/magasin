import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { receptionService } from './ReceptionService';
import bonLivraisonService from './BonLivraisonService';
import { returnService } from './ReturnService';
import { factureService } from './FactureService';
import { applyStockMovement } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Lot 15-C : chaque mouvement de stock garde sa valeur (migration 126).
 *
 * Pour chaque ligne de stock : valeur d'ouverture + somme des valeurs des
 * mouvements = valeur_stock, à chaque étape d'un parcours qui passe par tous
 * les chemins qui bougent le stock (réception, vente à deux lignes du même
 * produit, retour, transfert, bon de livraison livré puis annulé, annulation
 * de facture, correction du coût, inventaire, ajustement, stock initial).
 */
describe('Chaque mouvement de stock garde sa valeur (lot 15-C)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let mag1: number;
  let mag2: number;
  let fournisseurId: number;
  let clientId: number;
  const produitIds: number[] = [];
  const factureIds: number[] = [];
  const receptionIds: number[] = [];
  const commandeIds: number[] = [];
  const retourIds: number[] = [];
  const transferIds: number[] = [];
  const devisIds: number[] = [];
  const blIds: number[] = [];

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES
         ($1, $3, 'magasin', true), ($2, $4, 'magasin', true) RETURNING id`,
      [`MV1-${suffix}`.slice(0, 20), `MV2-${suffix}`.slice(0, 20), `MAG-1 valeur mvt ${suffix}`, `MAG-2 valeur mvt ${suffix}`]
    );
    [mag1, mag2] = rows.map((r) => r.id);
    const { rows: [f] } = await pool.query(
      `INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur) VALUES ($1, $2, false, true) RETURNING id`,
      [`MVF-${suffix}`.slice(0, 20), `Fournisseur valeur ${suffix}`]
    );
    fournisseurId = f.id;
    clientId = await TestDB.createTestClient({ nom: `Client valeur mvt ${suffix}` });
  });

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM stock_transfer_lignes WHERE transfer_id = ANY($1::int[])', [transferIds]);
      await pool.query('UPDATE mouvements_stock SET transfer_id = NULL WHERE transfer_id = ANY($1::int[])', [transferIds]);
      await pool.query('DELETE FROM stock_transfers WHERE id = ANY($1::int[])', [transferIds]);
      await pool.query('DELETE FROM retour_lignes WHERE retour_id = ANY($1::int[])', [retourIds]);
      await pool.query('DELETE FROM retours WHERE id = ANY($1::int[])', [retourIds]);
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
      await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
      await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      await pool.query('DELETE FROM reception_lignes WHERE reception_id = ANY($1::int[])', [receptionIds]);
      await pool.query('DELETE FROM receptions WHERE id = ANY($1::int[])', [receptionIds]);
      await pool.query('DELETE FROM commande_lignes WHERE commande_id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM commandes_fournisseur WHERE id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM inventaires WHERE location_id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_valeur_ouverture WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM magasins WHERE location_id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[mag1, mag2]]);
      await pool.query('DELETE FROM compte_fournisseur_lignes WHERE tiers_id = $1', [fournisseurId]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [clientId]);
      await pool.query('DELETE FROM tiers WHERE id = ANY($1::int[])', [[fournisseurId, clientId]]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  async function produit(prixAchat = 0): Promise<number> {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-MV-${suffix}-${produitIds.length}`,
      nom: `Produit valeur ${produitIds.length} ${suffix}`,
      prix_vente: 2000,
      stock: 0,
    });
    produitIds.push(id);
    await pool.query('UPDATE produits SET prix_achat = $2 WHERE id = $1', [id, prixAchat]);
    return id;
  }

  /** Ouverture + Σ valeur des mouvements = valeur_stock, pour chaque site ; aucun mouvement sans valeur. */
  async function justifie(produitId: number) {
    const { rows } = await pool.query(
      `SELECT spl.location_id,
              COALESCE(spl.valeur_stock, 0)::numeric(15,2)::text AS valeur,
              (COALESCE(o.valeur, 0) + COALESCE((SELECT sum(m.valeur) FROM mouvements_stock m
                                                  WHERE m.produit_id = spl.produit_id AND m.location_id = spl.location_id), 0))::numeric(15,2)::text AS justifie
         FROM stock_par_location spl
         LEFT JOIN stock_valeur_ouverture o ON o.produit_id = spl.produit_id AND o.location_id = spl.location_id
        WHERE spl.produit_id = $1`,
      [produitId]
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.justifie, `site ${r.location_id}`).toBe(r.valeur);
    const { rows: [sans] } = await pool.query(
      'SELECT count(*)::int AS n FROM mouvements_stock WHERE produit_id = $1 AND valeur IS NULL',
      [produitId]
    );
    expect(sans.n, 'mouvements sans valeur').toBe(0);
  }

  /** Mouvements écrits depuis `depuis` (id exclu), dans l'ordre. */
  async function mouvements(produitId: number, depuis: number) {
    const { rows } = await pool.query(
      `SELECT id, type_mouvement, quantite, location_id, valeur::float AS valeur, cout_unitaire::float AS cout_unitaire,
              cmp_apres::float AS cmp_apres, utilisateur_id
         FROM mouvements_stock WHERE produit_id = $1 AND id > $2 ORDER BY id`,
      [produitId, depuis]
    );
    return rows;
  }
  const dernierId = async () => Number((await pool.query('SELECT COALESCE(max(id), 0) AS id FROM mouvements_stock')).rows[0].id);

  async function reception(produitId: number, locationId: number, quantite: number, cout: number) {
    const { rows: [cmd] } = await pool.query(
      `INSERT INTO commandes_fournisseur (numero_commande, tiers_id, sous_total, statut) VALUES ($1, $2, $3, 'envoyee') RETURNING id`,
      [`CMD-MV-${suffix}-${commandeIds.length}`.slice(0, 40), fournisseurId, quantite * cout]
    );
    commandeIds.push(cmd.id);
    await pool.query(
      `INSERT INTO commande_lignes (commande_id, produit_id, quantite, prix_unitaire, total_ligne) VALUES ($1, $2, $3, $4, $5)`,
      [cmd.id, produitId, quantite, cout, quantite * cout]
    );
    const rec = await receptionService.create({
      commande_id: cmd.id,
      location_id: locationId,
      receptionne_par: adminId,
      lignes: [{ produit_id: produitId, quantite_commandee: quantite, quantite_recue: quantite, cout_unitaire: cout }],
    });
    receptionIds.push(rec.id);
  }

  it('le parcours complet : chaque site justifié à chaque étape, au centime', async () => {
    const p = await produit();

    // Réceptions : 10 à 1 000 puis 10 à 1 500 (MAG-1 : 20 × 1 250).
    let depuis = await dernierId();
    await reception(p, mag1, 10, 1000);
    await reception(p, mag1, 10, 1500);
    expect(await mouvements(p, depuis)).toMatchObject([
      { type_mouvement: 'commande', quantite: 10, valeur: 10000, cout_unitaire: 1000, cmp_apres: 1000, utilisateur_id: adminId },
      { type_mouvement: 'commande', quantite: 10, valeur: 15000, cout_unitaire: 1500, cmp_apres: 1250, utilisateur_id: adminId },
    ]);
    await justifie(p);

    // Vente de deux lignes du même produit (3 + 1) : une seule mise à jour du
    // stock, deux mouvements qui se la partagent.
    depuis = await dernierId();
    const vente = await request(app)
      .post('/api/factures')
      .set(auth())
      .send({
        tiers_id: clientId,
        location_id: mag1,
        lignes: [
          { produit_id: p, quantite: 3, prix_unitaire: 2000 },
          { produit_id: p, quantite: 1, prix_unitaire: 2000 },
        ],
      });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.id);
    expect(await mouvements(p, depuis)).toMatchObject([
      { type_mouvement: 'vente', quantite: -3, valeur: -3750, cout_unitaire: 1250, utilisateur_id: adminId },
      { type_mouvement: 'vente', quantite: -1, valeur: -1250, cout_unitaire: 1250, utilisateur_id: adminId },
    ]);
    await justifie(p);

    // Retour d'une unité, approuvé.
    const retour = await returnService.create({
      tiers_id: clientId,
      lignes: [{ facture_id: vente.body.data.id, produit_id: p, quantite: 1, raison: 'defectueux' }],
    });
    retourIds.push(retour.id);
    depuis = await dernierId();
    await returnService.updateStatut(retour.id, 'traite', adminId);
    expect(await mouvements(p, depuis)).toMatchObject([{ type_mouvement: 'retour', quantite: 1, valeur: 1250, utilisateur_id: adminId }]);
    await justifie(p);

    // Transfert de 5 vers MAG-2 : la valeur quitte MAG-1 et arrive à MAG-2.
    const transfert = await request(app)
      .post('/api/stock-transfers')
      .set(auth())
      .send({ location_source_id: mag1, location_destination_id: mag2, lignes: [{ produit_id: p, quantite_demandee: 5 }] });
    expect(transfert.status, JSON.stringify(transfert.body)).toBe(201);
    transferIds.push(transfert.body.data.id);
    depuis = await dernierId();
    expect((await request(app).post(`/api/stock-transfers/${transfert.body.data.id}/complete`).set(auth())).status).toBe(200);
    expect(await mouvements(p, depuis)).toMatchObject([
      { type_mouvement: 'transfert', quantite: -5, location_id: mag1, valeur: -6250, utilisateur_id: adminId },
      { type_mouvement: 'transfert', quantite: 5, location_id: mag2, valeur: 6250, utilisateur_id: adminId },
    ]);
    await justifie(p);

    // Réception de 10 à 2 000 : MAG-1 22 × 1 590,91 (arrondi du CMP compris).
    await reception(p, mag1, 10, 2000);
    await justifie(p);
    const { rows: [m1] } = await pool.query(
      'SELECT valeur_stock::float AS v FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [p, mag1]
    );
    expect(m1.v).toBe(35000.02);

    // Bon de livraison : livré (2 sortent), puis annulé (2 reviennent).
    const { rows: [devis] } = await pool.query(
      `INSERT INTO devis (numero_devis, tiers_id, sous_total, total, statut, location_id)
       VALUES ($1, $2, 4000, 4000, 'accepte', $3) RETURNING id`,
      [`DEV-MV-${suffix}`.slice(0, 50), clientId, mag1]
    );
    devisIds.push(devis.id);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, total_ligne)
       VALUES ('devis', $1, $2, 2, 2000, 4000)`,
      [devis.id, p]
    );
    const bl = await bonLivraisonService.create({
      tiers_id: clientId,
      devis_id: devis.id,
      location_id: mag1,
      lignes: [{ produit_id: p, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 2000 }],
    });
    blIds.push(bl.id);
    // Une requête Express a `get` : la trace du bon s'écrit dans sa transaction (W2).
    const req = { user: { id: adminId }, get: () => undefined };
    await bonLivraisonService.updateStatut(bl.id, 'livre', req);
    await justifie(p);
    await bonLivraisonService.updateStatut(bl.id, 'annule', req);
    await justifie(p);

    // Annulation du retour (l'unité repart), puis de la facture : ses 4 articles reviennent.
    depuis = await dernierId();
    await returnService.updateStatut(retour.id, 'annule', adminId);
    expect(await mouvements(p, depuis)).toMatchObject([{ type_mouvement: 'ajustement', quantite: -1, location_id: mag1, utilisateur_id: adminId }]);
    await justifie(p);
    depuis = await dernierId();
    await factureService.annuler(vente.body.data.id, adminId);
    const retourVente = await mouvements(p, depuis);
    expect(retourVente.reduce((t, m) => t + m.quantite, 0)).toBe(4);
    expect(retourVente.every((m) => m.utilisateur_id === adminId)).toBe(true);
    await justifie(p);

    // Correction du coût : un mouvement « reevaluation » de quantité 0 par site.
    depuis = await dernierId();
    const correction = await request(app)
      .post(`/api/produits/${p}/corriger-cout`)
      .set(auth())
      .send({ cout: 1600, motif: 'Facture fournisseur rapprochée' });
    expect(correction.status, JSON.stringify(correction.body)).toBe(200);
    const reev = await mouvements(p, depuis);
    expect(reev.map((m) => [m.type_mouvement, m.quantite, m.location_id])).toEqual([
      ['reevaluation', 0, mag1],
      ['reevaluation', 0, mag2],
    ]);
    expect(reev.every((m) => m.cmp_apres === 1600 && m.cout_unitaire === null && m.utilisateur_id === adminId)).toBe(true);
    expect(Math.round(reev.reduce((t, m) => t + m.valeur, 0) * 100) / 100).toBe(correction.body.data.ecart);
    await justifie(p);

    // Inventaire à MAG-2 : 4 comptés pour 5.
    const inv = await request(app).post('/api/inventaires').set(auth()).send({ location_id: mag2 });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect((await request(app).post(`/api/inventaires/${inv.body.data.id}/comptages`).set(auth()).send({ produit_id: p, quantite: 4, mode: 'fixer' })).status).toBe(200);
    depuis = await dernierId();
    expect((await request(app).post(`/api/inventaires/${inv.body.data.id}/valider`).set(auth()).send({ non_comptes: 'ignorer' })).status).toBe(200);
    expect(await mouvements(p, depuis)).toMatchObject([{ type_mouvement: 'ajustement', quantite: -1, location_id: mag2, valeur: -1600, utilisateur_id: adminId }]);
    await justifie(p);

    // Ajustement manuel à MAG-1.
    depuis = await dernierId();
    const ajust = await request(app).patch(`/api/produits/${p}/stock`).set(auth()).send({ quantite: -2, location_id: mag1, motif_code: 'casse', raison: 'Tombé du rayon' });
    expect(ajust.status, JSON.stringify(ajust.body)).toBe(200);
    expect(await mouvements(p, depuis)).toMatchObject([{ quantite: -2, valeur: -3200, utilisateur_id: adminId }]);
    await justifie(p);
  });

  it('stock initial, puis coût donné à un stock sans coût : deux mouvements qui se justifient', async () => {
    const creation = await request(app)
      .post('/api/produits')
      .set(auth())
      .send({ reference: `TEST-REF-MVI-${suffix}`, nom: `Initial ${suffix}`, prix_achat: 700, prix_vente: 1000, initial_stock: 3, location_id: mag1 });
    expect(creation.status, JSON.stringify(creation.body)).toBe(201);
    const initial = creation.body.data.id;
    produitIds.push(initial);
    expect(await mouvements(initial, 0)).toMatchObject([{ quantite: 3, valeur: 2100, cout_unitaire: 700, utilisateur_id: adminId }]);
    await justifie(initial);

    // Stock sans coût (prix d'achat 0), puis le prix saisi sur la fiche.
    const q = await produit(0);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await applyStockMovement(c, { produitId: q, locationId: mag1, delta: 5, unitCost: null, type: 'ajustement', raison: 'Stock trouvé', reference: null });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const depuis = await dernierId();
    const maj = await request(app).put(`/api/produits/${q}`).set(auth()).send({ prix_achat: 800 });
    expect(maj.status, JSON.stringify(maj.body)).toBe(200);
    expect(await mouvements(q, depuis)).toMatchObject([
      { type_mouvement: 'reevaluation', quantite: 0, location_id: mag1, valeur: 4000, cmp_apres: 800, utilisateur_id: adminId },
    ]);
    await justifie(q);
  });

  it('le dépôt lit l’historique sans valeur ; l’admin le lit avec la valeur et l’auteur', async () => {
    const p = produitIds[0];
    const admin = await request(app).get(`/api/produits/${p}/mouvements`).set(auth());
    expect(admin.status).toBe(200);
    expect(admin.body.data[0]).toHaveProperty('valeur');
    expect(admin.body.data[0]).toHaveProperty('cmp_apres');
    expect(admin.body.data[0].utilisateur_nom).toBeTruthy();

    const { createRoleFixtures, removeRoleFixtures } = await import('../test/roleFixtures');
    const fixtures = await createRoleFixtures();
    try {
      const depot = fixtures.find((f) => f.role === 'depot_staff')!;
      const login = await request(app).post('/api/auth/login').send({ username: depot.username, password: depot.password });
      const res = await request(app).get(`/api/produits/${p}/mouvements`).set({ Authorization: `Bearer ${login.body.data.token}` });
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
      for (const m of res.body.data) {
        expect(m).toHaveProperty('quantite');
        expect(m).not.toHaveProperty('valeur');
        expect(m).not.toHaveProperty('cout_unitaire');
        expect(m).not.toHaveProperty('cmp_apres');
      }
    } finally {
      await removeRoleFixtures(fixtures);
    }
  });

  it('un mouvement sans variation de stock reste sans valeur, sans erreur, et ne prend pas celle d’un autre', async () => {
    const p = await produit(1000);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Mise à jour de 4 unités, puis un mouvement qui en annonce 6 : on ne devine pas.
      await c.query(
        `INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 4, 1000)`,
        [p, mag2]
      );
      const { rows: [m] } = await c.query(
        `INSERT INTO mouvements_stock (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, location_id)
         VALUES ($1, 'autre', 6, 0, 6, 'saisie à la main', $2) RETURNING valeur`,
        [p, mag2]
      );
      expect(m.valeur).toBeNull();
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    // Hors transaction, rien n'attend : valeur NULL, aucune erreur.
    const { rows: [seul] } = await pool.query(
      `INSERT INTO mouvements_stock (produit_id, type_mouvement, quantite, stock_avant, stock_apres, raison, location_id)
       VALUES ($1, 'autre', 1, 0, 1, 'saisie à la main', $2) RETURNING id, valeur`,
      [p, mag2]
    );
    expect(seul.valeur).toBeNull();
    await pool.query('DELETE FROM mouvements_stock WHERE id = $1', [seul.id]);
  });

  it('les chemins qui écrivent un mouvement sont connus (un nouveau doit d’abord bouger le stock)', () => {
    // Le trigger `trg_mouvement_valeur` donne au mouvement la variation de
    // stock déjà faite dans la transaction : un chemin qui écrit le mouvement
    // AVANT de bouger le stock, ou hors transaction, produit une valeur NULL
    // (contrôle de verifier-base.mjs). Ajouter un chemin ici après l'avoir vérifié.
    const racine = path.resolve(__dirname, '..');
    const trouves: string[] = [];
    const parcourir = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'db' && e.name !== 'test') parcourir(p);
        } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) {
          const n = (fs.readFileSync(p, 'utf8').match(/INSERT INTO mouvements_stock/g) || []).length;
          if (n) trouves.push(`${path.relative(racine, p).replace(/\\/g, '/')} × ${n}`);
        }
      }
    };
    parcourir(racine);
    expect(trouves.sort()).toEqual([
      'services/BonLivraisonService.ts × 2',
      'services/DemandeService.ts × 1',
      'services/FactureService.ts × 1',
      'services/ReceptionService.ts × 2',
      'services/ReturnService.ts × 1',
      'services/StockCostingService.ts × 2',
      'services/StockTransferService.ts × 1',
    ]);
  });
});
