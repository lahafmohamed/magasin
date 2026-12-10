import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';
import { produitService } from './ProduitService';
import bonLivraisonService from './BonLivraisonService';
import { returnService } from './ReturnService';

/**
 * Lot 03-B (fiche 03, défaut 4.2) : le FCFA n'a pas de centimes. Une remise de
 * 33,3 % sur 3 × 3 500 donnait 22 503,50 F (7 003,50 ici) : l'écran affichait
 * le franc supérieur, refusait de l'encaisser, et 7 003 payés laissaient « 1 F »
 * dû à vie. La remise de ligne était cachée dans le prix, la remise globale
 * ignorée par l'API. Maintenant : chaque ligne au franc, prix · remise · net
 * stockés, remise sur le total répartie sur les lignes, montants encaissés
 * entiers, et la base refuse les centimes sur une facture.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let adminId: number;
let tiersId: number;
let produitA: number; // 3 500 F
let produitB: number; // 100 000 F
let produitC: number; // 55 000 F
const factureIds: number[] = [];
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const retourIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `FR-${nom}-${suffix}`,
    nom: `${nom} ${suffix}`,
    prix_achat: 1000,
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

async function factureRow(id: number) {
  const { rows } = await pool.query(
    `SELECT total::float, sous_total::float, remise_globale::float, remaining_due::float,
            montant_paye::float, statut
       FROM factures WHERE id = $1`,
    [id]
  );
  return rows[0];
}

async function lignesDe(id: number) {
  const { rows } = await pool.query(
    `SELECT quantite, prix_unitaire::float, remise_pct::float, remise_montant::float, total_ligne::float
       FROM document_lignes WHERE document_type = 'facture' AND document_id = $1 ORDER BY id`,
    [id]
  );
  return rows;
}

async function creer(body: Record<string, unknown>) {
  const res = await request(app).post('/api/factures').set(auth()).send({ tiers_id: tiersId, ...body });
  if (res.status === 201) factureIds.push(res.body.data.id);
  return res;
}

describe('Lot 03-B : FCFA entiers et remises visibles', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    adminId = (await pool.query("SELECT id FROM utilisateurs WHERE username = 'admin'")).rows[0].id;
    tiersId = await TestDB.createTestClient({ nom: `Client francs ${suffix}` });
    produitA = await produit('Souris', 3500, 300);
    produitB = await produit('Portable', 100000, 20);
    produitC = await produit('Imprimante', 55000, 20);
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      if (retourIds.length) {
        await pool.query('DELETE FROM retour_lignes WHERE retour_id = ANY($1::int[])', [retourIds]);
        await pool.query('DELETE FROM retours WHERE id = ANY($1::int[])', [retourIds]);
      }
      if (factureIds.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [factureIds]);
        await TestDB.deleteInvoicesByIds(factureIds);
      }
      if (blIds.length) {
        await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
        await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      }
      if (devisIds.length) {
        await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
        await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      }
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
    } finally {
      await pool.end();
    }
  });

  it('33,3 % sur 3 × 3 500 : 7 004 F partout (prix, remise, net), et 7 004 F s’encaissent', async () => {
    const res = await creer({ lignes: [{ produit_id: produitA, quantite: 3, prix_unitaire: 3500, remise_pct: 33.3 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id;
    expect(Number(res.body.data.total)).toBe(7004);
    expect(await factureRow(id)).toMatchObject({ total: 7004, sous_total: 7004, remise_globale: 0, remaining_due: 7004 });
    // Le prix catalogue et la remise sont gardés : le client voit les trois.
    expect(await lignesDe(id)).toEqual([
      { quantite: 3, prix_unitaire: 3500, remise_pct: 33.3, remise_montant: 0, total_ligne: 7004 },
    ]);

    // Le montant affiché s'encaisse, et solde la facture.
    const pay = await request(app)
      .post(`/api/factures/${id}/paiements`)
      .set(auth())
      .send({ montant: 7004, methode_paiement: 'virement' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(await factureRow(id)).toMatchObject({ statut: 'payee', remaining_due: 0, montant_paye: 7004 });
  });

  it('remise ronde 155 000 → 150 000 : portée par les lignes, écriture équilibrée, trace au journal', async () => {
    const res = await creer({
      lignes: [
        { produit_id: produitB, quantite: 1, prix_unitaire: 100000 },
        { produit_id: produitC, quantite: 1, prix_unitaire: 55000 },
      ],
      remise_globale: 5000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id;
    expect(await factureRow(id)).toMatchObject({ total: 150000, sous_total: 150000, remise_globale: 0, remaining_due: 150000 });
    // 5 000 au prorata (3 225,8 + 1 774,2), le franc restant au plus fort reste.
    expect(await lignesDe(id)).toEqual([
      { quantite: 1, prix_unitaire: 100000, remise_pct: 0, remise_montant: 3226, total_ligne: 96774 },
      { quantite: 1, prix_unitaire: 55000, remise_pct: 0, remise_montant: 1774, total_ligne: 53226 },
    ]);

    // Débit 411 = crédit 701 = 150 000 : la remise ne déséquilibre pas la pièce.
    const { rows: gl } = await pool.query(
      `SELECT SUM(debit)::float AS d, SUM(credit)::float AS c FROM ecritures_comptables
        WHERE piece_type = 'facture' AND piece_id = $1`,
      [id]
    );
    expect(gl[0]).toEqual({ d: 150000, c: 150000 });

    // Le journal garde la remise demandée et le total avant remise.
    const { rows: trace } = await pool.query(
      `SELECT new_values FROM audit_log WHERE table_name = 'factures' AND record_id = $1 AND action = 'create'`,
      [id]
    );
    expect(trace[0].new_values).toMatchObject({ sous_total: 155000, remise_globale: 5000, remise_lignes: 0, total: 150000 });
    expect(trace[0].new_values.lignes.map((l: any) => l.remise)).toEqual([3226, 1774]);
  });

  it('48 lignes à prix en centimes, remises de ligne et 10 % sur le total : chaque montant en francs, Σ lignes = total, encaissable', async () => {
    const lignes = Array.from({ length: 48 }, (_, i) => ({
      produit_id: produitA,
      quantite: 1 + (i % 3),
      prix_unitaire: Math.round((1000 + i * 33.33) * 100) / 100,
      ...(i % 5 === 0 ? {} : { remise_pct: (i % 7) * 4.5 }),
    }));
    const res = await creer({ lignes, remise_globale_pct: 10 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id;
    const f = await factureRow(id);
    const stockees = await lignesDe(id);
    expect(stockees).toHaveLength(48);
    for (const l of stockees) expect(Number.isInteger(l.total_ligne)).toBe(true);
    expect(Number.isInteger(f.total)).toBe(true);
    expect(stockees.reduce((t: number, l: any) => t + l.total_ligne, 0)).toBe(f.total);
    expect(f.sous_total).toBe(f.total);

    const pay = await request(app)
      .post(`/api/factures/${id}/paiements`)
      .set(auth())
      .send({ montant: f.total, methode_paiement: 'virement' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect((await factureRow(id)).statut).toBe('payee');
  });

  it('une remise plus grande que ce qu’elle réduit : 422, rien d’écrit', async () => {
    const avant = (await pool.query('SELECT COUNT(*)::int AS n FROM factures WHERE tiers_id = $1', [tiersId])).rows[0].n;
    const ligne = await creer({ lignes: [{ produit_id: produitA, quantite: 2, prix_unitaire: 3500, remise_montant: 8000 }] });
    expect(ligne.status).toBe(422);
    expect(ligne.body.code).toBe('REMISE_TROP_GRANDE');
    expect(ligne.body.error).toMatch(/Ligne 1 : la remise \(8\s000\sFCFA\) dépasse le montant de la ligne \(7\s000\sFCFA\)/);

    const globale = await creer({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500 }], remise_globale: 3501 });
    expect(globale.status).toBe(422);
    expect(globale.body.error).toMatch(/remise sur le total/);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM factures WHERE tiers_id = $1', [tiersId])).rows[0].n).toBe(avant);
  });

  it('un champ inconnu ou des centimes : 400 en français, jamais ignorés', async () => {
    const champLigne = await creer({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500, remise: 10 }] });
    expect(champLigne.status).toBe(400);
    const champFacture = await creer({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500 }], remise: 500 });
    expect(champFacture.status).toBe(400);
    const remiseCentimes = await creer({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500, remise_montant: 10.5 }] });
    expect(remiseCentimes.status).toBe(400);
    expect(JSON.stringify(remiseCentimes.body)).toMatch(/francs entiers/);

    const ouverte = factureIds[1];
    const paiement = await request(app)
      .post(`/api/factures/${ouverte}/paiements`)
      .set(auth())
      .send({ montant: 7003.5, methode_paiement: 'virement' });
    expect(paiement.status).toBe(400);
    expect(JSON.stringify(paiement.body)).toMatch(/francs entiers/);

    const comptoirLigne = await request(app)
      .post('/api/factures/comptoir')
      .set(auth())
      .send({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500, remise_pct: 10 }], paiements: [{ methode_paiement: 'espece' }] });
    expect(comptoirLigne.status).toBe(400);
    const comptoirEspeces = await request(app)
      .post('/api/factures/comptoir')
      .set(auth())
      .send({ lignes: [{ produit_id: produitA, quantite: 1, prix_unitaire: 3500 }], paiements: [{ methode_paiement: 'espece' }], especes_recues: 5000.5 });
    expect(comptoirEspeces.status).toBe(400);
  });

  it('un retour rend le prix payé (net de remise), jamais un franc de plus : 2 335 + 2 334 + 2 335 = 7 004', async () => {
    const res = await creer({ lignes: [{ produit_id: produitA, quantite: 3, prix_unitaire: 3500, remise_pct: 33.3 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id;
    const rendus: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const retour = await returnService.create({
        tiers_id: tiersId,
        lignes: [{ facture_id: id, produit_id: produitA, quantite: 1, raison: 'Test 03-B' }],
      } as any);
      retourIds.push(retour.id);
      rendus.push(Number(retour.total));
    }
    // Avant : 3 500 par article rendu (le prix catalogue de la ligne).
    expect(rendus).toEqual([2335, 2334, 2335]);
    expect(rendus.reduce((a, b) => a + b, 0)).toBe(7004);
    const { rows } = await pool.query('SELECT prix_unitaire::float AS pu FROM retour_lignes WHERE retour_id = $1', [retourIds[0]]);
    expect(rows[0].pu).toBe(2334.67);
  });

  it('un bon de livraison à prix en centimes donne une facture au franc (pas un refus de la base)', async () => {
    const { rows: [devis] } = await pool.query(
      `INSERT INTO devis (numero_devis, tiers_id, sous_total, total, statut, location_id)
       VALUES ($1, $2, 9999.99, 9999.99, 'accepte',
               (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1))
       RETURNING id`,
      [`DEV-FR-${suffix}`, tiersId]
    );
    devisIds.push(devis.id);
    await pool.query(
      `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, total_ligne)
       VALUES ('devis', $1, $2, 3, 3333.33, 9999.99)`,
      [devis.id, produitA]
    );
    const bl = await bonLivraisonService.create({
      tiers_id: tiersId,
      devis_id: devis.id,
      lignes: [{ produit_id: produitA, quantite_commandee: 3, quantite_livree: 3, prix_unitaire: 3333.33 }],
    } as any);
    blIds.push(bl.id);
    await bonLivraisonService.updateStatut(bl.id, 'livre');
    const { facture_id } = await bonLivraisonService.convertToFacture(bl.id, adminId);
    factureIds.push(facture_id);
    expect(await factureRow(facture_id)).toMatchObject({ total: 10000, sous_total: 10000 });
    expect((await lignesDe(facture_id))[0]).toMatchObject({ prix_unitaire: 3333.33, total_ligne: 10000 });
  });

  it('la base refuse une facture ou une ligne de facture en centimes (HK422, message français)', async () => {
    await expect(
      pool.query(
        `INSERT INTO factures (numero_facture, tiers_id, sous_total, tva, total, montant_paye, remaining_due, statut)
         VALUES ($1, $2, 100.5, 0, 100.5, 0, 100.5, 'en_attente')`,
        [`FR-CENT-${suffix}`, tiersId]
      )
    ).rejects.toMatchObject({ code: 'HK422', message: expect.stringMatching(/francs entiers/) });
    await expect(
      pool.query(
        `INSERT INTO document_lignes (document_type, document_id, produit_id, quantite, prix_unitaire, total_ligne)
         VALUES ('facture', $1, $2, 1, 0.5, 0.5)`,
        [factureIds[0], produitA]
      )
    ).rejects.toMatchObject({ code: 'HK422' });
    // Un devis garde la main (arrondi par l'application, sans contrôle en base).
    expect(devisIds.length).toBeGreaterThan(0);
  });

  describe('migration 130 : les factures ouvertes à centimes sont arrondies au franc, tracées', () => {
    const legacy: Record<string, number> = {};
    let soldeAvant = 0;

    beforeAll(async () => {
      await pool.query('ALTER TABLE factures DISABLE TRIGGER trg_facture_francs_entiers');
      try {
        const creerLegacy = async (cle: string, total: number) => {
          const { rows } = await pool.query(
            `INSERT INTO factures (numero_facture, tiers_id, sous_total, tva, total, montant_paye, remaining_due, statut, location_id)
             VALUES ($1, $2, $3, 0, $3, 0, $3, 'en_attente',
                     (SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1))
             RETURNING id`,
            [`LEG-${cle}-${suffix}`, tiersId, total]
          );
          legacy[cle] = rows[0].id;
          factureIds.push(rows[0].id);
        };
        await creerLegacy('ouverte', 22503.5); // jamais payée
        await creerLegacy('reste', 7003.5); // 7 003 payés : « 1 F » dû à vie
        await creerLegacy('payeCentimes', 10000); // payée avec des centimes : on ne devine pas
        await creerLegacy('soldee', 4501.5); // déjà soldée : on n'y touche pas
      } finally {
        await pool.query('ALTER TABLE factures ENABLE TRIGGER trg_facture_francs_entiers');
      }
      const payer = (id: number, montant: number) =>
        pool.query(
          `INSERT INTO paiements (facture_id, montant, methode_paiement, source) VALUES ($1, $2, 'virement', 'direct')`,
          [id, montant]
        );
      await payer(legacy.reste, 7003);
      await payer(legacy.payeCentimes, 4999.5);
      await payer(legacy.soldee, 4501.5);
      // Le solde client tel que l'application le tient (Σ restes dus).
      await pool.query(
        `UPDATE tiers SET solde_client_actuel = (SELECT COALESCE(SUM(remaining_due), 0) FROM factures
                                                  WHERE tiers_id = $1 AND statut <> 'annulee' AND deleted_at IS NULL)
          WHERE id = $1`,
        [tiersId]
      );
      soldeAvant = Number((await pool.query('SELECT solde_client_actuel AS s FROM tiers WHERE id = $1', [tiersId])).rows[0].s);
      expect(await factureRow(legacy.reste)).toMatchObject({ statut: 'partielle', remaining_due: 0.5 });

      await pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', '130_francs_entiers.sql'), 'utf8'));
      // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
      await assurerCaissesOuvertes();
    });

    it('arrondit au franc inférieur, en faveur du client : remise globale, reste, statut, solde', async () => {
      expect(await factureRow(legacy.ouverte)).toMatchObject({
        total: 22503,
        sous_total: 22503.5,
        remise_globale: 0.5,
        remaining_due: 22503,
        statut: 'en_attente',
      });
      // Le « 1 F » à vie : soldée.
      expect(await factureRow(legacy.reste)).toMatchObject({ total: 7003, remaining_due: 0, statut: 'payee' });
      // Non devinées : payée avec des centimes, déjà soldée.
      expect(await factureRow(legacy.payeCentimes)).toMatchObject({ total: 10000, remaining_due: 5000.5, statut: 'partielle' });
      expect(await factureRow(legacy.soldee)).toMatchObject({ total: 4501.5, statut: 'payee' });

      const soldeApres = Number((await pool.query('SELECT solde_client_actuel AS s FROM tiers WHERE id = $1', [tiersId])).rows[0].s);
      expect(Math.round((soldeAvant - soldeApres) * 100) / 100).toBe(1);
    });

    it('chaque arrondi laisse une ligne au journal (source « systeme ») et au compte client', async () => {
      const { rows: journal } = await pool.query(
        `SELECT record_id, montant::float, source, motif, old_values, new_values FROM audit_log
          WHERE table_name = 'factures' AND record_id = ANY($1::int[]) AND source = 'systeme' ORDER BY record_id`,
        [[legacy.ouverte, legacy.reste]]
      );
      expect(journal).toHaveLength(2);
      expect(journal[0]).toMatchObject({ montant: 0.5, source: 'systeme', motif: expect.stringMatching(/Arrondi au franc/) });
      expect(journal[0].old_values).toMatchObject({ total: 22503.5, reste_du: 22503.5 });
      expect(journal[0].new_values).toMatchObject({ total: 22503, reste_du: 22503 });
      expect(journal[1].new_values).toMatchObject({ statut: 'payee', reste_du: 0 });

      const { rows: compte } = await pool.query(
        `SELECT montant_credit::float AS c FROM compte_client_lignes
          WHERE type_operation = 'ajustement' AND document_id = ANY($1::int[])`,
        [[legacy.ouverte, legacy.reste]]
      );
      expect(compte.map((r: any) => r.c)).toEqual([0.5, 0.5]);
    });

    it('rejouée, elle ne touche plus rien ; la réimputation n’annonce aucun changement ; le reste s’encaisse', async () => {
      const compter = async () =>
        (await pool.query(
          `SELECT COUNT(*)::int AS n FROM audit_log WHERE table_name = 'factures' AND record_id = ANY($1::int[]) AND source = 'systeme'`,
          [Object.values(legacy)]
        )).rows[0].n;
      const avant = await compter();
      await pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', '130_francs_entiers.sql'), 'utf8'));
      expect(await compter()).toBe(avant);

      const simulation = await request(app)
        .post('/api/tiers/recompute-allocations')
        .set(auth())
        .send({ tiers_id: tiersId });
      expect(simulation.status, JSON.stringify(simulation.body)).toBe(200);
      expect(simulation.body.data.factures_modifiees).toBe(0);

      const pay = await request(app)
        .post(`/api/factures/${legacy.ouverte}/paiements`)
        .set(auth())
        .send({ montant: 22503, methode_paiement: 'virement' });
      expect(pay.status, JSON.stringify(pay.body)).toBe(201);
      expect(await factureRow(legacy.ouverte)).toMatchObject({ statut: 'payee', remaining_due: 0 });
    });
  });
});
