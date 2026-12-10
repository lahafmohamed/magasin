import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 2 — transverse : dépenses (fiche, période close), remboursement d'acompte
 * hors espèces, corps de requête (logo, JSON mal formé), contrôle de santé,
 * déconnexion après un changement de mot de passe imposé, recalcul des soldes
 * d'un contact.
 */

/** Les montants du serveur portent une espace insécable (formatMontantFcfa). */
const plain = (text: string) => text.split(String.fromCharCode(0xa0)).join(' ');
const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('Lot 2 — transverse', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  let adminNom: string;
  /** Boutique dont la caisse est ouverte. */
  let magasinOuvert: number;
  /** Boutique dont la caisse n'a jamais été ouverte. */
  let magasinFerme: number;
  let magasinFermeNom: string;
  let sessionOuverte: number;
  let categorieId: number;
  const tiersCrees: number[] = [];
  const facturesCreees: number[] = [];
  const utilisateursCrees: number[] = [];

  async function nouvelleBoutique(nom: string): Promise<number> {
    const { rows } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`L2-${nom}-${suffix}`.slice(0, 20), `${nom} ${suffix}`]
    );
    return (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [rows[0].id])).rows[0].id;
  }

  async function nouveauClient(label: string): Promise<number> {
    const id = await TestDB.createTestClient({ nom: `L2 ${label} ${suffix}` });
    tiersCrees.push(id);
    return id;
  }

  async function nouveauFournisseur(label: string): Promise<number> {
    const { rows } = await pool.query(
      `INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur) VALUES ($1, $2, false, true) RETURNING id`,
      [`L2F-${label}-${suffix}`.slice(0, 20), `L2 ${label} ${suffix}`]
    );
    tiersCrees.push(rows[0].id);
    return rows[0].id;
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    token = login.body.data.token;
    adminNom = (await pool.query(`SELECT nom_complet FROM utilisateurs WHERE username = 'admin'`)).rows[0].nom_complet;

    magasinOuvert = await nouvelleBoutique('Ouverte');
    magasinFerme = await nouvelleBoutique('Fermee');
    magasinFermeNom = (await pool.query('SELECT nom FROM magasins WHERE id = $1', [magasinFerme])).rows[0].nom;
    const ouverture = await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinOuvert, fond_initial: 50000 });
    expect(ouverture.status, JSON.stringify(ouverture.body)).toBe(201);
    sessionOuverte = ouverture.body.data.id;
    categorieId = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(facturesCreees);
      if (utilisateursCrees.length > 0) {
        await pool.query('DELETE FROM user_sessions WHERE utilisateur_id = ANY($1::int[])', [utilisateursCrees]);
        await pool.query('DELETE FROM utilisateurs WHERE id = ANY($1::int[])', [utilisateursCrees]);
      }
      await pool.query('UPDATE tiers SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [tiersCrees]);
    } catch {
      // le nettoyage ne fait jamais échouer la suite (base jetable)
    } finally {
      await pool.end();
    }
  });

  describe('Dépenses', () => {
    const depense = (body: Record<string, unknown>) =>
      request(app)
        .post('/api/depenses')
        .set(auth())
        .send({ categorie_id: categorieId, description: `Dépense L2 ${suffix}`, ...body });

    it('GET /depenses/:id répond avec la session de caisse et le nom de son auteur (500 avant)', async () => {
      const especes = await depense({ magasin_id: magasinOuvert, montant: 1500, methode_paiement: 'espece' });
      expect(especes.status, JSON.stringify(especes.body)).toBe(201);
      const fiche = await request(app).get(`/api/depenses/${especes.body.data.id}`).set(auth());
      expect(fiche.status, JSON.stringify(fiche.body)).toBe(200);
      expect(fiche.body.data).toMatchObject({
        id: especes.body.data.id,
        session_caisse_id: sessionOuverte,
        session_statut: 'ouverte',
        createur_nom: adminNom,
        createur_username: 'admin',
        methode_paiement: 'espece',
      });
      expect(fiche.body.data.session_date_ouverture).toBeTruthy();
      expect(fiche.body.data.categorie_nom).toBeTruthy();
      expect(fiche.body.data.magasin_nom).toMatch(/Ouverte/);
      const { rows: [mvt] } = await pool.query('SELECT solde_apres FROM mouvements_caisse WHERE id = $1', [fiche.body.data.mouvement_caisse_id]);
      expect(Number(fiche.body.data.solde_caisse_apres)).toBe(Number(mvt.solde_apres));

      // Lot 08-D : une dépense par virement sort aussi de la caisse ouverte —
      // caisse fermée, refusée (409) ; caisse ouverte, rattachée à la session.
      const refusee = await depense({ magasin_id: magasinFerme, montant: 2000, methode_paiement: 'virement' });
      expect(refusee.status, JSON.stringify(refusee.body)).toBe(409);
      expect(refusee.body.code).toBe('CAISSE_FERMEE');
      expect(refusee.body.error).toContain(magasinFermeNom);
      const virement = await depense({ magasin_id: magasinOuvert, montant: 2000, methode_paiement: 'virement' });
      expect(virement.status, JSON.stringify(virement.body)).toBe(201);
      const fiche2 = await request(app).get(`/api/depenses/${virement.body.data.id}`).set(auth());
      expect(fiche2.status).toBe(200);
      expect(fiche2.body.data).toMatchObject({ session_caisse_id: sessionOuverte, session_statut: 'ouverte', createur_nom: adminNom });
      const { rows: mvtVirement } = await pool.query(
        'SELECT methode_paiement, type, montant FROM mouvements_caisse WHERE id = $1',
        [fiche2.body.data.mouvement_caisse_id]
      );
      expect(mvtVirement).toEqual([{ methode_paiement: 'virement', type: 'decaissement', montant: '2000.00' }]);
    });

    it('une dépense d’une période close ne se modifie ni ne se supprime, et rien ne s’y déplace', async () => {
      const maintenant = new Date();
      const moisClos = new Date(maintenant.getFullYear(), maintenant.getMonth() - 1, 15);
      const an = moisClos.getFullYear();
      const mois = moisClos.getMonth() + 1;
      const debut = iso(new Date(an, mois - 1, 1));
      const fin = iso(new Date(an, mois, 0));

      // Lot 08-D : une dépense par virement sort de la caisse ouverte de sa boutique.
      const ancienne = await depense({ magasin_id: magasinOuvert, montant: 3000, methode_paiement: 'virement', date_depense: iso(moisClos) });
      expect(ancienne.status, JSON.stringify(ancienne.body)).toBe(201);
      const recente = await depense({ magasin_id: magasinOuvert, montant: 3500, methode_paiement: 'virement' });
      expect(recente.status, JSON.stringify(recente.body)).toBe(201);

      const { rows: avant } = await pool.query(
        'SELECT statut FROM periodes_comptables WHERE exercice = $1 AND periode = $2',
        [an, mois]
      );
      await pool.query(
        `INSERT INTO periodes_comptables (exercice, periode, date_debut, date_fin, statut)
         VALUES ($1, $2, $3, $4, 'fermee')
         ON CONFLICT (exercice, periode) DO UPDATE SET statut = 'fermee'`,
        [an, mois, debut, fin]
      );
      try {
        const modif = await request(app).put(`/api/depenses/${ancienne.body.data.id}`).set(auth()).send({ description: 'Corrigée' });
        expect(modif.status, JSON.stringify(modif.body)).toBe(422);
        expect(modif.body.code).toBe('PERIOD_CLOSED');

        const suppr = await request(app).delete(`/api/depenses/${ancienne.body.data.id}`).set(auth());
        expect(suppr.status, JSON.stringify(suppr.body)).toBe(422);
        expect(suppr.body.code).toBe('PERIOD_CLOSED');

        const deplacee = await request(app).put(`/api/depenses/${recente.body.data.id}`).set(auth()).send({ date_depense: iso(moisClos) });
        expect(deplacee.status, JSON.stringify(deplacee.body)).toBe(422);
        expect(deplacee.body.code).toBe('PERIOD_CLOSED');

        const { rows } = await pool.query(
          `SELECT id, description, deleted_at, to_char(date_depense, 'YYYY-MM-DD') AS jour FROM depenses WHERE id = ANY($1::int[]) ORDER BY id`,
          [[ancienne.body.data.id, recente.body.data.id]]
        );
        expect(rows[0]).toMatchObject({ description: `Dépense L2 ${suffix}`, deleted_at: null, jour: iso(moisClos) });
        expect(rows[1]).toMatchObject({ deleted_at: null, jour: iso(maintenant) });
      } finally {
        if (avant[0]) {
          await pool.query('UPDATE periodes_comptables SET statut = $3 WHERE exercice = $1 AND periode = $2', [an, mois, avant[0].statut]);
        } else {
          await pool.query('DELETE FROM periodes_comptables WHERE exercice = $1 AND periode = $2', [an, mois]);
        }
      }

      // Période rouverte : les mêmes gestes passent — le refus venait bien d'elle.
      const modif = await request(app).put(`/api/depenses/${ancienne.body.data.id}`).set(auth()).send({ description: 'Corrigée' });
      expect(modif.status, JSON.stringify(modif.body)).toBe(200);
      const suppr = await request(app).delete(`/api/depenses/${ancienne.body.data.id}`).set(auth());
      expect(suppr.status, JSON.stringify(suppr.body)).toBe(200);
    });
  });

  describe('Remboursement d’acompte hors espèces', () => {
    const mouvementsDe = async (referenceType: string, id: number) =>
      (await pool.query('SELECT type, methode_paiement FROM mouvements_caisse WHERE reference_type = $1 AND reference_id = $2 ORDER BY id', [referenceType, id])).rows;

    it('client : un virement se rembourse caisse fermée, sans mouvement de tiroir ; les espèces restent refusées', async () => {
      const tiersId = await nouveauClient('virement');
      // Lot 04-E : l'acompte par virement entre dans la caisse ouverte de sa
      // boutique ; la caisse est fermée ensuite, avant le remboursement.
      const { rows: [session] } = await pool.query(
        `INSERT INTO sessions_caisse (magasin_id, ouverte_par_user_id, fond_initial, statut)
         VALUES ($1, (SELECT id FROM utilisateurs WHERE username = 'admin'), 0, 'ouverte') RETURNING id`,
        [magasinFerme]
      );
      const cree = await request(app)
        .post(`/api/tiers/${tiersId}/acomptes-client`)
        .set(auth())
        .send({ montant: 10000, methode_paiement: 'virement', magasin_id: magasinFerme });
      expect(cree.status, JSON.stringify(cree.body)).toBe(201);
      const acompteId = cree.body.data.id;
      await pool.query(
        `UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP, fond_final_compte = 0 WHERE id = $1`,
        [session.id]
      );

      // Espèces : la caisse de la boutique est fermée — 409, rien d'écrit.
      const especes = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 4000, methode_paiement: 'espece' });
      expect(especes.status, JSON.stringify(especes.body)).toBe(409);
      expect(especes.body.error).toContain(`La caisse de ${magasinFermeNom} est fermée`);
      let { rows: [ac] } = await pool.query('SELECT montant_restant, montant_rembourse FROM acomptes_clients WHERE id = $1', [acompteId]);
      expect(Number(ac.montant_restant)).toBe(10000);
      expect(Number(ac.montant_rembourse ?? 0)).toBe(0);

      // Virement : passe caisse fermée.
      const virement = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 4000, methode_paiement: 'virement' });
      expect(virement.status, JSON.stringify(virement.body)).toBe(201);
      expect(virement.body).toMatchObject({ acompte_id: acompteId, montant_rembourse: 4000, nouveau_restant: 6000, mouvement_caisse_id: null });
      ({ rows: [ac] } = await pool.query('SELECT montant_restant, montant_rembourse FROM acomptes_clients WHERE id = $1', [acompteId]));
      expect(Number(ac.montant_restant)).toBe(6000);
      expect(Number(ac.montant_rembourse)).toBe(4000);
      // Seul le mouvement d'entrée de l'acompte (caisse alors ouverte) : le
      // remboursement caisse fermée n'en écrit pas (décision en attente).
      expect(await mouvementsDe('acompte', acompteId)).toEqual([{ type: 'encaissement', methode_paiement: 'virement' }]);
      const { rows: ligne } = await pool.query(
        `SELECT montant_debit FROM compte_client_lignes WHERE tiers_id = $1 AND document_numero = $2`,
        [tiersId, `REMB-ACO-${acompteId}`]
      );
      expect(ligne.map((l) => Number(l.montant_debit))).toEqual([4000]);
      const { rows: trace } = await pool.query(
        `SELECT magasin_id, new_values FROM audit_log WHERE table_name = 'acomptes_clients' AND record_id = $1 AND action = 'rembourser'`,
        [acompteId]
      );
      expect(trace).toHaveLength(1);
      expect(trace[0].magasin_id).toBe(magasinFerme);
      expect(trace[0].new_values.mouvement_caisse_id).toBeNull();

      // Le relevé lit le remboursement dans le compte du client, pas dans la
      // caisse : sans mouvement de tiroir, il y figure au débit et le solde suit.
      const compte = await request(app).get(`/api/tiers/${tiersId}/compte`).set(auth());
      expect(compte.status, JSON.stringify(compte.body)).toBe(200);
      const mvts = compte.body.data.mouvements as Array<{ reference: string; debit: number | string; credit: number | string }>;
      expect(mvts.filter((m) => m.reference === `REMB-ACO-${acompteId}`).map((m) => Number(m.debit))).toEqual([4000]);
      const solde = Number(compte.body.data.totaux.client.solde_client);
      expect(solde).toBe(-6000);
      expect(mvts.reduce((s, m) => s + Number(m.debit) - Number(m.credit), 0)).toBe(solde);
    });

    it('client sans magasin (ancien acompte) : les espèces sont refusées avec une raison, le Wave passe', async () => {
      const tiersId = await nouveauClient('sans-magasin');
      // Lot 04-E : un acompte neuf a toujours sa boutique ; seul un ancien
      // acompte (d'avant le lot) peut n'en avoir aucune — écrit ici en SQL.
      const { rows: [ancien] } = await pool.query(
        `INSERT INTO acomptes_clients (tiers_id, montant, montant_restant, methode_paiement, statut)
         VALUES ($1, 5000, 5000, 'mobile_money', 'disponible') RETURNING id`,
        [tiersId]
      );
      await pool.query(
        `INSERT INTO compte_client_lignes (tiers_id, type_operation, document_id, document_numero, montant_debit, montant_credit)
         VALUES ($1, 'acompte', $2, $3, 0, 5000)`,
        [tiersId, ancien.id, `ACO-${ancien.id}`]
      );
      const acompteId = ancien.id;

      const especes = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 5000, methode_paiement: 'espece' });
      expect(especes.status).toBe(422);
      expect(especes.body.error).toMatch(/rattaché à aucun magasin/);

      const mobile = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 5000, methode_paiement: 'wave' });
      expect(mobile.status, JSON.stringify(mobile.body)).toBe(201);
      expect(mobile.body).toMatchObject({ nouveau_restant: 0, statut: 'rembourse', mouvement_caisse_id: null });
    });

    it('client en espèces, caisse ouverte : le remboursement sort toujours du tiroir', async () => {
      const tiersId = await nouveauClient('especes');
      const cree = await request(app)
        .post(`/api/tiers/${tiersId}/acomptes-client`)
        .set(auth())
        .send({ montant: 8000, methode_paiement: 'espece', magasin_id: magasinOuvert });
      expect(cree.status, JSON.stringify(cree.body)).toBe(201);
      const acompteId = cree.body.data.id;

      const especes = await request(app).post(`/api/acomptes/${acompteId}/refund`).set(auth()).send({ montant: 3000, methode_paiement: 'espece' });
      expect(especes.status, JSON.stringify(especes.body)).toBe(201);
      expect(especes.body.mouvement_caisse_id).toEqual(expect.any(Number));
      const { rows: [mvt] } = await pool.query('SELECT session_caisse_id, type, montant FROM mouvements_caisse WHERE id = $1', [especes.body.mouvement_caisse_id]);
      expect(mvt).toMatchObject({ session_caisse_id: sessionOuverte, type: 'decaissement' });
      expect(Number(mvt.montant)).toBe(3000);
    });

    it('fournisseur : un chèque se rembourse caisse fermée ; les espèces restent refusées', async () => {
      const tiersId = await nouveauFournisseur('cheque');
      // Lot 18-B : l'acompte par virement sort de la caisse ouverte de sa
      // boutique ; la caisse est fermée ensuite, avant le remboursement.
      const { rows: [session] } = await pool.query(
        `INSERT INTO sessions_caisse (magasin_id, ouverte_par_user_id, fond_initial, statut)
         VALUES ($1, (SELECT id FROM utilisateurs WHERE username = 'admin'), 0, 'ouverte') RETURNING id`,
        [magasinFerme]
      );
      const cree = await request(app)
        .post(`/api/tiers/${tiersId}/acomptes-fournisseur`)
        .set(auth())
        .send({ montant: 20000, methode_paiement: 'virement', magasin_id: magasinFerme });
      expect(cree.status, JSON.stringify(cree.body)).toBe(201);
      const acompteId = cree.body.data.id;
      await pool.query(
        `UPDATE sessions_caisse SET statut = 'cloturee', date_cloture = CURRENT_TIMESTAMP, fond_final_compte = 0 WHERE id = $1`,
        [session.id]
      );

      const especes = await request(app).post(`/api/acomptes/fournisseur/${acompteId}/refund`).set(auth()).send({ montant: 5000, methode_paiement: 'espece' });
      expect(especes.status, JSON.stringify(especes.body)).toBe(409);
      expect(especes.body.error).toContain('est fermée');
      let { rows: [ac] } = await pool.query('SELECT montant_restant FROM acomptes_fournisseur WHERE id = $1', [acompteId]);
      expect(Number(ac.montant_restant)).toBe(20000);

      const cheque = await request(app).post(`/api/acomptes/fournisseur/${acompteId}/refund`).set(auth()).send({ montant: 5000, methode_paiement: 'cheque' });
      expect(cheque.status, JSON.stringify(cheque.body)).toBe(201);
      expect(cheque.body).toMatchObject({ montant_rembourse: 5000, nouveau_restant: 15000, mouvement_caisse_id: null });
      ({ rows: [ac] } = await pool.query('SELECT montant_restant, montant_rembourse FROM acomptes_fournisseur WHERE id = $1', [acompteId]));
      expect(Number(ac.montant_restant)).toBe(15000);
      expect(Number(ac.montant_rembourse)).toBe(5000);
      // Seul le décaissement du versement (caisse alors ouverte) ; le
      // remboursement caisse fermée n'écrit rien (décision en attente).
      expect(await mouvementsDe('acompte_fournisseur', acompteId)).toEqual([{ type: 'decaissement', methode_paiement: 'virement' }]);
    });
  });

  describe('Corps de requête et erreurs', () => {
    const enTetesDeLimite = (headers: Record<string, unknown>) => Object.keys(headers).filter((h) => h.startsWith('ratelimit'));

    it('un logo de 400 Ko s’enregistre (413 → 500 au-delà de 100 Ko avant)', async () => {
      const avant = (await request(app).get('/api/company-settings').set(auth())).body.data.logo_url ?? '';
      const logo = `data:image/png;base64,${'A'.repeat(400 * 1024)}`;
      try {
        const res = await request(app).put('/api/company-settings').set(auth()).send({ logo_url: logo });
        expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
        expect(res.body.data.logo_url).toHaveLength(logo.length);
      } finally {
        await request(app).put('/api/company-settings').set(auth()).send({ logo_url: avant });
      }
    });

    it('au-delà de 3 Mo, ou de 100 Ko ailleurs : 413 avec un message en français', async () => {
      const logo = await request(app)
        .put('/api/company-settings')
        .set(auth())
        .send({ logo_url: `data:image/png;base64,${'A'.repeat(3300 * 1024)}` });
      expect(logo.status).toBe(413);
      expect(logo.body).toMatchObject({ success: false, code: 'REQUETE_TROP_VOLUMINEUSE' });
      expect(logo.body.error).toMatch(/trop volumineuses/);

      const ailleurs = await request(app).post('/api/depenses').set(auth()).send({ description: 'x'.repeat(150 * 1024) });
      expect(ailleurs.status).toBe(413);
      expect(ailleurs.body.code).toBe('REQUETE_TROP_VOLUMINEUSE');
    });

    it('un JSON mal formé : 400 en français, sans recopier le corps reçu', async () => {
      const res = await request(app)
        .post('/api/depenses')
        .set(auth())
        .set('Content-Type', 'application/json')
        .send('{"description": "texte-secret-du-corps",');
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, code: 'JSON_INVALIDE' });
      expect(res.body.error).toMatch(/illisibles/);
      expect(JSON.stringify(res.body)).not.toContain('texte-secret-du-corps');
    });

    it('le contrôle de santé n’entame pas le budget de requêtes', async () => {
      const sante = await request(app).get('/api/health');
      expect(sante.status).toBe(200);
      expect(enTetesDeLimite(sante.headers)).toEqual([]);

      const autre = await request(app).get('/api/auth/me').set(auth());
      expect(autre.status).toBe(200);
      expect(enTetesDeLimite(autre.headers).length).toBeGreaterThan(0);
    });
  });

  describe('Déconnexion après un changement de mot de passe imposé', () => {
    async function compteProvisoire(): Promise<{ username: string; password: string }> {
      const username = `l2-provisoire-${suffix}-${utilisateursCrees.length}`;
      const password = 'Provisoire2026';
      const { rows } = await pool.query(
        `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif, must_change_password)
         SELECT $1, $2, $3, 'Nouvel employé', r.id, true, true FROM roles r WHERE r.nom = 'caissier'
         RETURNING id`,
        [username, `${username}@test.local`, await bcrypt.hash(password, 4)]
      );
      utilisateursCrees.push(rows[0].id);
      return { username, password };
    }

    const sessionDe = async (jeton: string) =>
      (await pool.query(
        'SELECT revoked_at, is_active FROM user_sessions WHERE token_hash = $1',
        [crypto.createHash('sha256').update(jeton).digest('hex')]
      )).rows[0];

    it('change le mot de passe, puis se déconnecte : session révoquée, cookie effacé (403 avant)', async () => {
      const { username, password } = await compteProvisoire();
      const login = await request(app).post('/api/auth/login').send({ username, password });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      const jeton: string = login.body.data.token;
      const bearer = { Authorization: `Bearer ${jeton}` };

      // Le reste de l'application reste fermé tant que le mot de passe n'est pas changé.
      const me = await request(app).get('/api/auth/me').set(bearer);
      expect(me.status).toBe(403);
      expect(me.body.must_change_password).toBe(true);

      const change = await request(app).put('/api/auth/change-password').set(bearer).send({ currentPassword: password, newPassword: 'Definitif2026' });
      expect(change.status, JSON.stringify(change.body)).toBe(200);

      const logout = await request(app).post('/api/auth/logout').set(bearer);
      expect(logout.status, JSON.stringify(logout.body)).toBe(200);
      const cookies = ([] as string[]).concat(logout.headers['set-cookie'] ?? []);
      expect(cookies.some((c) => /^auth_token=;/.test(c))).toBe(true);
      expect(await sessionDe(jeton)).toMatchObject({ is_active: false, revoked_at: expect.any(Date) });

      // Le jeton est mort : même la route encore ouverte le refuse.
      const rejeu = await request(app).put('/api/auth/change-password').set(bearer).send({ currentPassword: 'Definitif2026', newPassword: 'Encore2026x' });
      expect(rejeu.status).toBe(401);
    });

    it('« Se déconnecter » sans avoir changé le mot de passe révoque aussi la session', async () => {
      const { username, password } = await compteProvisoire();
      const login = await request(app).post('/api/auth/login').send({ username, password });
      const jeton: string = login.body.data.token;
      const logout = await request(app).post('/api/auth/logout').set({ Authorization: `Bearer ${jeton}` });
      expect(logout.status, JSON.stringify(logout.body)).toBe(200);
      expect(await sessionDe(jeton)).toMatchObject({ is_active: false });
    });

    it('les autres routes restent fermées tant que le mot de passe n’est pas changé', async () => {
      const { username, password } = await compteProvisoire();
      const login = await request(app).post('/api/auth/login').send({ username, password });
      const bearer = { Authorization: `Bearer ${login.body.data.token as string}` };
      const tiers = await request(app).get('/api/tiers').set(bearer);
      expect(tiers.status).toBe(403);
      expect(tiers.body.must_change_password).toBe(true);
    });
  });

  describe('Recalculer les soldes des factures d’un contact', () => {
    async function clientEnEcart(): Promise<{ tiersId: number; factureId: number }> {
      const tiersId = await nouveauClient('ecart');
      const { rows: [f] } = await pool.query(
        `INSERT INTO factures (numero_facture, tiers_id, sous_total, total, remaining_due, statut, date_facture)
         VALUES ($1, $2, 10000, 10000, 10000, 'en_attente', LOCALTIMESTAMP) RETURNING id`,
        [`TEST-FAC-L2-${suffix}-${facturesCreees.length}`, tiersId]
      );
      facturesCreees.push(f.id);
      // Argent compté sur la facture sans paiement derrière : le recalcul le retirerait.
      await pool.query(`UPDATE factures SET montant_paye = 5000, remaining_due = 5000, statut = 'partielle' WHERE id = $1`, [f.id]);
      return { tiersId, factureId: f.id };
    }
    const payeDe = async (factureId: number) =>
      Number((await pool.query('SELECT montant_paye FROM factures WHERE id = $1', [factureId])).rows[0].montant_paye);

    it('un écart n’est plus accepté d’office : 409 avec ce qui changerait, rien d’écrit', async () => {
      const { tiersId, factureId } = await clientEnEcart();
      const res = await request(app).post(`/api/tiers/${tiersId}/recompute-allocation`).set(auth());
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ success: false, code: 'ECART_A_CONFIRMER' });
      expect(res.body.data).toMatchObject({ statut: 'ecart', applique: false, total_paye_avant: 5000, total_paye_apres: 0 });
      expect(plain(res.body.error)).toBe(
        'Le recalcul changerait le total payé de ses factures (5 000 FCFA → 0 FCFA) : rien n’a été modifié. Vérifiez les paiements et les acomptes de ce client.'
      );
      expect(await payeDe(factureId)).toBe(5000);
    });

    it('simulation sur demande, puis écart accepté explicitement', async () => {
      const { tiersId, factureId } = await clientEnEcart();
      const sim = await request(app).post(`/api/tiers/${tiersId}/recompute-allocation`).set(auth()).send({ appliquer: false });
      expect(sim.status, JSON.stringify(sim.body)).toBe(200);
      expect(plain(sim.body.message)).toBe(
        'Simulation : 1 facture(s) changeraient. Le recalcul changerait le total payé de ses factures (5 000 FCFA → 0 FCFA). Rien n’a été modifié.'
      );
      expect(await payeDe(factureId)).toBe(5000);

      const accepte = await request(app).post(`/api/tiers/${tiersId}/recompute-allocation`).set(auth()).send({ accepter_ecarts: true });
      expect(accepte.status, JSON.stringify(accepte.body)).toBe(200);
      expect(accepte.body.data).toMatchObject({ statut: 'ecart', applique: true });
      expect(plain(accepte.body.message)).toContain('Écart accepté : le total payé de ses factures (5 000 FCFA → 0 FCFA).');
      expect(await payeDe(factureId)).toBe(0);
    });

    it('un client sans écart se recalcule comme avant, sans corps', async () => {
      const tiersId = await nouveauClient('sans-ecart');
      const res = await request(app).post(`/api/tiers/${tiersId}/recompute-allocation`).set(auth());
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.message).toBe('Paiements vérifiés : aucune facture ne change.');
    });
  });
});
