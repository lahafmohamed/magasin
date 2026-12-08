import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { produitService } from './ProduitService';

/**
 * Lot 02-B (fiche 02, D8, D9, suppression d'un bon facturé) : un bon livré est figé.
 * - D8 : livré → « valide » (200) → livré sortait le stock deux fois.
 * - D9 : un bon livré se modifiait (livré 1 au lieu de 5, emplacement dépôt) ;
 *   son annulation rendait 1 au dépôt, 4 écrans perdus.
 * - Un bon facturé se supprimait (la facture restait sans bon).
 * Le stock ne bouge plus qu'à deux gestes : « livré » et l'annulation d'un bon livré.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let tiersId: number;
let depotId: number;
let ecran: number;
let principalId: number;
const produitIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const factureIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

async function produit(nom: string, prix: number, stock: number): Promise<number> {
  const p = await produitService.create({
    reference: `BLF-${nom}-${suffix}`,
    nom: `${nom} ${suffix}`,
    prix_achat: 1000,
    prix_vente: prix,
    initial_stock: stock,
  });
  produitIds.push(p.id);
  return p.id;
}

/** Devis de `quantite` écrans confirmé, puis le bon de tout le devis (lot 02-A : plus de bon automatique). */
async function bonDe(quantite: number): Promise<number> {
  const res = await request(app)
    .post('/api/devis')
    .set(auth())
    .send({ tiers_id: tiersId, lignes: [{ produit_id: ecran, quantite, prix_unitaire: 3500 }] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  devisIds.push(res.body.data.id);
  const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  const bl = await request(app)
    .post('/api/bons-livraison')
    .set(auth())
    .send({
      tiers_id: tiersId,
      devis_id: res.body.data.id,
      lignes: [{ produit_id: ecran, quantite_commandee: quantite, quantite_livree: quantite, prix_unitaire: 3500 }],
    });
  expect(bl.status, JSON.stringify(bl.body)).toBe(201);
  blIds.push(bl.body.data.id);
  return bl.body.data.id;
}

const statut = (blId: number, s: string) =>
  request(app).patch(`/api/bons-livraison/${blId}/statut`).set(auth()).send({ statut: s });

async function stock(produitId: number, locationId: number) {
  const { rows } = await pool.query(
    'SELECT quantite FROM stock_par_location WHERE produit_id = $1 AND location_id = $2',
    [produitId, locationId]
  );
  return rows.length ? Number(rows[0].quantite) : 0;
}

async function mouvements(blId: number) {
  const { rows: [bl] } = await pool.query('SELECT numero_bl FROM bons_livraison WHERE id = $1', [blId]);
  const { rows } = await pool.query(
    'SELECT quantite, location_id FROM mouvements_stock WHERE reference_liee = $1 AND produit_id = $2 ORDER BY id',
    [bl.numero_bl, ecran]
  );
  return rows.map((r) => ({ quantite: Number(r.quantite), location_id: r.location_id }));
}

describe('Lot 02-B : un bon livré est figé', () => {
  beforeAll(async () => {
    adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
    tiersId = await TestDB.createTestClient({ nom: `Client bon figé ${suffix}` });
    const { rows: [depot] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'depot', true) RETURNING id`,
      [`TBLF-${suffix}`, `Dépôt bon figé ${suffix}`]
    );
    depotId = depot.id;
    ecran = await produit('Ecran', 3500, 50);
    principalId = (await pool.query('SELECT location_id FROM stock_par_location WHERE produit_id = $1', [ecran])).rows[0].location_id;
  });

  afterAll(async () => {
    try {
      if (factureIds.length) {
        await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = ANY($1::int[])`, [factureIds]);
        await TestDB.deleteInvoicesByIds(factureIds);
      }
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
      await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
      await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [produitIds]);
      await pool.query('DELETE FROM stock_par_location WHERE location_id = $1', [depotId]);
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [depotId]);
    } finally {
      await pool.end();
    }
  });

  it('D8 rejoué : livré → « à livrer » refusé (409), le stock ne sort qu’une fois ; redemander « livré » ne fait rien', async () => {
    const bl = await bonDe(2);
    const avant = await stock(ecran, principalId);
    expect((await statut(bl, 'livre')).status).toBe(200);
    expect(await stock(ecran, principalId)).toBe(avant - 2);

    const retour = await statut(bl, 'valide');
    expect(retour.status).toBe(409);
    expect(retour.body.code).toBe('TRANSITION_BL_INTERDITE');
    expect(retour.body.error).toContain('ne revient pas « à livrer »');
    const ancien = await statut(bl, 'brouillon');
    expect(ancien.status).toBe(400);

    // Double clic : même statut, rien ne bouge.
    expect((await statut(bl, 'livre')).status).toBe(200);
    expect(await stock(ecran, principalId)).toBe(avant - 2);
    expect(await mouvements(bl)).toEqual([{ quantite: -2, location_id: principalId }]);
    expect((await pool.query('SELECT statut FROM bons_livraison WHERE id = $1', [bl])).rows[0].statut).toBe('livre');
  });

  it('D9 rejoué : un bon livré ne change ni de lignes ni d’emplacement (409, rien d’écrit) ; ses notes oui ; l’annulation rend tout au bon endroit', async () => {
    const bl = await bonDe(5);
    const avant = await stock(ecran, principalId);
    const depotAvant = await stock(ecran, depotId);
    expect((await statut(bl, 'livre')).status).toBe(200);
    expect(await stock(ecran, principalId)).toBe(avant - 5);

    const put = await request(app).put(`/api/bons-livraison/${bl}`).set(auth()).send({
      location_id: depotId,
      lignes: [{ produit_id: ecran, quantite_commandee: 5, quantite_livree: 1, prix_unitaire: 3500 }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(409);
    expect(put.body.code).toBe('BL_LIVRE_FIGE');
    const { rows: [apres] } = await pool.query('SELECT location_id, total::float FROM bons_livraison WHERE id = $1', [bl]);
    expect(apres).toEqual({ location_id: principalId, total: 17500 });
    const { rows: lignes } = await pool.query(
      `SELECT quantite_livree FROM document_lignes WHERE document_type = 'bl' AND document_id = $1`,
      [bl]
    );
    expect(lignes.map((l) => Number(l.quantite_livree))).toEqual([5]);

    // Un seul champ autre que les notes suffit au refus.
    const adresse = await request(app).put(`/api/bons-livraison/${bl}`).set(auth()).send({ adresse_livraison: 'Yopougon' });
    expect(adresse.status).toBe(409);

    const notes = await request(app).put(`/api/bons-livraison/${bl}`).set(auth()).send({ notes: 'Remis au gardien' });
    expect(notes.status, JSON.stringify(notes.body)).toBe(200);
    expect((await pool.query('SELECT notes FROM bons_livraison WHERE id = $1', [bl])).rows[0].notes).toBe('Remis au gardien');

    expect((await statut(bl, 'annule')).status).toBe(200);
    expect(await stock(ecran, principalId)).toBe(avant);
    expect(await stock(ecran, depotId)).toBe(depotAvant);
    expect(await mouvements(bl)).toEqual([
      { quantite: -5, location_id: principalId },
      { quantite: 5, location_id: principalId },
    ]);

    // Annulé : plus aucun retour possible.
    const relivrer = await statut(bl, 'livre');
    expect(relivrer.status).toBe(409);
    expect(await stock(ecran, principalId)).toBe(avant);
  });

  it('un bon « à livrer » se modifie encore et s’annule sans toucher au stock', async () => {
    const bl = await bonDe(3);
    const avant = await stock(ecran, principalId);
    const put = await request(app).put(`/api/bons-livraison/${bl}`).set(auth()).send({
      lignes: [{ produit_id: ecran, quantite_commandee: 3, quantite_livree: 2, prix_unitaire: 3500 }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await pool.query('SELECT total::float FROM bons_livraison WHERE id = $1', [bl])).rows[0].total).toBe(7000);
    expect((await statut(bl, 'annule')).status).toBe(200);
    expect(await stock(ecran, principalId)).toBe(avant);
    expect(await mouvements(bl)).toEqual([]);
  });

  it('suppression : seulement un bon à livrer ; livré, facturé ou annulé → 409 ; inconnu ou déjà supprimé → 404', async () => {
    const livre = await bonDe(1);
    expect((await statut(livre, 'livre')).status).toBe(200);
    const avant = await stock(ecran, principalId);
    const delLivre = await request(app).delete(`/api/bons-livraison/${livre}`).set(auth());
    expect(delLivre.status).toBe(409);
    expect(delLivre.body.code).toBe('BL_NON_SUPPRIMABLE');
    expect(delLivre.body.error).toContain('annulez-le');
    expect(await stock(ecran, principalId)).toBe(avant);

    const conv = await request(app).post(`/api/bons-livraison/${livre}/convert`).set(auth());
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    factureIds.push(conv.body.data.facture_id);
    const delFacture = await request(app).delete(`/api/bons-livraison/${livre}`).set(auth());
    expect(delFacture.status).toBe(409);
    expect((await pool.query('SELECT deleted_at FROM bons_livraison WHERE id = $1', [livre])).rows[0].deleted_at).toBeNull();

    const annule = await bonDe(1);
    expect((await statut(annule, 'annule')).status).toBe(200);
    expect((await request(app).delete(`/api/bons-livraison/${annule}`).set(auth())).status).toBe(409);

    const aLivrer = await bonDe(1);
    const del = await request(app).delete(`/api/bons-livraison/${aLivrer}`).set(auth());
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect((await pool.query('SELECT deleted_at FROM bons_livraison WHERE id = $1', [aLivrer])).rows[0].deleted_at).not.toBeNull();
    expect((await request(app).delete(`/api/bons-livraison/${aLivrer}`).set(auth())).status).toBe(404);
    expect((await request(app).delete('/api/bons-livraison/999999999').set(auth())).status).toBe(404);
    expect(await stock(ecran, principalId)).toBe(avant);
  });
});
