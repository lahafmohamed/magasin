import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';

/**
 * Étape 5 « Achats justes » — lots 16-A, 16-B, 17-A, 17-B, par l'API.
 *
 * 16-A : une commande n'est pas une dette (ni facture, ni écriture, ni solde).
 * 16-B : six statuts en sens unique ; seul un brouillon se modifie ou se supprime.
 * 17-A : une réception n'entre qu'une fois (verrou, clé, relecture, 404/409/422).
 * 17-B : le coût d'entrée ne dépend pas de qui reçoit ; un 0 est un vrai 0.
 */
describe('Achats justes (étape 5)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let fixtures: RoleFixture[] = [];
  const tokens = new Map<SupportedTestRole, string>();
  const as = (role: SupportedTestRole) => ({ Authorization: `Bearer ${tokens.get(role)}` });

  let depotId: number;
  let fournisseurId: number;
  const produitIds: number[] = [];
  const commandeIds: number[] = [];
  let n = 0;

  beforeAll(async () => {
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      tokens.set(f.role, login.body.data.token);
    }
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'depot', true) RETURNING id`,
      [`TE5D-${suffix}`.slice(0, 20), `Dépôt E5 ${suffix}`]
    );
    depotId = loc.id;
    const { rows: [t] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur E5 ${suffix}`]
    );
    fournisseurId = t.id;
  });

  afterAll(async () => {
    try {
      const { rows: recs } = await pool.query('SELECT id FROM receptions WHERE commande_id = ANY($1::int[])', [commandeIds]);
      const recIds = recs.map((r) => r.id);
      await pool.query('DELETE FROM reception_lignes WHERE reception_id = ANY($1::int[])', [recIds]);
      await pool.query('DELETE FROM receptions WHERE id = ANY($1::int[])', [recIds]);
      await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
      const { rows: ffs } = await pool.query('SELECT id FROM factures_fournisseur WHERE tiers_id = $1', [fournisseurId]);
      const ffIds = ffs.map((f) => f.id);
      await pool.query('DELETE FROM paiements_fournisseur WHERE facture_id = ANY($1::int[])', [ffIds]);
      await pool.query('DELETE FROM facture_fournisseur_lignes WHERE facture_id = ANY($1::int[])', [ffIds]);
      await pool.query("DELETE FROM ecritures_comptables WHERE piece_type = 'facture_fournisseur' AND piece_id = ANY($1::int[])", [ffIds]);
      await pool.query('DELETE FROM factures_fournisseur WHERE id = ANY($1::int[])', [ffIds]);
      await pool.query('DELETE FROM commande_lignes WHERE commande_id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM commandes_fournisseur WHERE id = ANY($1::int[])', [commandeIds]);
      await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM compte_fournisseur_lignes WHERE tiers_id = $1', [fournisseurId]);
      await pool.query('DELETE FROM tiers WHERE id = $1', [fournisseurId]);
      await pool.query('DELETE FROM stock_locations WHERE id = $1', [depotId]);
      await removeRoleFixtures(fixtures);
    } catch {
      // cleanup must never fail the suite
    } finally {
      await pool.end();
    }
  });

  async function produit(prixAchat = 1000): Promise<number> {
    n += 1;
    const { rows: [p] } = await pool.query(
      `INSERT INTO produits (reference, nom, categorie, prix_achat, prix_vente, stock, stock_min)
       VALUES ($1, $2, 'Test E5', $3, $4, 0, 0) RETURNING id`,
      [`TEST-E5-${suffix}-${n}`, `Produit E5 ${suffix} ${n}`, prixAchat, prixAchat * 2]
    );
    produitIds.push(p.id);
    return p.id;
  }

  async function commande(lignes: { produit_id: number; quantite: number; prix_unitaire: number }[], envoyer = true) {
    const res = await request(app).post('/api/commandes').set(as('manager')).send({ tiers_id: fournisseurId, lignes });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    commandeIds.push(res.body.id);
    if (envoyer) {
      const sent = await request(app).put(`/api/commandes/${res.body.id}/statut`).set(as('manager')).send({ statut: 'envoyee' });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    }
    return res.body as { id: number; numero_commande: string };
  }

  const statut = async (id: number) =>
    (await pool.query('SELECT statut FROM commandes_fournisseur WHERE id = $1', [id])).rows[0]?.statut;
  const stock = async (produitId: number) => {
    const { rows } = await pool.query(
      'SELECT quantite, cmp, valeur_stock FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
      [produitId, depotId]
    );
    return rows[0]
      ? { quantite: Number(rows[0].quantite), cmp: Number(rows[0].cmp), valeur: Number(rows[0].valeur_stock) }
      : { quantite: 0, cmp: 0, valeur: 0 };
  };
  const soldeFournisseur = async () =>
    Number((await pool.query('SELECT calculer_solde_fournisseur($1) AS s', [fournisseurId])).rows[0].s);
  const recevoir = (role: SupportedTestRole, body: Record<string, unknown>) =>
    request(app).post('/api/receptions').set(as(role)).send({ location_id: depotId, ...body });

  describe('16-A · une commande n’est pas une dette', () => {
    it('créer, modifier, supprimer : aucune facture, aucune écriture, aucun solde', async () => {
      const p = await produit();
      const avant = await soldeFournisseur();
      const ecrituresAvant = Number((await pool.query('SELECT count(*)::int AS n FROM ecritures_comptables')).rows[0].n);

      const cmd = await commande([{ produit_id: p, quantite: 3, prix_unitaire: 1000 }], false);
      expect(await statut(cmd.id)).toBe('brouillon');
      const modif = await request(app).put(`/api/commandes/${cmd.id}`).set(as('manager'))
        .send({ tiers_id: fournisseurId, lignes: [{ produit_id: p, quantite: 2, prix_unitaire: 1000 }] });
      expect(modif.status).toBe(200);

      const { rows: ff } = await pool.query('SELECT id FROM factures_fournisseur WHERE commande_id = $1', [cmd.id]);
      expect(ff).toHaveLength(0);
      expect(await soldeFournisseur()).toBe(avant);
      const match = await request(app).get(`/api/commandes/${cmd.id}/match`).set(as('manager'));
      expect(match.body.data).toMatchObject({ nb_factures: 0, violations: [] });

      const del = await request(app).delete(`/api/commandes/${cmd.id}`).set(as('admin'));
      expect(del.status).toBe(200);
      expect(await statut(cmd.id)).toBeUndefined();
      const ecrituresApres = Number((await pool.query('SELECT count(*)::int AS n FROM ecritures_comptables')).rows[0].n);
      expect(ecrituresApres).toBe(ecrituresAvant);
      const { rows: trace } = await pool.query(
        `SELECT document_numero FROM audit_log WHERE table_name = 'commandes_fournisseur' AND action = 'delete' AND record_id = $1`,
        [cmd.id]
      );
      expect(trace.map((t) => t.document_numero)).toEqual([cmd.numero_commande]);
    });

    it('D4 rejoué : commande, réception, vraie facture → une seule dette', async () => {
      const p = await produit(2900);
      const avant = await soldeFournisseur();
      const cmd = await commande([{ produit_id: p, quantite: 5, prix_unitaire: 2900 }]);
      expect(await soldeFournisseur()).toBe(avant);
      const rec = await recevoir('depot_staff', {
        commande_id: cmd.id, lignes: [{ produit_id: p, quantite_commandee: 5, quantite_recue: 5 }],
      });
      expect(rec.status).toBe(201);
      expect(await statut(cmd.id)).toBe('recue');

      const facture = await request(app).post('/api/factures-fournisseur').set(as('manager')).send({
        tiers_id: fournisseurId,
        commande_id: cmd.id,
        numero_facture_fournisseur: `DRV-${suffix}`,
        date_facture: new Date().toISOString().slice(0, 10),
        lignes: [{ produit_id: p, quantite: 5, prix_unitaire: 2900 }],
      });
      expect(facture.status, JSON.stringify(facture.body)).toBe(201);
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM factures_fournisseur WHERE commande_id = $1 AND statut <> 'annulee'",
        [cmd.id]
      );
      expect(rows[0].n).toBe(1);
      expect(await soldeFournisseur()).toBe(avant + 14500);
      const match = await request(app).get(`/api/commandes/${cmd.id}/match`).set(as('manager'));
      expect(match.body.data).toMatchObject({ nb_factures: 1, violations: [] });
    });
  });

  describe('16-B · des statuts qui ne reviennent pas en arrière', () => {
    it('brouillon → envoyée → reçue en partie → soldée, et rien en arrière', async () => {
      const p = await produit();
      const cmd = await commande([{ produit_id: p, quantite: 10, prix_unitaire: 1000 }], false);
      const put = (statut: string, motif?: string) =>
        request(app).put(`/api/commandes/${cmd.id}/statut`).set(as('manager')).send({ statut, ...(motif ? { motif } : {}) });

      expect((await put('soldee')).body.code).toBe('TRANSITION_COMMANDE_INTERDITE');
      expect((await put('envoyee')).status).toBe(200);
      const meme = await put('envoyee');
      expect(meme.status).toBe(200);
      expect(meme.body.data).toMatchObject({ statut: 'envoyee', inchange: true });

      const retour = await put('brouillon');
      expect(retour.status).toBe(409);
      expect(retour.body.code).toBe('TRANSITION_COMMANDE_INTERDITE');
      expect((await put('recue')).status).toBe(409);
      const modif = await request(app).put(`/api/commandes/${cmd.id}`).set(as('manager'))
        .send({ tiers_id: fournisseurId, lignes: [{ produit_id: p, quantite: 1, prix_unitaire: 1 }] });
      expect(modif.status).toBe(409);
      expect(modif.body.code).toBe('COMMANDE_NON_MODIFIABLE');
      const del = await request(app).delete(`/api/commandes/${cmd.id}`).set(as('admin'));
      expect(del.status).toBe(409);
      expect(del.body.code).toBe('COMMANDE_NON_SUPPRIMABLE');

      expect((await recevoir('depot_staff', {
        commande_id: cmd.id, lignes: [{ produit_id: p, quantite_commandee: 10, quantite_recue: 4 }],
      })).status).toBe(201);
      expect(await statut(cmd.id)).toBe('recue_partiel');
      const liste = await request(app).get(`/api/commandes?search=${cmd.numero_commande}`).set(as('manager'));
      expect(liste.body.data[0]).toMatchObject({ quantite_commandee: 10, quantite_recue: 4, reste_a_recevoir: 6 });

      const annuler = await put('annulee');
      expect(annuler.status).toBe(409);
      expect(annuler.body.error).toMatch(/Soldez le reste/);
      const solder = await put('soldee', 'Rupture chez le fournisseur');
      expect(solder.status).toBe(200);
      const { rows: [c] } = await pool.query(
        'SELECT statut, cloture_par, cloture_le, motif_cloture FROM commandes_fournisseur WHERE id = $1',
        [cmd.id]
      );
      expect(c).toMatchObject({ statut: 'soldee', motif_cloture: 'Rupture chez le fournisseur' });
      expect(c.cloture_par).toBeTruthy();
      expect(c.cloture_le).toBeTruthy();
      for (const s of ['envoyee', 'annulee', 'recue_partiel', 'brouillon']) {
        expect((await put(s)).status, s).toBe(409);
      }
      const apres = await request(app).get(`/api/commandes?search=${cmd.numero_commande}`).set(as('manager'));
      expect(apres.body.data[0].reste_a_recevoir).toBe(0);
    });

    it('D5 et D6 rejoués : une commande annulée ou en brouillon ne se réceptionne pas', async () => {
      const p = await produit();
      const brouillon = await commande([{ produit_id: p, quantite: 5, prix_unitaire: 1000 }], false);
      const refus = await recevoir('depot_staff', {
        commande_id: brouillon.id, lignes: [{ produit_id: p, quantite_commandee: 5, quantite_recue: 5 }],
      });
      expect(refus.status).toBe(409);
      expect(refus.body.code).toBe('COMMANDE_NON_RECEVABLE');

      const annulee = await commande([{ produit_id: p, quantite: 5, prix_unitaire: 1000 }]);
      expect((await request(app).put(`/api/commandes/${annulee.id}/statut`).set(as('manager')).send({ statut: 'annulee' })).status).toBe(200);
      const avant = await stock(p);
      const refus2 = await recevoir('admin', {
        commande_id: annulee.id, lignes: [{ produit_id: p, quantite_commandee: 5, quantite_recue: 5 }],
      });
      expect(refus2.status).toBe(409);
      expect(refus2.body.code).toBe('COMMANDE_NON_RECEVABLE');
      expect(await stock(p)).toEqual(avant);
      expect(await statut(annulee.id)).toBe('annulee');
      // Rouvrir une commande annulée : refusé.
      expect((await request(app).put(`/api/commandes/${annulee.id}/statut`).set(as('manager')).send({ statut: 'envoyee' })).status).toBe(409);
    });
  });

  describe('17-A · une réception n’entre qu’une fois', () => {
    it('404, 422 et clé de saisie : un renvoi rend la même réception', async () => {
      const p = await produit();
      const absent = await recevoir('manager', {
        commande_id: 99999999, lignes: [{ produit_id: p, quantite_commandee: 1, quantite_recue: 1 }],
      });
      expect(absent.status).toBe(404);
      expect(absent.body.code).toBe('COMMANDE_INTROUVABLE');

      const cmd = await commande([{ produit_id: p, quantite: 8, prix_unitaire: 1000 }]);
      const vide = await recevoir('depot_staff', {
        commande_id: cmd.id, lignes: [{ produit_id: p, quantite_commandee: 8, quantite_recue: 0 }],
      });
      expect(vide.status).toBe(422);
      expect(vide.body.code).toBe('RECEPTION_VIDE');

      const cle = `cle-e5-${suffix}-a`;
      const corps = { commande_id: cmd.id, cle_saisie: cle, lignes: [{ produit_id: p, quantite_commandee: 8, quantite_recue: 3 }] };
      const [un, deux] = await Promise.all([recevoir('depot_staff', corps), recevoir('depot_staff', corps)]);
      expect([un.status, deux.status].sort()).toEqual([200, 201]);
      expect(un.body.data.id).toBe(deux.body.data.id);
      expect((await stock(p)).quantite).toBe(3);
      const encore = await recevoir('depot_staff', corps);
      expect(encore.status).toBe(200);
      expect(encore.body.data).toMatchObject({ id: un.body.data.id, deja_enregistree: true });

      const autre = await recevoir('depot_staff', { ...corps, lignes: [{ produit_id: p, quantite_commandee: 8, quantite_recue: 4 }] });
      expect(autre.status).toBe(409);
      expect(autre.body.code).toBe('RECEPTION_CLE_AUTRE_CONTENU');
      expect((await stock(p)).quantite).toBe(3);
    });

    it('D2 rejoué : un second poste ouvert avant la première validation relit le déjà reçu', async () => {
      const p = await produit();
      const cmd = await commande([{ produit_id: p, quantite: 20, prix_unitaire: 1000 }]);
      const lu = await request(app).get(`/api/receptions/order/${cmd.id}`).set(as('depot_staff'));
      expect(lu.body.data.derniere_reception_id).toBeNull();

      const lignes = [{ produit_id: p, quantite_commandee: 20, quantite_recue: 8 }];
      const premier = await recevoir('depot_staff', { commande_id: cmd.id, lignes, derniere_reception_id: null, cle_saisie: `cle-e5-${suffix}-b1` });
      expect(premier.status).toBe(201);
      const second = await recevoir('depot_staff', { commande_id: cmd.id, lignes, derniere_reception_id: null, cle_saisie: `cle-e5-${suffix}-b2` });
      expect(second.status).toBe(409);
      expect(second.body.code).toBe('RECEPTION_MODIFIEE');
      expect((await stock(p)).quantite).toBe(8);

      const relu = await request(app).get(`/api/receptions/order/${cmd.id}`).set(as('depot_staff'));
      expect(relu.body.data.derniere_reception_id).toBe(premier.body.data.id);
      expect(relu.body.data.lignes[0]).toMatchObject({ quantite_deja_recue: 8, quantite_restante: 12 });
      const reprise = await recevoir('depot_staff', {
        commande_id: cmd.id, lignes, derniere_reception_id: relu.body.data.derniere_reception_id, cle_saisie: `cle-e5-${suffix}-b3`,
      });
      expect(reprise.status).toBe(201);
      expect((await stock(p)).quantite).toBe(16);
    });

    it('D1 rejoué : quatre validations simultanées de la même commande n’entrent qu’une fois', async () => {
      const commandes: { id: number; p: number }[] = [];
      for (let i = 0; i < 3; i++) {
        const p = await produit();
        const cmd = await commande([{ produit_id: p, quantite: 5, prix_unitaire: 1000 }]);
        commandes.push({ id: cmd.id, p });
      }
      const envois = commandes.flatMap(({ id, p }) =>
        [0, 1, 2, 3].map(() => recevoir('depot_staff', { commande_id: id, lignes: [{ produit_id: p, quantite_commandee: 5, quantite_recue: 5 }] }))
      );
      const reponses = await Promise.all(envois);
      expect(reponses.filter((r) => r.status === 201)).toHaveLength(3);
      expect(reponses.every((r) => [201, 409, 422].includes(r.status))).toBe(true);
      for (const { id, p } of commandes) {
        expect((await stock(p)).quantite).toBe(5);
        const { rows } = await pool.query('SELECT count(*)::int AS n FROM receptions WHERE commande_id = $1', [id]);
        expect(rows[0].n).toBe(1);
        expect(await statut(id)).toBe('recue');
      }
    });

    it('une commande reçue ne se supprime pas, même par la base', async () => {
      const p = await produit();
      const cmd = await commande([{ produit_id: p, quantite: 2, prix_unitaire: 1000 }]);
      expect((await recevoir('manager', { commande_id: cmd.id, lignes: [{ produit_id: p, quantite_commandee: 2, quantite_recue: 2 }] })).status).toBe(201);
      const del = await request(app).delete(`/api/commandes/${cmd.id}`).set(as('admin'));
      expect(del.status).toBe(409);
      // Migration 143 : la clé étrangère des réceptions retient la commande
      // (ses lignes retirées d'abord, dans une transaction annulée ensuite).
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('DELETE FROM commande_lignes WHERE commande_id = $1', [cmd.id]);
        const err = await c.query('DELETE FROM commandes_fournisseur WHERE id = $1', [cmd.id]).catch((e) => e);
        expect(err?.code).toBe('23001'); // restrict_violation (ON DELETE RESTRICT)
        expect(err?.constraint).toBe('receptions_commande_id_fkey');
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
  });

  describe('Retours du test Gemini (round 1)', () => {
    it('R1-01 : la marchandise ne se range ni dans un « Défectueux » ni dans un emplacement inconnu', async () => {
      const { rows: [mag] } = await pool.query(
        `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
        [`TE5M-${suffix}`.slice(0, 20), `Boutique E5 ${suffix}`]
      );
      const { rows: [def] } = await pool.query(
        `SELECT id FROM stock_locations WHERE boutique_id = $1 AND location_type = 'defectueux'`,
        [mag.id]
      );
      try {
        const p = await produit();
        const cmd = await commande([{ produit_id: p, quantite: 2, prix_unitaire: 1000 }]);
        const lignes = [{ produit_id: p, quantite_commandee: 2, quantite_recue: 2 }];
        const versDefectueux = await recevoir('manager', { commande_id: cmd.id, lignes, location_id: def.id });
        expect(versDefectueux.status).toBe(422);
        expect(versDefectueux.body.code).toBe('EMPLACEMENT_DEFECTUEUX');
        const inconnu = await recevoir('manager', { commande_id: cmd.id, lignes, location_id: 99999999 });
        expect(inconnu.status).toBe(422);
        expect(inconnu.body.code).toBe('EMPLACEMENT_INTROUVABLE');
        expect(await statut(cmd.id)).toBe('envoyee');
      } finally {
        await pool.query('DELETE FROM stock_locations WHERE id = ANY($1::int[])', [[def.id, mag.id]]).catch(() => {});
        await pool.query('DELETE FROM magasins WHERE location_id = $1', [mag.id]).catch(() => {});
        await pool.query('DELETE FROM stock_locations WHERE id = $1', [mag.id]).catch(() => {});
      }
    });

    it('R1-02 et R1-03 : une réception d’une commande soldée reste ; deux suppressions simultanées n’en font qu’une', async () => {
      const p = await produit();
      const soldee = await commande([{ produit_id: p, quantite: 5, prix_unitaire: 1000 }]);
      const r1 = await recevoir('manager', { commande_id: soldee.id, lignes: [{ produit_id: p, quantite_commandee: 5, quantite_recue: 2 }] });
      expect((await request(app).put(`/api/commandes/${soldee.id}/statut`).set(as('manager')).send({ statut: 'soldee' })).status).toBe(200);
      const refus = await request(app).delete(`/api/receptions/${r1.body.data.id}`).set(as('admin'));
      expect(refus.status).toBe(409);
      expect(refus.body.code).toBe('COMMANDE_CLOTUREE');
      expect((await stock(p)).quantite).toBe(2);

      const q = await produit();
      const ouverte = await commande([{ produit_id: q, quantite: 5, prix_unitaire: 1000 }]);
      const r2 = await recevoir('manager', { commande_id: ouverte.id, lignes: [{ produit_id: q, quantite_commandee: 5, quantite_recue: 3 }] });
      const [a, b] = await Promise.all([
        request(app).delete(`/api/receptions/${r2.body.data.id}`).set(as('admin')),
        request(app).delete(`/api/receptions/${r2.body.data.id}`).set(as('admin')),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 404]);
      expect((await stock(q)).quantite).toBe(0);
      expect(await statut(ouverte.id)).toBe('envoyee');
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM mouvements_stock WHERE reference_liee = $1`,
        [`RECEPTION-DELETE-${r2.body.data.id}`]
      );
      expect(rows[0].n).toBe(1);
    });

    it('R1-06 et R1-07 : même saisie avec l’emplacement principal écrit ou non ; produit hors commande refusé même à 0', async () => {
      const p = await produit();
      const autre = await produit();
      const cmd = await commande([{ produit_id: p, quantite: 4, prix_unitaire: 1000 }]);
      const horsCommande = await recevoir('manager', {
        commande_id: cmd.id,
        lignes: [
          { produit_id: p, quantite_commandee: 4, quantite_recue: 1 },
          { produit_id: autre, quantite_commandee: 1, quantite_recue: 0 },
        ],
      });
      expect(horsCommande.status).toBe(422);
      expect(horsCommande.body.code).toBe('OVER_RECEIPT');

      const { rows: [principal] } = await pool.query(
        'SELECT id FROM stock_locations WHERE est_principal = true AND actif = true ORDER BY id LIMIT 1'
      );
      const cle = `cle-e5-${suffix}-r106`;
      const lignes = [{ produit_id: p, quantite_commandee: 4, quantite_recue: 1 }];
      const implicite = await request(app).post('/api/receptions').set(as('depot_staff'))
        .send({ commande_id: cmd.id, cle_saisie: cle, lignes });
      expect(implicite.status).toBe(201);
      const explicite = await request(app).post('/api/receptions').set(as('depot_staff'))
        .send({ commande_id: cmd.id, cle_saisie: cle, lignes, location_id: principal.id });
      expect(explicite.status).toBe(200);
      expect(explicite.body.data).toMatchObject({ id: implicite.body.data.id, deja_enregistree: true });
    });

    it('R1-04 : un mauvais `derniere_reception_id` est refusé en français, sans être converti', async () => {
      const p = await produit();
      const cmd = await commande([{ produit_id: p, quantite: 1, prix_unitaire: 1000 }]);
      const res = await recevoir('manager', {
        commande_id: cmd.id, derniere_reception_id: true, lignes: [{ produit_id: p, quantite_commandee: 1, quantite_recue: 1 }],
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body.details)).toMatch(/Dernière réception connue/);
    });
  });

  describe('17-B · le coût d’entrée ne dépend pas de qui reçoit', () => {
    it('D3 rejoué : l’article offert baisse le coût moyen, par le gérant comme par le dépôt', async () => {
      for (const role of ['manager', 'depot_staff'] as const) {
        const lait = await produit(24000);
        const cmd = await commande([
          { produit_id: lait, quantite: 10, prix_unitaire: 24000 },
          { produit_id: lait, quantite: 1, prix_unitaire: 0 },
        ]);
        const lignes = role === 'manager'
          ? [
            { produit_id: lait, quantite_commandee: 10, quantite_recue: 10, cout_unitaire: 24000 },
            { produit_id: lait, quantite_commandee: 1, quantite_recue: 1, cout_unitaire: 0 },
          ]
          : [
            { produit_id: lait, quantite_commandee: 10, quantite_recue: 10, cout_unitaire: 999 },
            { produit_id: lait, quantite_commandee: 1, quantite_recue: 1, cout_unitaire: 999 },
          ];
        const rec = await recevoir(role, { commande_id: cmd.id, lignes });
        expect(rec.status, `${role} ${JSON.stringify(rec.body)}`).toBe(201);
        // Valeur = ROUND(quantité × CMP, 2) (invariant 076, CMP au centime :
        // 11 × 21 818,18 = 239 999,98 — l'arrondi du CMP relève de la fiche 15).
        expect(await stock(lait), role).toEqual({ quantite: 11, cmp: 21818.18, valeur: 239999.98 });
      }
    });

    it('un article offert seul entre à coût zéro ; le gérant peut corriger le coût, pas le dépôt', async () => {
      const p = await produit(1000);
      const payant = await commande([{ produit_id: p, quantite: 10, prix_unitaire: 1000 }]);
      expect((await recevoir('manager', { commande_id: payant.id, lignes: [{ produit_id: p, quantite_commandee: 10, quantite_recue: 10 }] })).status).toBe(201);
      const offert = await commande([{ produit_id: p, quantite: 1, prix_unitaire: 0 }]);
      expect((await recevoir('depot_staff', { commande_id: offert.id, lignes: [{ produit_id: p, quantite_commandee: 1, quantite_recue: 1 }] })).status).toBe(201);
      expect(await stock(p)).toEqual({ quantite: 11, cmp: 909.09, valeur: 9999.99 });

      const q = await produit(500);
      const cmd = await commande([{ produit_id: q, quantite: 4, prix_unitaire: 500 }]);
      const detailGerant = await request(app).get(`/api/receptions/order/${cmd.id}?location_id=${depotId}`).set(as('manager'));
      expect(detailGerant.body.data.lignes[0]).toMatchObject({ stock_emplacement: 0 });
      expect(detailGerant.body.data.lignes[0]).toHaveProperty('cmp_emplacement');
      const detailDepot = await request(app).get(`/api/receptions/order/${cmd.id}?location_id=${depotId}`).set(as('depot_staff'));
      expect(detailDepot.body.data.lignes[0]).not.toHaveProperty('cmp_emplacement');

      expect((await recevoir('depot_staff', { commande_id: cmd.id, lignes: [{ produit_id: q, quantite_commandee: 4, quantite_recue: 2, cout_unitaire: 1 }] })).status).toBe(201);
      expect(await stock(q)).toEqual({ quantite: 2, cmp: 500, valeur: 1000 });
      expect((await recevoir('manager', { commande_id: cmd.id, lignes: [{ produit_id: q, quantite_commandee: 4, quantite_recue: 2, cout_unitaire: 700 }] })).status).toBe(201);
      expect(await stock(q)).toEqual({ quantite: 4, cmp: 600, valeur: 2400 });
    });
  });
});
