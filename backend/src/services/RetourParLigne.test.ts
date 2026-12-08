import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { spawnSync } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB } from '../test/helpers';

const factureService = new FactureService();

/** Les montants des messages portent des espaces insécables (formatMontantFcfa). */
const plain = (text: string) => String(text ?? '').replace(/[\u00a0\u202f]/g, ' ');

/**
 * Lot 05-A/2 — on ne rend que ce qui a été vendu, ligne par ligne (fiche 05).
 *
 * Avant le lot : un produit vendu sur deux lignes (5 000 et 1 000 F) se
 * rendait au prix moyen (3 000 et 3 000) sans dire quelle ligne était rendue ;
 * une ancienne facture à remise globale ne se rendait pas en entier (le
 * retour comptait les lignes avant remise et butait sur le plafond) ; le
 * stock revenait au coût d'une ligne prise au hasard ; l'avoir d'un retour ne
 * disait pas quelle ligne il créditait.
 */
describe('Retours : chaque ligne rendue est une ligne vendue (lot 05-A/2)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let adminId: number;
  let locationId: number;
  let tiersId: number;
  const factureIds: number[] = [];
  const produitIds: number[] = [];
  let cable: number;
  let ecran: number;
  let souris: number;

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function produit(prix: number, stock = 30) {
    const id = await TestDB.createTestProduct({
      reference: `TEST-REF-05A2-${suffix}-${produitIds.length}`,
      prix_vente: prix,
      stock: 0,
    });
    produitIds.push(id);
    await costedStockIn(pool, { produitId: id, locationId, quantite: stock, unitCost: Math.round(prix / 2) });
    return id;
  }

  async function facture(lignes: Array<[number, number, number]>) {
    const f = await factureService.create({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: lignes.map(([produit_id, quantite, prix_unitaire]) => ({ produit_id, quantite, prix_unitaire })),
    });
    factureIds.push(f.id);
    return f;
  }

  /** Lignes de la facture, dans leur ordre. */
  async function lignesDe(factureId: number): Promise<Array<{ id: number; produit_id: number; quantite: number }>> {
    const { rows } = await pool.query(
      `SELECT id, produit_id, quantite FROM document_lignes
        WHERE document_type = 'facture' AND document_id = $1 ORDER BY id`,
      [factureId]
    );
    return rows;
  }

  type LigneRetour = { facture_id: number; produit_id?: number; document_ligne_id?: number; quantite: number };
  const retourner = (lignes: LigneRetour[]) =>
    request(app)
      .post('/api/retours')
      .set(auth())
      .send({ client_id: tiersId, lignes: lignes.map((l) => ({ raison: 'Test 05-A/2', ...l })) });

  const approuver = (retourId: number) =>
    request(app).put(`/api/retours/${retourId}/statut`).set(auth()).send({ statut: 'traite' });

  async function lignesRetour(retourId: number) {
    const { rows } = await pool.query(
      'SELECT document_ligne_id, quantite, total_ligne::float AS total FROM retour_lignes WHERE retour_id = $1 ORDER BY id',
      [retourId]
    );
    return rows;
  }

  async function stockA(produitId: number): Promise<number> {
    const { rows } = await pool.query(
      'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, locationId]
    );
    return rows.length ? Number(rows[0].quantite) : 0;
  }

  const nomDe = async (produitId: number) =>
    (await pool.query('SELECT nom FROM produits WHERE id = $1', [produitId])).rows[0].nom as string;

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    adminId = login.body.data.user.id;
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T5A2-${suffix}`.slice(0, 20), `Test 05-A/2 ${suffix}`]
    );
    locationId = loc.id;
    tiersId = await TestDB.createTestClient({ nom: `Client 05-A2 ${suffix}` });
    cable = await produit(5000);
    ecran = await produit(3334);
    souris = await produit(5000);
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
      await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
      await pool.query('DELETE FROM retour_lignes WHERE retour_id IN (SELECT id FROM retours WHERE tiers_id = $1)', [tiersId]);
      await pool.query('DELETE FROM retours WHERE tiers_id = $1', [tiersId]);
      await TestDB.deleteInvoicesByIds(factureIds);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [locationId]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('D4 : deux lignes du même produit, chaque retour rend le prix de sa ligne, dans un sens comme dans l’autre', async () => {
    for (const ordre of [
      [1, 0],
      [0, 1],
    ]) {
      const f = await facture([
        [cable, 1, 5000],
        [cable, 1, 1000],
      ]);
      const lignes = await lignesDe(f.id);
      const attendus = [5000, 1000];
      for (const index of ordre) {
        const res = await retourner([{ facture_id: f.id, produit_id: cable, document_ligne_id: lignes[index].id, quantite: 1 }]);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.data.total).toBe(attendus[index]);
        expect(await lignesRetour(res.body.data.id)).toEqual([
          { document_ligne_id: lignes[index].id, quantite: 1, total: attendus[index] },
        ]);
      }
      const encore = await retourner([{ facture_id: f.id, produit_id: cable, document_ligne_id: lignes[0].id, quantite: 1 }]);
      expect(encore.status).toBe(400);
      expect(plain(encore.body.error)).toBe(
        `Quantité retournée trop élevée pour « ${await nomDe(cable)} » (ligne à 5 000 FCFA) : 0 retournable(s) (facturé 1, déjà retourné 1).`
      );
      const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
      expect(fiche.body.data.montant_credite).toBe(6000);
    }
  });

  it('sans ligne désignée (ancien appel), les lignes du produit se rendent dans l’ordre, une ligne de retour par ligne vendue', async () => {
    const f = await facture([
      [cable, 1, 5000],
      [cable, 1, 1000],
    ]);
    const lignes = await lignesDe(f.id);
    const deux = await retourner([{ facture_id: f.id, produit_id: cable, quantite: 2 }]);
    expect(deux.status, JSON.stringify(deux.body)).toBe(201);
    expect(deux.body.data.total).toBe(6000);
    expect(await lignesRetour(deux.body.data.id)).toEqual([
      { document_ligne_id: lignes[0].id, quantite: 1, total: 5000 },
      { document_ligne_id: lignes[1].id, quantite: 1, total: 1000 },
    ]);

    const g = await facture([
      [cable, 1, 5000],
      [cable, 1, 1000],
    ]);
    const premier = await retourner([{ facture_id: g.id, produit_id: cable, quantite: 1 }]);
    const second = await retourner([{ facture_id: g.id, produit_id: cable, quantite: 1 }]);
    expect([premier.body.data?.total, second.body.data?.total]).toEqual([5000, 1000]);
    const troisieme = await retourner([{ facture_id: g.id, produit_id: cable, quantite: 1 }]);
    expect(troisieme.status).toBe(400);
    expect(troisieme.body.error).toBe(
      `Quantité retournée trop élevée pour « ${await nomDe(cable)} » : 0 retournable(s) (facturé 2, déjà retourné 2).`
    );
  });

  it('une ligne d’une autre facture ou d’un autre produit est refusée, par l’API (422) comme par la base (HK422)', async () => {
    const f = await facture([[cable, 1, 5000]]);
    const g = await facture([
      [cable, 1, 5000],
      [souris, 1, 5000],
    ]);
    const [ligneF] = await lignesDe(f.id);
    const lignesG = await lignesDe(g.id);

    const autreFacture = await retourner([{ facture_id: g.id, produit_id: cable, document_ligne_id: ligneF.id, quantite: 1 }]);
    expect(autreFacture.status).toBe(422);
    expect(autreFacture.body.code).toBe('LIGNE_HORS_FACTURE');
    expect(autreFacture.body.error).toBe(`Cette ligne n’est pas une ligne de produit de la facture ${g.numero_facture}.`);

    const autreProduit = await retourner([{ facture_id: g.id, produit_id: cable, document_ligne_id: lignesG[1].id, quantite: 1 }]);
    expect(autreProduit.status).toBe(422);
    expect(autreProduit.body.code).toBe('LIGNE_HORS_FACTURE');

    // Seule la ligne suffit : le produit se lit sur elle.
    const parLigne = await retourner([{ facture_id: g.id, document_ligne_id: lignesG[1].id, quantite: 1 }]);
    expect(parLigne.status, JSON.stringify(parLigne.body)).toBe(201);
    expect(await lignesRetour(parLigne.body.data.id)).toEqual([{ document_ligne_id: lignesG[1].id, quantite: 1, total: 5000 }]);

    const { rows: [r] } = await pool.query(
      `INSERT INTO retours (numero_retour, tiers_id, statut, total_remboursement)
       VALUES ($1, $2, 'en_attente', 5000) RETURNING id`,
      [`RET-05A2-HK-${suffix}`, tiersId]
    );
    await expect(
      pool.query(
        `INSERT INTO retour_lignes (retour_id, facture_id, produit_id, quantite, raison, prix_unitaire, total_ligne, document_ligne_id)
         VALUES ($1, $2, $3, 1, 'Test', 5000, 5000, $4)`,
        [r.id, g.id, cable, ligneF.id]
      )
    ).rejects.toMatchObject({ code: 'HK422' });
  });

  it('une ancienne facture à remise globale se rend unité par unité ou d’un coup, au total exact, sans buter sur le plafond', async () => {
    for (const enUneFois of [false, true]) {
      const f = await facture([
        [ecran, 3, 3334],
        [souris, 1, 5000],
      ]);
      // Forme d'avant le lot 03-B : remise globale à part, lignes avant remise.
      await pool.query('UPDATE factures SET remise_globale = 1003, total = total - 1003 WHERE id = $1', [f.id]);
      const [ligneEcran, ligneSouris] = await lignesDe(f.id);
      const montants: number[] = [];
      if (enUneFois) {
        const res = await retourner([
          { facture_id: f.id, produit_id: ecran, document_ligne_id: ligneEcran.id, quantite: 3 },
          { facture_id: f.id, produit_id: souris, document_ligne_id: ligneSouris.id, quantite: 1 },
        ]);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        montants.push(res.body.data.total);
      } else {
        for (const ligne of [ligneEcran, ligneEcran, ligneEcran, ligneSouris]) {
          const res = await retourner([
            { facture_id: f.id, produit_id: ligne.produit_id, document_ligne_id: ligne.id, quantite: 1 },
          ]);
          expect(res.status, JSON.stringify(res.body)).toBe(201);
          montants.push(res.body.data.total);
        }
        // 10 002 F d'écrans et 5 000 F de souris, 1 003 F de remise répartis
        // au plus fort reste : 9 333 et 4 666.
        expect(montants).toEqual([3111, 3111, 3111, 4666]);
      }
      expect(montants.reduce((a, b) => a + b, 0)).toBe(13999);
      const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
      expect(fiche.body.data).toMatchObject({ montant_credite: 13999, reste_creditable: 0 });
      expect(
        fiche.body.data.lignes.map((l: { montant_vendu: number; quantite_rendue: number }) => [l.montant_vendu, l.quantite_rendue])
      ).toEqual([
        [9333, 3],
        [4666, 1],
      ]);
    }
  });

  it('la fiche facture dit, par ligne, le vendu, le déjà rendu (retours en attente compris) et le montant vendu', async () => {
    const f = await facture([
      [cable, 2, 5000],
      [cable, 1, 1000],
    ]);
    const lignes = await lignesDe(f.id);
    const r = await retourner([{ facture_id: f.id, produit_id: cable, document_ligne_id: lignes[0].id, quantite: 1 }]);
    expect(r.status).toBe(201);
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    expect(fiche.status).toBe(200);
    expect(
      fiche.body.data.lignes.map((l: { id: number; quantite: number; quantite_rendue: number; montant_vendu: number }) => ({
        id: l.id,
        quantite: Number(l.quantite),
        quantite_rendue: l.quantite_rendue,
        montant_vendu: l.montant_vendu,
      }))
    ).toEqual([
      { id: lignes[0].id, quantite: 2, quantite_rendue: 1, montant_vendu: 10000 },
      { id: lignes[1].id, quantite: 1, quantite_rendue: 0, montant_vendu: 1000 },
    ]);
  });

  it('le stock revient au coût de la ligne rendue, et l’avoir du retour garde cette ligne', async () => {
    const f = await facture([
      [cable, 1, 5000],
      [cable, 1, 1000],
    ]);
    const [, ligneB] = await lignesDe(f.id);
    await pool.query('UPDATE document_lignes SET prix_achat_unitaire = 777 WHERE id = $1', [ligneB.id]);
    const r = await retourner([{ facture_id: f.id, produit_id: cable, document_ligne_id: ligneB.id, quantite: 1 }]);
    expect(r.status).toBe(201);
    const approbation = await approuver(r.body.data.id);
    expect(approbation.status, JSON.stringify(approbation.body)).toBe(200);
    const { rows: [mouvement] } = await pool.query(
      `SELECT valeur::float AS valeur FROM mouvements_stock
        WHERE produit_id = $1 AND type_mouvement = 'retour' AND reference_liee = (SELECT numero_retour FROM retours WHERE id = $2)`,
      [cable, r.body.data.id]
    );
    // Au coût de la ligne rendue (777), à l'arrondi du coût moyen près (076) ;
    // avant le lot, le coût d'une ligne prise au hasard (ici 2 500).
    expect(mouvement.valeur).toBeCloseTo(777, 0);

    const avoir = await request(app).post('/api/avoirs/from-retour').set(auth()).send({ retour_id: r.body.data.id });
    expect(avoir.status, JSON.stringify(avoir.body)).toBe(201);
    const { rows: lignesAvoir } = await pool.query(
      `SELECT parent_ligne_id, total_ligne::float AS total FROM document_lignes
        WHERE document_type = 'avoir' AND document_id = $1`,
      [avoir.body.data.avoir_id]
    );
    expect(lignesAvoir).toEqual([{ parent_ligne_id: ligneB.id, total: 1000 }]);
  });

  it('une facture impayée avec un retour approuvé ne s’annule pas : le stock ne revient pas deux fois', async () => {
    const f = await facture([[cable, 1, 5000]]);
    const [ligne] = await lignesDe(f.id);
    const r = await retourner([{ facture_id: f.id, produit_id: cable, document_ligne_id: ligne.id, quantite: 1 }]);
    expect((await approuver(r.body.data.id)).status).toBe(200);
    const stock = await stockA(cable);
    await expect(factureService.annuler(f.id, adminId)).rejects.toMatchObject({ statusCode: 409, code: 'FACTURE_RETOUR_ACTIF' });
    expect(await stockA(cable)).toBe(stock);
  });

  it('données d’avant : la 134 rattache sans ambiguïté, répartit le reste dans l’ordre ; le vérificateur lit les lignes rendues au-delà', async () => {
    const f = await facture([
      [souris, 1, 5000],
      [cable, 1, 5000],
      [cable, 1, 1000],
    ]);
    const [ligneSouris, cableA, cableB] = await lignesDe(f.id);
    const { rows: [ancien] } = await pool.query(
      `INSERT INTO retours (numero_retour, tiers_id, statut, total_remboursement)
       VALUES ($1, $2, 'en_attente', 11000) RETURNING id`,
      [`RET-05A2-AV-${suffix}`, tiersId]
    );
    await pool.query(
      `INSERT INTO retour_lignes (retour_id, facture_id, produit_id, quantite, raison, prix_unitaire, total_ligne)
       VALUES ($1, $2, $3, 1, 'Avant', 5000, 5000), ($1, $2, $4, 2, 'Avant', 3000, 6000)`,
      [ancien.id, f.id, souris, cable]
    );

    // Une ligne déjà rendue au-delà de la vente, avant le lot.
    const g = await facture([[souris, 1, 5000]]);
    const [ligneG] = await lignesDe(g.id);
    const { rows: [trop] } = await pool.query(
      `INSERT INTO retours (numero_retour, tiers_id, statut, total_remboursement)
       VALUES ($1, $2, 'traite', 10000) RETURNING id`,
      [`RET-05A2-TR-${suffix}`, tiersId]
    );
    await pool.query(
      `INSERT INTO retour_lignes (retour_id, facture_id, produit_id, quantite, raison, prix_unitaire, total_ligne, document_ligne_id)
       VALUES ($1, $2, $3, 2, 'Avant', 5000, 10000, $4)`,
      [trop.id, g.id, souris, ligneG.id]
    );

    // 134 rejouée, puis chaque migration suivante qui redéfinit sa fonction
    // d'avoir (139, lot 05-C/1 : boutique du retour) — sinon la base de test
    // garderait l'ancienne `create_avoir_from_retour()` pour les fichiers suivants.
    const dbDir = path.join(__dirname, '../db');
    const suivantes = fs
      .readdirSync(dbDir)
      .filter((f) => /^\d{3}_.*\.sql$/.test(f) && f > '134_retour_ligne_vendue.sql')
      .filter((f) => fs.readFileSync(path.join(dbDir, f), 'utf8').includes('create_avoir_from_retour'));
    await pool.query('DELETE FROM schema_migrations WHERE filename = ANY($1::text[])', [
      ['134_retour_ligne_vendue.sql', ...suivantes],
    ]);
    const migration = spawnSync(process.execPath, [path.join(__dirname, '../../migrate.mjs')], {
      cwd: path.join(__dirname, '../..'),
      env: process.env,
      encoding: 'utf8',
    });
    expect(migration.status, migration.stdout + migration.stderr).toBe(0);
    expect(migration.stdout).toMatch(/NOTICE : 134 : \d+ ligne\(s\) de retour rattachée\(s\) à leur ligne vendue ; \d+ sans rattachement/);

    expect(await lignesRetour(ancien.id)).toEqual([
      { document_ligne_id: ligneSouris.id, quantite: 1, total: 5000 },
      { document_ligne_id: null, quantite: 2, total: 6000 },
    ]);
    const { rows: parLigne } = await pool.query('SELECT ligne_id, rendu FROM retours_par_ligne($1)', [f.id]);
    expect(parLigne).toEqual([
      { ligne_id: ligneSouris.id, rendu: 1 },
      { ligne_id: cableA.id, rendu: 1 },
      { ligne_id: cableB.id, rendu: 1 },
    ]);
    const fiche = await request(app).get(`/api/factures/${f.id}`).set(auth());
    expect(fiche.body.data.lignes.map((l: { quantite_rendue: number }) => l.quantite_rendue)).toEqual([1, 1, 1]);
    const encore = await retourner([{ facture_id: f.id, produit_id: cable, quantite: 1 }]);
    expect(encore.status).toBe(400);

    const verif = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/verifier-base.mjs')], {
      env: process.env,
      encoding: 'utf8',
    });
    expect(verif.stdout).toMatch(/ligne\(s\) de facture rendue\(s\) au-delà de la quantité vendue \(lot 05-A\/2\) : .+/);
    expect(verif.stdout).toContain(`${g.numero_facture} (« ${await nomDe(souris)} » : 2 rendus pour 1)`);
  });
});
