import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pool from '../db/connection';
import { comptabiliteService } from './ComptabiliteService';
import { commandeService } from './CommandeService';
import { factureService } from './FactureService';
import { factureFournisseurService } from './FactureFournisseurService';
import { depenseServiceV2 } from './DepenseServiceV2';
import { reportingService } from './ReportingService';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Lot 21-A — les prévisions disent vrai (fiche 21, D1 à D4, D6, G1, G6).
 *
 * Les pièces sont créées par les services (factures, commandes, factures
 * fournisseur) ; seules les dates sont avancées ou reculées en SQL, comme le
 * temps qui passe. Chaque contrôle cherche SES pièces : la base de test est
 * partagée.
 */
describe('Trésorerie prévisionnelle (lot 21-A)', () => {
  const suffix = `${Date.now() % 1000000}`;
  let locationId: number;
  let clientId: number;
  let fournisseurId: number;
  let produitId: number;
  const factureIds: number[] = [];
  const ffIds: number[] = [];
  const commandeIds: number[] = [];
  const payrollIds: number[] = [];
  let acompteId: number;
  const acompteIds: number[] = [];

  const jourSql = async (offset: number) =>
    (await pool.query(`SELECT to_char(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS d`, [offset])).rows[0].d as string;

  async function factureClient(montant: number, echeanceOffset: number, tiers = clientId): Promise<{ id: number; numero: string }> {
    const f = await factureService.create({
      tiers_id: tiers,
      location_id: locationId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: montant }],
    } as any);
    factureIds.push(f.id);
    await pool.query('UPDATE factures SET date_echeance = CURRENT_DATE + $2::int WHERE id = $1', [f.id, echeanceOffset]);
    const { rows: [r] } = await pool.query('SELECT numero_facture FROM factures WHERE id = $1', [f.id]);
    return { id: f.id, numero: r.numero_facture };
  }

  async function factureFournisseur(montant: number, echeanceOffset: number, commandeId?: number) {
    const ff = await factureFournisseurService.create({
      tiers_id: fournisseurId,
      commande_id: commandeId,
      numero_facture_fournisseur: `TRESO-FF-${suffix}-${ffIds.length}`,
      date_facture: await jourSql(0),
      date_echeance: await jourSql(echeanceOffset),
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: montant }],
    });
    ffIds.push(ff.id);
    return ff;
  }

  beforeAll(async () => {
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`TTRE-${suffix}`, `Test trésorerie ${suffix}`]
    );
    locationId = loc.id;
    clientId = await TestDB.createTestClient({ nom: `Client trésorerie ${suffix}` });
    const { rows: [f] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur trésorerie ${suffix}`]
    );
    fournisseurId = f.id;
    produitId = await TestDB.createTestProduct({ reference: `TEST-TRESO-${suffix}`, prix_vente: 50000, stock: 0 });
    await costedStockIn(pool, { produitId, locationId, quantite: 50, unitCost: 1000 });
  });

  afterAll(async () => {
    await pool.query('DELETE FROM acompte_applications WHERE acompte_id = ANY($1::int[])', [[acompteId, ...acompteIds]]).catch(() => {});
    await pool.query('DELETE FROM acomptes_clients WHERE id = ANY($1::int[])', [[acompteId, ...acompteIds]]).catch(() => {});
    await TestDB.deleteInvoicesByIds(factureIds);
    await pool.query('DELETE FROM paiements_fournisseur WHERE facture_id = ANY($1::int[])', [ffIds]);
    await pool.query('DELETE FROM acompte_applications_fournisseur WHERE facture_id = ANY($1::int[])', [ffIds]);
    await pool.query('DELETE FROM facture_fournisseur_lignes WHERE facture_id = ANY($1::int[])', [ffIds]);
    await pool.query("DELETE FROM ecritures_comptables WHERE piece_type = 'facture_fournisseur' AND piece_id = ANY($1::int[])", [ffIds]);
    await pool.query('DELETE FROM factures_fournisseur WHERE id = ANY($1::int[])', [ffIds]);
    await pool.query('DELETE FROM commande_lignes WHERE commande_id = ANY($1::int[])', [commandeIds]);
    await pool.query('DELETE FROM commandes_fournisseur WHERE id = ANY($1::int[])', [commandeIds]);
    await pool.query('DELETE FROM payroll_runs WHERE id = ANY($1::int[])', [payrollIds]);
    await pool.query('DELETE FROM mouvements_stock WHERE produit_id = $1', [produitId]);
    await pool.query('DELETE FROM stock_par_location WHERE produit_id = $1', [produitId]);
    await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [clientId]);
    await pool.query('DELETE FROM compte_fournisseur_lignes WHERE tiers_id = $1', [fournisseurId]);
    await pool.end();
  });

  const sum = (rows: Record<string, unknown>[], key: string) => rows.reduce((s, r) => s + Number(r[key]), 0);

  it('à encaisser : une facture en retard tombe au jour 0, signalée, et compte en semaine 1', async () => {
    const enRetard = await factureClient(30000, -5);
    const data = await comptabiliteService.getTresoreriePrevisionnelle(30);
    const ligne = data.encaissements.find((l) => l.document_id === enRetard.id);
    expect(ligne).toMatchObject({ type: 'facture', jour: 0, en_retard: true, montant: 30000 });
    expect(data.retard_encaissements).toBeGreaterThanOrEqual(30000);
    expect(data.echeancier[0].encaissements).toBeGreaterThanOrEqual(30000);
  });

  it('G1 : une échéance à J+30 est dans « 30 jours », pas dans « 29 jours »', async () => {
    const j30 = await factureClient(40000, 30);
    const trente = await comptabiliteService.getTresoreriePrevisionnelle(30);
    expect(trente.encaissements.find((l) => l.document_id === j30.id)).toMatchObject({ jour: 30, en_retard: false });
    expect(trente.echeancier).toHaveLength(5);
    expect(trente.echeancier[4].date_fin).toBe(await jourSql(30));
    expect(trente.echeancier[4].encaissements).toBeGreaterThanOrEqual(40000);
    const vingtNeuf = await comptabiliteService.getTresoreriePrevisionnelle(29);
    expect(vingtNeuf.encaissements.find((l) => l.document_id === j30.id)).toBeUndefined();
  });

  it('un acompte déjà reçu se déduit des échéances du client, plus anciennes d’abord', async () => {
    const { rows: [a] } = await pool.query(
      `INSERT INTO acomptes_clients (tiers_id, montant, montant_restant, methode_paiement, statut, date_acompte)
       VALUES ($1, 50000, 50000, 'espece', 'disponible', CURRENT_DATE) RETURNING id`,
      [clientId]
    );
    acompteId = a.id;
    const data = await comptabiliteService.getTresoreriePrevisionnelle(30);
    const lignes = data.encaissements.filter((l) => factureIds.includes(l.document_id));
    // 30 000 en retard (jour 0) entièrement couvert, puis 20 000 sur l'échéance J+30.
    expect(lignes.find((l) => l.jour === 0)).toBeUndefined();
    expect(lignes.find((l) => l.jour === 30)).toMatchObject({ montant_brut: 40000, deduit: 20000, montant: 20000 });
    expect(data.a_deduire_encaissements).toBeGreaterThanOrEqual(50000);
  });

  it('R2-04 : entre deux factures en retard, l’avance couvre d’abord l’échéance la plus ancienne', async () => {
    const autre = await TestDB.createTestClient({ nom: `Client échéances ${suffix}` });
    // A est facturée la première mais tombe le plus tard ; B, facturée ensuite, est due depuis plus longtemps.
    const a = await factureClient(10000, -2, autre);
    const b = await factureClient(10000, -10, autre);
    const { rows: [ac] } = await pool.query(
      `INSERT INTO acomptes_clients (tiers_id, montant, montant_restant, methode_paiement, statut, date_acompte)
       VALUES ($1, 10000, 10000, 'espece', 'disponible', CURRENT_DATE) RETURNING id`,
      [autre]
    );
    acompteIds.push(ac.id);
    const data = await comptabiliteService.getTresoreriePrevisionnelle(30);
    expect(data.encaissements.find((l) => l.document_id === b.id)).toBeUndefined(); // couverte en entier
    expect(data.encaissements.find((l) => l.document_id === a.id)).toMatchObject({ jour: 0, en_retard: true, deduit: 0, montant: 10000 });
  });

  it('à payer : facture fournisseur à J+7 en semaine 2 ; commande en brouillon absente ; envoyée comptée une fois', async () => {
    const ff = await factureFournisseur(400000, 7);
    const brouillon = await commandeService.create({
      tiersId: fournisseurId, lignes: [{ produit_id: produitId, quantite: 2, prix_unitaire: 75000 }],
      date_livraison_prevue: await jourSql(10), userId: null,
    });
    commandeIds.push(brouillon.id);
    const envoyee = await commandeService.create({
      tiersId: fournisseurId, lignes: [{ produit_id: produitId, quantite: 3, prix_unitaire: 10000 }],
      date_livraison_prevue: await jourSql(10), userId: null,
    });
    commandeIds.push(envoyee.id);
    await commandeService.updateStatut(envoyee.id, 'envoyee');
    const facturee = await commandeService.create({
      tiersId: fournisseurId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 9000 }],
      date_livraison_prevue: await jourSql(3), userId: null,
    });
    commandeIds.push(facturee.id);
    await commandeService.updateStatut(facturee.id, 'envoyee');
    const ffCommande = await factureFournisseur(9000, 14, facturee.id);

    const data = await comptabiliteService.getTresoreriePrevisionnelle(30);
    const ligneFf = data.decaissements.find((l) => l.type === 'facture_fournisseur' && l.document_id === ff.id);
    expect(ligneFf).toMatchObject({ jour: 7, montant: 400000, en_retard: false });
    expect(data.echeancier[1].decaissements).toBeGreaterThanOrEqual(400000);
    expect(data.decaissements.find((l) => l.type === 'commande' && l.document_id === brouillon.id)).toBeUndefined();
    expect(data.decaissements.find((l) => l.type === 'commande' && l.document_id === envoyee.id)).toMatchObject({ jour: 10, montant: 30000 });
    // La commande facturée compte par sa facture, pas une seconde fois.
    expect(data.decaissements.find((l) => l.type === 'commande' && l.document_id === facturee.id)).toBeUndefined();
    expect(data.decaissements.filter((l) => l.type === 'facture_fournisseur' && l.document_id === ffCommande.id)).toHaveLength(1);
  });

  it('paie validée comptée à la fin de sa période, paie payée absente', async () => {
    const { rows } = await pool.query(
      `INSERT INTO payroll_runs (numero, periode, date_debut, date_fin, statut, total_net)
       VALUES ($1, to_char(CURRENT_DATE, 'YYYY-MM'), CURRENT_DATE - 20, CURRENT_DATE + 5, 'valide', 250000),
              ($2, to_char(CURRENT_DATE, 'YYYY-MM'), CURRENT_DATE - 20, CURRENT_DATE + 5, 'paye', 260000)
       RETURNING id, statut`,
      [`PAIE-TRESO-${suffix}-V`, `PAIE-TRESO-${suffix}-P`]
    );
    payrollIds.push(...rows.map((r) => r.id));
    const valide = rows.find((r) => r.statut === 'valide').id;
    const paye = rows.find((r) => r.statut === 'paye').id;
    const data = await comptabiliteService.getTresoreriePrevisionnelle(30);
    expect(data.decaissements.find((l) => l.type === 'paie' && l.document_id === valide)).toMatchObject({ jour: 5, montant: 250000 });
    expect(data.decaissements.find((l) => l.type === 'paie' && l.document_id === paye)).toBeUndefined();
  });

  it('les semaines somment aux totaux ; les dépenses n’y sont plus', async () => {
    const data = await comptabiliteService.getTresoreriePrevisionnelle(90);
    expect(data.echeancier).toHaveLength(13);
    expect(sum(data.echeancier, 'encaissements')).toBeCloseTo(data.total_encaissements, 2);
    expect(sum(data.echeancier, 'decaissements')).toBeCloseTo(data.total_decaissements, 2);
    expect(data).not.toHaveProperty('depenses');
    expect(data.echeancier[0].date_debut).toBe(await jourSql(0));
  });

  it('avec tout l’horizon, « à encaisser » = « Reste à encaisser » de l’accueil (Crédit clients)', async () => {
    const data = await comptabiliteService.getTresoreriePrevisionnelle(366);
    const credit = await reportingService.getReceivablesAging({ limit: 1 });
    expect(data.total_encaissements).toBeCloseTo(credit.montantTotal, 2);
  });

  it('09-D : une dépense datée du futur est refusée, rien n’est écrit', async () => {
    const avant = Number((await pool.query('SELECT count(*)::int AS n FROM depenses')).rows[0].n);
    await expect(
      depenseServiceV2.create({
        magasin_id: 1,
        categorie_id: 1,
        montant: 15000,
        methode_paiement: 'virement',
        date_depense: await jourSql(3),
        description: 'Facture CIE de la semaine prochaine',
        cree_par: 1,
      } as any)
    ).rejects.toMatchObject({ statusCode: 422, code: 'DATE_DEPENSE_FUTURE' });
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM depenses')).rows[0].n)).toBe(avant);
  });
});
