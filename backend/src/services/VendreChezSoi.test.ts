import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { applyStockMovement, costedStockIn } from './StockCostingService';
import { choisirBoutiquesDeVente } from './StockMagasinService';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture } from '../test/roleFixtures';

/**
 * Lot 13-D1 : vendre et encaisser dans sa boutique, l'argent dans le bon tiroir.
 *
 * D2 (fiche 13) : le vendeur affecté à MAG-2, son tiroir ouvert, vendait sur
 * MAG-1 et encaissait une facture à crédit de MAG-1 : session de MAG-1 +6 300,
 * session de MAG-2 0. Sans emplacement, le serveur prenait le site principal.
 */
describe('Vendre et encaisser dans sa boutique (lot 13-D1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let adminToken: string;
  const tokens: Record<string, string> = {};
  let fixtures: RoleFixture[] = [];
  const sites: Record<'A' | 'B', { id: number; nom: string; caisse: number }> = {
    A: { id: 0, nom: '', caisse: 0 },
    B: { id: 0, nom: '', caisse: 0 },
  };
  const sessions: number[] = [];
  let produitId: number;
  let clientId: number;
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const fixture = (role: string) => fixtures.find((f) => f.role === role)!;
  const ligne = () => [{ produit_id: produitId, quantite: 1, prix_unitaire: 1500 }];
  const stockA = async () =>
    Number(
      (await pool.query('SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2', [produitId, sites.A.id]))
        .rows[0].quantite
    );

  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    for (const cle of ['A', 'B'] as const) {
      const nom = `Boutique ${cle} chez soi ${suffix}`;
      const { rows } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
        [`VC${cle}-${suffix}`.slice(0, 20), nom]
      );
      sites[cle].id = rows[0].id;
      sites[cle].nom = nom;
      sites[cle].caisse = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
    }
    produitId = await TestDB.createTestProduct({ reference: `TEST-REF-VC-${suffix}`, nom: `Clé USB chez soi ${suffix}`, prix_vente: 1500, stock: 0 });
    await costedStockIn(pool, { produitId, locationId: sites.A.id, quantite: 20, unitCost: 1000 });
    await costedStockIn(pool, { produitId, locationId: sites.B.id, quantite: 20, unitCost: 1000 });
    clientId = await TestDB.createTestClient({ nom: `Client chez soi ${suffix}` });
    fixtures = await createRoleFixtures();
    // Vendeur et caissier de Yopougon (B), sa boutique par défaut.
    for (const role of ['magasin_staff', 'caissier']) {
      await pool.query(
        'INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)',
        [fixture(role).id, sites.B.id]
      );
    }
    for (const f of fixtures) {
      tokens[f.role] = (await request(app).post('/api/auth/login').send({ username: f.username, password: f.password })).body.data.token;
    }
  });

  afterAll(async () => {
    try {
      await pool.query(
        "UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP WHERE id = ANY($1::int[]) AND statut = 'ouverte'",
        [sessions]
      );
      // Les suites suivantes comptent les débiteurs et les magasins actifs :
      // rien de ce test ne doit leur rester (factures, deux boutiques).
      const ids = [sites.A.id, sites.B.id];
      const { rows: f } = await pool.query('SELECT id FROM factures WHERE location_id = ANY($1::int[])', [ids]);
      await TestDB.deleteInvoicesByIds(f.map((r: { id: number }) => r.id));
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [ids]);
      await removeRoleFixtures(fixtures);
    } catch {
      // le nettoyage ne doit jamais faire échouer la suite
    } finally {
      await pool.end();
    }
  });

  const ouvrirCaisse = async (cle: 'A' | 'B', jeton: string) => {
    const res = await request(app).post('/api/caisse/ouvrir').set(auth(jeton)).send({ magasin_id: sites[cle].caisse, fond_initial: 0 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data?.id ?? res.body.data?.session?.id;
    sessions.push(id);
    return Number(id);
  };

  it('la liste des boutiques de vente du vendeur ne contient que la sienne', async () => {
    const vendeur = await request(app).get('/api/produits/ventes/locations').set(auth(tokens.magasin_staff));
    expect(vendeur.status).toBe(200);
    expect(vendeur.body.data).toEqual([expect.objectContaining({ id: sites.B.id, est_defaut: true })]);
    const admin = await request(app).get('/api/produits/ventes/locations').set(auth(adminToken));
    const ids = admin.body.data.map((b: { id: number }) => b.id);
    expect(ids).toEqual(expect.arrayContaining([sites.A.id, sites.B.id]));
  });

  it('D2 rejoué : vendre sur une autre boutique est refusé, rien n’est écrit', async () => {
    const avant = [await stockA(), Number((await pool.query('SELECT count(*) n FROM factures WHERE tiers_id = $1', [clientId])).rows[0].n)];
    const res = await request(app)
      .post('/api/factures')
      .set(auth(tokens.magasin_staff))
      .send({ tiers_id: clientId, location_id: sites.A.id, lignes: ligne() });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HORS_AFFECTATION');
    expect(res.body.error).toBe(`Vous n’êtes pas affecté à ${sites.A.nom} : vous vendez à ${sites.B.nom}.`);
    expect([await stockA(), Number((await pool.query('SELECT count(*) n FROM factures WHERE tiers_id = $1', [clientId])).rows[0].n)]).toEqual(avant);

    const devis = await request(app)
      .post('/api/devis')
      .set(auth(tokens.magasin_staff))
      .send({ tiers_id: clientId, location_id: sites.A.id, lignes: ligne() });
    expect(devis.status).toBe(403);
    expect(devis.body.code).toBe('HORS_AFFECTATION');
  });

  it('sans emplacement, la vente part de sa boutique par défaut, plus de la principale', async () => {
    const res = await request(app).post('/api/factures').set(auth(tokens.magasin_staff)).send({ tiers_id: clientId, lignes: ligne() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { rows } = await pool.query('SELECT location_id FROM factures WHERE id = $1', [res.body.data.id]);
    expect(rows[0].location_id).toBe(sites.B.id);

    const devis = await request(app).post('/api/devis').set(auth(tokens.magasin_staff)).send({ tiers_id: clientId, lignes: ligne() });
    expect(devis.status, JSON.stringify(devis.body)).toBe(201);
    expect((await pool.query('SELECT location_id FROM devis WHERE id = $1', [devis.body.data.id])).rows[0].location_id).toBe(sites.B.id);
  });

  it('D2 rejoué : la facture à crédit de MAG-A encaissée à MAG-B entre dans le tiroir de MAG-B', async () => {
    const sessionA = await ouvrirCaisse('A', adminToken);
    const sessionB = await ouvrirCaisse('B', tokens.magasin_staff);
    const facture = await request(app)
      .post('/api/factures')
      .set(auth(adminToken))
      .send({ tiers_id: clientId, location_id: sites.A.id, lignes: ligne() });
    expect(facture.status, JSON.stringify(facture.body)).toBe(201);
    const mouvementsA = async () =>
      Number((await pool.query('SELECT count(*) n FROM mouvements_caisse WHERE session_caisse_id = $1', [sessionA])).rows[0].n);
    const avantA = await mouvementsA();

    // Une session nommée d'une autre boutique : refus, rien n'est écrit.
    const autreTiroir = await request(app)
      .post('/api/paiements')
      .set(auth(tokens.magasin_staff))
      .send({ facture_id: facture.body.data.id, montant: 500, methode_paiement: 'espece', session_caisse_id: sessionA });
    expect(autreTiroir.status).toBe(403);
    expect(autreTiroir.body.code).toBe('HORS_AFFECTATION');

    const pay = await request(app)
      .post('/api/paiements')
      .set(auth(tokens.magasin_staff))
      .send({ facture_id: facture.body.data.id, montant: 500, methode_paiement: 'espece' });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.data.session_caisse_id).toBe(sessionB);
    expect(pay.body.message).toContain(`Encaissé à ${sites.B.nom} pour une facture de ${sites.A.nom}.`);
    const { rows: [p] } = await pool.query('SELECT session_caisse_id, magasin_id FROM paiements WHERE id = $1', [pay.body.data.direct_paiement_id]);
    expect(p).toEqual({ session_caisse_id: sessionB, magasin_id: sites.B.caisse });
    expect(await mouvementsA()).toBe(avantA);
    // La facture garde sa boutique.
    expect((await pool.query('SELECT location_id FROM factures WHERE id = $1', [facture.body.data.id])).rows[0].location_id).toBe(sites.A.id);

    // L'admin, lui, encaisse à la boutique de la facture, comme avant.
    const admin = await request(app)
      .post('/api/paiements')
      .set(auth(adminToken))
      .send({ facture_id: facture.body.data.id, montant: 500, methode_paiement: 'espece' });
    expect(admin.status).toBe(201);
    expect(admin.body.data.session_caisse_id).toBe(sessionA);
  });

  it('un acompte en espèces entre dans le tiroir de sa boutique, jamais d’une autre', async () => {
    // Les caisses de A et de B ont été ouvertes au test précédent.
    const ailleurs = await request(app)
      .post(`/api/tiers/${clientId}/acomptes-client`)
      .set(auth(tokens.magasin_staff))
      .send({ montant: 1000, methode_paiement: 'espece', magasin_id: sites.A.caisse });
    expect(ailleurs.status).toBe(403);
    expect(ailleurs.body.code).toBe('HORS_AFFECTATION');
    expect(ailleurs.body.error).toBe(`Vous n’êtes pas affecté à ${sites.A.nom} : encaissez sur la caisse de votre boutique.`);
    const { rows: [n] } = await pool.query('SELECT count(*)::int AS n FROM acomptes_clients WHERE tiers_id = $1', [clientId]);
    expect(n.n).toBe(0);
    const ici = await request(app)
      .post(`/api/tiers/${clientId}/acomptes-client`)
      .set(auth(tokens.magasin_staff))
      .send({ montant: 1000, methode_paiement: 'espece', magasin_id: sites.B.caisse });
    expect(ici.status, JSON.stringify(ici.body)).toBe(201);
    await pool.query('DELETE FROM acomptes_clients WHERE tiers_id = $1', [clientId]).catch(() => undefined);
  });

  it('vente comptoir : sa boutique par défaut, jamais une autre', async () => {
    const ailleurs = await request(app)
      .post('/api/factures/comptoir')
      .set(auth(tokens.caissier))
      .send({ location_id: sites.A.id, lignes: ligne(), paiements: [{ methode_paiement: 'espece' }] });
    expect(ailleurs.status).toBe(403);
    expect(ailleurs.body.code).toBe('HORS_AFFECTATION');

    const ici = await request(app)
      .post('/api/factures/comptoir')
      .set(auth(tokens.caissier))
      .send({ lignes: ligne(), paiements: [{ methode_paiement: 'espece' }] });
    expect(ici.status, JSON.stringify(ici.body)).toBe(201);
    const factureId = ici.body.data.facture_id ?? ici.body.data.facture?.id;
    expect((await pool.query('SELECT location_id FROM factures WHERE id = $1', [factureId])).rows[0].location_id).toBe(sites.B.id);
  });

  it('confirmer le devis d’une autre boutique est refusé', async () => {
    const devis = await request(app)
      .post('/api/devis')
      .set(auth(adminToken))
      .send({ tiers_id: clientId, location_id: sites.A.id, lignes: ligne() });
    expect(devis.status, JSON.stringify(devis.body)).toBe(201);
    const confirmer = await request(app)
      .patch(`/api/devis/${devis.body.data.id}/statut`)
      .set(auth(tokens.magasin_staff))
      .send({ statut: 'accepte' });
    expect(confirmer.status).toBe(403);
    expect(confirmer.body.code).toBe('HORS_AFFECTATION');
    expect((await pool.query('SELECT statut FROM devis WHERE id = $1', [devis.body.data.id])).rows[0].statut).not.toBe('accepte');
  });

  it('un vendeur sans aucune affectation, avec plusieurs boutiques, ne vend nulle part', async () => {
    // Le compte dépôt n'est pas un vendeur ; on prend un vendeur neuf, non affecté.
    const { rows } = await pool.query(
      `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif, must_change_password)
       SELECT $1, $2, u.password_hash, 'Vendeur sans boutique', r.id, true, false
         FROM utilisateurs u, roles r WHERE u.id = $3 AND r.nom = 'magasin_staff'
       RETURNING id`,
      [`vc-sans-${suffix}`, `vc-sans-${suffix}@test.local`, fixture('magasin_staff').id]
    );
    const id = rows[0].id;
    try {
      const jeton = (await request(app).post('/api/auth/login').send({ username: `vc-sans-${suffix}`, password: fixture('magasin_staff').password })).body.data.token;
      const res = await request(app).post('/api/factures').set(auth(jeton)).send({ tiers_id: clientId, lignes: ligne() });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('AUCUNE_BOUTIQUE');
      expect(res.body.error).toMatch(/aucune boutique : l’administrateur l’indique sur votre fiche/);
    } finally {
      await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = $1', [id]);
      await pool.query('DELETE FROM utilisateurs WHERE id = $1', [id]);
    }
  });

  it('un seul magasin actif : le caissier non affecté ouvre sa caisse et encaisse (rien à régler)', async () => {
    // La base de test porte les boutiques des autres suites : on n'en laisse
    // qu'une le temps du test (caisses fermées d'abord, trigger 115), puis on
    // rend leur état à celles qu'on a désactivées.
    const { rows: [principal] } = await pool.query(
      "SELECT id FROM stock_locations WHERE est_principal AND actif AND location_type = 'magasin' ORDER BY id LIMIT 1"
    );
    const { rows: autres } = await pool.query(
      "SELECT id FROM stock_locations WHERE actif AND location_type = 'magasin' AND id <> $1",
      [principal.id]
    );
    const autresIds = autres.map((r: { id: number }) => r.id);
    const { rows: [caissePrincipale] } = await pool.query('SELECT id FROM magasins WHERE location_id = $1', [principal.id]);
    const { rows: [u] } = await pool.query(
      `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif, must_change_password)
       SELECT $1, $2, u.password_hash, 'Caissier boutique unique', r.id, true, false
         FROM utilisateurs u, roles r WHERE u.id = $3 AND r.nom = 'caissier'
       RETURNING id`,
      [`vc-seul-${suffix}`, `vc-seul-${suffix}@test.local`, fixture('caissier').id]
    );
    await pool.query(
      `UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP
        WHERE statut = 'ouverte' AND magasin_id IN (SELECT id FROM magasins WHERE location_id = ANY($1::int[]) OR location_id = $2)`,
      [autresIds, principal.id]
    );
    // Une boutique dont le Défectueux garde des articles refuse de se désactiver (trigger 140). Les suites
    // d'avant (retours, transferts) peuvent en laisser : on les sort par une perte, comme à l'écran, pour que
    // ce test ne dépende pas de l'ordre ni du ménage des autres fichiers.
    const { rows: defectueuxPleins } = await pool.query(
      `SELECT spl.produit_id, spl.location_id, spl.quantite
         FROM stock_par_location spl
         JOIN stock_locations d ON d.id = spl.location_id AND d.location_type = 'defectueux'
        WHERE d.boutique_id = ANY($1::int[]) AND spl.quantite > 0`,
      [autresIds]
    );
    if (defectueuxPleins.length > 0) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const r of defectueuxPleins) {
          await applyStockMovement(client, {
            produitId: Number(r.produit_id),
            locationId: Number(r.location_id),
            delta: -Number(r.quantite),
            type: 'perte',
            raison: 'Nettoyage test 13-D1',
            reference: null,
            motifCode: 'casse',
          });
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
    await pool.query('UPDATE stock_locations SET actif = false WHERE id = ANY($1::int[])', [autresIds]);
    try {
      const jeton = (await request(app).post('/api/auth/login').send({ username: `vc-seul-${suffix}`, password: fixture('caissier').password })).body.data.token;
      const caisses = await request(app).get('/api/caisse/magasins').set(auth(jeton));
      expect(caisses.body.data.map((m: { id: number }) => m.id)).toEqual([caissePrincipale.id]);
      const ouverte = await request(app).post('/api/caisse/ouvrir').set(auth(jeton)).send({ magasin_id: caissePrincipale.id, fond_initial: 0 });
      expect(ouverte.status, JSON.stringify(ouverte.body)).toBe(201);
      sessions.push(ouverte.body.data?.id ?? ouverte.body.data?.session?.id);
      await costedStockIn(pool, { produitId, locationId: principal.id, quantite: 2, unitCost: 1000 });
      const vente = await request(app)
        .post('/api/factures/comptoir')
        .set(auth(jeton))
        .send({ lignes: ligne(), paiements: [{ methode_paiement: 'espece' }] });
      expect(vente.status, JSON.stringify(vente.body)).toBe(201);
      const factureId = vente.body.data.facture_id ?? vente.body.data.facture?.id;
      expect((await pool.query('SELECT location_id FROM factures WHERE id = $1', [factureId])).rows[0].location_id).toBe(principal.id);
      await TestDB.deleteInvoicesByIds([factureId]);
    } finally {
      await pool.query(
        "UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP WHERE statut = 'ouverte' AND magasin_id = $1",
        [caissePrincipale.id]
      );
      await pool.query('UPDATE stock_locations SET actif = true WHERE id = ANY($1::int[])', [autresIds]);
      // Le compte a ouvert une session : il reste (désactivé), comme un ancien employé.
      await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = $1', [u.id]);
      await pool.query('UPDATE utilisateurs SET actif = false WHERE id = $1', [u.id]);
    }
  });

  it('une seule boutique et aucune affectation : on y vend (« un magasin : rien à régler »)', () => {
    const b = (id: number, affectee: boolean) => ({ id, code: `M${id}`, nom: `M${id}`, est_principal: id === 1, est_defaut: false, affectee });
    expect(choisirBoutiquesDeVente({ partout: false, actives: [b(1, false)], aDesAffectations: false }).map((x) => x.id)).toEqual([1]);
    // Affecté ailleurs (un dépôt) : pas de tolérance.
    expect(choisirBoutiquesDeVente({ partout: false, actives: [b(1, false)], aDesAffectations: true })).toEqual([]);
    // Deux boutiques, aucune affectation : refus.
    expect(choisirBoutiquesDeVente({ partout: false, actives: [b(1, false), b(2, false)], aDesAffectations: false })).toEqual([]);
    expect(choisirBoutiquesDeVente({ partout: false, actives: [b(1, false), b(2, true)], aDesAffectations: true }).map((x) => x.id)).toEqual([2]);
    expect(choisirBoutiquesDeVente({ partout: true, actives: [b(1, false), b(2, false)], aDesAffectations: false }).map((x) => x.id)).toEqual([1, 2]);
  });
});
