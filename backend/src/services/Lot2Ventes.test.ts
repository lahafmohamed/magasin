import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';
import { produitService } from './ProduitService';
import { FactureService } from './FactureService';
import { returnService } from './ReturnService';
import { costedStockIn } from './StockCostingService';
import { BonLivraisonService } from './BonLivraisonService';

const factureService = new FactureService();

/**
 * Lot 2 — ventes, devis, retours, paiements et messages d'erreur.
 *
 * Avant le lot :
 * - `PUT /devis/:id` avec la seule remise sur le total l'écrivait sans
 *   recalculer : le total restait faux, et `GET /devis/:id` tombait en 500
 *   dès qu'elle dépassait les lignes ; des lignes envoyées sans remise
 *   effaçaient celle du devis ; la modification n'était jamais tracée ;
 * - un devis pour un client inconnu répondait 400 avec le texte PostgreSQL de
 *   `devis_tiers_id_fkey` ;
 * - annuler un retour approuvé dont le stock était reparti : 500 (23514) ;
 * - deux envois simultanés d'un même paiement (même clé) : 422 ou 500 ;
 * - une panne pendant la facturation d'un bon : 400 avec le texte brut ;
 * - un PDF de pièce introuvable : 500.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let token: string;
let adminId: number;
const auth = () => ({ Authorization: `Bearer ${token}` });

const devisIds: number[] = [];
const factureIds: number[] = [];
const retourIds: number[] = [];
const tiersIds: number[] = [];
const produitIds: number[] = [];
const locationIds: number[] = [];

const nbsp = (s: string) => s.replace(/[\u00A0\u202F]/g, ' ');

async function client(nom: string): Promise<number> {
  const id = await TestDB.createTestClient({ nom: `${nom} ${suffix}`, prenom: 'Lot2', credit_max: null });
  tiersIds.push(id);
  return id;
}

async function produitEnStock(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `L2V-${nom}-${suffix}`.slice(0, 40),
    nom: `${nom} ${suffix}`,
    prix_achat: Math.round(prix / 2),
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

async function creerDevis(tiersId: number, lignes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const res = await request(app).post('/api/devis').set(auth()).send({ tiers_id: tiersId, lignes, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  return { id: res.body.data.id as number, numero: res.body.data.numero_devis as string };
}

const modifier = (devisId: number, body: Record<string, unknown>) =>
  request(app).put(`/api/devis/${devisId}`).set(auth()).send(body);

const enTete = async (devisId: number) =>
  (
    await pool.query(
      `SELECT sous_total::float, remise_globale::float, remise_globale_pct::float, total::float
         FROM devis WHERE id = $1`,
      [devisId]
    )
  ).rows[0] as { sous_total: number; remise_globale: number; remise_globale_pct: number; total: number };

beforeAll(async () => {
  const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
  token = login.body.data.token;
  adminId = login.body.data.user.id;
  // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
  await assurerCaissesOuvertes();
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM retour_lignes WHERE retour_id = ANY($1::int[])', [retourIds]);
    await pool.query('DELETE FROM retours WHERE id = ANY($1::int[])', [retourIds]);
    if (factureIds.length) {
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('UPDATE factures SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [factureIds]);
    }
    await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
    await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
    await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
  } catch {
    // le nettoyage ne fait jamais échouer la suite (journal et caisse en ajout seul)
  } finally {
    await pool.end();
  }
});

describe('Lot 2 — devis : remises recalculées par le serveur, client vérifié, geste tracé', () => {
  let tiersId: number;
  let sac: number; // 28 000

  beforeAll(async () => {
    tiersId = await client('Client devis');
    sac = await produitEnStock('Sac', 28000, 40);
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  it('une remise sur le total seule se calcule sur les lignes enregistrées ; au-delà : 422, et la fiche s’ouvre toujours', async () => {
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 2, prix_unitaire: 28000 }]);
    expect(await enTete(devis.id)).toEqual({ sous_total: 56000, remise_globale: 0, remise_globale_pct: 0, total: 56000 });

    // Plus grande que les lignes : refusée, rien n'est écrit (avant : écrite, puis GET en 500).
    const tropGrande = await modifier(devis.id, { remise_globale: 60000 });
    expect(tropGrande.status, JSON.stringify(tropGrande.body)).toBe(422);
    expect(tropGrande.body.code).toBe('REMISE_TROP_GRANDE');
    expect(nbsp(tropGrande.body.error)).toBe('La remise sur le total (60 000 FCFA) dépasse le montant des lignes (56 000 FCFA).');
    expect(await enTete(devis.id)).toEqual({ sous_total: 56000, remise_globale: 0, remise_globale_pct: 0, total: 56000 });
    expect((await request(app).get(`/api/devis/${devis.id}`).set(auth())).status).toBe(200);

    // Valable : le total suit (avant : remise écrite, total inchangé à 56 000).
    const ok = await modifier(devis.id, { remise_globale: 6000 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await enTete(devis.id)).toEqual({ sous_total: 56000, remise_globale: 6000, remise_globale_pct: 0, total: 50000 });
    const lu = await request(app).get(`/api/devis/${devis.id}`).set(auth());
    expect(lu.status).toBe(200);
    expect(Number(lu.body.data.lignes[0].part_remise_globale)).toBe(6000);
    expect(Number(lu.body.data.lignes[0].net)).toBe(50000);
  });

  it('des lignes envoyées sans remise gardent celle du devis ; un pourcentage puis un montant : le dernier envoyé décrit toute la remise', async () => {
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 2, prix_unitaire: 28000 }], { remise_globale: 6000 });
    expect(await enTete(devis.id)).toEqual({ sous_total: 56000, remise_globale: 6000, remise_globale_pct: 0, total: 50000 });

    // L'écran de modification envoyait les lignes seules : la remise disparaissait.
    const lignes = await modifier(devis.id, { lignes: [{ produit_id: sac, quantite: 3, prix_unitaire: 28000 }] });
    expect(lignes.status, JSON.stringify(lignes.body)).toBe(200);
    expect(await enTete(devis.id)).toEqual({ sous_total: 84000, remise_globale: 6000, remise_globale_pct: 0, total: 78000 });

    const pct = await modifier(devis.id, { remise_globale_pct: 10 });
    expect(pct.status, JSON.stringify(pct.body)).toBe(200);
    expect(await enTete(devis.id)).toEqual({ sous_total: 84000, remise_globale: 8400, remise_globale_pct: 10, total: 75600 });

    // Un montant seul remet le pourcentage à 0 (sinon le pourcentage l'emporterait en silence).
    const montant = await modifier(devis.id, { remise_globale: 5000 });
    expect(montant.status, JSON.stringify(montant.body)).toBe(200);
    expect(await enTete(devis.id)).toEqual({ sous_total: 84000, remise_globale: 5000, remise_globale_pct: 0, total: 79000 });

    // Des lignes qui ne portent plus la remise gardée : 422, rien n'est écrit.
    const tropPeu = await modifier(devis.id, { lignes: [{ produit_id: sac, quantite: 1, prix_unitaire: 4000 }] });
    expect(tropPeu.status, JSON.stringify(tropPeu.body)).toBe(422);
    expect(tropPeu.body.code).toBe('REMISE_TROP_GRANDE');
    expect(await enTete(devis.id)).toEqual({ sous_total: 84000, remise_globale: 5000, remise_globale_pct: 0, total: 79000 });
  });

  it('les remises de ligne (% et montant) sont gardées et comptées', async () => {
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }]);
    const res = await modifier(devis.id, {
      lignes: [{ produit_id: sac, quantite: 2, prix_unitaire: 28000, remise_pct: 10, remise_montant: 1000 }],
      remise_globale: 400,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 2 × 28 000 = 56 000 ; −10 % = 50 400 ; −1 000 = 49 400 ; −400 sur le total = 49 000.
    expect(await enTete(devis.id)).toEqual({ sous_total: 49400, remise_globale: 400, remise_globale_pct: 0, total: 49000 });
    const { rows: [ligne] } = await pool.query(
      `SELECT remise_pct::float, remise_montant::float, total_ligne::float
         FROM document_lignes WHERE document_type = 'devis' AND document_id = $1`,
      [devis.id]
    );
    expect(ligne).toEqual({ remise_pct: 10, remise_montant: 1000, total_ligne: 49400 });
  });

  it('un ancien devis dont la remise dépasse les lignes s’ouvre encore (avant : 500), et se corrige', async () => {
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }]);
    await pool.query('UPDATE devis SET remise_globale = 99999 WHERE id = $1', [devis.id]);
    const lu = await request(app).get(`/api/devis/${devis.id}`).set(auth());
    expect(lu.status, JSON.stringify(lu.body)).toBe(200);
    expect(lu.body.data.lignes).toHaveLength(1);

    const corrige = await modifier(devis.id, { remise_globale: 3000 });
    expect(corrige.status, JSON.stringify(corrige.body)).toBe(200);
    expect(await enTete(devis.id)).toEqual({ sous_total: 28000, remise_globale: 3000, remise_globale_pct: 0, total: 25000 });
  });

  it('la modification est tracée dans le journal, avec son auteur et les seuls champs changés', async () => {
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 2, prix_unitaire: 28000 }]);
    const res = await modifier(devis.id, { remise_globale: 6000, notes: 'Livraison au siège' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const { rows } = await pool.query(
      `SELECT user_id, document_numero, montant::float, old_values, new_values
         FROM audit_log
        WHERE table_name = 'devis' AND record_id = $1 AND action = 'update'
        ORDER BY id DESC`,
      [devis.id]
    );
    expect(rows).toHaveLength(1);
    const [trace] = rows;
    expect(trace.user_id).toBe(adminId);
    expect(trace.document_numero).toBe(devis.numero);
    expect(trace.montant).toBe(50000);
    const avant = typeof trace.old_values === 'string' ? JSON.parse(trace.old_values) : trace.old_values;
    const apres = typeof trace.new_values === 'string' ? JSON.parse(trace.new_values) : trace.new_values;
    expect(Object.keys(apres).sort()).toEqual(['notes', 'remise_globale', 'total']);
    expect(Number(avant.remise_globale)).toBe(0);
    expect(Number(apres.remise_globale)).toBe(6000);
    expect(Number(avant.total)).toBe(56000);
    expect(Number(apres.total)).toBe(50000);
    expect(apres.notes).toBe('Livraison au siège');

    // Rien de changé : pas de trace.
    const memeChose = await modifier(devis.id, { notes: 'Livraison au siège' });
    expect(memeChose.status).toBe(200);
    const { rows: apresRien } = await pool.query(
      `SELECT 1 FROM audit_log WHERE table_name = 'devis' AND record_id = $1 AND action = 'update'`,
      [devis.id]
    );
    expect(apresRien).toHaveLength(1);
  });

  it('client inconnu : 404 en français, jamais le texte de la clé étrangère', async () => {
    const res = await request(app)
      .post('/api/devis')
      .set(auth())
      .send({ tiers_id: 2000000000, lignes: [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.code).toBe('CLIENT_INTROUVABLE');
    expect(res.body.error).toBe('Client introuvable : il a peut-être été supprimé. Choisissez un autre client.');
    expect(JSON.stringify(res.body)).not.toMatch(/fkey|violates|constraint/);
  });

  it('contact archivé ou fournisseur seulement : 422 ; un client archivé après coup garde son devis modifiable', async () => {
    const archive = await client('Client archivé');
    await pool.query('UPDATE tiers SET archive_le = CURRENT_TIMESTAMP WHERE id = $1', [archive]);
    const surArchive = await request(app)
      .post('/api/devis')
      .set(auth())
      .send({ tiers_id: archive, lignes: [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }] });
    expect(surArchive.status, JSON.stringify(surArchive.body)).toBe(422);
    expect(surArchive.body.code).toBe('CLIENT_ARCHIVE');

    const { rows: [fournisseur] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur seul ${suffix}`]
    );
    tiersIds.push(fournisseur.id);
    const surFournisseur = await request(app)
      .post('/api/devis')
      .set(auth())
      .send({ tiers_id: fournisseur.id, lignes: [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }] });
    expect(surFournisseur.status, JSON.stringify(surFournisseur.body)).toBe(422);
    expect(surFournisseur.body.code).toBe('CONTACT_PAS_CLIENT');

    // Changer pour un client archivé : refusé.
    const devis = await creerDevis(tiersId, [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }]);
    const versArchive = await modifier(devis.id, { tiers_id: archive });
    expect(versArchive.status, JSON.stringify(versArchive.body)).toBe(422);
    expect(versArchive.body.code).toBe('CLIENT_ARCHIVE');

    // Son propre client archivé depuis : l'écran renvoie le même client, la correction passe.
    const autre = await client('Client archivé ensuite');
    const devis2 = await creerDevis(autre, [{ produit_id: sac, quantite: 1, prix_unitaire: 28000 }]);
    await pool.query('UPDATE tiers SET archive_le = CURRENT_TIMESTAMP WHERE id = $1', [autre]);
    const memeClient = await modifier(devis2.id, { tiers_id: autre, notes: 'Corrigé' });
    expect(memeClient.status, JSON.stringify(memeClient.body)).toBe(200);
  });
});

describe('Lot 2 — annuler un retour approuvé dont le stock est reparti', () => {
  let boutique: number;
  let boutiqueNom: string;
  let tiersId: number;

  beforeAll(async () => {
    boutiqueNom = `Boutique L2 ${suffix}`;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`L2R-${suffix}`.slice(0, 20), boutiqueNom]
    );
    boutique = loc.id;
    locationIds.push(boutique);
    tiersId = await client('Client retour');
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  const stockA = async (produitId: number) => {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, boutique]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  };

  it('409 en français (avant : 500 23514) ; le retour reste approuvé et aucun mouvement n’est écrit', async () => {
    const produitId = await TestDB.createTestProduct({ reference: `L2R-SOURIS-${suffix}`, nom: `Souris L2 ${suffix}`, prix_vente: 5000, stock: 0 });
    produitIds.push(produitId);
    await costedStockIn(pool, { produitId, locationId: boutique, quantite: 5, unitCost: 2000 });

    const vente = await factureService.create({
      tiers_id: tiersId,
      location_id: boutique,
      lignes: [{ produit_id: produitId, quantite: 5, prix_unitaire: 5000 }],
    });
    factureIds.push(vente.id);
    expect(await stockA(produitId)).toBe(0);

    const retour = await returnService.create({
      tiers_id: tiersId,
      location_id: boutique,
      lignes: [{ facture_id: vente.id, produit_id: produitId, quantite: 2, raison: 'Lot 2' }],
    });
    retourIds.push(retour.id);
    expect(await returnService.updateStatut(retour.id, 'traite')).toBe(true);
    expect(await stockA(produitId)).toBe(2);

    // Une des deux souris rendues est revendue.
    const revente = await factureService.create({
      tiers_id: tiersId,
      location_id: boutique,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 5000 }],
    });
    factureIds.push(revente.id);
    expect(await stockA(produitId)).toBe(1);

    const res = await request(app).put(`/api/retours/${retour.id}/statut`).set(auth()).send({ statut: 'annule' });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('RETOUR_STOCK_SORTI');
    expect(res.body.error).toBe(
      `Impossible d’annuler ce retour : le stock remis en rayon a déjà été vendu ou sorti (Souris L2 ${suffix} : 1 en stock à ${boutiqueNom}, 2 à reprendre).`
    );
    expect(res.body).toMatchObject({ en_stock: 1, a_reprendre: 2 });

    const { rows: [r] } = await pool.query('SELECT statut FROM retours WHERE id = $1', [retour.id]);
    expect(r.statut).toBe('traite');
    expect(await stockA(produitId)).toBe(1);
    const { rows: mouvements } = await pool.query('SELECT 1 FROM mouvements_stock WHERE reference_liee = $1', [
      `RET-ANNUL-${retour.id}`,
    ]);
    expect(mouvements).toHaveLength(0);
  });

  it('le stock encore là : l’annulation reprend l’article, comme avant', async () => {
    const produitId = await TestDB.createTestProduct({ reference: `L2R-CLE-${suffix}`, prix_vente: 3000, stock: 0 });
    produitIds.push(produitId);
    await costedStockIn(pool, { produitId, locationId: boutique, quantite: 3, unitCost: 1000 });
    const vente = await factureService.create({
      tiers_id: tiersId,
      location_id: boutique,
      lignes: [{ produit_id: produitId, quantite: 3, prix_unitaire: 3000 }],
    });
    factureIds.push(vente.id);
    const retour = await returnService.create({
      tiers_id: tiersId,
      location_id: boutique,
      lignes: [{ facture_id: vente.id, produit_id: produitId, quantite: 1, raison: 'Lot 2' }],
    });
    retourIds.push(retour.id);
    await returnService.updateStatut(retour.id, 'traite');
    expect(await stockA(produitId)).toBe(1);

    const res = await request(app).put(`/api/retours/${retour.id}/statut`).set(auth()).send({ statut: 'annule' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stockA(produitId)).toBe(0);
  });
});

describe('Lot 2 — un paiement envoyé plusieurs fois en même temps (même clé)', () => {
  let tiersId: number;
  let produitId: number;

  beforeAll(async () => {
    tiersId = await client('Client paiement');
    produitId = await produitEnStock('Clavier', 10000, 30);
    // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
    await assurerCaissesOuvertes();
  });

  async function facture(montant: number): Promise<number> {
    const f = await factureService.create({
      tiers_id: tiersId,
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: montant }],
    });
    factureIds.push(f.id);
    return f.id;
  }

  const payer = (factureId: number, montant: number, cle: string) =>
    request(app)
      .post(`/api/factures/${factureId}/paiements`)
      .set(auth())
      .send({ montant, methode_paiement: 'virement', idempotency_key: cle });

  it.each([
    ['tout le reste dû (le double clic habituel)', 10000],
    ['une partie', 4000],
  ])('%s : un seul paiement, les autres envois répondent 200 « déjà enregistré » (avant : 422 ou 500)', async (_cas, montant) => {
    const factureId = await facture(10000);
    const cle = `L2-PAI-${suffix}-${montant}`;
    const reponses = await Promise.all([1, 2, 3, 4].map(() => payer(factureId, montant, cle)));

    const statuts = reponses.map((r) => r.status).sort();
    expect(statuts, JSON.stringify(reponses.map((r) => r.body))).toEqual([200, 200, 200, 201]);
    for (const r of reponses.filter((x) => x.status === 200)) {
      expect(r.body.data.idempotent).toBe(true);
      expect(r.body.message).toBe('Ce paiement a déjà été enregistré.');
    }
    const { rows } = await pool.query('SELECT montant::float FROM paiements WHERE idempotency_key = $1', [cle]);
    expect(rows).toEqual([{ montant }]);
    const { rows: [f] } = await pool.query('SELECT montant_paye::float FROM factures WHERE id = $1', [factureId]);
    expect(f.montant_paye).toBe(montant);
  });

  it('la clé écrite au même moment par un autre chemin : le paiement existant, jamais un 500', async () => {
    const factureId = await facture(10000);
    const autre = await facture(10000);
    const cle = `L2-PAI-AUTRE-${suffix}`;
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query(
        `INSERT INTO paiements (facture_id, montant, methode_paiement, date_paiement, idempotency_key, source)
         VALUES ($1, 2000, 'virement', CURRENT_TIMESTAMP, $2, 'direct')`,
        [autre, cle]
      );
      const envoi = payer(factureId, 3000, cle).then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await conn.query('COMMIT');
      const res = await envoi;
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.idempotent).toBe(true);
      expect(Number(res.body.data.facture_id)).toBe(autre);
    } finally {
      conn.release();
    }
    const { rows } = await pool.query('SELECT facture_id FROM paiements WHERE idempotency_key = $1', [cle]);
    expect(rows).toHaveLength(1);
  });
});

describe('Lot 2 — erreurs propres : facturation d’un bon, PDF introuvable', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('une panne pendant la facturation d’un bon : 500 « Erreur serveur », sans le texte PostgreSQL (avant : 400 brut)', async () => {
    const panne = Object.assign(
      new Error('insert or update on table "factures" violates foreign key constraint "factures_tiers_id_fkey"'),
      { code: '23503', severity: 'ERROR' }
    );
    vi.spyOn(BonLivraisonService.prototype, 'convertToFacture').mockRejectedValueOnce(panne);
    const res = await request(app).post('/api/bons-livraison/123/convert').set(auth());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, error: 'Erreur serveur' });
  });

  it('un refus métier pendant la facturation garde son statut et son message', async () => {
    const res = await request(app).post('/api/bons-livraison/2000000000/convert').set(auth());
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe('Bon de livraison introuvable.');
  });

  it.each([
    ['/api/devis/2000000000/pdf', 'Devis introuvable'],
    ['/api/bons-livraison/2000000000/pdf', 'Bon de livraison introuvable'],
    ['/api/factures/2000000000/pdf', 'Facture introuvable'],
    ['/api/avoirs/2000000000/pdf', 'Avoir introuvable'],
    ['/api/payroll/payslips/2000000000/pdf', 'Bulletin introuvable'],
  ])('%s : 404 « %s » (avant : 500)', async (url, message) => {
    const res = await request(app).get(url).set(auth());
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: message });
  });
});
