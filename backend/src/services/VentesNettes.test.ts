import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';

const factureService = new FactureService();
const VERIFIER = path.join(__dirname, '../../scripts/verifier-base.mjs');

/**
 * Lot 05-D — le retour baisse le chiffre d'affaires et la marge (fiche 05, D6).
 *
 * Avant le lot, aucun rapport ne lisait `factures_avoir` : CA du jour 336 500,
 * vente de 14 000 → 350 500 ; retour, avoir, remboursement → toujours
 * 350 500, marge inchangée. Règle : le chiffre d'affaires net est la somme
 * des ventes moins les avoirs, chaque avoir daté de son jour ; la marge perd
 * le prix rendu et retrouve le coût de l'article revenu en stock. Une seule
 * définition, la vue `ventes_nettes`, lue par tous les rapports.
 */
describe('Chiffre d’affaires net des avoirs (lot 05-D)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let locationId: number;
  let tiersId: number;
  let aujourdhui: string;
  let premierDuMois: string;
  let finDuMois: string;
  const tiersIds: number[] = [];
  const factureIds: number[] = [];
  const produitIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const nombre = (v: unknown) => Number(v ?? 0);

  async function client(nom: string) {
    const id = await TestDB.createTestClient({ nom: `${nom} 05-D ${suffix}` });
    tiersIds.push(id);
    return id;
  }

  async function produit(prix: number, cout: number, categorie?: string) {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-05D-${suffix}-${produitIds.length}`,
      prix_vente: prix,
      stock: 0,
      ...(categorie ? { categorie } : {}),
    });
    produitIds.push(id);
    await costedStockIn(pool, { produitId: id, locationId, quantite: 20, unitCost: cout });
    return id;
  }

  async function vente(produitId: number, quantite: number, prix: number, opts: { tiers?: number; remise_pct?: number } = {}) {
    const f = await factureService.create({
      tiers_id: opts.tiers ?? tiersId,
      location_id: locationId,
      lignes: [{ produit_id: produitId, quantite, prix_unitaire: prix, ...(opts.remise_pct ? { remise_pct: opts.remise_pct } : {}) }],
    });
    factureIds.push(f.id);
    return { id: f.id as number, numero: f.numero_facture as string, total: Number(f.total) };
  }

  async function payer(factureId: number, montant: number) {
    const res = await request(app)
      .post(`/api/factures/${factureId}/paiements`)
      .set(auth())
      .send({ montant, methode_paiement: 'virement', reference: `VIR-05D-${suffix}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }

  async function retourAvecAvoir(factureId: number, produitId: number, quantite: number, tiers = tiersId) {
    const retour = await request(app)
      .post('/api/retours')
      .set(auth())
      .send({ client_id: tiers, lignes: [{ facture_id: factureId, produit_id: produitId, quantite, raison: 'Test 05-D' }] });
    expect(retour.status, JSON.stringify(retour.body)).toBe(201);
    const statut = await request(app).put(`/api/retours/${retour.body.data.id}/statut`).set(auth()).send({ statut: 'traite' });
    expect(statut.status, JSON.stringify(statut.body)).toBe(200);
    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: retour.body.data.id });
    expect(avoir.status, JSON.stringify(avoir.body)).toBe(201);
    return { avoirId: avoir.body.data.avoir_id as number, reste: Number(avoir.body.data.reste) };
  }

  async function avoirLibre(factureId: number, montant: number, tiers = tiersId) {
    const res = await request(app)
      .post('/api/avoirs/manual')
      .set(auth())
      .send({
        tiers_id: tiers,
        facture_origine_id: factureId,
        lignes: [{ description: 'Geste commercial', quantite: 1, prix_unitaire: montant }],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data.avoir_id as number;
  }

  async function pnl(du: string, au: string) {
    const res = await request(app).get('/api/reports/pnl').query({ date_debut: du, date_fin: au }).set(auth());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data;
    return {
      ca: nombre(d.chiffre_affaires),
      cout: nombre(d.cout_ventes),
      marge: nombre(d.marge_brute),
      unites: nombre(d.produits_vendus),
    };
  }

  /** Le chiffre d'affaires et la marge de chaque écran qui en montre. */
  async function chiffres() {
    const get = async (url: string, query: Record<string, unknown> = {}) => {
      const res = await request(app).get(url).query(query).set(auth());
      expect(res.status, `${url} ${JSON.stringify(res.body)}`).toBe(200);
      return res.body.data;
    };
    const mois = { date_debut: premierDuMois, date_fin: finDuMois };
    const [jour, duMois, dashboard, forecast, margins, categories, stats, tendance, consolide] = await Promise.all([
      pnl(aujourdhui, aujourdhui),
      pnl(premierDuMois, finDuMois),
      get('/api/reports/dashboard'),
      get('/api/reports/forecast'),
      get('/api/reports/margins', mois),
      get('/api/reports/sales-by-category', mois),
      get('/api/factures/stats'),
      get('/api/factures/revenue-trends', { days: 1 }),
      get('/api/reports/consolidated'),
    ]);
    const ligneDuMois = (margins.monthly_trend as any[]).find((m) => String(m.mois).slice(0, 7) === aujourdhui.slice(0, 7));
    const duJour = (tendance as any[]).find((t) => String(t.date).slice(0, 10) === aujourdhui);
    return {
      jour,
      mois: {
        pnl: duMois.ca,
        accueil: nombre(dashboard.revenue_mois.total),
        prevision: nombre(forecast.en_cours.chiffre_affaires),
        marges: nombre(ligneDuMois?.chiffre_affaires),
        categories: (categories as any[]).reduce((s, c) => s + nombre(c.chiffre_affaires), 0),
        factures: nombre(stats.chiffre_affaires?.mois),
      },
      marge: {
        pnl: duMois.marge,
        accueil: nombre(dashboard.marge_mois.marge_brute),
        marges: nombre(ligneDuMois?.marge_brute),
      },
      tendanceDuJour: nombre(duJour?.total),
      caTotal: nombre(stats.chiffre_affaires?.total),
      consolide: nombre(consolide.stats.ca_total),
    };
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T05D-${suffix}`.slice(0, 20), `Test 05-D ${suffix}`]
    );
    locationId = loc.id;
    tiersId = await client('Client');
    const { rows: [d] } = await pool.query(
      `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS aujourdhui,
              to_char(date_trunc('month', CURRENT_DATE), 'YYYY-MM-DD') AS premier,
              to_char(date_trunc('month', CURRENT_DATE) + INTERVAL '1 month' - INTERVAL '1 day', 'YYYY-MM-DD') AS fin`
    );
    aujourdhui = d.aujourdhui;
    premierDuMois = d.premier;
    finDuMois = d.fin;
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM paiements WHERE avoir_id = ANY($1::int[])', [avoirIds]);
      await pool.query('DELETE FROM acompte_applications WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM acomptes_clients WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
      await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
      await pool.query('DELETE FROM retour_lignes WHERE retour_id IN (SELECT id FROM retours WHERE tiers_id = ANY($1::int[]))', [tiersIds]);
      await pool.query('DELETE FROM retours WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query('UPDATE factures SET deleted_at = NULL WHERE id = ANY($1::int[])', [factureIds]);
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = ANY($1::int[])', [tiersIds]);
      await pool.query('DELETE FROM tiers WHERE id = ANY($1::int[])', [tiersIds]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('D6 : vente, retour, avoir, remboursement — chiffre d’affaires et marge reviennent à l’avant-vente, partout', async () => {
    const tiers = await client('Chemise');
    const chemise = await produit(14000, 6000, `Textile 05-D ${suffix}`);
    const avant = await chiffres();

    const f = await vente(chemise, 1, 14000, { tiers });
    await payer(f.id, 14000);
    const pendant = await chiffres();
    expect(pendant.jour.ca - avant.jour.ca).toBe(14000);
    expect(pendant.jour.cout - avant.jour.cout).toBe(6000);
    expect(pendant.jour.marge - avant.jour.marge).toBe(8000);
    expect(pendant.jour.unites - avant.jour.unites).toBe(1);

    const { avoirId, reste } = await retourAvecAvoir(f.id, chemise, 1, tiers);
    expect(reste).toBe(14000);
    const remb = await request(app)
      .post(`/api/avoirs/${avoirId}/rembourser`)
      .set(auth())
      .send({ methode_paiement: 'virement', reste_lu: 14000 });
    expect(remb.status, JSON.stringify(remb.body)).toBe(201);

    const apres = await chiffres();
    expect(apres.jour).toEqual(avant.jour);
    expect(apres.mois).toEqual(avant.mois);
    expect(apres.marge).toEqual(avant.marge);
    expect(apres.tendanceDuJour).toBe(avant.tendanceDuJour);
    expect(apres.caTotal).toBe(avant.caTotal);
    expect(apres.consolide).toBe(avant.consolide);

    // Le produit rendu n'est plus parmi les plus vendus, ni le client parmi les meilleurs.
    const top = await request(app).get('/api/factures/top-products').query({ limit: 50 }).set(auth());
    expect((top.body.data as any[]).find((p) => p.id === chemise)).toBeUndefined();
    const clients = await factureService.getTopClients(10000);
    expect(clients.find((c: any) => c.tiers_id === tiers)).toBeUndefined();
    const cats = await request(app)
      .get('/api/reports/sales-by-category')
      .query({ date_debut: aujourdhui, date_fin: aujourdhui })
      .set(auth());
    const textile = (cats.body.data as any[]).find((c) => c.categorie === `Textile 05-D ${suffix}`);
    expect(nombre(textile?.chiffre_affaires)).toBe(0);
    expect(nombre(textile?.marge_brute)).toBe(0);
    expect(nombre(textile?.unites_vendues)).toBe(0);
  });

  it('un mois : chaque écran donne le même chiffre d’affaires et la même marge', async () => {
    const p = await produit(25000, 9000);
    const f = await vente(p, 2, 25000);
    await avoirLibre(f.id, 3000);
    const c = await chiffres();
    const valeurs = Object.values(c.mois);
    expect(new Set(valeurs).size, JSON.stringify(c.mois)).toBe(1);
    expect(new Set(Object.values(c.marge)).size, JSON.stringify(c.marge)).toBe(1);
  });

  it('avoir libre : le chiffre d’affaires et la marge baissent de son montant, le coût ne bouge pas ; annulé, tout revient', async () => {
    const p = await produit(20000, 10000);
    const f = await vente(p, 1, 20000);
    const avant = await pnl(aujourdhui, aujourdhui);

    const avoirId = await avoirLibre(f.id, 5000);
    const apres = await pnl(aujourdhui, aujourdhui);
    expect(avant.ca - apres.ca).toBe(5000);
    expect(avant.marge - apres.marge).toBe(5000);
    expect(apres.cout).toBe(avant.cout);
    expect(apres.unites).toBe(avant.unites);

    const annule = await request(app).patch(`/api/avoirs/${avoirId}/statut`).set(auth()).send({ statut: 'annule' });
    expect(annule.status, JSON.stringify(annule.body)).toBe(200);
    expect(await pnl(aujourdhui, aujourdhui)).toEqual(avant);
  });

  it('un avoir compte le jour où il est fait : le mois de la vente ne bouge pas', async () => {
    const p = await produit(30000, 12000);
    const f = await vente(p, 1, 30000);
    await pool.query(
      `UPDATE factures SET date_facture = date_trunc('month', CURRENT_DATE) - INTERVAL '10 days' + INTERVAL '10 hours' WHERE id = $1`,
      [f.id]
    );
    const { rows: [m] } = await pool.query(
      `SELECT to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 month', 'YYYY-MM-DD') AS du,
              to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 day', 'YYYY-MM-DD') AS au`
    );
    const moisDeLaVente = await pnl(m.du, m.au);
    const jourAvant = await pnl(aujourdhui, aujourdhui);

    await avoirLibre(f.id, 8000);
    expect(await pnl(m.du, m.au)).toEqual(moisDeLaVente);
    const jourApres = await pnl(aujourdhui, aujourdhui);
    expect(jourAvant.ca - jourApres.ca).toBe(8000);
    expect(jourAvant.marge - jourApres.marge).toBe(8000);
  });

  it('retour partiel d’une ligne remisée : le prix net rendu sort, le coût de l’unité revient', async () => {
    const p = await produit(10000, 4000);
    const f = await vente(p, 3, 10000, { remise_pct: 10 });
    expect(f.total).toBe(27000);
    const avant = await pnl(aujourdhui, aujourdhui);

    await retourAvecAvoir(f.id, p, 1);
    const apres = await pnl(aujourdhui, aujourdhui);
    expect(avant.ca - apres.ca).toBe(9000);
    expect(avant.cout - apres.cout).toBe(4000);
    expect(avant.marge - apres.marge).toBe(5000);
    expect(avant.unites - apres.unites).toBe(1);

    // Les plus vendus : 3 − 1 = 2, pour 27 000 − 9 000.
    const top = await factureService.getTopProducts(50, 30);
    expect(top.find((x: any) => x.id === p)).toMatchObject({ total_quantite: '2' });
    expect(nombre(top.find((x: any) => x.id === p)?.total_ventes)).toBe(18000);
  });

  it('la vue se rapproche des pièces : Σ ventes − Σ avoirs, une facture annulée n’enlève pas son avoir une seconde fois', async () => {
    const p = await produit(40000, 15000);
    const f = await vente(p, 1, 40000);
    const avoirId = await avoirLibre(f.id, 6000);
    const avant = await pnl(aujourdhui, aujourdhui);

    // Une facture annulée avant le lot 05-A/1 alors qu'elle portait un avoir :
    // son chiffre sort, son avoir ne se déduit pas une seconde fois.
    await pool.query(`UPDATE factures SET deleted_at = now() WHERE id = $1`, [f.id]);
    const apres = await pnl(aujourdhui, aujourdhui);
    expect(avant.ca - apres.ca).toBe(40000 - 6000);
    const { rows: lignes } = await pool.query(`SELECT 1 FROM ventes_nettes WHERE origine = 'avoir' AND piece_id = $1`, [avoirId]);
    expect(lignes).toHaveLength(0);

    const { rows: [r] } = await pool.query(`
      SELECT (SELECT COALESCE(SUM(montant), 0) FROM ventes_nettes) AS vue,
             (SELECT COALESCE(SUM(total), 0) FROM factures WHERE statut <> 'annulee' AND deleted_at IS NULL)
           - (SELECT COALESCE(SUM(fa.total), 0)
                FROM factures_avoir fa
                LEFT JOIN factures fo ON fo.id = fa.facture_origine_id
               WHERE fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
                 AND (fo.id IS NULL OR (fo.statut <> 'annulee' AND fo.deleted_at IS NULL))) AS pieces`);
    expect(Number(r.vue)).toBe(Number(r.pieces));

    // Le vérificateur fait le même rapprochement.
    const out = spawnSync(process.execPath, [VERIFIER], { env: { ...process.env }, encoding: 'utf8' });
    expect(out.stdout).toContain('chiffre_affaires_net');
    expect(out.stdout).not.toMatch(/ventes nettes ne se rapprochent pas/);
  });
});
