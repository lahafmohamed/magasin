import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';

/**
 * Lot 08-K : corriger une journée sans rien effacer.
 * Une vente de 10 000 saisie en espèces était réglée par Wave :
 * - caisse ouverte : le mouvement est contre-passé, un nouveau est écrit en Wave ;
 * - journée close à −10 000 : corrigée le lendemain, la session close garde
 *   −10 000 avec un écart corrigé de 0, les espèces attendues du jour ne
 *   bougent pas, et la correction n'est pas refusée par la règle du tiroir.
 */
describe('Corriger une journée de caisse (lot 08-K)', () => {
  const suffix = `${Date.now() % 1000000}${Math.floor(Math.random() * 100)}`;
  let token: string;
  let locationId: number;
  let magasinId: number;
  let produitId: number;
  let clientId: number;
  const factureIds: number[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const ok = (res: request.Response, quoi: string) => {
    expect(res.status, `${quoi} : ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body.data ?? res.body;
  };
  const sessionOuverte = async () =>
    (await pool.query(`SELECT id FROM sessions_caisse WHERE magasin_id = $1 AND statut = 'ouverte'`, [magasinId])).rows[0]?.id as
      | number
      | undefined;
  const vendre = async () => {
    const facture = ok(
      await request(app)
        .post('/api/factures')
        .set(auth())
        .send({ tiers_id: clientId, location_id: locationId, lignes: [{ produit_id: produitId, quantite: 1, prix_unitaire: 10000 }] }),
      'facture'
    );
    factureIds.push(Number(facture.id));
    const paiement = ok(
      await request(app).post(`/api/factures/${facture.id}/paiements`).set(auth()).send({ montant: 10000, methode_paiement: 'espece' }),
      'paiement'
    );
    return Number(paiement.direct_paiement_id);
  };
  const changer = (paiementId: number, methode_paiement: string, motif = 'Le client a payé par Wave') =>
    request(app).post(`/api/paiements/${paiementId}/changer-mode`).set(auth()).send({ methode_paiement, motif });
  const active = async () =>
    ok(await request(app).get('/api/caisse/session-active').query({ magasin_id: magasinId }).set(auth()), 'session active');

  beforeAll(async () => {
    token = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    locationId = (
      await pool.query(`INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`, [
        `CK-${suffix}`.slice(0, 20),
        `Boutique correction ${suffix}`,
      ])
    ).rows[0].id;
    magasinId = (await pool.query('SELECT id FROM magasins WHERE location_id = $1', [locationId])).rows[0].id;
    produitId = await TestDB.createTestProduct({ reference: `CK-${suffix}`, nom: `Article correction ${suffix}`, prix_vente: 10000, stock: 0 });
    await pool.query('INSERT INTO stock_par_location (produit_id, location_id, quantite, cmp) VALUES ($1, $2, 20, 5000)', [produitId, locationId]);
    clientId = await TestDB.createTestClient({ nom: `Client correction ${suffix}` });
    ok(await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 0 }), 'ouverture');
  });

  afterAll(async () => {
    try {
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      // base jetable
    } finally {
      await pool.end();
    }
  });

  it('caisse ouverte : espèces → Wave, deux mouvements liés, le tiroir revient à son fonds', async () => {
    const paiementId = await vendre();
    expect((await active()).expected_cash).toBe(10000);
    const sansMotif = await request(app).post(`/api/paiements/${paiementId}/changer-mode`).set(auth()).send({ methode_paiement: 'wave' });
    expect(sansMotif.status).toBe(400);

    const res = ok(await changer(paiementId, 'wave'), 'changement de mode');
    expect(res).toMatchObject({ ancien_mode: 'espece', nouveau_mode: 'wave', session_close: false });
    const s = await active();
    expect(s.expected_cash).toBe(0);
    const wave = s.par_methode.find((m: { methode_paiement: string }) => m.methode_paiement === 'wave');
    expect(wave.total_encaissements).toBe(10000);
    const { rows: [p] } = await pool.query('SELECT methode_paiement, mouvement_caisse_id FROM paiements WHERE id = $1', [paiementId]);
    expect(p.methode_paiement).toBe('wave');
    const { rows: liens } = await pool.query(
      `SELECT o.reversed_by_mouvement_id = i.id AS lie, i.reverses_mouvement_id = o.id AS inverse
         FROM mouvements_caisse o JOIN mouvements_caisse i ON i.reverses_mouvement_id = o.id
        WHERE o.reference_type = 'paiement' AND o.reference_id = $1 AND o.methode_paiement = 'espece' AND o.type = 'encaissement'`,
      [paiementId]
    );
    expect(liens).toEqual([{ lie: true, inverse: true }]);
    const inchange = await changer(paiementId, 'wave');
    expect(inchange.status).toBe(422);
    expect(inchange.body.code).toBe('MODE_INCHANGE');
  });

  it('journée close : l’écart d’origine reste, l’écart corrigé est à côté, le tiroir du jour ne bouge pas', async () => {
    const paiementId = await vendre();
    // Le soir : 10 000 « en espèces » attendus, 0 compté (c'était du Wave).
    const veille = (await sessionOuverte())!;
    const cloture = await request(app)
      .post(`/api/caisse/cloturer/${veille}`)
      .set(auth())
      .send({ fond_final_compte: 0, commentaire_cloture: 'Manque 10 000, à vérifier' });
    expect(cloture.status, JSON.stringify(cloture.body)).toBe(200);
    expect(Number(cloture.body.data.ecart)).toBe(-10000);

    // Journée close, pas de caisse ouverte : la correction attend l'ouverture.
    const sansCaisse = await changer(paiementId, 'wave');
    expect(sansCaisse.status).toBe(409);
    expect(sansCaisse.body.code).toBe('CAISSE_FERMEE');

    ok(await request(app).post('/api/caisse/ouvrir').set(auth()).send({ magasin_id: magasinId, fond_initial: 0 }), 'réouverture');
    const avant = await active();
    const res = ok(await changer(paiementId, 'wave'), 'correction');
    expect(res).toMatchObject({ session_close: true, ecart_corrige: 0 });
    const { rows: [close] } = await pool.query('SELECT statut, ecart, ecart_corrige FROM sessions_caisse WHERE id = $1', [veille]);
    expect(close.statut).toBe('cloturee');
    expect(Number(close.ecart)).toBe(-10000);
    expect(Number(close.ecart_corrige)).toBe(0);
    const apres = await active();
    expect(apres.expected_cash).toBe(avant.expected_cash);
    expect(apres.total_encaissements).toBe(avant.total_encaissements);
    expect(apres.total_decaissements).toBe(avant.total_decaissements);
    const { rows: corrections } = await pool.query(
      `SELECT type, methode_paiement, montant::float AS montant FROM mouvements_caisse
        WHERE session_caisse_id = $1 AND categorie = 'correction' ORDER BY id`,
      [apres.id]
    );
    expect(corrections).toEqual([
      { type: 'decaissement', methode_paiement: 'espece', montant: 10000 },
      { type: 'encaissement', methode_paiement: 'wave', montant: 10000 },
    ]);

    // Double correction (erreur de correction) : l'écart corrigé revient à l'écart d'origine.
    ok(await changer(paiementId, 'espece', 'Finalement payé en espèces'), 'seconde correction');
    const { rows: [encore] } = await pool.query('SELECT ecart_corrige FROM sessions_caisse WHERE id = $1', [veille]);
    expect(Number(encore.ecart_corrige)).toBe(-10000);
  });
});
