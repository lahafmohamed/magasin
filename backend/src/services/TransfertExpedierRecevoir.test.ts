import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 13-E/1 : expédier, puis réceptionner (fiche 13, D5 / B4 / B5).
 *
 * Scénario de la fiche : 20 cartons à 13 200 partent du dépôt, 19 arrivent.
 * Avant : « Exécuter » au bureau, le dépôt −20, la boutique +20 — le carton
 * manquant n'existait nulle part. Après : dépôt −20 à l'expédition, boutique
 * +19 à la réception, perte de 1 × 13 200 reliée au transfert.
 */
describe('Expédier, puis réceptionner (lot 13-E/1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let adminToken: string;
  const tokens: Record<string, string> = {};
  let fixtures: RoleFixture[] = [];
  let depot: number;
  let boutique: number;
  let ailleurs: number;
  let produitId: number;
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const fixture = (role: string) => fixtures.find((f) => f.role === role)!;

  const stock = async (locationId: number) => {
    const { rows } = await pool.query(
      'SELECT quantite, valeur_stock::float AS valeur FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows[0] ? { quantite: Number(rows[0].quantite), valeur: rows[0].valeur } : { quantite: 0, valeur: 0 };
  };
  const mouvements = async (transferId: number) =>
    (
      await pool.query(
        `SELECT location_id, type_mouvement, quantite, valeur::float AS valeur, motif_code
           FROM mouvements_stock WHERE transfer_id = $1 ORDER BY id`,
        [transferId]
      )
    ).rows;
  const creer = async (source: number, destination: number, quantite: number) => {
    const res = await request(app)
      .post('/api/stock-transfers')
      .set(auth(adminToken))
      .send({ location_source_id: source, location_destination_id: destination, lignes: [{ produit_id: produitId, quantite_demandee: quantite }] });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: number; numero_transfer: string };
  };
  const post = (jeton: string, id: number, geste: string, body: object = {}) =>
    request(app).post(`/api/stock-transfers/${id}/${geste}`).set(auth(jeton)).send(body);

  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES
         ($1, $4, 'depot', true), ($2, $5, 'magasin', true), ($3, $6, 'magasin', true) RETURNING id`,
      [
        `TD-${suffix}`.slice(0, 20),
        `TB-${suffix}`.slice(0, 20),
        `TX-${suffix}`.slice(0, 20),
        `Dépôt Vridi ${suffix}`,
        `Boutique Yopougon ${suffix}`,
        `Boutique Cocody ${suffix}`,
      ]
    );
    [depot, boutique, ailleurs] = rows.map((r) => r.id);
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-TER-${suffix}`, nom: `Carton riz ${suffix}`, prix_vente: 15000, stock: 0 });
    await costedStockIn(pool, { produitId, locationId: depot, quantite: 40, unitCost: 13200 });
    fixtures = await createRoleFixtures();
    // Le caissier travaille à Yopougon ; vendeur et dépôt n'y sont pas affectés.
    await pool.query('INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)', [
      fixture('caissier').id,
      boutique,
    ]);
    await pool.query('INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)', [
      fixture('depot_staff').id,
      depot,
    ]);
    for (const f of fixtures) {
      tokens[f.role] = (await request(app).post('/api/auth/login').send({ username: f.username, password: f.password })).body.data.token;
    }
  });

  afterAll(async () => {
    try {
      await removeRoleFixtures(fixtures);
      // Les suites suivantes comptent les emplacements actifs.
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [[depot, boutique, ailleurs]]);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('20 expédiés, 19 reçus : dépôt −20, boutique +19, perte de 1 × 13 200 reliée au transfert', async () => {
    const t = await creer(depot, boutique, 20);

    // Réceptionner avant l'expédition : refusé.
    expect((await post(tokens.caissier, t.id, 'recevoir')).status).toBe(409);

    // Le dépôt expédie : la marchandise quitte son stock, au coût moyen figé.
    const exp = await post(tokens.depot_staff, t.id, 'expedier');
    expect(exp.status, JSON.stringify(exp.body)).toBe(200);
    expect(await stock(depot)).toEqual({ quantite: 20, valeur: 264000 });
    expect((await post(tokens.depot_staff, t.id, 'expedier')).body.error).toBe('Ce transfert est déjà expédié : il attend sa réception.');
    const { rows: [ligne] } = await pool.query(
      'SELECT quantite_transferee, quantite_recue, cout_unitaire::float AS cout FROM stock_transfer_lignes WHERE transfer_id = $1',
      [t.id]
    );
    expect(ligne).toEqual({ quantite_transferee: 20, quantite_recue: null, cout: 13200 });

    // Le vendeur non affecté et le dépôt ne réceptionnent pas à Yopougon.
    const refus = await post(tokens.magasin_staff, t.id, 'recevoir');
    expect(refus.status).toBe(403);
    expect(refus.body.code).toBe('HORS_AFFECTATION');
    expect((await post(tokens.depot_staff, t.id, 'recevoir')).status).toBe(403);
    expect((await stock(boutique)).quantite).toBe(0);

    // Le caissier de Yopougon voit le transfert, peut le recevoir, sans coût.
    const liste = await request(app).get('/api/stock-transfers').set(auth(tokens.caissier));
    expect(liste.status).toBe(200);
    expect(liste.body.data.find((x: any) => x.id === t.id)).toMatchObject({ statut: 'en_cours', peut_recevoir: true });
    const detail = await request(app).get(`/api/stock-transfers/${t.id}`).set(auth(tokens.caissier));
    expect(detail.body.data.lignes[0]).not.toHaveProperty('cout_unitaire');
    expect(detail.body.data.lignes[0]).toMatchObject({ quantite_transferee: 20 });

    // Plus que l'expédié, ou un produit étranger : 422, rien ne bouge.
    expect((await post(tokens.caissier, t.id, 'recevoir', { lignes: [{ produit_id: produitId, quantite_recue: 21 }] })).status).toBe(422);
    expect((await post(tokens.caissier, t.id, 'recevoir', { lignes: [{ produit_id: 999999, quantite_recue: 1 }] })).status).toBe(422);
    expect((await stock(boutique)).quantite).toBe(0);

    const recu = await post(tokens.caissier, t.id, 'recevoir', { lignes: [{ produit_id: produitId, quantite_recue: 19 }] });
    expect(recu.status, JSON.stringify(recu.body)).toBe(200);
    expect(recu.body.data.manquants).toEqual([expect.objectContaining({ produit_id: produitId, quantite: 1 })]);
    expect(recu.body.message).toBe('Transfert réceptionné : 1 manquant enregistré en perte');
    expect(await stock(boutique)).toEqual({ quantite: 19, valeur: 250800 });
    expect(await stock(depot)).toEqual({ quantite: 20, valeur: 264000 });

    // Chaque geste a son mouvement et sa valeur ; la perte est reliée au transfert.
    expect(await mouvements(t.id)).toEqual([
      { location_id: depot, type_mouvement: 'transfert', quantite: -20, valeur: -264000, motif_code: null },
      { location_id: boutique, type_mouvement: 'transfert', quantite: 20, valeur: 264000, motif_code: null },
      { location_id: boutique, type_mouvement: 'perte', quantite: -1, valeur: -13200, motif_code: 'manquant_transfert' },
    ]);

    // Lot 26-A2 : chaque geste a sa ligne au journal, écrite dans sa
    // transaction ; les gestes refusés (403, 409, 422) n'en laissent aucune.
    const { rows: journal } = await pool.query(
      `SELECT action, document_numero, montant::float AS montant, old_values, new_values
         FROM audit_log WHERE table_name = 'stock_transfers' AND record_id = $1 ORDER BY id`,
      [t.id]
    );
    expect(journal.map((j) => j.action)).toEqual(['create', 'expedier', 'recevoir']);
    expect(journal[1]).toMatchObject({ document_numero: t.numero_transfer, montant: 264000, old_values: { statut: 'en_preparation' }, new_values: { statut: 'en_cours' } });
    expect(journal[2].new_values.manquants).toEqual([expect.objectContaining({ produit_id: produitId, quantite: 1 })]);

    // Double « Réceptionner », annuler un transfert reçu : refusés.
    expect((await post(tokens.caissier, t.id, 'recevoir')).body.error).toBe('Ce transfert est déjà réceptionné.');
    expect((await post(adminToken, t.id, 'cancel')).status).toBe(409);
    expect(await stock(boutique)).toEqual({ quantite: 19, valeur: 250800 });
  });

  it('deux « Réceptionner » simultanés : le stock n’entre qu’une fois', async () => {
    const t = await creer(depot, boutique, 2);
    expect((await post(adminToken, t.id, 'expedier')).status).toBe(200);
    const avant = (await stock(boutique)).quantite;
    const statuts = (await Promise.all([post(tokens.caissier, t.id, 'recevoir'), post(adminToken, t.id, 'recevoir')]))
      .map((r) => r.status)
      .sort();
    expect(statuts).toEqual([200, 409]);
    expect((await stock(boutique)).quantite).toBe(avant + 2);
  });

  it('un inventaire du dépôt entre l’expédition et la réception ne sort rien deux fois', async () => {
    const t = await creer(depot, boutique, 3);
    expect((await post(tokens.depot_staff, t.id, 'expedier')).status).toBe(200);
    const auDepot = (await stock(depot)).quantite;

    const inv = await request(app).post('/api/inventaires').set(auth(adminToken)).send({ location_id: depot });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const compte = await request(app)
      .post(`/api/inventaires/${inv.body.data.id}/comptages`)
      .set(auth(adminToken))
      .send({ produit_id: produitId, quantite: auDepot, mode: 'fixer' });
    expect(compte.status, JSON.stringify(compte.body)).toBeLessThan(300);
    const valide = await request(app).post(`/api/inventaires/${inv.body.data.id}/valider`).set(auth(adminToken)).send({});
    expect(valide.status, JSON.stringify(valide.body)).toBe(200);
    // Les cartons en route ne sont plus au dépôt : l'inventaire n'y trouve aucun écart.
    expect((await stock(depot)).quantite).toBe(auDepot);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM mouvements_stock WHERE produit_id = $1 AND location_id = $2 AND motif_code = 'inventaire'`,
      [produitId, depot]
    );
    expect(rows[0].n).toBe(0);

    expect((await post(tokens.caissier, t.id, 'recevoir')).status).toBe(200);
  });

  it('annulé après l’expédition : la marchandise revient au départ, au même coût', async () => {
    const t = await creer(depot, boutique, 5);
    const avant = await stock(depot);
    expect((await post(tokens.depot_staff, t.id, 'expedier')).status).toBe(200);
    expect((await stock(depot)).quantite).toBe(avant.quantite - 5);

    const retour = await post(tokens.depot_staff, t.id, 'cancel');
    expect(retour.status, JSON.stringify(retour.body)).toBe(200);
    expect(retour.body.data).toEqual({ statut: 'retourne' });
    expect(await stock(depot)).toEqual(avant);
    const m = await mouvements(t.id);
    expect(m.reduce((s: number, x: any) => s + x.valeur, 0)).toBe(0);
    expect((await post(tokens.caissier, t.id, 'recevoir')).body.error).toBe('Ce transfert est revenu à son départ.');

    // En préparation, « Annuler » ne touche à rien.
    const t2 = await creer(depot, boutique, 1);
    const annule = await post(tokens.depot_staff, t2.id, 'cancel');
    expect(annule.body.data).toEqual({ statut: 'annule' });
    expect(await stock(depot)).toEqual(avant);
  });

  it('« Exécuter » d’un coup : gérant et admin seulement, tout est reçu', async () => {
    const t = await creer(depot, boutique, 1);
    expect((await post(tokens.depot_staff, t.id, 'complete')).status).toBe(403);
    expect((await post(adminToken, t.id, 'complete')).status).toBe(200);
    const { rows } = await pool.query(
      `SELECT t.statut::text, t.expedie_le IS NOT NULL AS expedie, t.recu_le IS NOT NULL AS recu, l.quantite_transferee, l.quantite_recue
         FROM stock_transfers t JOIN stock_transfer_lignes l ON l.transfer_id = t.id WHERE t.id = $1`,
      [t.id]
    );
    expect(rows[0]).toEqual({ statut: 'livre', expedie: true, recu: true, quantite_transferee: 1, quantite_recue: 1 });
  });

  it('le caissier ne voit que les transferts de sa boutique', async () => {
    const t = await creer(depot, ailleurs, 1);
    const liste = await request(app).get('/api/stock-transfers').query({ limit: 100 }).set(auth(tokens.caissier));
    expect(liste.body.data.map((x: any) => x.id)).not.toContain(t.id);
    expect((await request(app).get(`/api/stock-transfers/${t.id}`).set(auth(tokens.caissier))).status).toBe(404);
    // L'admin voit tout, coût compris.
    const admin = await request(app).get(`/api/stock-transfers/${t.id}`).set(auth(adminToken));
    expect(admin.body.data.lignes[0]).toHaveProperty('cout_unitaire');
  });

  it('trois produits en un transfert (écritures groupées) : chaque mouvement garde sa valeur, manquants compris', async () => {
    const couts = [1000, 2500, 4000];
    const ids: number[] = [];
    for (const [i, cout] of couts.entries()) {
      const id = await TestDB.createTestProduct({ reference: `TEST-REF-TER3-${i}-${suffix}`, nom: `Article groupé ${i} ${suffix}`, prix_vente: 9000, stock: 0 });
      await costedStockIn(pool, { produitId: id, locationId: depot, quantite: 10, unitCost: cout });
      ids.push(id);
    }
    const res = await request(app)
      .post('/api/stock-transfers')
      .set(auth(adminToken))
      .send({
        location_source_id: depot,
        location_destination_id: boutique,
        lignes: ids.map((produit_id, i) => ({ produit_id, quantite_demandee: 4 + i })),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const t = res.body.data as { id: number };
    expect((await post(adminToken, t.id, 'expedier')).status).toBe(200);
    // 4, 5 et 6 expédiés ; 4, 3 et 5 reçus : deux manquants.
    const recu = await post(adminToken, t.id, 'recevoir', {
      lignes: [
        { produit_id: ids[1], quantite_recue: 3 },
        { produit_id: ids[2], quantite_recue: 5 },
      ],
    });
    expect(recu.status, JSON.stringify(recu.body)).toBe(200);
    expect(recu.body.data.manquants.map((m: any) => [m.produit_id, m.quantite])).toEqual([
      [ids[1], 2],
      [ids[2], 1],
    ]);

    const { rows } = await pool.query(
      `SELECT produit_id, location_id, type_mouvement, quantite, stock_avant, stock_apres, valeur::float AS valeur
         FROM mouvements_stock WHERE transfer_id = $1 ORDER BY id`,
      [t.id]
    );
    const attendu = (i: number, location: number, type: string, quantite: number, avant: number, apres: number) => ({
      produit_id: ids[i],
      location_id: location,
      type_mouvement: type,
      quantite,
      stock_avant: avant,
      stock_apres: apres,
      valeur: quantite * couts[i],
    });
    expect(rows).toEqual([
      attendu(0, depot, 'transfert', -4, 10, 6),
      attendu(1, depot, 'transfert', -5, 10, 5),
      attendu(2, depot, 'transfert', -6, 10, 4),
      attendu(0, boutique, 'transfert', 4, 0, 4),
      attendu(1, boutique, 'transfert', 5, 0, 5),
      attendu(2, boutique, 'transfert', 6, 0, 6),
      attendu(1, boutique, 'perte', -2, 5, 3),
      attendu(2, boutique, 'perte', -1, 6, 5),
    ]);
    const { rows: lignes } = await pool.query(
      'SELECT produit_id, quantite_transferee, quantite_recue, cout_unitaire::float AS cout FROM stock_transfer_lignes WHERE transfer_id = $1 ORDER BY produit_id',
      [t.id]
    );
    expect(lignes).toEqual(ids.map((produit_id, i) => ({
      produit_id,
      quantite_transferee: 4 + i,
      quantite_recue: [4, 3, 5][i],
      cout: couts[i],
    })));
  });

  it('après tous ces gestes, chaque ligne de stock est justifiée par ses mouvements (contrôle de verifier-base)', async () => {
    // Le dépôt a reçu 40 × 13 200 hors mouvement (mise en place du test) ;
    // tout le reste — expéditions, réceptions, manquant, retour, inventaire —
    // a son mouvement, et chaque mouvement sa valeur.
    const ouverture: Record<number, { quantite: number; valeur: number }> = {
      [depot]: { quantite: 40, valeur: 528000 },
      [boutique]: { quantite: 0, valeur: 0 },
      [ailleurs]: { quantite: 0, valeur: 0 },
    };
    for (const loc of [depot, boutique, ailleurs]) {
      const { rows: [m] } = await pool.query(
        `SELECT COALESCE(sum(quantite), 0)::int AS q, COALESCE(sum(valeur), 0)::float AS v
           FROM mouvements_stock WHERE produit_id = $1 AND location_id = $2`,
        [produitId, loc]
      );
      const s = await stock(loc);
      expect({ quantite: ouverture[loc].quantite + m.q, valeur: ouverture[loc].valeur + m.v }, `emplacement ${loc}`).toEqual(s);
    }
    const { rows: [nuls] } = await pool.query('SELECT count(*)::int AS n FROM mouvements_stock WHERE produit_id = $1 AND valeur IS NULL', [
      produitId,
    ]);
    expect(nuls.n).toBe(0);
  });

  it('« Manquant au transfert » ne se saisit pas à la main', async () => {
    const res = await request(app)
      .post(`/api/produits/${produitId}/mouvements`)
      .set(auth(adminToken))
      .send({ type_mouvement: 'perte', quantite: 1, location_id: depot, motif_code: 'manquant_transfert' });
    expect(res.status).toBe(400);
  });
});
