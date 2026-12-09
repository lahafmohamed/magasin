import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

/**
 * Lot 2 — Stock, inventaire et emplacements.
 *
 *  1. Triée sur « Stock » et filtrée sur un emplacement, la liste des produits
 *     suit le stock de cet emplacement (les « 5 stocks bas » d'une boutique ou
 *     d'un dépôt), plus le stock de tous les emplacements.
 *  2. Un produit en route (transfert expédié) ou sur la feuille d'un
 *     inventaire en cours ne se supprime pas (409).
 *  3. Un inventaire tournant refuse un produit d'une autre catégorie (422) :
 *     il n'entre plus dans la feuille, « Les sortir du stock » ne le vide plus.
 *  4. Créer et modifier un emplacement est tracé au nom de l'utilisateur
 *     connecté, avec les seuls champs changés (la modification n'était jamais
 *     tracée : l'objet de la requête partait dans les valeurs).
 *  5. Un « Défectueux » n'envoie ni ne reçoit de transfert (422) ; la liste des
 *     transferts borne page et limite (`limit=-1` finissait en 500).
 */
describe('Lot 2 — stock, inventaire et emplacements', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const produitIds: number[] = [];
  const inventaireIds: number[] = [];
  let numeroEmplacement = 0;

  const emplacement = async (type: 'magasin' | 'depot', nom: string): Promise<number> => {
    numeroEmplacement += 1;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, $3, true) RETURNING id`,
      [`L2-${numeroEmplacement}-${suffix}`.slice(0, 20), `${nom} ${suffix}`, type]
    );
    return Number(rows[0].id);
  };

  /** Un produit (stock minimum 5) et son stock par emplacement, au coût de 1 000. */
  const produit = async (
    nom: string,
    stocks: Array<[number, number]> = [],
    categorie: string | null = null
  ): Promise<number> => {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-L2-${suffix}-${produitIds.length}`,
      nom,
      prix_vente: 2000,
      stock: 0,
    });
    produitIds.push(id);
    await pool.query('UPDATE produits SET categorie = $1 WHERE id = $2', [categorie, id]);
    for (const [locationId, quantite] of stocks) {
      await costedStockIn(pool, { produitId: id, locationId, quantite, unitCost: 1000 });
    }
    return id;
  };

  const stockA = async (produitId: number, locationId: number) =>
    Number(
      (
        await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [
          produitId,
          locationId,
        ])
      ).rows[0]?.quantite ?? 0
    );

  const ouvrir = async (locationId: number, categorie?: string) => {
    const res = await request(app)
      .post('/api/inventaires')
      .set(auth())
      .send({ location_id: locationId, ...(categorie ? { categorie } : {}) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    inventaireIds.push(Number(res.body.data.id));
    return res.body.data as { id: number; numero: string };
  };

  const compter = (inventaireId: number, body: Record<string, unknown>) =>
    request(app).post(`/api/inventaires/${inventaireId}/comptages`).set(auth()).send(body);

  const supprimer = (produitId: number) => request(app).delete(`/api/produits/${produitId}`).set(auth());

  const creerTransfert = (source: number, destination: number, produitId: number, quantite: number) =>
    request(app)
      .post('/api/stock-transfers')
      .set(auth())
      .send({
        location_source_id: source,
        location_destination_id: destination,
        lignes: [{ produit_id: produitId, quantite_demandee: quantite }],
      });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = Number(login.body.data.user.id);
  });

  afterAll(async () => {
    await pool.query(`UPDATE inventaires SET statut = 'annule' WHERE id = ANY($1::int[]) AND statut = 'en_cours'`, [
      inventaireIds,
    ]);
    await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[]) AND deleted_at IS NULL', [
      produitIds,
    ]);
    await pool.end();
  });

  it('1. trié sur « Stock » et filtré sur un emplacement : l’ordre suit le stock de cet emplacement', async () => {
    const boutique = await emplacement('magasin', 'Boutique tri');
    const depot = await emplacement('depot', 'Dépôt tri');
    const marque = `Tri${suffix}`;
    // À la boutique 1, 2 et 3 ; tous emplacements 101, 52 et 3 : l'ordre global est l'inverse.
    const souris = await produit(`${marque} Souris`, [[boutique, 1], [depot, 100]]);
    const clavier = await produit(`${marque} Clavier`, [[boutique, 2], [depot, 50]]);
    const cable = await produit(`${marque} Câble`, [[boutique, 3]]);

    // L'appel exact des « 5 stocks bas » du tableau de bord d'une boutique.
    const bas = await request(app)
      .get('/api/produits')
      .query({ low_stock: 'true', location_id: boutique, sort: 'stock', order: 'asc', page: 1, limit: 5 })
      .set(auth());
    expect(bas.status, JSON.stringify(bas.body)).toBe(200);
    expect(bas.body.data.map((p: { id: number }) => p.id)).toEqual([souris, clavier, cable]);
    expect(bas.body.data.map((p: { stock: number }) => p.stock)).toEqual([1, 2, 3]);

    // Décroissant : le plus fourni ICI d'abord (les produits non stockés ici, à 0, après).
    const fournis = await request(app)
      .get('/api/produits')
      .query({ location_id: boutique, sort: 'stock', order: 'desc', limit: 3 })
      .set(auth());
    expect(fournis.status, JSON.stringify(fournis.body)).toBe(200);
    expect(fournis.body.data.map((p: { id: number }) => p.id)).toEqual([cable, clavier, souris]);

    // Au dépôt : 100 et 50, le câble n'y est pas stocké.
    const auDepot = await request(app)
      .get('/api/produits')
      .query({ low_stock: 'false', location_id: depot, sort: 'stock', order: 'desc', limit: 2 })
      .set(auth());
    expect(auDepot.body.data.map((p: { id: number }) => p.id)).toEqual([souris, clavier]);

    // Sans emplacement : le stock de tous les emplacements, comme avant.
    const tous = await request(app)
      .get('/api/produits')
      .query({ search: marque, sort: 'stock', order: 'asc' })
      .set(auth());
    expect(tous.status, JSON.stringify(tous.body)).toBe(200);
    expect(tous.body.data.map((p: { id: number }) => p.id)).toEqual([cable, clavier, souris]);
    expect(tous.body.data.map((p: { stock: number }) => p.stock)).toEqual([3, 52, 101]);
  });

  it('2a. un produit en route dans un transfert expédié ne se supprime pas', async () => {
    const depot = await emplacement('depot', 'Dépôt transit');
    const boutique = await emplacement('magasin', 'Boutique transit');
    const routeur = await produit(`Routeur ${suffix}`, [[depot, 4]]);

    const cree = await creerTransfert(depot, boutique, routeur, 4);
    expect(cree.status, JSON.stringify(cree.body)).toBe(201);
    const transfert = cree.body.data as { id: number; numero_transfer: string };
    const expedie = await request(app).post(`/api/stock-transfers/${transfert.id}/expedier`).set(auth()).send({});
    expect(expedie.status, JSON.stringify(expedie.body)).toBe(200);
    // Tout est parti : aucun emplacement n'en porte, le contrôle « en stock » ne le voit pas.
    const { rows } = await pool.query(
      'SELECT COALESCE(SUM(quantite), 0)::int AS q FROM stock_par_location WHERE produit_id = $1',
      [routeur]
    );
    expect(rows[0].q).toBe(0);

    const refus = await supprimer(routeur);
    expect(refus.status, JSON.stringify(refus.body)).toBe(409);
    expect(refus.body.code).toBe('PRODUIT_EN_TRANSIT');
    expect(refus.body.error).toContain(transfert.numero_transfer);
    expect(refus.body.error).toContain('4 pièces');
    expect((await pool.query('SELECT deleted_at FROM produits WHERE id = $1', [routeur])).rows[0].deleted_at).toBeNull();

    // Revenu au départ puis sorti par une perte : la suppression passe.
    const annule = await request(app).post(`/api/stock-transfers/${transfert.id}/cancel`).set(auth()).send({});
    expect(annule.status, JSON.stringify(annule.body)).toBe(200);
    expect(await stockA(routeur, depot)).toBe(4);
    const perte = await request(app)
      .post(`/api/produits/${routeur}/mouvements`)
      .set(auth())
      .send({ type_mouvement: 'perte', quantite: -4, location_id: depot, motif_code: 'casse', raison: 'Cartons écrasés' });
    expect(perte.status, JSON.stringify(perte.body)).toBe(201);
    const ok = await supprimer(routeur);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('2b. un produit sur la feuille d’un inventaire en cours ne se supprime pas', async () => {
    const depot = await emplacement('depot', 'Dépôt inventaire');
    const onduleur = await produit(`Onduleur ${suffix}`);
    const inv = await ouvrir(depot);

    // Trouvé en rayon pendant le comptage : il entre dans la feuille.
    const trouve = await compter(inv.id, { produit_id: onduleur, quantite: 1, mode: 'ajouter' });
    expect(trouve.status, JSON.stringify(trouve.body)).toBe(200);
    expect(trouve.body.data.ajoutee_a_la_feuille).toBe(true);

    const refus = await supprimer(onduleur);
    expect(refus.status, JSON.stringify(refus.body)).toBe(409);
    expect(refus.body.code).toBe('INVENTAIRE_EN_COURS');
    expect(refus.body.error).toContain(inv.numero);
    expect((await pool.query('SELECT deleted_at FROM produits WHERE id = $1', [onduleur])).rows[0].deleted_at).toBeNull();

    const annule = await request(app).post(`/api/inventaires/${inv.id}/annuler`).set(auth()).send({});
    expect(annule.status, JSON.stringify(annule.body)).toBe(200);
    const ok = await supprimer(onduleur);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('3. inventaire tournant : un produit d’une autre catégorie est refusé et jamais sorti du stock', async () => {
    const boutique = await emplacement('magasin', 'Boutique tournant');
    const categorie = `Huiles L2 ${suffix}`;
    const huile = await produit(`Huile ${suffix}`, [[boutique, 5]], categorie);
    const savon = await produit(`Savon ${suffix}`, [[boutique, 7]], `Savons L2 ${suffix}`);
    const sucre = await produit(`Sucre ${suffix}`, [[boutique, 2]], null);
    const huileTrouvee = await produit(`Huile trouvée ${suffix}`, [], categorie);
    const huileReclassee = await produit(`Huile reclassée ${suffix}`, [[boutique, 3]], categorie);
    const codeSavon = `L2S${suffix}`.replace(/-/g, '');
    await pool.query('UPDATE produits SET code_barre = $1 WHERE id = $2', [codeSavon, savon]);
    const inv = await ouvrir(boutique, categorie);

    // Scanné en rayon, d'une autre catégorie : refusé, en français.
    const scan = await compter(inv.id, { code: codeSavon, quantite: 1, mode: 'ajouter' });
    expect(scan.status, JSON.stringify(scan.body)).toBe(422);
    expect(scan.body.code).toBe('PRODUIT_HORS_CATEGORIE');
    expect(scan.body.error).toContain(`« ${categorie} »`);
    expect(scan.body.error).toContain(`Savons L2 ${suffix}`);
    // Sans catégorie : refusé aussi.
    const saisie = await compter(inv.id, { produit_id: sucre, quantite: 2, mode: 'fixer' });
    expect(saisie.status, JSON.stringify(saisie.body)).toBe(422);
    expect(saisie.body.error).toMatch(/n’a pas de catégorie/);
    const { rows } = await pool.query('SELECT produit_id FROM inventaire_lignes WHERE inventaire_id = $1', [inv.id]);
    const feuille = rows.map((r) => Number(r.produit_id));
    expect(feuille).not.toContain(savon);
    expect(feuille).not.toContain(sucre);

    // De la catégorie, trouvé en rayon : il entre dans la feuille.
    const trouve = await compter(inv.id, { produit_id: huileTrouvee, quantite: 1, mode: 'fixer' });
    expect(trouve.status, JSON.stringify(trouve.body)).toBe(200);
    expect(trouve.body.data.ajoutee_a_la_feuille).toBe(true);
    // Déjà sur la feuille, reclassé depuis l'ouverture : il se compte encore.
    await pool.query('UPDATE produits SET categorie = $1 WHERE id = $2', [`Autre L2 ${suffix}`, huileReclassee]);
    const recompte = await compter(inv.id, { produit_id: huileReclassee, quantite: 3, mode: 'fixer' });
    expect(recompte.status, JSON.stringify(recompte.body)).toBe(200);

    // « Les sortir du stock » : les lignes non comptées de la feuille sortent,
    // le savon et le sucre (jamais entrés dans la feuille) gardent leur stock.
    const valide = await request(app)
      .post(`/api/inventaires/${inv.id}/valider`)
      .set(auth())
      .send({ non_comptes: 'zero' });
    expect(valide.status, JSON.stringify(valide.body)).toBe(200);
    expect(await stockA(savon, boutique)).toBe(7);
    expect(await stockA(sucre, boutique)).toBe(2);
    expect(await stockA(huile, boutique)).toBe(0);
    expect(await stockA(huileTrouvee, boutique)).toBe(1);
    expect(await stockA(huileReclassee, boutique)).toBe(3);
  });

  it('4. créer puis modifier un emplacement : tracé au nom de l’utilisateur connecté, champs changés seulement', async () => {
    const { rows: [responsable] } = await pool.query(
      `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif, must_change_password)
       SELECT $1, $2, 'x', 'Responsable du site', r.id, true, false FROM roles r WHERE r.nom = 'depot_staff'
       RETURNING id`,
      [`l2-resp-${suffix}`, `l2-resp-${suffix}@test.local`]
    );
    const responsableId = Number(responsable.id);
    expect(responsableId).not.toBe(adminId);

    const code = `L2A${suffix}`.replace(/-/g, '').slice(0, 20);
    const nom = `Dépôt audit ${suffix}`;
    const cree = await request(app)
      .post('/api/stock-locations')
      .set(auth())
      .send({ code, nom, location_type: 'depot', responsable_id: responsableId });
    expect(cree.status, JSON.stringify(cree.body)).toBe(201);
    const id = Number(cree.body.data.id);

    const traces = async (action: string) =>
      (
        await pool.query(
          `SELECT user_id, old_values, new_values, document_numero
             FROM audit_log WHERE table_name = 'stock_locations' AND record_id = $1 AND action = $2 ORDER BY id`,
          [id, action]
        )
      ).rows;

    const creation = await traces('create');
    expect(creation).toHaveLength(1);
    // L'admin connecté, pas le responsable du site.
    expect(Number(creation[0].user_id)).toBe(adminId);
    expect(creation[0].document_numero).toBe(code);
    expect(creation[0].new_values).toMatchObject({ code, nom, location_type: 'depot', responsable_id: responsableId });

    const renomme = `Dépôt audit renommé ${suffix}`;
    const modif = await request(app).put(`/api/stock-locations/${id}`).set(auth()).send({ nom: renomme, adresse: 'Zone 4' });
    expect(modif.status, JSON.stringify(modif.body)).toBe(200);
    const maj = await traces('update');
    expect(maj).toHaveLength(1);
    expect(Number(maj[0].user_id)).toBe(adminId);
    // Seuls les champs changés, avant → après ; rien de la requête.
    expect(maj[0].old_values).toEqual({ nom, adresse: null });
    expect(maj[0].new_values).toEqual({ nom: renomme, adresse: 'Zone 4' });

    // Rien de changé : rien de tracé.
    const memeNom = await request(app).put(`/api/stock-locations/${id}`).set(auth()).send({ nom: renomme });
    expect(memeNom.status, JSON.stringify(memeNom.body)).toBe(200);
    expect(await traces('update')).toHaveLength(1);
  });

  it('5a. un « Défectueux » n’envoie ni ne reçoit de transfert : 422, rien n’est créé', async () => {
    const boutique = await emplacement('magasin', 'Boutique défectueux');
    const depot = await emplacement('depot', 'Dépôt défectueux');
    // La boutique naît avec son « Défectueux » (trigger, migration 140).
    const { rows: [defectueux] } = await pool.query(
      `SELECT id, nom FROM stock_locations WHERE boutique_id = $1 AND location_type = 'defectueux'`,
      [boutique]
    );
    expect(defectueux).toBeDefined();
    const ecran = await produit(`Écran ${suffix}`, [[depot, 5], [Number(defectueux.id), 2]]);
    const compte = async () => Number((await pool.query('SELECT COUNT(*)::int AS n FROM stock_transfers')).rows[0].n);
    const avant = await compte();

    const depuis = await creerTransfert(Number(defectueux.id), depot, ecran, 1);
    expect(depuis.status, JSON.stringify(depuis.body)).toBe(422);
    expect(depuis.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
    expect(depuis.body.error).toContain(defectueux.nom);

    const vers = await creerTransfert(depot, Number(defectueux.id), ecran, 1);
    expect(vers.status, JSON.stringify(vers.body)).toBe(422);
    expect(vers.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
    expect(vers.body.error).toContain(defectueux.nom);

    expect(await compte()).toBe(avant);
    expect(await stockA(ecran, Number(defectueux.id))).toBe(2);
    expect(await stockA(ecran, depot)).toBe(5);

    // Entre un dépôt et une boutique, le transfert passe toujours.
    const ok = await creerTransfert(depot, boutique, ecran, 1);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('5b. liste des transferts : page et limite bornées, jamais de 500', async () => {
    const liste = (query: Record<string, string | number>) =>
      request(app).get('/api/stock-transfers').query(query).set(auth());

    const negative = await liste({ limit: -1 });
    expect(negative.status, JSON.stringify(negative.body)).toBe(200);
    expect(negative.body.pagination).toMatchObject({ page: 1, limit: 1 });
    expect(negative.body.data.length).toBeLessThanOrEqual(1);

    const pageNegative = await liste({ page: -2, limit: 0 });
    expect(pageNegative.status, JSON.stringify(pageNegative.body)).toBe(200);
    expect(pageNegative.body.pagination).toMatchObject({ page: 1, limit: 1 });

    const enorme = await liste({ limit: 5000 });
    expect(enorme.status, JSON.stringify(enorme.body)).toBe(200);
    expect(enorme.body.pagination.limit).toBe(200);

    const illisible = await liste({ page: 'x', limit: 'abc' });
    expect(illisible.status, JSON.stringify(illisible.body)).toBe(200);
    expect(illisible.body.pagination).toMatchObject({ page: 1, limit: 20 });
  });
});
