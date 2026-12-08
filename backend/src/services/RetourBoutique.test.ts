import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import creditNoteService from './CreditNoteService';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

const factureService = new FactureService();

/**
 * Lot 05-C/1 — l'article rendu rentre dans la boutique où le client le
 * rapporte, et l'argent sort du tiroir de cette boutique (fiche 05, B5).
 *
 * Avant le lot : vendu à MAG-2, rapporté à MAG-1, l'article rentrait à MAG-2
 * (l'emplacement de la facture) et l'avoir du retour prenait la boutique de la
 * facture — les espèces sortaient du tiroir de MAG-2, que le gérant de MAG-1
 * n'avait pas devant lui.
 */
describe('Retours : la boutique où le client rapporte l’article (lot 05-C/1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  let ici: number; // la boutique où le client revient (MAG-1)
  let iciNom: string;
  let vente: number; // la boutique de la vente (MAG-2)
  let depot: number;
  let fermee: number; // une boutique désactivée
  let tiersId: number;
  let produitId: number;
  const factureIds: number[] = [];
  const produitIds: number[] = [];
  const locationIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function emplacement(nom: string, type: 'magasin' | 'depot', actif = true): Promise<number> {
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, $3, $4) RETURNING id`,
      [`T5C${locationIds.length}-${suffix}`.slice(0, 20), nom, type, actif]
    );
    locationIds.push(loc.id);
    return loc.id;
  }

  async function stockA(produit: number, location: number): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produit, location]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  }

  /** Une vente payée, à la boutique `location`, de `quantite` × 5 000 F. */
  async function ventePayee(produit: number, location: number, quantite: number) {
    const f = await factureService.create({
      tiers_id: tiersId,
      location_id: location,
      lignes: [{ produit_id: produit, quantite, prix_unitaire: 5000 }],
    });
    factureIds.push(f.id);
    await pool.query(
      `INSERT INTO paiements (facture_id, montant, methode_paiement, date_paiement, reference)
       VALUES ($1, $2, 'virement', CURRENT_TIMESTAMP, $3)`,
      [f.id, 5000 * quantite, `VIR-05C-${suffix}-${f.id}`]
    );
    const { rows: [ligne] } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'facture' AND document_id = $1 ORDER BY id LIMIT 1`,
      [f.id]
    );
    return { factureId: f.id as number, ligneId: ligne.id as number };
  }

  const retourner = (factureId: number, ligneId: number, extra: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/retours')
      .set(auth())
      .send({
        client_id: tiersId,
        lignes: [{ facture_id: factureId, document_ligne_id: ligneId, quantite: 1, raison: 'Test 05-C/1' }],
        ...extra,
      });

  const statut = (retourId: number, s: 'traite' | 'annule') =>
    request(app).put(`/api/retours/${retourId}/statut`).set(auth()).send({ statut: s });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    iciNom = `MAG-1 05-C ${suffix}`;
    ici = await emplacement(iciNom, 'magasin');
    vente = await emplacement(`MAG-2 05-C ${suffix}`, 'magasin');
    depot = await emplacement(`Dépôt 05-C ${suffix}`, 'depot');
    fermee = await emplacement(`Boutique fermée 05-C ${suffix}`, 'magasin', false);
    tiersId = await TestDB.createTestClient({ nom: `Client 05-C ${suffix}` });
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-05C-${suffix}`, prix_vente: 5000, stock: 0 });
    produitIds.push(produitId);
    await costedStockIn(pool, { produitId, locationId: vente, quantite: 10, unitCost: 2000 });
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
      await pool.query('UPDATE factures_avoir SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [avoirIds]);
      await pool.query('UPDATE factures SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite (caisse et audit en ajout seul)
    } finally {
      await pool.end();
    }
  });

  it('B5 : vendu à MAG-2, rapporté à MAG-1 — l’article rentre à MAG-1, l’avoir est à MAG-1, les espèces sortent du tiroir de MAG-1', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, vente, 3);
    expect(await stockA(produitId, vente)).toBe(7);

    const cree = await retourner(factureId, ligneId, { location_id: ici });
    expect(cree.status).toBe(201);
    const retourId = cree.body.data.id;
    const lu = await request(app).get(`/api/retours/${retourId}`).set(auth());
    expect(lu.body.data).toMatchObject({ location_id: ici, boutique_nom: iciNom });

    expect((await statut(retourId, 'traite')).status).toBe(200);
    expect(await stockA(produitId, ici)).toBe(1);
    expect(await stockA(produitId, vente)).toBe(7);
    const { rows: [mvt] } = await pool.query(
      `SELECT location_id, quantite, valeur::float8 AS valeur FROM mouvements_stock
        WHERE type_mouvement = 'retour' AND produit_id = $1 ORDER BY id DESC LIMIT 1`,
      [produitId]
    );
    expect(mvt).toMatchObject({ location_id: ici, quantite: 1, valeur: 2000 }); // coût figé de la ligne vendue
    const { rows: [ligne] } = await pool.query('SELECT location_id FROM retour_lignes WHERE retour_id = $1', [retourId]);
    expect(ligne.location_id).toBe(ici);

    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: retourId });
    expect(avoir.status).toBe(201);
    const avoirId = avoir.body.data.avoir_id ?? avoir.body.data.id;
    const { rows: [fa] } = await pool.query('SELECT location_id, total::float8 AS total FROM factures_avoir WHERE id = $1', [avoirId]);
    expect(fa.location_id).toBe(ici);

    const { rows: [magasinIci] } = await pool.query('SELECT id, nom FROM magasins WHERE location_id = $1', [ici]);
    const { rows: [magasinVente] } = await pool.query('SELECT id FROM magasins WHERE location_id = $1', [vente]);
    const fermeIci = await request(app)
      .post(`/api/avoirs/${avoirId}/rembourser`)
      .set(auth())
      .send({ methode_paiement: 'espece', reste_lu: fa.total });
    expect(fermeIci.status).toBe(409);
    expect(fermeIci.body).toMatchObject({ code: 'CAISSE_FERMEE', magasin_id: magasinIci.id, magasin_nom: magasinIci.nom });

    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinIci.id, fond_initial: 50000 });
    expect(ouverture.status).toBeLessThan(300);
    const sessionIci = (ouverture.body.data ?? ouverture.body).id;
    const rembourse = await request(app)
      .post(`/api/avoirs/${avoirId}/rembourser`)
      .set(auth())
      .send({ methode_paiement: 'espece', reste_lu: fa.total });
    expect(rembourse.status).toBe(201);
    expect(rembourse.body.data.session_caisse_id).toBe(sessionIci);
    const { rows: [sortie] } = await pool.query(
      'SELECT session_caisse_id, type, montant::float8 AS montant FROM mouvements_caisse WHERE id = $1',
      [rembourse.body.data.mouvement_caisse_id]
    );
    expect(sortie).toMatchObject({ session_caisse_id: sessionIci, type: 'decaissement', montant: 5000 });
    const { rows: tiroirVente } = await pool.query(
      `SELECT mc.id FROM mouvements_caisse mc JOIN sessions_caisse s ON s.id = mc.session_caisse_id
        WHERE s.magasin_id = $1 AND mc.reference_type = 'avoir' AND mc.reference_id = $2`,
      [magasinVente.id, avoirId]
    );
    expect(tiroirVente).toHaveLength(0);

    // L'avoir manuel d'un retour suit la boutique du retour, même quand
    // l'écran envoie celle de la facture.
    const second = await retourner(factureId, ligneId, { location_id: ici });
    expect(second.status).toBe(201);
    expect((await statut(second.body.data.id, 'traite')).status).toBe(200);
    const manuel = await creditNoteService.createManual({
      tiers_id: tiersId,
      facture_origine_id: factureId,
      retour_id: second.body.data.id,
      avoir_type: 'retour',
      lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 5000 }],
      location_id: vente,
      cree_par: adminId,
    });
    const { rows: [faManuel] } = await pool.query('SELECT location_id FROM factures_avoir WHERE id = $1', [manuel.avoir_id]);
    expect(faManuel.location_id).toBe(ici);
  });

  it('sans boutique choisie : la boutique par défaut de l’utilisateur, sinon celle de la vente', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, vente, 1);
    const cree = await retourner(factureId, ligneId);
    expect(cree.status).toBe(201);
    const { rows: defaut } = await pool.query(
      `SELECT ulr.location_id FROM user_location_roles ulr JOIN stock_locations sl ON sl.id = ulr.location_id
        WHERE ulr.utilisateur_id = $1 AND ulr.est_defaut AND sl.actif AND sl.location_type = 'magasin'`,
      [adminId]
    );
    const { rows: [r] } = await pool.query('SELECT location_id FROM retours WHERE id = $1', [cree.body.data.id]);
    expect(r.location_id).toBe(defaut[0]?.location_id ?? vente);
    await statut(cree.body.data.id, 'annule');
  });

  it('un retour se fait dans une boutique active : dépôt, boutique désactivée ou inconnue → 422, rien n’est écrit', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, vente, 1);
    const { rows: [avant] } = await pool.query('SELECT count(*)::int AS n FROM retours WHERE tiers_id = $1', [tiersId]);
    for (const lieu of [depot, fermee, 999999]) {
      const res = await retourner(factureId, ligneId, { location_id: lieu });
      expect(res.status, String(lieu)).toBe(422);
      expect(res.body.code).toBe('RETOUR_HORS_BOUTIQUE');
      expect(res.body.error).toBe('Un retour se fait dans une boutique : choisissez la boutique où le client rapporte l’article.');
    }
    const invalide = await retourner(factureId, ligneId, { location_id: 'abc' });
    expect(invalide.status).toBe(400);
    const { rows: [apres] } = await pool.query('SELECT count(*)::int AS n FROM retours WHERE tiers_id = $1', [tiersId]);
    expect(apres.n).toBe(avant.n);
  });

  it('annuler un retour approuvé reprend l’article là où il est rentré, pas à la boutique de la vente', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, vente, 1);
    const venteAvant = await stockA(produitId, vente);
    const iciAvant = await stockA(produitId, ici);
    const cree = await retourner(factureId, ligneId, { location_id: ici });
    expect((await statut(cree.body.data.id, 'traite')).status).toBe(200);
    expect(await stockA(produitId, ici)).toBe(iciAvant + 1);
    expect((await statut(cree.body.data.id, 'annule')).status).toBe(200);
    expect(await stockA(produitId, ici)).toBe(iciAvant);
    expect(await stockA(produitId, vente)).toBe(venteAvant);
    const { rows: [annulation] } = await pool.query(
      `SELECT location_id, quantite FROM mouvements_stock WHERE reference_liee = $1`,
      [`RET-ANNUL-${cree.body.data.id}`]
    );
    expect(annulation).toMatchObject({ location_id: ici, quantite: -1 });
  });

  it('une boutique désactivée entre la création et l’approbation : 422, rien ne bouge', async () => {
    const autre = await emplacement(`MAG-3 05-C ${suffix}`, 'magasin');
    const { factureId, ligneId } = await ventePayee(produitId, vente, 1);
    const cree = await retourner(factureId, ligneId, { location_id: autre });
    expect(cree.status).toBe(201);
    await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [autre]);
    const res = await statut(cree.body.data.id, 'traite');
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('RETOUR_EMPLACEMENT_INACTIF');
    expect(await stockA(produitId, autre)).toBe(0);
    const { rows: [r] } = await pool.query('SELECT statut FROM retours WHERE id = $1', [cree.body.data.id]);
    expect(r.statut).toBe('en_attente');
  });

  it('D9 : produit à 0, « Ajuster +8 », vente de 1, retour de 1 → 8 (le retour n’efface plus de stock)', async () => {
    const p = await TestDB.createTestProduct({ reference: `TEST-REF-05C-D9-${suffix}`, prix_vente: 5000, stock: 0 });
    produitIds.push(p);
    const ajuste = await request(app)
      .patch(`/api/produits/${p}/stock`)
      .set(auth())
      .send({ quantite: 8, location_id: ici, motif_code: 'erreur', raison: 'Test D9' });
    expect(ajuste.status).toBe(200);
    const { factureId, ligneId } = await ventePayee(p, ici, 1);
    expect(await stockA(p, ici)).toBe(7);
    const cree = await retourner(factureId, ligneId, { location_id: ici });
    expect((await statut(cree.body.data.id, 'traite')).status).toBe(200);
    expect(await stockA(p, ici)).toBe(8);
    const { rows: [prod] } = await pool.query('SELECT stock FROM produits WHERE id = $1', [p]);
    expect(Number(prod.stock)).toBe(8);
  });
});
