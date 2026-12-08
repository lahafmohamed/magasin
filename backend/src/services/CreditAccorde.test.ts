import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, type RoleFixture } from '../test/roleFixtures';

/**
 * Lot 06-A — le crédit se donne, il ne se prend pas (fiche 06, D1, D2, D5).
 *
 * `credit_max` : NULL = sans limite (choix du gérant), 0 = pas de crédit
 * (défaut), > 0 = plafond ; `credit_bloque` coupe le crédit ; le client
 * comptoir n'achète jamais à crédit. Les clients sont créés par l'API, comme à
 * l'écran : c'est le défaut réel qui est refusé, pas une ligne posée en SQL.
 */
describe('Crédit accordé par le gérant (lot 06-A)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  const PRIX = 775000; // deux portables : 1 550 000, la FAC-2026-00209 de la fiche
  let adminToken: string;
  const tokens: Record<string, string> = {};
  let fixtures: RoleFixture[] = [];
  let locationId: number;
  let magasinId: number;
  let produitId: number;
  const factureIds: number[] = [];

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const facturer = (token: string, tiersId: number, quantite = 2) =>
    request(app)
      .post('/api/factures')
      .set(auth(token))
      .send({ tiers_id: tiersId, location_id: locationId, lignes: [{ produit_id: produitId, quantite, prix_unitaire: PRIX }] });
  const creerClient = (token: string, body: Record<string, unknown>) =>
    request(app)
      .post('/api/tiers')
      .set(auth(token))
      .send({ est_client: true, est_fournisseur: false, ...body });
  const stock = async () =>
    Number(
      (await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, locationId]))
        .rows[0]?.quantite ?? 0
    );
  const nbFactures = async (tiersId: number) =>
    (await pool.query('SELECT count(*)::int AS n FROM factures WHERE tiers_id = $1', [tiersId])).rows[0].n as number;
  const ligneTiers = async (tiersId: number) =>
    (
      await pool.query(
        'SELECT credit_max, credit_bloque, credit_bloque_motif, credit_bloque_le FROM tiers WHERE id = $1',
        [tiersId]
      )
    ).rows[0];

  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;

    const { rows: locs } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T6A-${suffix}`.slice(0, 20), `Boutique crédit ${suffix}`]
    );
    locationId = locs[0].id;
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;

    produitId = await TestDB.createTestProduct({ reference: `PC-6A-${suffix}`, nom: 'Portable crédit', prix_vente: PRIX, stock: 0 });
    await pool.query(
      `INSERT INTO stock_par_location (produit_id, location_id, quantite) VALUES ($1, $2, 50)
       ON CONFLICT (produit_id, location_id) DO UPDATE SET quantite = 50`,
      [produitId, locationId]
    );

    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      if (f.role === 'caissier' || f.role === 'magasin_staff') {
        await pool.query(
          'INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)',
          [f.id, locationId]
        );
      }
      tokens[f.role] = (await request(app).post('/api/auth/login').send({ username: f.username, password: f.password })).body.data.token;
    }
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // les mouvements de caisse sont en ajout seul : le nettoyage ne fait pas échouer la suite
    } finally {
      await removeRoleFixtures(fixtures);
      await pool.end();
    }
  });

  it('D1 rejoué : le client créé par le caissier n’a pas de crédit — 1 550 000 à crédit refusés, rien écrit', async () => {
    const nom = `AUDIT6 Caissier ${suffix}`;
    const cree = await creerClient(tokens.caissier, { raison_sociale: nom });
    expect(cree.status, JSON.stringify(cree.body)).toBe(201);
    expect(Number(cree.body.data.credit_max)).toBe(0);

    const avant = await stock();
    const res = await facturer(tokens.caissier, cree.body.data.id);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('CREDIT_NON_ACCORDE');
    expect(res.body.error).toBe(`Pas de crédit accordé à ${nom} ; le gérant peut en ouvrir un.`);
    expect(await stock()).toBe(avant);
    expect(await nbFactures(cree.body.data.id)).toBe(0);

    // Le vendeur non plus ; et « sans limite » demandé par le caissier est un crédit : refusé.
    expect((await facturer(tokens.magasin_staff, cree.body.data.id, 1)).body.code).toBe('CREDIT_NON_ACCORDE');
    const sansLimite = await creerClient(tokens.caissier, { raison_sociale: `AUDIT6 Illimité ${suffix}`, credit_max: null });
    expect(sansLimite.status).toBe(403);
    expect(sansLimite.body.error).toBe('Le plafond de crédit et le délai de paiement d’un client sont fixés par le gérant.');
  });

  it('D2 rejoué : le client comptoir n’achète jamais à crédit, quel que soit son plafond ; il paie comptant', async () => {
    const pass = (await pool.query("SELECT id, credit_max FROM tiers WHERE code = 'PASS' AND deleted_at IS NULL")).rows[0];
    expect(Number(pass.credit_max)).toBe(0);
    const avant = await stock();
    const refus = await facturer(tokens.caissier, pass.id, 1);
    expect(refus.status).toBe(422);
    expect(refus.body.code).toBe('CLIENT_COMPTOIR_SANS_CREDIT');
    expect(refus.body.error).toBe('Le client comptoir n’achète pas à crédit : choisissez ou créez le client.');

    // Lot 19-A : sa fiche refuse un « sans limite »…
    const ouvert = await request(app).put(`/api/tiers/${pass.id}`).set(auth(adminToken)).send({ credit_max: null });
    expect(ouvert.status).toBe(409);
    expect(ouvert.body.code).toBe('CLIENT_COMPTOIR_PROTEGE');
    // … et un « sans limite » resté d'avant le lot (posé ici en SQL) ne lui ouvre toujours pas de crédit.
    await pool.query('UPDATE tiers SET credit_max = NULL WHERE id = $1', [pass.id]);
    try {
      expect((await facturer(tokens.caissier, pass.id, 1)).body.code).toBe('CLIENT_COMPTOIR_SANS_CREDIT');
    } finally {
      await pool.query('UPDATE tiers SET credit_max = 0 WHERE id = $1', [pass.id]);
    }
    expect(await stock()).toBe(avant);

    // Payé dans la même transaction (vente comptoir) : accepté.
    const caisse = await request(app).post('/api/caisse/ouvrir').set(auth(adminToken)).send({ magasin_id: magasinId, fond_initial: 0 });
    expect(caisse.status, JSON.stringify(caisse.body)).toBeLessThan(300);
    const vente = await request(app)
      .post('/api/factures/comptoir')
      .set(auth(tokens.caissier))
      .send({
        location_id: locationId,
        lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: PRIX }],
        paiements: [{ methode_paiement: 'espece' }],
        especes_recues: PRIX,
        idempotency_key: `c6a-${suffix}`,
      });
    expect(vente.status, JSON.stringify(vente.body)).toBe(201);
    factureIds.push(vente.body.data.facture_id);
    const f = (await pool.query('SELECT statut, tiers_id FROM factures WHERE id = $1', [vente.body.data.facture_id])).rows[0];
    expect(f).toEqual({ statut: 'payee', tiers_id: pass.id });
    expect(await stock()).toBe(avant - 1);
  });

  it('D5 : un client bloqué ne prend pas de crédit, même loin de son plafond ; débloqué, il achète', async () => {
    const nom = `AUDIT6 Bloqué ${suffix}`;
    const cree = await creerClient(tokens.manager, { raison_sociale: nom, credit_max: 5000000 });
    expect(cree.status, JSON.stringify(cree.body)).toBe(201);
    const id = cree.body.data.id as number;

    const sansMotif = await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ credit_bloque: true });
    expect(sansMotif.status).toBe(400);
    expect(JSON.stringify(sansMotif.body)).toContain('Indiquez pourquoi le crédit est bloqué.');
    const parCaissier = await request(app)
      .put(`/api/tiers/${id}`)
      .set(auth(tokens.caissier))
      .send({ credit_bloque: true, credit_bloque_motif: 'Essai' });
    expect(parCaissier.status).toBe(403);
    expect((await ligneTiers(id)).credit_bloque).toBe(false);

    const bloque = await request(app)
      .put(`/api/tiers/${id}`)
      .set(auth(tokens.manager))
      .send({ credit_bloque: true, credit_bloque_motif: '  Chèque rejeté le 02/12  ' });
    expect(bloque.status).toBe(200);
    const ligne = await ligneTiers(id);
    expect(ligne.credit_bloque).toBe(true);
    expect(ligne.credit_bloque_motif).toBe('Chèque rejeté le 02/12');
    expect(ligne.credit_bloque_le).not.toBeNull();
    const { rows: journal } = await pool.query(
      `SELECT motif, montant, old_values, new_values FROM audit_log WHERE table_name = 'tiers' AND record_id = $1 AND action = 'update' ORDER BY id`,
      [id]
    );
    expect(journal).toHaveLength(1);
    expect(journal[0].motif).toBe('Chèque rejeté le 02/12');
    expect(journal[0].montant).toBeNull();
    expect(journal[0].old_values).toMatchObject({ credit_bloque: false, credit_bloque_motif: null, credit_bloque_le: null });
    expect(journal[0].new_values).toMatchObject({ credit_bloque: true, credit_bloque_motif: 'Chèque rejeté le 02/12' });

    const refus = await facturer(tokens.caissier, id, 1);
    expect(refus.status).toBe(422);
    expect(refus.body.code).toBe('CREDIT_BLOQUE');
    expect(refus.body.error).toBe(`Le crédit de ${nom} est bloqué : Chèque rejeté le 02/12. Le gérant peut le débloquer sur sa fiche.`);
    expect(await nbFactures(id)).toBe(0);

    // Bloquer de nouveau change le motif, pas la date.
    const date = ligne.credit_bloque_le;
    await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ credit_bloque: true, credit_bloque_motif: 'Deux chèques rejetés' });
    expect(await ligneTiers(id)).toMatchObject({ credit_bloque_motif: 'Deux chèques rejetés', credit_bloque_le: date });

    const debloque = await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ credit_bloque: false });
    expect(debloque.status).toBe(200);
    expect(await ligneTiers(id)).toMatchObject({ credit_bloque: false, credit_bloque_motif: null, credit_bloque_le: null });
    const achat = await facturer(tokens.caissier, id, 1);
    expect(achat.status, JSON.stringify(achat.body)).toBe(201);
    factureIds.push(achat.body.data.id);
  });

  it('Sans limite (NULL), choisi par le gérant : 1 550 000 à crédit acceptés, et le choix survit à une modification', async () => {
    const cree = await creerClient(tokens.manager, { raison_sociale: `AUDIT6 Sans limite ${suffix}`, credit_max: null });
    expect(cree.status, JSON.stringify(cree.body)).toBe(201);
    const id = cree.body.data.id as number;
    expect(cree.body.data.credit_max).toBeNull();

    const achat = await facturer(tokens.caissier, id);
    expect(achat.status, JSON.stringify(achat.body)).toBe(201);
    factureIds.push(achat.body.data.id);

    // Un numéro de téléphone changé ne touche pas au crédit.
    await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ telephone: '0707070707' });
    expect((await ligneTiers(id)).credit_max).toBeNull();

    // Au journal, « sans limite » n'est pas un plafond de 0.
    await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ credit_max: 2000000 });
    await request(app).put(`/api/tiers/${id}`).set(auth(tokens.manager)).send({ credit_max: null });
    const { rows } = await pool.query(
      `SELECT montant, new_values FROM audit_log WHERE table_name = 'tiers' AND record_id = $1 AND action = 'update' AND new_values ? 'credit_max' ORDER BY id`,
      [id]
    );
    expect(rows.map((r) => [r.montant === null ? null : Number(r.montant), r.new_values.credit_max])).toEqual([
      [2000000, '2000000.00'],
      [null, null],
    ]);
  });

  it('Le bon de livraison suit la même règle : pas de crédit, pas de bon', async () => {
    const cree = await creerClient(tokens.manager, { raison_sociale: `AUDIT6 Bon ${suffix}` });
    expect(Number(cree.body.data.credit_max)).toBe(0);
    const id = cree.body.data.id as number;
    const devis = await request(app)
      .post('/api/devis')
      .set(auth(tokens.manager))
      .send({ tiers_id: id, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: PRIX }] });
    expect(devis.status, JSON.stringify(devis.body)).toBe(201);
    const confirme = await request(app).patch(`/api/devis/${devis.body.data.id}/statut`).set(auth(tokens.manager)).send({ statut: 'accepte' });
    expect(confirme.status, JSON.stringify(confirme.body)).toBe(200);

    const bon = await request(app)
      .post('/api/bons-livraison')
      .set(auth(tokens.manager))
      .send({
        tiers_id: id,
        devis_id: devis.body.data.id,
        lignes: [{ produit_id: produitId, quantite_commandee: 1, quantite_livree: 1, prix_unitaire: PRIX }],
      });
    expect(bon.status).toBe(422);
    expect(bon.body.code).toBe('CREDIT_NON_ACCORDE');
    expect(Number((await pool.query('SELECT count(*) AS n FROM bons_livraison WHERE tiers_id = $1', [id])).rows[0].n)).toBe(0);
  });
});
