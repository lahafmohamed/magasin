import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes, magasinPrincipal } from '../test/helpers';
import { compterRequetes } from '../test/compteRequetes';
import { costedStockIn } from './StockCostingService';
import { stockTransferService } from './StockTransferService';
import bonLivraisonService from './BonLivraisonService';
import { CompensationService } from './CompensationService';
import { payrollService } from './PayrollService';

/**
 * Nuit 2026-12-11 (W2) : nombre de requêtes SQL d'un geste de stock ou
 * d'argent, joué à 1, 5 et 20 lignes. Un geste ne doit plus envoyer une
 * requête de plus par ligne — sauf l'entrée en stock valorisée
 * (`costedStockIn`, gardée par ligne : son coût moyen se calcule ligne à
 * ligne) et, pour la compensation, le paiement de chaque facture (ses
 * triggers recalculent la facture ligne par ligne) et le recalcul des soldes
 * du client (`ClientAllocationService`, hors de ce lot).
 */
const TAILLES = [1, 5, 20] as const;
type Taille = (typeof TAILLES)[number];

const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let adminId: number;
let principal: number;
let depotA: number;
let depotB: number;
const produits: number[] = [];
const factures: number[] = [];
const mesures: Record<string, Partial<Record<Taille, number>>> = {};
const auth = () => ({ Authorization: `Bearer ${adminToken}` });
const req = () =>
  ({ user: { id: adminId, role: 'admin' }, headers: {}, ip: undefined, get: () => undefined }) as any;

function noter(geste: string, taille: Taille, n: number) {
  (mesures[geste] ??= {})[taille] = n;
}

/** La croissance par ligne au-delà de ce que le geste a le droit de faire par ligne. */
function croissance(geste: string): number {
  const m = mesures[geste];
  return (m[20]! - m[1]!) / 19;
}

