import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes, retirerBoutiqueDeTest } from '../test/helpers';
import { FactureService } from './FactureService';
import { returnService } from './ReturnService';
import { costedStockIn } from './StockCostingService';

/**
 * Lot 23-A (fiche 23, D1, D4, B4) : bornes de dates et factures annulées.
 * - `date_facture` est une date-heure : `BETWEEN '…-27' AND '…-27'` s'arrêtait
 *   à minuit, la journée de fin manquait à tous les rapports (426 400 F).
 * - « Produits les plus vendus » comptait les factures annulées, depuis
 *   toujours, sans déduire les retours.
 * - La prévision faisait entrer le mois en cours, partiel, dans sa moyenne.
 */
const factureService = new FactureService();
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let tiersId: number;
let locationId: number;
let aujourdhui: string;
let premierDuMois: string;
const factureIds: number[] = [];
const produitIds: number[] = [];
const retourIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

async function produit(nom: string, prix: number): Promise<number> {
  const id = await TestDB.createTestProduct({ reference: `TEST-BR-${nom}-${suffix}`, prix_vente: prix, stock: 0 });
  produitIds.push(id);
  await costedStockIn(pool, { produitId: id, locationId, quantite: 100, unitCost: 1000 });
  return id;
}

async function facture(produitId: number, quantite: number, prix: number): Promise<number> {
  const f = await factureService.create({
    tiers_id: tiersId,
    location_id: locationId,
    lignes: [{ produit_id: produitId, quantite, prix_unitaire: prix }],
  });
  factureIds.push(f.id);
  return f.id;
}

async function dater(factureId: number, expression: string) {
  await pool.query(`UPDATE factures SET date_facture = ${expression} WHERE id = $1`, [factureId]);
}

const nombre = (v: unknown) => Number(v ?? 0);

