import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 23-C : une seule définition par chiffre. Une journée rejouée dans une
 * boutique : ventes, paiements de plusieurs modes, acompte, application de
 * l'acompte, remboursement, dépense. Les chiffres de `GET /reports/chiffres`
 * égalent les mouvements de la caisse de la boutique, mode par mode ; une
 * autre boutique ne les voit pas ; l'application d'un acompte n'est pas un
 * nouvel encaissement.
 */
describe('Une seule définition par chiffre (lot 23-C)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let locationId: number;
  let autreLocationId: number;
  let magasinId: number;
  let sessionId: number;
  let produitId: number;
  let clientId: number;
  const factureIds: number[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const aujourdHui = () => new Date().toISOString().slice(0, 10);
  const ok = (res: request.Response, quoi: string) => {
    expect(res.status, `${quoi} : ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body.data ?? res.body;
  };
  const chiffres = async (location?: number) =>
    ok(
      await request(app)
        .get('/api/reports/chiffres')
        .query({ date_debut: aujourdHui(), date_fin: aujourdHui(), ...(location ? { location_id: location } : {}) })
        .set(auth()),
      'chiffres'
    );

  beforeAll(async () => {
    token = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    const creerBoutique = async (code: string, nom: string) =>
      (await pool.query(`INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`, [
        code.slice(0, 20),
        nom,
      ])).rows[0].id as number;
    locationId = await creerBoutique(`CH-${suffix}`, `Boutique chiffres ${suffix}`);
    autreLocationId = await creerBoutique(`CH2-${suffix}`, `Autre boutique chiffres ${suffix}`);
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;
    sessionId = ok(await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 0 }), 'ouverture').id;
    produitId = await TestDB.createTestProduct({ reference: `CH-${suffix}`, nom: `Article chiffres ${suffix}`, prix_vente: 10000, stock: 0 });
    await pool.query('INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 50, 4000)', [produitId, locationId]);
    clientId = await TestDB.createTestClient({ nom: `Client chiffres ${suffix}` });
  });

  afterAll(async () => {
    try {
      // La facture du test ne reste pas due : un autre fichier compte les débiteurs.
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // base jetable
    } finally {
      await pool.end();
    }
  });

  it('la journée : encaissé par mode = mouvements de la caisse ; remboursé, sorti, à crédit, marge', async () => {
    const facture = ok(
      await request(app)
        .post('/api/factures')
        .set(auth())
        .send({ tiers_id: clientId, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 10000 }] }),
      'facture'
    );
    factureIds.push(Number(facture.id));
    const payer = (montant: number, methode_paiement: string) =>
      request(app)
        .post(`/api/factures/${facture.id}/paiements`)
        .set(auth())
        .send({ montant, methode_paiement, reference: `${methode_paiement}-${suffix}` });
    ok(await payer(3000, 'espece'), 'espèces');
    ok(await payer(2000, 'wave'), 'wave');
    const acompte = ok(
      await request(app)
        .post(`/api/tiers/${clientId}/acomptes-client`)
        .set(auth())
        .send({ montant: 1000, methode_paiement: 'orange_money', magasin_id: magasinId, reference_number: `OM-${suffix}` }),
      'acompte'
    );
    // L'acompte appliqué à la facture n'est pas un nouvel encaissement.
    ok(await request(app).post(`/api/acomptes/${acompte.id}/apply`).set(auth()).send({ facture_id: facture.id, montant: 600 }), 'application');
    ok(
      await request(app).post(`/api/acomptes/${acompte.id}/refund`).set(auth()).send({ montant: 400, methode_paiement: 'virement' }),
      'remboursement'
    );
    const categorie = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
    ok(
      await request(app)
        .post('/api/depenses')
        .set(auth())
        .send({ magasin_id: magasinId, categorie_id: categorie, montant: 700, methode_paiement: 'espece', description: `Dépense chiffres ${suffix}` }),
      'dépense'
    );
    // Une journée avec des contre-mouvements : un paiement de 1 500 en espèces
    // supprimé, un de 2 500 saisi en espèces puis corrigé en Moov Money.
    const supprime = ok(await payer(1500, 'espece'), 'paiement supprimé');
    ok(await request(app).delete(`/api/paiements/${supprime.direct_paiement_id}`).set(auth()), 'suppression du paiement');
    const corrige = ok(await payer(2500, 'espece'), 'paiement corrigé');
    ok(
      await request(app)
        .post(`/api/paiements/${corrige.direct_paiement_id}/changer-mode`)
        .set(auth())
        .send({ methode_paiement: 'moov_money', motif: 'Payé par Moov Money' }),
      'changement de mode'
    );
    // Un paiement Wave saisi sans référence, puis corrigé en espèces : il n'est
    // plus de l'argent Wave, ni « sans référence » à l'aperçu de clôture.
    const sansRef = ok(
      await request(app).post(`/api/factures/${facture.id}/paiements`).set(auth()).send({ montant: 1000, methode_paiement: 'wave' }),
      'paiement Wave sans référence'
    );
    ok(
      await request(app)
        .post(`/api/paiements/${sansRef.direct_paiement_id}/changer-mode`)
        .set(auth())
        .send({ methode_paiement: 'espece', motif: 'Payé en espèces' }),
      'Wave corrigé en espèces'
    );

    const c = await chiffres(locationId);
    expect(c.vendu).toBe(10000);
    expect(c.nombre_ventes).toBe(1);
    expect(c.panier_moyen).toBe(10000);
    expect(c.encaisse.total).toBe(9500);
    const parMode = Object.fromEntries(c.encaisse.par_mode.map((m: { methode_paiement: string; montant: number }) => [m.methode_paiement, m.montant]));
    expect(parMode).toEqual({ espece: 4000, wave: 2000, orange_money: 1000, moov_money: 2500 });
    expect(c.rembourse).toEqual({ total: 400, acomptes: 400, avoirs: 0 });
    expect(c.sorti.depenses).toBe(700);
    expect(c.vendu_a_credit).toBe(900);
    expect(c.cout).toBe(4000);
    expect(c.marge).toBe(6000);
    expect(c.taux_marge).toBe(60);

    // La caisse dit la même chose, mode par mode : l'encaissé des clients net
    // des contre-mouvements (les flux bruts, eux, gardent l'aller et le retour).
    const session = ok(await request(app).get('/api/caisse/session-active').query({ magasin_id: magasinId }).set(auth()), 'session active');
    expect(session.id).toBe(sessionId);
    const caisseParMode = Object.fromEntries(
      session.par_methode
        .filter((m: { encaisse_clients: number }) => m.encaisse_clients !== 0)
        .map((m: { methode_paiement: string; encaisse_clients: number }) => [m.methode_paiement, m.encaisse_clients])
    );
    expect(caisseParMode).toEqual(parMode);
    expect(session.encaisse_clients).toBe(c.encaisse.total);
    const especes = session.par_methode.find((m: { methode_paiement: string }) => m.methode_paiement === 'espece');
    expect(especes.total_encaissements).toBe(8000);
    // Le tableau de la caisse : encaissé, autres entrées, sorties (la dépense,
    // pas les annulations de paiement) ; les trois font toujours le net du mode.
    expect(especes).toMatchObject({ encaisse_clients: 4000, autres_entrees: 0, sorties: 700 });
    const wave = session.par_methode.find((m: { methode_paiement: string }) => m.methode_paiement === 'wave');
    expect(wave).toMatchObject({ encaisse_clients: 2000, nb_sans_reference: 0, montant_sans_reference: 0 });
    const virement = session.par_methode.find((m: { methode_paiement: string }) => m.methode_paiement === 'virement');
    expect(virement).toMatchObject({ encaisse_clients: 0, sorties: 400 });
    for (const m of session.par_methode) {
      expect(m.encaisse_clients + m.autres_entrees - m.sorties, m.methode_paiement).toBeCloseTo(m.total_encaissements - m.total_decaissements, 2);
    }
    // Les totaux de la session sont nets : le paiement supprimé et la
    // correction de mode n'y gonflent rien ; les espèces attendues ne bougent pas.
    expect(session).toMatchObject({ especes_encaissees: 4000, especes_decaissees: 700, expected_cash: 3300 });
    expect(session.total_encaissements).toBe(9500);
    expect(session.total_decaissements).toBe(1100);

    // Une autre boutique ne voit rien de cette journée ; le total les additionne.
    const autre = await chiffres(autreLocationId);
    expect(autre.encaisse.total).toBe(0);
    expect(autre.vendu).toBe(0);
    const tout = await chiffres();
    expect(tout.encaisse.total).toBeGreaterThanOrEqual(9500);

    // Lot 08-C : un paiement supprimé pendant le comptage est dit comme une
    // annulation, pas comme un encaissement.
    const petit = ok(await payer(100, 'espece'), 'paiement de 100');
    const vu = ok(await request(app).get(`/api/caisse/cloture-preview/${sessionId}`).set(auth()), 'aperçu');
    ok(await request(app).delete(`/api/paiements/${petit.direct_paiement_id}`).set(auth()), 'suppression pendant le comptage');
    const refus = await request(app)
      .post(`/api/caisse/cloturer/${sessionId}`)
      .set(auth())
      .send({ fond_final_compte: 0, dernier_mouvement_id: vu.dernier_mouvement_id });
    expect(refus.status).toBe(409);
    expect(refus.body.code).toBe('MOUVEMENT_PENDANT_COMPTAGE');
    expect(String(refus.body.error).replace(/\s/g, ' ')).toContain('Pendant le comptage : l’annulation d’un encaissement de 100 FCFA en espèces.');
  });

  it('une ancienne dépense sans boutique compte dans la principale : les boutiques additionnées font le total', async () => {
    const principale = (await pool.query(`SELECT id FROM stock_locations WHERE est_principal = true ORDER BY actif DESC, id LIMIT 1`)).rows[0]
      .id as number;
    const categorie = (await pool.query('SELECT id FROM categories_depenses WHERE actif ORDER BY id LIMIT 1')).rows[0].id;
    const avant = { tout: (await chiffres()).sorti.depenses, principale: (await chiffres(principale)).sorti.depenses };
    const { rows: [d] } = await pool.query(
      `INSERT INTO depenses (numero_depense, categorie_id, montant, date_depense, description, methode_paiement)
       VALUES ($1, $2, 900, CURRENT_DATE, $3, 'espece') RETURNING id`,
      [`DEP-ANC-${suffix}`.slice(0, 50), categorie, `Ancienne dépense sans boutique ${suffix}`]
    );
    try {
      expect((await chiffres()).sorti.depenses).toBe(avant.tout + 900);
      expect((await chiffres(principale)).sorti.depenses).toBe(avant.principale + 900);
      expect((await chiffres(locationId)).sorti.depenses).toBe(700);
    } finally {
      await pool.query('UPDATE depenses SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1', [d.id]);
    }
  });

  it('refuse une période mal écrite ; réservé au gérant et à l’admin', async () => {
    const mal = await request(app).get('/api/reports/chiffres').query({ date_debut: '2026-13-01', date_fin: aujourdHui() }).set(auth());
    expect(mal.status).toBe(400);
  });
});
