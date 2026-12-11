import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { reportingService } from './ReportingService';
import { produitService } from './ProduitService';
import { NotificationService } from './NotificationService';
import { exigerBoutiqueDeVente } from './StockMagasinService';
import { userLocationIds } from '../middleware/permissions';
import { TestDB } from '../test/helpers';

const factureService = new FactureService();

/**
 * Lot 05-C/2 — l'article rendu défectueux ne repart pas en rayon (fiche 05,
 * D8). Chaque boutique a son emplacement « Défectueux » : il naît avec elle,
 * son stock ne se vend pas, ne compte ni dans les alertes ni dans la valeur
 * vendable ; une ligne de retour « défectueuse » y rentre à l'approbation.
 *
 * Avant le lot : un ordinateur rendu en panne rentrait dans le stock vendable
 * (« 3 cartons abîmés » : 136 → 139 en vente).
 */
describe('Retours : l’article défectueux va dans le Défectueux de la boutique (lot 05-C/2)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  let ici: number;
  let iciNom: string;
  let defIci: number;
  let tiersId: number;
  let produitId: number;
  const factureIds: number[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function boutique(nom: string, code: string): Promise<{ id: number; defectueux: number }> {
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type) VALUES ($1, $2, 'magasin') RETURNING id`,
      [code.slice(0, 16), nom]
    );
    const { rows: [def] } = await pool.query(
      `SELECT id FROM stock_locations WHERE boutique_id = $1 AND location_type = 'defectueux'`,
      [loc.id]
    );
    return { id: loc.id, defectueux: def?.id };
  }

  async function stockA(produit: number, location: number): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produit, location]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  }

  async function stockProduit(produit: number): Promise<number> {
    const { rows: [p] } = await pool.query('SELECT stock FROM produits WHERE id = $1', [produit]);
    return Number(p.stock);
  }

  async function valeurs(): Promise<{ vendable: number; defectueux: number }> {
    const { rows: [v] } = await pool.query(
      'SELECT valeur_stock_au_cout()::float8 AS vendable, valeur_stock_defectueux()::float8 AS defectueux'
    );
    return v;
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
      [f.id, 5000 * quantite, `VIR-05C2-${suffix}-${f.id}`]
    );
    const { rows: [ligne] } = await pool.query(
      `SELECT id FROM document_lignes WHERE document_type = 'facture' AND document_id = $1 ORDER BY id LIMIT 1`,
      [f.id]
    );
    return { factureId: f.id as number, ligneId: ligne.id as number };
  }

  const retourner = (factureId: number, lignes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/retours')
      .set(auth())
      .send({
        client_id: tiersId,
        location_id: ici,
        lignes: lignes.map((l) => ({ facture_id: factureId, raison: 'Test 05-C/2', ...l })),
        ...extra,
      });

  const statut = (retourId: number, s: 'traite' | 'annule') =>
    request(app).put(`/api/retours/${retourId}/statut`).set(auth()).send({ statut: s });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    iciNom = `Boutique 05-C2 ${suffix}`;
    const b = await boutique(iciNom, `T5C2-${suffix}`);
    ici = b.id;
    defIci = b.defectueux;
    tiersId = await TestDB.createTestClient({ nom: `Client 05-C2 ${suffix}` });
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-${suffix}`, prix_vente: 5000, stock: 0 });
    await costedStockIn(pool, { produitId, locationId: ici, quantite: 10, unitCost: 2000 });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    try {
      // Les suites suivantes désactivent les boutiques des autres (VendreChezSoi,
      // « un seul magasin actif ») : une boutique dont le Défectueux garde des
      // articles refuse de se désactiver (trigger 140). On sort ce qui y reste,
      // comme à l'écran, puis on désactive la boutique de test.
      const { rows: restes } = await pool.query(
        'SELECT produit_id, quantite FROM stock_par_location WHERE location_id = $1 AND quantite > 0',
        [defIci]
      );
      for (const r of restes) {
        await request(app)
          .patch(`/api/produits/${r.produit_id}/stock`)
          .set(auth())
          .send({ quantite: -Number(r.quantite), location_id: defIci, motif_code: 'casse', raison: 'Nettoyage test 05-C2' });
      }
      await request(app).delete(`/api/stock-locations/${ici}`).set(auth());
    } catch {
      // idem : le nettoyage ne fait jamais échouer la suite
    }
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

  it('une boutique naît avec son Défectueux : même adresse, nom « Défectueux · … », jamais principal, sans caisse', async () => {
    expect(defIci).toBeTruthy();
    const { rows: [def] } = await pool.query('SELECT * FROM stock_locations WHERE id = $1', [defIci]);
    expect(def).toMatchObject({
      nom: `Défectueux · ${iciNom}`,
      location_type: 'defectueux',
      boutique_id: ici,
      actif: true,
      est_principal: false,
    });
    const { rows: caisses } = await pool.query('SELECT id FROM magasins WHERE location_id = $1', [defIci]);
    expect(caisses).toHaveLength(0);
    // Un seul par boutique, jamais principal.
    await expect(
      pool.query(`INSERT INTO stock_locations (code, nom, location_type, boutique_id) VALUES ($1, 'x', 'defectueux', $2)`, [
        `DX-${suffix}`.slice(0, 20),
        ici,
      ])
    ).rejects.toThrow();
    await expect(pool.query('UPDATE stock_locations SET est_principal = true WHERE id = $1', [defIci])).rejects.toThrow();
  });

  it('fiche 05-C : 3 cartons abîmés rendus → le stock vendable ne bouge pas, le Défectueux prend +3 au coût figé', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, ici, 3);
    expect(await stockA(produitId, ici)).toBe(7);
    expect(await stockProduit(produitId)).toBe(7);

    const cree = await retourner(factureId, [{ document_ligne_id: ligneId, quantite: 3, etat: 'defectueux' }]);
    expect(cree.status).toBe(201);
    expect(cree.body.data.total).toBe(15000); // le client est remboursé quel que soit l'état
    const retourId = cree.body.data.id;
    const lu = await request(app).get(`/api/retours/${retourId}`).set(auth());
    expect(lu.body.data.lignes[0]).toMatchObject({ etat: 'defectueux', quantite: 3 });
    // La liste dit combien d'articles défectueux l'approbation rangera à part.
    const enAttente = await request(app).get('/api/retours?statut=en_attente&limit=50').set(auth());
    expect(enAttente.body.data.find((r: { id: number }) => r.id === retourId)).toMatchObject({ articles: 3, articles_defectueux: 3 });

    const avant = await valeurs();
    expect((await statut(retourId, 'traite')).status).toBe(200);
    expect(await stockA(produitId, ici)).toBe(7);
    expect(await stockA(produitId, defIci)).toBe(3);
    expect(await stockProduit(produitId)).toBe(7); // le stock vendable, affiché partout
    const { rows: [mvt] } = await pool.query(
      `SELECT location_id, quantite, valeur::float8 AS valeur FROM mouvements_stock
        WHERE type_mouvement = 'retour' AND produit_id = $1 ORDER BY id DESC LIMIT 1`,
      [produitId]
    );
    expect(mvt).toMatchObject({ location_id: defIci, quantite: 3, valeur: 6000 });
    const apres = await valeurs();
    expect(apres.vendable).toBeCloseTo(avant.vendable, 2);
    expect(apres.defectueux).toBeCloseTo(avant.defectueux + 6000, 2);
    const { rows: [seul] } = await pool.query('SELECT valeur_stock_au_cout($1)::float8 AS v', [defIci]);
    expect(seul.v).toBe(6000);

    const relu = await request(app).get(`/api/retours/${retourId}`).set(auth());
    expect(relu.body.data.lignes[0]).toMatchObject({ location_id: defIci, emplacement_nom: `Défectueux · ${iciNom}` });

    // La liste des produits, le réapprovisionnement et « où est le stock »
    // lisent le stock vendable ; filtrée sur le Défectueux, la liste le montre.
    const liste = await produitService.getAll(`TEST-REF-05C2-${suffix}`);
    expect(Number(liste.data.find((p: { id: number }) => p.id === produitId)?.stock)).toBe(7);
    const filtree = await produitService.getAll(`TEST-REF-05C2-${suffix}`, undefined, false, undefined, defIci);
    expect(Number(filtree.data.find((p: { id: number }) => p.id === produitId)?.stock)).toBe(3);
    const ou = await produitService.getStockParEmplacement(produitId);
    expect(ou.map((l) => l.location_id)).toEqual([ici]);
    await pool.query('UPDATE produits SET stock_min = 8 WHERE id = $1', [produitId]);
    const reappro = await produitService.getReorderSuggestions();
    expect(reappro.find((r: { produit_id: number }) => r.produit_id === produitId)?.stock).toBe(7);
    await pool.query('UPDATE produits SET stock_min = 0 WHERE id = $1', [produitId]);

    // L'avoir et son remboursement restent à la boutique du retour.
    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: retourId });
    expect(avoir.status).toBe(201);
    const avoirId = avoir.body.data.avoir_id ?? avoir.body.data.id;
    const { rows: [fa] } = await pool.query('SELECT location_id, total::float8 AS total FROM factures_avoir WHERE id = $1', [avoirId]);
    expect(fa).toMatchObject({ location_id: ici, total: 15000 });
  });

  it('un même article vendu, rendu 2 en bon état et 1 défectueux : la somme rendue est celle des 3, chacun à sa place', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, ici, 3);
    const iciAvant = await stockA(produitId, ici);
    const defAvant = await stockA(produitId, defIci);
    const cree = await retourner(factureId, [
      { document_ligne_id: ligneId, quantite: 2, etat: 'revendable' },
      { document_ligne_id: ligneId, quantite: 1, etat: 'defectueux' },
    ]);
    expect(cree.status).toBe(201);
    expect(cree.body.data.total).toBe(15000);
    expect((await statut(cree.body.data.id, 'traite')).status).toBe(200);
    expect(await stockA(produitId, ici)).toBe(iciAvant + 2);
    expect(await stockA(produitId, defIci)).toBe(defAvant + 1);
    const { rows } = await pool.query('SELECT etat, location_id, quantite FROM retour_lignes WHERE retour_id = $1 ORDER BY id', [
      cree.body.data.id,
    ]);
    expect(rows).toEqual([
      { etat: 'revendable', location_id: ici, quantite: 2 },
      { etat: 'defectueux', location_id: defIci, quantite: 1 },
    ]);
    // Sans état : remis en rayon (comme avant le lot) ; un état inconnu est refusé.
    const { factureId: f2, ligneId: l2 } = await ventePayee(produitId, ici, 1);
    const inconnu = await retourner(f2, [{ document_ligne_id: l2, quantite: 1, etat: 'casse' }]);
    expect(inconnu.status).toBe(400);
  });

  it('15-D : vendu, rendu défectueux, avoir, puis passé en perte — chiffre d’affaires et marge reviennent, la perte compte une fois', async () => {
    const p = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-P-${suffix}`, prix_vente: 5000, stock: 0 });
    await costedStockIn(pool, { produitId: p, locationId: ici, quantite: 2, unitCost: 2000 });
    const { factureId, ligneId } = await ventePayee(p, ici, 1);
    const cree = await retourner(factureId, [{ document_ligne_id: ligneId, quantite: 1, etat: 'defectueux' }]);
    expect((await statut(cree.body.data.id, 'traite')).status).toBe(200);
    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: cree.body.data.id });
    expect(avoir.status).toBe(201);
    await request(app)
      .patch(`/api/avoirs/${avoir.body.data.avoir_id ?? avoir.body.data.id}/statut`)
      .set(auth())
      .send({ statut: 'valide' });

    const { rows: [net] } = await pool.query(
      `SELECT COALESCE(SUM(montant), 0)::float8 AS montant, COALESCE(SUM(cout), 0)::float8 AS cout,
              COALESCE(SUM(quantite), 0)::float8 AS quantite
         FROM ventes_nettes WHERE produit_id = $1`,
      [p]
    );
    expect(net).toEqual({ montant: 0, cout: 0, quantite: 0 }); // vente et avoir s'annulent
    expect(await stockA(p, ici)).toBe(1);
    expect(await stockA(p, defIci)).toBe(1);

    const perte = await request(app)
      .patch(`/api/produits/${p}/stock`)
      .set(auth())
      .send({ quantite: -1, location_id: defIci, motif_code: 'casse', raison: 'Écran cassé, irréparable' });
    expect(perte.status).toBe(200);
    expect(await stockA(p, defIci)).toBe(0);
    expect(await stockA(p, ici)).toBe(1);

    const { rows: [jour] } = await pool.query('SELECT CURRENT_DATE::text AS d');
    const rapport = await reportingService.getPertes(jour.d, jour.d, defIci);
    const ligne = rapport.par_produit.find((l) => l.produit_id === p);
    expect(ligne).toMatchObject({ manquants: -2000, quantite_manquante: 1, net: -2000 }); // manquants signés, comme 12-F
    // Une seule sortie, au coût figé du retour ; le retour lui-même n'est pas une perte.
    const { rows: pertes } = await pool.query(
      `SELECT location_id, valeur::float8 AS valeur FROM mouvements_stock
        WHERE produit_id = $1 AND motif_code IS NOT NULL`,
      [p]
    );
    expect(pertes).toEqual([{ location_id: defIci, valeur: -2000 }]);
    expect(rapport.totaux).toMatchObject({ manquants: -2000, net: -2000 });
  });

  it('l’article défectueux sort par une perte saisie comme à l’écran (« Ajuster le stock », casse)', async () => {
    const p = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-E-${suffix}`, prix_vente: 5000, stock: 0 });
    await costedStockIn(pool, { produitId: p, locationId: defIci, quantite: 2, unitCost: 1500 });
    // Le corps que la fenêtre de l'Inventaire envoie pour « Retirer » avec un motif de sortie.
    const res = await request(app)
      .post(`/api/produits/${p}/mouvements`)
      .set(auth())
      .send({ type_mouvement: 'perte', quantite: -1, location_id: defIci, motif_code: 'casse', raison: 'Irréparable' });
    expect(res.status).toBeLessThan(300);
    expect(await stockA(p, defIci)).toBe(1);
    expect(await stockProduit(p)).toBe(0); // le stock vendable n'a jamais compté le Défectueux
    const { rows: mouvements } = await pool.query(
      `SELECT type_mouvement, motif_code, valeur::float8 AS valeur FROM mouvements_stock
        WHERE produit_id = $1 AND location_id = $2 AND motif_code IS NOT NULL`,
      [p, defIci]
    );
    expect(mouvements).toEqual([{ type_mouvement: 'perte', motif_code: 'casse', valeur: -1500 }]);
  });

  it('annuler un retour défectueux approuvé reprend l’article dans le Défectueux', async () => {
    const { factureId, ligneId } = await ventePayee(produitId, ici, 1);
    const iciAvant = await stockA(produitId, ici);
    const defAvant = await stockA(produitId, defIci);
    const cree = await retourner(factureId, [{ document_ligne_id: ligneId, quantite: 1, etat: 'defectueux' }]);
    expect((await statut(cree.body.data.id, 'traite')).status).toBe(200);
    expect(await stockA(produitId, defIci)).toBe(defAvant + 1);
    expect((await statut(cree.body.data.id, 'annule')).status).toBe(200);
    expect(await stockA(produitId, defIci)).toBe(defAvant);
    expect(await stockA(produitId, ici)).toBe(iciAvant);
  });

  it('le Défectueux ne se vend pas, ne se gère pas à la main, et retient la désactivation de sa boutique', async () => {
    // Pas de vente depuis le Défectueux (bons de livraison et devis par la même garde, factures par le type).
    await expect(exigerBoutiqueDeVente(adminId, defIci)).rejects.toMatchObject({ statusCode: 422, code: 'EMPLACEMENT_DEFECTUEUX' });
    await expect(
      factureService.create({ tiers_id: tiersId, location_id: defIci, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 5000 }] })
    ).rejects.toMatchObject({ statusCode: 422 });

    // Caché des listes d'emplacements, sauf demande ; ni modifié ni désactivé à la main.
    const liste = await request(app).get('/api/stock-locations').set(auth());
    expect(liste.body.data.some((l: { id: number }) => l.id === defIci)).toBe(false);
    const avec = await request(app).get('/api/stock-locations?inclure_defectueux=true').set(auth());
    expect(avec.body.data.find((l: { id: number }) => l.id === defIci)).toMatchObject({ boutique_id: ici, location_type: 'defectueux' });
    const renomme = await request(app).put(`/api/stock-locations/${defIci}`).set(auth()).send({ nom: 'Autre nom' });
    expect(renomme.status).toBe(409);
    expect(renomme.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
    const desactive = await request(app).delete(`/api/stock-locations/${defIci}`).set(auth());
    expect(desactive.status).toBe(409);
    expect(desactive.body.code).toBe('EMPLACEMENT_DEFECTUEUX');

    // Il suit le nom de sa boutique, et l'administrateur n'y « travaille » pas.
    const autre = await boutique(`Annexe 05-C2 ${suffix}`, `T5C2A-${suffix}`);
    const nomme = await request(app).put(`/api/stock-locations/${autre.id}`).set(auth()).send({ nom: `Annexe renommée ${suffix}` });
    expect(nomme.status).toBe(200);
    const { rows: [def] } = await pool.query('SELECT nom FROM stock_locations WHERE id = $1', [autre.defectueux]);
    expect(def.nom).toBe(`Défectueux · Annexe renommée ${suffix}`);
    expect(await userLocationIds({ id: adminId, role: 'admin' })).not.toContain(autre.defectueux);

    // Une boutique dont le Défectueux contient des articles ne se désactive pas.
    await costedStockIn(pool, { produitId, locationId: autre.defectueux, quantite: 1, unitCost: 2000 });
    const refus = await request(app).delete(`/api/stock-locations/${autre.id}`).set(auth());
    expect(refus.status).toBe(409);
    expect(refus.body.error).toBe(
      `Le Défectueux de « Annexe renommée ${suffix} » contient encore des articles : sortez-les du stock avant de désactiver la boutique.`
    );
    const sortie = await request(app)
      .patch(`/api/produits/${produitId}/stock`)
      .set(auth())
      .send({ quantite: -1, location_id: autre.defectueux, motif_code: 'casse', raison: 'Test 05-C2' });
    expect(sortie.status).toBe(200);
    const ok = await request(app).delete(`/api/stock-locations/${autre.id}`).set(auth());
    expect(ok.status).toBe(200);
    const { rows: [inactif] } = await pool.query('SELECT actif FROM stock_locations WHERE id = $1', [autre.defectueux]);
    expect(inactif.actif).toBe(false);
  });

  it('on n’affecte personne au Défectueux', async () => {
    // Un compte jetable : une régression écrirait ses affectations, jamais celles de l'admin
    // (l'admin rattaché à cette boutique ferait vendre les autres suites depuis elle).
    const { rows: [vendeur] } = await pool.query(
      `INSERT INTO utilisateurs (username, password_hash, nom_complet, role_id, actif)
       VALUES ($1, 'x', 'Vendeur 05-C2', (SELECT id FROM roles WHERE nom = 'magasin_staff' LIMIT 1), true)
       RETURNING id`,
      [`t5c2${suffix}`.slice(0, 30)]
    );
    const res = await request(app)
      .put(`/api/admin/users/${vendeur.id}`)
      .set(auth())
      .send({ location_ids: [ici, defIci] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
    const { rows } = await pool.query('SELECT location_id FROM user_location_roles WHERE utilisateur_id = $1', [vendeur.id]);
    expect(rows).toHaveLength(0);
  });

  it('filtré sur le Défectueux, l’inventaire ne liste que ce qu’il contient, sans « Stock bas »', async () => {
    const absent = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-B-${suffix}`, prix_vente: 5000, stock: 0 });
    const range = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-C-${suffix}`, prix_vente: 5000, stock: 0 });
    await pool.query('UPDATE produits SET stock_min = 5 WHERE id = $1', [range]);
    await costedStockIn(pool, { produitId: range, locationId: defIci, quantite: 2, unitCost: 1000 });
    const ids = (res: request.Response) => (res.body.data as Array<{ id: number }>).map((r) => r.id).sort((a, b) => a - b);

    const liste = await request(app).get(`/api/produits?location_id=${defIci}&limit=1000&search=05C2`).set(auth());
    expect(liste.status).toBe(200);
    expect(ids(liste)).toContain(range);
    expect(ids(liste)).not.toContain(absent); // le catalogue n'y est pas en « Non stocké ici »
    expect(liste.body.pagination.total).toBe(liste.body.data.length);
    const rangeLu = liste.body.data.find((r: { id: number }) => r.id === range);
    expect(rangeLu).toMatchObject({ stock: 2, stocke_ici: true });

    // Un minimum n'a pas de sens pour un stock qui ne se vend pas : le filtre ne retire ni n'ajoute rien.
    const bas = await request(app).get(`/api/produits?location_id=${defIci}&low_stock=true&limit=1000&search=05C2`).set(auth());
    expect(bas.status).toBe(200);
    expect(ids(bas)).toEqual(ids(liste));

    // Une boutique garde tout le catalogue, « Non stocké ici » compris.
    const boutiqueListe = await request(app).get(`/api/produits?location_id=${ici}&limit=1000&search=05C2`).set(auth());
    expect(ids(boutiqueListe)).toContain(absent);
  });

  it('un produit neuf ne range pas son stock initial dans le Défectueux', async () => {
    const reference = `TEST-REF-05C2-D-${suffix}`;
    const res = await request(app)
      .post('/api/produits')
      .set(auth())
      .send({ reference, nom: 'Produit 05-C/2', prix_vente: 5000, prix_achat: 1000, initial_stock: 3, location_id: defIci });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
    const { rows } = await pool.query('SELECT id FROM produits WHERE reference = $1', [reference]);
    expect(rows).toHaveLength(0);
  });

  it('l’alerte de stock bas après une vente compte le stock vendable, pas le Défectueux', async () => {
    const p = await TestDB.createTestProduct({ reference: `TEST-REF-05C2-A-${suffix}`, prix_vente: 5000, stock: 0 });
    await pool.query('UPDATE produits SET stock_min = 5 WHERE id = $1', [p]);
    await costedStockIn(pool, { produitId: p, locationId: ici, quantite: 4, unitCost: 1000 });
    await costedStockIn(pool, { produitId: p, locationId: defIci, quantite: 3, unitCost: 1000 });
    const alerte = vi.spyOn(NotificationService, 'lowStockAlert').mockImplementation(() => undefined);
    await NotificationService.checkLowStock([p]);
    expect(alerte).toHaveBeenCalledWith(expect.objectContaining({ id: p, stock: 4 }));
    alerte.mockRestore();
  });
});
