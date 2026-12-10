import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { createRoleFixtures, removeRoleFixtures, type RoleFixture } from '../test/roleFixtures';

/**
 * Étape 6, lot de livraison 2.
 * - 08-B : le tiroir du soir et celui du matin se parlent (fonds laissé,
 *   remis à qui, motif d'un fonds différent à l'ouverture) ; une sortie
 *   d'espèces ne dépasse jamais le tiroir ; au-delà du plafond (25 000 F), la
 *   sortie est réservée au gérant.
 * - 08-C étape 1 : la clôture refuse un comptage dépassé par une vente, et
 *   une clôture renvoyée avec sa clé rend la même clôture.
 * - 18-B : payer un fournisseur sort l'argent de la caisse, quel que soit le mode.
 */
describe('Caisse : fonds, sorties, clôture exacte, paiement fournisseur (lots 08-B, 08-C, 18-B)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let tokenCaissier: string;
  const auth = (t = token) => ({ Authorization: `Bearer ${t}` });
  let locationId: number;
  let magasinId: number;
  let fixtures: RoleFixture[] = [];
  let fournisseurId: number;
  /** Les montants s'écrivent avec des espaces insécables (« 18 000 FCFA ») : relus en espaces simples. */
  const plain = (t: unknown) => String(t ?? '').replace(/[  ]/g, ' ');

  const ouvrir = (body: Record<string, unknown>, t = token) =>
    request(app).post('/api/caisse/ouvrir').set(auth(t)).send({ magasin_id: magasinId, ...body });
  const cloturer = (sessionId: number, body: Record<string, unknown>) =>
    request(app).post(`/api/caisse/cloturer/${sessionId}`).set(auth()).send(body);
  const apercu = async (sessionId: number) =>
    (await request(app).get(`/api/caisse/cloture-preview/${sessionId}`).set(auth())).body.data;
  const sortie = (sessionId: number, montant: number, methode_paiement = 'espece', t = token) =>
    request(app)
      .post(`/api/caisse/${sessionId}/mouvement-divers`)
      .set(auth(t))
      .send({ type: 'decaissement', categorie: 'autre_sortie', montant, methode_paiement, libelle: 'Sortie de test' });
  const apport = (sessionId: number, montant: number) =>
    request(app)
      .post(`/api/caisse/${sessionId}/mouvement-divers`)
      .set(auth())
      .send({ type: 'encaissement', categorie: 'apport', montant, methode_paiement: 'espece', libelle: 'Apport de test' });

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`FC-${suffix}`.slice(0, 20), `Boutique fonds ${suffix}`]
    );
    locationId = rows[0].id;
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;

    fixtures = await createRoleFixtures();
    const caissier = fixtures.find((f) => f.role === 'caissier')!;
    await pool.query('INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)', [
      caissier.id,
      locationId,
    ]);
    const loginCaissier = await request(app).post('/api/auth/login').send({ username: caissier.username, password: caissier.password });
    tokenCaissier = loginCaissier.body.data.token;

    const { rows: [fo] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur fonds ${suffix}`]
    );
    fournisseurId = fo.id;
  });

  afterAll(async () => {
    try {
      await removeRoleFixtures(fixtures);
    } catch {
      // base jetable : le nettoyage ne fait jamais échouer la suite
    } finally {
      await pool.end();
    }
  });

  it('08-B : premier jour, aucun fonds attendu ; la clôture garde le laissé et le remis ; le lendemain, le fonds attendu est le laissé', async () => {
    const premier = await request(app).get(`/api/caisse/ouverture/${magasinId}`).set(auth());
    expect(premier.status).toBe(200);
    expect(premier.body.data).toMatchObject({ magasin_id: magasinId, fond_attendu: null, session_precedente: null });

    const o = await ouvrir({ fond_initial: 50000 });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect(o.body.data).toMatchObject({ session_precedente_id: null, ecart_ouverture: null });
    const sid = o.body.data.id;
    expect((await apport(sid, 433700)).status).toBe(201);

    // Le reste est remis : à qui ? 422 sans nom.
    const sansNom = await cloturer(sid, { fond_final_compte: 483700, fond_laisse: 20000 });
    expect(sansNom.status).toBe(422);
    expect(sansNom.body.code).toBe('REMIS_A_REQUIS');
    // Laisser plus que le compté : 422.
    const tropLaisse = await cloturer(sid, { fond_final_compte: 483700, fond_laisse: 500000, remis_a: 'Patron' });
    expect(tropLaisse.status).toBe(422);
    expect(tropLaisse.body.code).toBe('FOND_LAISSE_INVALIDE');

    const ok = await cloturer(sid, { fond_final_compte: 483700, fond_laisse: 20000, remis_a: 'Patron' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ fond_laisse: 20000, montant_remis: 463700, remis_a: 'Patron' });
    expect(plain(ok.body.data.message)).toContain('463 700 FCFA remis à Patron');
    const { rows: [s] } = await pool.query(
      'SELECT fond_final_compte, fond_laisse, montant_remis FROM sessions_caisse WHERE id = $1',
      [sid]
    );
    expect(Number(s.fond_final_compte)).toBe(Number(s.fond_laisse) + Number(s.montant_remis));

    const lendemain = await request(app).get(`/api/caisse/ouverture/${magasinId}`).set(auth());
    expect(lendemain.body.data.fond_attendu).toBe(20000);
    expect(lendemain.body.data.session_precedente).toMatchObject({ id: sid, fond_laisse: 20000, montant_remis: 463700, remis_a: 'Patron' });

    // D2 : un autre fonds sans motif est refusé ; avec motif, gardé.
    const sansMotif = await ouvrir({ fond_initial: 18000 });
    expect(sansMotif.status).toBe(422);
    expect(sansMotif.body.code).toBe('MOTIF_ECART_OUVERTURE');
    expect(await pool.query(`SELECT 1 FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`, [magasinId])).toMatchObject({ rowCount: 0 });
    const avecMotif = await ouvrir({ fond_initial: 18000, motif_ecart_ouverture: '2 000 F pris pour la monnaie' });
    expect(avecMotif.status, JSON.stringify(avecMotif.body)).toBe(201);
    expect(avecMotif.body.data).toMatchObject({ session_precedente_id: sid, motif_ecart_ouverture: '2 000 F pris pour la monnaie' });
    expect(Number(avecMotif.body.data.ecart_ouverture)).toBe(-2000);
  });

  it('08-B (D3) : une sortie d’espèces au-delà du tiroir est refusée ; une sortie Wave ne se compare pas au tiroir', async () => {
    const sid = (await pool.query(`SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`, [magasinId])).rows[0].id;
    // Tiroir : 18 000 F.
    const trop = await sortie(sid, 300000);
    expect(trop.status).toBe(422);
    expect(trop.body.code).toBe('SORTIE_SUPERIEURE_AU_TIROIR');
    expect(plain(trop.body.error)).toContain('18 000');
    const wave = await sortie(sid, 30000, 'wave');
    expect(wave.status, JSON.stringify(wave.body)).toBe(201);
    const juste = await sortie(sid, 18000);
    expect(juste.status, JSON.stringify(juste.body)).toBe(201);
    expect((await sortie(sid, 1)).status).toBe(422);
    // Une dépense en espèces suit la même règle.
    const categorie = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
    const depense = await request(app)
      .post('/api/depenses')
      .set(auth())
      .send({ magasin_id: magasinId, categorie_id: categorie, montant: 500, methode_paiement: 'espece', description: `Dépense ${suffix}` });
    expect(depense.status).toBe(422);
    expect(depense.body.code).toBe('SORTIE_SUPERIEURE_AU_TIROIR');
  });

  it('08-B : au-delà de 25 000 F, la sortie demande le gérant (le caissier est refusé, le gérant passe)', async () => {
    const sid = (await pool.query(`SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`, [magasinId])).rows[0].id;
    expect((await apport(sid, 100000)).status).toBe(201);
    const caissier = await sortie(sid, 30000, 'espece', tokenCaissier);
    expect(caissier.status).toBe(403);
    expect(caissier.body.code).toBe('ACCORD_GERANT_REQUIS');
    expect(plain(caissier.body.error)).toContain('25 000');
    const sousPlafond = await sortie(sid, 20000, 'espece', tokenCaissier);
    expect(sousPlafond.status, JSON.stringify(sousPlafond.body)).toBe(201);
    const admin = await sortie(sid, 30000);
    expect(admin.status, JSON.stringify(admin.body)).toBe(201);
  });

  it('18-B : payer un fournisseur sort l’argent de la caisse, en espèces comme par virement ; caisse fermée, 409', async () => {
    const sid = (await pool.query(`SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`, [magasinId])).rows[0].id;
    const { rows: [ff] } = await pool.query(
      `INSERT INTO factures_fournisseur (numero_facture_fournisseur, numero_facture_interne, tiers_id, date_facture, total, sous_total, reste_due, statut)
       VALUES ($1, $2, $3, CURRENT_DATE, 20000, 20000, 20000, 'en_attente') RETURNING id`,
      [`FF-FC-${suffix}`, `FFI-FC-${suffix}`, fournisseurId]
    );
    const payer = (body: Record<string, unknown>) =>
      request(app).post(`/api/factures-fournisseur/${ff.id}/paiement`).set(auth()).send({ magasin_id: magasinId, ...body });

    const especes = await payer({ montant: 6000, methode_paiement: 'espece', reference: 'BON-1' });
    expect(especes.status, JSON.stringify(especes.body)).toBeLessThan(300);
    const virement = await payer({ montant: 4000, methode_paiement: 'virement', reference: 'VIR-FF-1' });
    expect(virement.status, JSON.stringify(virement.body)).toBeLessThan(300);
    const { rows: mvts } = await pool.query(
      `SELECT m.type, m.categorie, m.methode_paiement, m.montant, m.reference_externe, m.session_caisse_id
         FROM mouvements_caisse m
         JOIN paiements_fournisseur pf ON pf.id = m.reference_id AND m.reference_type = 'paiement_fournisseur'
        WHERE pf.facture_id = $1 ORDER BY m.id`,
      [ff.id]
    );
    expect(mvts).toEqual([
      { type: 'decaissement', categorie: 'paiement_fournisseur', methode_paiement: 'espece', montant: '6000.00', reference_externe: 'BON-1', session_caisse_id: sid },
      { type: 'decaissement', categorie: 'paiement_fournisseur', methode_paiement: 'virement', montant: '4000.00', reference_externe: 'VIR-FF-1', session_caisse_id: sid },
    ]);
    const { rows: pfs } = await pool.query(
      'SELECT session_caisse_id, magasin_id, mouvement_caisse_id FROM paiements_fournisseur WHERE facture_id = $1 ORDER BY id',
      [ff.id]
    );
    for (const p of pfs) expect(p).toMatchObject({ session_caisse_id: sid, magasin_id: magasinId, mouvement_caisse_id: expect.any(Number) });

    // Caisse fermée : 409, rien d'écrit.
    await pool.query(
      `UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP, fond_final_compte = 0 WHERE id = $1`,
      [sid]
    );
    const ferme = await payer({ montant: 1000, methode_paiement: 'virement' });
    expect(ferme.status).toBe(409);
    expect(ferme.body.code).toBe('CAISSE_FERMEE');
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM paiements_fournisseur WHERE facture_id = $1', [ff.id])).rows[0].n).toBe(2);
  });

  it('08-C : une vente passée pendant le comptage fait refuser la clôture ; la même clé rend la même clôture', async () => {
    const o = await ouvrir({ fond_initial: 0, motif_ecart_ouverture: 'Tiroir vidé pour le test' });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const sid = o.body.data.id;
    // Aucun mouvement vu (null), puis un apport arrive : 409.
    const vu = await apercu(sid);
    expect(vu.dernier_mouvement_id).toBeNull();
    expect((await apport(sid, 20000)).status).toBe(201);
    const refus = await cloturer(sid, { fond_final_compte: 0, dernier_mouvement_id: vu.dernier_mouvement_id, cle_cloture: `clo-${suffix}-a` });
    expect(refus.status).toBe(409);
    expect(refus.body.code).toBe('MOUVEMENT_PENDANT_COMPTAGE');
    expect(plain(refus.body.error)).toContain('20 000');
    expect(refus.body.nouveaux_mouvements).toHaveLength(1);
    expect((await pool.query('SELECT statut FROM sessions_caisse WHERE id = $1', [sid])).rows[0].statut).toBe('ouverte');

    // Nouvel aperçu, même clé : clôture ; renvoi de la même clé : même résultat, 200.
    const revu = await apercu(sid);
    expect(revu.dernier_mouvement_id).toEqual(expect.any(Number));
    const cle = `clo-${suffix}-b`;
    const corps = { fond_final_compte: 19000, commentaire_cloture: 'Manque 1 000', dernier_mouvement_id: revu.dernier_mouvement_id, cle_cloture: cle };
    const premiere = await cloturer(sid, corps);
    expect(premiere.status, JSON.stringify(premiere.body)).toBe(200);
    const renvoi = await cloturer(sid, corps);
    expect(renvoi.status).toBe(200);
    expect(renvoi.body.data).toMatchObject({ deja_cloturee: true, id: sid, ecart: premiere.body.data.ecart });
    expect(Number(renvoi.body.data.ecart)).toBe(-1000);
    // Une autre clé sur une session clôturée : 409 comme avant.
    const autre = await cloturer(sid, { ...corps, cle_cloture: `clo-${suffix}-c` });
    expect(autre.status).toBe(409);
  });
});