async function devisConfirme(tiersId: number, n: number): Promise<number> {
  const res = await request(app)
    .post('/api/devis')
    .set(auth())
    .send({
      tiers_id: tiersId,
      location_id: principal,
      lignes: produits.slice(0, n).map((produit_id) => ({ produit_id, quantite: 2, prix_unitaire: 2500 })),
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return res.body.data.id;
}

async function bon(tiersId: number, devisId: number, n: number): Promise<number> {
  const res = await request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({
      tiers_id: tiersId,
      devis_id: devisId,
      location_id: principal,
      lignes: produits.slice(0, n).map((produit_id) => ({
        produit_id,
        quantite_commandee: 1,
        quantite_livree: 1,
        prix_unitaire: 2500,
      })),
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id;
}

describe('Requêtes par geste (W2) : 1, 5 et 20 lignes', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    adminId = Number((await pool.query(`SELECT id FROM utilisateurs WHERE username = 'admin'`)).rows[0].id);
    await assurerCaissesOuvertes();
    principal = Number(
      (await pool.query('SELECT location_id FROM magasins WHERE id = $1', [await magasinPrincipal()])).rows[0].location_id
    );
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES
         ($1, $3, 'depot', true), ($2, $4, 'depot', true) RETURNING id`,
      [`RGA-${suffix}`.slice(0, 20), `RGB-${suffix}`.slice(0, 20), `Dépôt mesure A ${suffix}`, `Dépôt mesure B ${suffix}`]
    );
    [depotA, depotB] = rows.map((r) => Number(r.id));
    for (let i = 0; i < 20; i++) {
      const id = await TestDB.createTestProduct({
        reference: `TEST-REF-RPG-${i}-${suffix}`,
        nom: `Article mesure ${i} ${suffix}`,
        prix_vente: 2500,
        stock: 500,
      });
      await costedStockIn(pool, { produitId: id, locationId: depotA, quantite: 500, unitCost: 1000 + i });
      produits.push(id);
    }
  });

  afterAll(async () => {
    try {
      const lignes = Object.entries(mesures).map(
        ([geste, m]) => `${geste.padEnd(28)} ${TAILLES.map((t) => String(m[t] ?? '—').padStart(5)).join(' ')}`
      );
      // Tableau de mesure, écrit hors de la capture de la console de vitest (lu dans la sortie du test).
      process.stdout.write(['', 'Requêtes par geste       1 ligne  5   20', ...lignes, ''].join('\n'));
      await pool.query('UPDATE employes SET actif = false WHERE matricule LIKE $1', [`RPG-${suffix}-%`]);
      // Les factures du test ne restent pas dues : un autre fichier compte les débiteurs.
      await TestDB.deleteInvoicesByIds(factures);
      // Les suites suivantes comptent les emplacements actifs.
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [[depotA, depotB]]);
    } finally {
      await pool.end();
    }
  });

  it('transfert : créer, expédier, réceptionner, annuler après expédition', async () => {
    for (const n of TAILLES) {
      const lignes = produits.slice(0, n).map((produit_id) => ({ produit_id, quantite_demandee: 2 }));
      const creer = () =>
        stockTransferService.create({ location_source_id: depotA, location_destination_id: depotB, lignes, cree_par: adminId, req: req() });

      const c = await compterRequetes(creer);
      noter('transfert créer', n, c.requetes);
      const e = await compterRequetes(() => stockTransferService.expedier(c.resultat.id, adminId, req()));
      noter('transfert expédier', n, e.requetes);
      const r = await compterRequetes(() => stockTransferService.recevoir(c.resultat.id, adminId, null, req()));
      noter('transfert réceptionner', n, r.requetes);

      const t2 = await creer();
      await stockTransferService.expedier(t2.id, adminId, req());
      const a = await compterRequetes(() => stockTransferService.cancel(t2.id, adminId, req()));
      expect(a.resultat).toBe('retourne');
      noter('transfert annuler (retour)', n, a.requetes);
    }
    expect(croissance('transfert créer')).toBe(0);
    expect(croissance('transfert expédier')).toBe(0);
    // Réception et retour : une entrée valorisée (costedStockIn) par ligne, rien d'autre.
    expect(croissance('transfert réceptionner')).toBeLessThanOrEqual(1);
    expect(croissance('transfert annuler (retour)')).toBeLessThanOrEqual(1);
  });

  it('bon de livraison : livrer, facturer, annuler un bon livré', async () => {
    for (const n of TAILLES) {
      // Un client par taille : le recalcul de ses soldes ne grossit pas d'une taille à l'autre.
      const tiersId = await TestDB.createTestClient({ nom: `Test Client mesure BL ${n} ${suffix}` });
      const devisId = await devisConfirme(tiersId, n);
      const bl1 = await bon(tiersId, devisId, n);
      const l = await compterRequetes(() => bonLivraisonService.updateStatut(bl1, 'livre', req()));
      noter('BL livrer', n, l.requetes);
      const f = await compterRequetes(() => bonLivraisonService.convertToFacture(bl1, adminId, req()));
      noter('BL facturer', n, f.requetes);
      factures.push(f.resultat.facture_id);

      const bl2 = await bon(tiersId, devisId, n);
      await bonLivraisonService.updateStatut(bl2, 'livre', req());
      const a = await compterRequetes(() => bonLivraisonService.updateStatut(bl2, 'annule', req()));
      noter('BL annuler (livré)', n, a.requetes);
    }
    expect(croissance('BL livrer')).toBe(0);
    expect(croissance('BL facturer')).toBe(0);
    // Remise en stock valorisée (costedStockIn) par ligne, rien d'autre.
    expect(croissance('BL annuler (livré)')).toBeLessThanOrEqual(1);
  });

  it('compensation : 1, 5 et 20 factures client', async () => {
    for (const n of TAILLES) {
      const tiersId = await TestDB.createTestClient({ nom: `Test Client mesure comp ${n} ${suffix}` });
      await pool.query('UPDATE tiers SET est_fournisseur = true WHERE id = $1', [tiersId]);
      const facturesClient: number[] = [];
      for (let i = 0; i < n; i++) {
        const res = await request(app)
          .post('/api/factures')
          .set(auth())
          .send({ tiers_id: tiersId, location_id: principal, lignes: [{ produit_id: produits[0], quantite: 1, prix_unitaire: 1000 }] });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        facturesClient.push(Number(res.body.data.id));
        factures.push(Number(res.body.data.id));
      }
      const ff = await request(app)
        .post('/api/factures-fournisseur')
        .set(auth())
        .send({
          tiers_id: tiersId,
          numero_facture_fournisseur: `FF-RPG-${n}-${suffix}`,
          date_facture: new Date().toISOString().slice(0, 10),
          // Soldée par la compensation : rien ne reste dû au fournisseur.
          lignes: [{ description: 'Prestation mesure', quantite: 1, prix_unitaire: n * 1000 }],
        });
      expect(ff.status, JSON.stringify(ff.body)).toBe(201);
      const m = await compterRequetes(() =>
        CompensationService.create({
          tiers_id: tiersId,
          date_compensation: new Date().toISOString().slice(0, 10),
          montant: n * 1000,
          factures_client_ids: facturesClient,
          factures_fournisseur_ids: [Number(ff.body.data.id)],
          cree_par: adminId,
        })
      );
      noter('compensation', n, m.requetes);
      if (process.env.W2_DETAIL) process.stdout.write(`\n--- compensation ${n}\n${m.detail.join('\n')}\n`);
    }
    // Par facture : son paiement et son application (triggers par ligne), plus
    // la mise à jour de la facture par ClientAllocationService (hors de ce lot).
    expect(croissance('compensation')).toBeLessThanOrEqual(3);
  });

  it('paie : un cycle de 1, 5 et 20 employés de plus', async () => {
    let crees = 0;
    for (const [i, n] of TAILLES.entries()) {
      while (crees < n) {
        await pool.query(
          `INSERT INTO employes (matricule, nom_complet, date_embauche, salaire_base, actif)
           VALUES ($1, $2, CURRENT_DATE, 150000, true)`,
          [`RPG-${suffix}-${crees}`, `Employé mesure ${crees} ${suffix}`]
        );
        crees++;
      }
      const periode = `20${70 + Math.floor(Math.random() * 29)}-${String(i + 1).padStart(2, '0')}`;
      const m = await compterRequetes(() => payrollService.generateRun({ periode, cree_par: adminId, req: req() }));
      noter('paie (cycle)', n, m.requetes);
      await pool.query(`UPDATE payroll_runs SET statut = 'annule' WHERE periode = $1`, [periode]);
    }
    expect(croissance('paie (cycle)')).toBe(0);
  });
});