beforeAll(async () => {
  adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
  const { rows: [loc] } = await pool.query(
    `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
    [`TBR-${suffix}`, `Test bornes ${suffix}`]
  );
  locationId = loc.id;
  tiersId = await TestDB.createTestClient({ nom: `Client bornes ${suffix}` });
  const { rows: [d] } = await pool.query(
    `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS aujourdhui, to_char(date_trunc('month', CURRENT_DATE), 'YYYY-MM-DD') AS premier`
  );
  aujourdhui = d.aujourdhui;
  premierDuMois = d.premier;
  // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
  await assurerCaissesOuvertes();
});

afterAll(async () => {
  const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
  const avoirIds = avoirs.map((a) => a.id);
  await pool.query('DELETE FROM paiements WHERE avoir_id = ANY($1::int[])', [avoirIds]);
  await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
  await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
  await pool.query('DELETE FROM retour_lignes WHERE retour_id = ANY($1::int[])', [retourIds]);
  await pool.query('DELETE FROM retours WHERE id = ANY($1::int[])', [retourIds]);
  await TestDB.deleteInvoicesByIds(factureIds);
  await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
  await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
  await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
  await retirerBoutiqueDeTest(locationId);
  await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
  await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
  await pool.end();
});

describe('Lot 23-A : la journée en cours compte partout', () => {
  it('une facture à 23 h 59 est dans le rapport du jour, et la tuile du mois suit le compte de résultat', async () => {
    const pnl = async (du: string, au: string) => {
      const res = await request(app).get('/api/reports/pnl').query({ date_debut: du, date_fin: au }).set(auth());
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data;
    };
    const tuile = async () => {
      const res = await request(app).get('/api/reports/dashboard').set(auth());
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return nombre(res.body.data.revenue_mois.total);
    };
    const statsMois = async () => nombre((await factureService.getStats()).factures_mois.montant);

    const jourAvant = await pnl(aujourdhui, aujourdhui);
    const moisAvant = await pnl(premierDuMois, aujourdhui);
    const tuileAvant = await tuile();
    const statsAvant = await statsMois();

    const ecran = await produit('ECR', 3500);
    const tard = await facture(ecran, 4, 3500); // 14 000
    await dater(tard, "CURRENT_DATE + INTERVAL '23 hours 59 minutes'");

    const jour = await pnl(aujourdhui, aujourdhui);
    // Avant : BETWEEN 'jour' AND 'jour' s'arrêtait à 00:00, la facture manquait.
    expect(nombre(jour.chiffre_affaires) - nombre(jourAvant.chiffre_affaires)).toBe(14000);
    expect(nombre(jour.nombre_factures) - nombre(jourAvant.nombre_factures)).toBe(1);

    const mois = await pnl(premierDuMois, aujourdhui);
    const delta = nombre(mois.chiffre_affaires) - nombre(moisAvant.chiffre_affaires);
    expect(delta).toBe(14000);
    // La tuile « Chiffre d'affaires du mois » et le compte de résultat du 1er
    // à aujourd'hui bougent ensemble.
    expect((await tuile()) - tuileAvant).toBe(delta);
    expect((await statsMois()) - statsAvant).toBe(delta);

    // Les autres rapports de la même période aussi.
    const cat = await request(app).get('/api/reports/sales-by-category').query({ date_debut: aujourdhui, date_fin: aujourdhui }).set(auth());
    expect(cat.status).toBe(200);
    const prod = await request(app).get('/api/reports/products').query({ date_debut: aujourdhui, date_fin: aujourdhui, limit: 100 }).set(auth());
    expect(prod.status).toBe(200);
    expect(prod.body.data.find((p: { id: number }) => p.id === ecran)).toMatchObject({ unites_vendues: '4' });
    const marges = await request(app).get('/api/reports/margins').query({ date_debut: aujourdhui, date_fin: aujourdhui }).set(auth());
    expect(marges.status).toBe(200);
    expect(marges.body.data.top_products.find((p: { produit_id: number }) => p.produit_id === ecran)).toBeTruthy();
  });

  it('une facture de demain 00:00 n’entre pas dans le rapport du jour', async () => {
    const avant = await request(app).get('/api/reports/pnl').query({ date_debut: aujourdhui, date_fin: aujourdhui }).set(auth());
    const souris = await produit('SRS', 5000);
    const demain = await facture(souris, 1, 5000);
    await dater(demain, "CURRENT_DATE + 1");
    const apres = await request(app).get('/api/reports/pnl').query({ date_debut: aujourdhui, date_fin: aujourdhui }).set(auth());
    expect(nombre(apres.body.data.chiffre_affaires)).toBe(nombre(avant.body.data.chiffre_affaires));
    await dater(demain, 'CURRENT_TIMESTAMP');
  });

  it('une période mal écrite est refusée en 400 (avant : 500)', async () => {
    const res = await request(app).get('/api/reports/pnl').query({ date_debut: '2026-02-30', date_fin: aujourdhui }).set(auth());
    expect(res.status).toBe(400);
    const sansFin = await request(app).get('/api/reports/margins').query({ date_debut: aujourdhui }).set(auth());
    expect(sansFin.status).toBe(400);
    const envers = await request(app).get('/api/reports/sales-by-category').query({ date_debut: aujourdhui, date_fin: '2000-01-01' }).set(auth());
    expect(envers.status).toBe(400);
    expect(JSON.stringify(envers.body)).toContain('La date de fin précède la date de début');
  });
});

describe('Lot 23-A : produits les plus vendus', () => {
  it('ni facture annulée, ni vente d’il y a 40 jours ; les retours sont déduits à leur avoir (lot 05-D)', async () => {
    const clavier = await produit('KBD', 9500);
    await facture(clavier, 3, 9500);
    const annulee = await facture(clavier, 50, 9500);
    const cancel = await request(app).put(`/api/factures/${annulee}/statut`).set(auth()).send({ statut: 'annulee' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const ancienne = await facture(clavier, 40, 9500);
    await dater(ancienne, "CURRENT_DATE - 40");
    const rendue = await facture(clavier, 2, 9500);
    const r = await returnService.create({
      tiers_id: tiersId,
      lignes: [{ facture_id: rendue, produit_id: clavier, quantite: 1, raison: 'defectueux' }],
    });
    retourIds.push(r.id);
    await returnService.updateStatut(r.id, 'traite');
    // Lot 05-D : le classement lit `ventes_nettes` comme le chiffre
    // d'affaires — l'article rendu sort des ventes avec son avoir.
    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: r.id });
    expect(avoir.status, JSON.stringify(avoir.body)).toBe(201);

    const res = await request(app).get('/api/factures/top-products').query({ limit: 50 }).set(auth());
    expect(res.status).toBe(200);
    const ligne = res.body.data.find((p: { id: number }) => p.id === clavier);
    // 3 + 2 − 1 rendu ; avant : 3 + 50 + 40 + 2 = 95.
    expect(ligne).toMatchObject({ total_quantite: '4' });
    expect(nombre(ligne.total_ventes)).toBe(4 * 9500);

    // Sur 60 jours, la vente d'il y a 40 jours revient.
    const large = await factureService.getTopProducts(50, 60);
    expect(large.find((p: { id: number }) => p.id === clavier)).toMatchObject({ total_quantite: '44' });
  });
});

describe('Lot 23-A : prévision sur des mois complets', () => {
  it('le mois en cours est rendu à part et n’entre pas dans la moyenne', async () => {
    const avant = await request(app).get('/api/reports/forecast').set(auth());
    expect(avant.status).toBe(200);
    const ram = await produit('RAM', 20000);
    await facture(ram, 2, 20000);
    const res = await request(app).get('/api/reports/forecast').set(auth());
    const { historique, en_cours: enCours, forecast } = res.body.data;
    const moisCourant = aujourdhui.slice(0, 7);
    expect(historique.map((h: { mois: string }) => h.mois)).not.toContain(moisCourant);
    expect(enCours.mois).toBe(moisCourant);
    expect(nombre(enCours.chiffre_affaires) - nombre(avant.body.data.en_cours.chiffre_affaires)).toBe(40000);
    // La moyenne ne bouge pas : la vente du jour n'y entre pas.
    expect(forecast.prevision).toBe(avant.body.data.forecast.prevision);
    const [an, mois] = moisCourant.split('-').map(Number);
    expect(forecast.mois).toBe(mois === 12 ? `${an + 1}-01` : `${an}-${String(mois + 1).padStart(2, '0')}`);
  });
});

describe('Lot 23-A : encaissements du jour et du mois en plage', () => {
  it('un paiement à 23 h 59 compte pour aujourd’hui', async () => {
    const stats = async () => (await request(app).get('/api/paiements/stats').set(auth())).body.data;
    const avant = await stats();
    const cable = await produit('CBL', 6500);
    const f = await facture(cable, 1, 6500);
    const pay = await request(app).post(`/api/factures/${f}/paiements`).set(auth()).send({ montant: 6500, methode_paiement: 'virement', reference: `VIR-BR-${suffix}` });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    await pool.query(`UPDATE paiements SET date_paiement = CURRENT_DATE + INTERVAL '23 hours 59 minutes' WHERE facture_id = $1`, [f]);
    const apres = await stats();
    expect(nombre(apres.aujourdhui.total) - nombre(avant.aujourdhui.total)).toBe(6500);
    expect(nombre(apres.mois_actuel.total) - nombre(avant.mois_actuel.total)).toBe(6500);
  });
});
