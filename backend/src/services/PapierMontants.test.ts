import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB, assurerCaissesOuvertes, retirerBoutiqueDeTest } from '../test/helpers';
import { costedStockIn } from './StockCostingService';
import { lignePourPdf, totauxPourPdf } from './PDFService';

/**
 * Lot 27-A (fiche 27, D1, D2, D7 ; fiche 02, D6) : le papier dit le bon montant.
 * - Le PDF additionnait ses lignes : devis enregistré 1 176 000, imprimé
 *   1 181 000 (remise globale perdue) ; colonne « Remise » toujours « - ».
 * - Facture payée en partie : « Total 295 500 », sans déjà payé ni reste dû.
 * - Facture annulée : aucune mention.
 * - Bon de livraison : quantité commandée imprimée au lieu de la livrée.
 */
const suffix = `${Date.now() % 100000000}${Math.floor(Math.random() * 1000)}`;
let adminToken: string;
let tiersId: number;
let locationId: number;
/** Devise des paramètres avant le fichier (undefined : pas de ligne), remise à la fin. */
let deviseAvant: string | null | undefined;
const produitIds: number[] = [];
const factureIds: number[] = [];
const devisIds: number[] = [];
const blIds: number[] = [];
const auth = () => ({ Authorization: `Bearer ${adminToken}` });

/**
 * Texte d'un PDF pdfkit : flux décompressés, chaînes des opérateurs TJ/Tj (WinAnsi).
 * pdfkit écrit `stream\n` + données + `\nendstream` : pas de `\r?` devant la fin,
 * sinon un flux compressé dont le dernier octet vaut 0x0D perd cet octet, ne se
 * décompresse plus et le texte revient vide (échec au hasard, selon le contenu).
 */
function texteDuPdf(pdf: Buffer): string {
  const brut = pdf.toString('latin1');
  const morceaux: string[] = [];
  const flux = /stream\n([\s\S]*?)\nendstream/g;
  const winAnsi = new TextDecoder('windows-1252');
  let m: RegExpExecArray | null;
  while ((m = flux.exec(brut))) {
    let contenu: string;
    try {
      contenu = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const t of contenu.matchAll(/\[(.*?)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
      const hex = t[1] !== undefined ? [...t[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]) : [t[2]];
      morceaux.push(hex.map((h) => winAnsi.decode(Buffer.from(h, 'hex'))).join(''));
    }
  }
  return morceaux.join('\n');
}

async function pdf(chemin: string): Promise<string> {
  const res = await request(app)
    .get(chemin)
    .set(auth())
    .buffer(true)
    .parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return texteDuPdf(res.body as Buffer);
}

async function produit(nom: string, prix: number, stock = 20): Promise<number> {
  const id = await TestDB.createTestProduct({ reference: `TEST-PAP-${nom}-${suffix}`, prix_vente: prix, stock: 0 });
  produitIds.push(id);
  if (stock > 0) await costedStockIn(pool, { produitId: id, locationId, quantite: stock, unitCost: Math.round(prix / 2) });
  return id;
}

beforeAll(async () => {
  adminToken = (await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' })).body.data.token;
  // Les montants attendus sont en FCFA, quel que soit l'état laissé par un
  // autre fichier de la suite : la devise est fixée ici, remise à la fin.
  const { rows: [reglage] } = await pool.query('SELECT devise FROM company_settings WHERE id = 1');
  deviseAvant = reglage ? reglage.devise : undefined;
  if (reglage) await pool.query(`UPDATE company_settings SET devise = 'FCFA' WHERE id = 1`);
  const { rows: [loc] } = await pool.query(
    `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
    [`TPAP-${suffix}`, `Test papier ${suffix}`]
  );
  locationId = loc.id;
  tiersId = await TestDB.createTestClient({ nom: `Client papier ${suffix}` });
  // Lot 08-D : tout argent entre dans une caisse ouverte, quel que soit le mode.
  await assurerCaissesOuvertes();
});

afterAll(async () => {
  await TestDB.deleteInvoicesByIds(factureIds);
  await pool.query(`DELETE FROM document_lignes WHERE document_type = 'bl' AND document_id = ANY($1::int[])`, [blIds]);
  await pool.query('DELETE FROM bons_livraison WHERE id = ANY($1::int[])', [blIds]);
  await pool.query(`DELETE FROM document_lignes WHERE document_type = 'devis' AND document_id = ANY($1::int[])`, [devisIds]);
  await pool.query('DELETE FROM devis WHERE id = ANY($1::int[])', [devisIds]);
  await pool.query('DELETE FROM mouvements_stock WHERE produit_id = ANY($1::int[])', [produitIds]);
  await pool.query('DELETE FROM stock_par_location WHERE produit_id = ANY($1::int[])', [produitIds]);
  await pool.query('DELETE FROM produits WHERE id = ANY($1::int[])', [produitIds]);
  await retirerBoutiqueDeTest(locationId);
  await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
  await pool.query('DELETE FROM tiers WHERE id = $1', [tiersId]);
  if (deviseAvant !== undefined) {
    await pool.query('UPDATE company_settings SET devise = $1 WHERE id = 1', [deviseAvant]);
  }
  await pool.end();
});

describe('Lot 27-A : totaux du papier', () => {
  it('lignePourPdf / totauxPourPdf : montants enregistrés, remise reconstituée, BL à la quantité livrée', () => {
    const l = lignePourPdf({ quantite: 2, prix_unitaire: '595000.00', remise_pct: '10.00', total_ligne: '1071000.00' }, 'devis');
    expect(l).toEqual({ quantite: 2, prix: 595000, montant: 1071000, remise: 119000, pct: 10 });
    expect(lignePourPdf({ quantite: 3, quantite_livree: 0, prix_unitaire: 6500, total_ligne: 0 }, 'bl')).toMatchObject({ quantite: 0, montant: 0, remise: 0 });
    const t = totauxPourPdf({ total: '1176000.00', remise_globale: '5000.00' }, [l, { remise: 0, montant: 110000 }], 'devis');
    expect(t.lignes).toEqual([
      { libelle: 'Sous-total', valeur: 1300000 },
      { libelle: 'Remises', valeur: -119000 },
      { libelle: 'Remise sur le total', valeur: -5000 },
      { libelle: 'Total', valeur: 1176000, fort: true },
    ]);
    expect(t.bandeau).toBeNull();
  });

  it('devis : 1 176 000 imprimé (remise globale gardée), remise de ligne visible — la conversion en BL aussi', async () => {
    const portable = await produit('LAP', 595000);
    const sac = await produit('SAC', 110000);
    const res = await request(app).post('/api/devis').set(auth()).send({
      tiers_id: tiersId,
      lignes: [
        { produit_id: portable, quantite: 2, prix_unitaire: 595000, remise_pct: 10 },
        { produit_id: sac, quantite: 1, prix_unitaire: 110000 },
      ],
      remise_globale: 5000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    devisIds.push(res.body.data.id);
    const { rows: [d] } = await pool.query('SELECT total::float FROM devis WHERE id = $1', [res.body.data.id]);
    expect(d.total).toBe(1176000);

    const texte = await pdf(`/api/devis/${res.body.data.id}/pdf`);
    expect(texte).toContain('-119 000 (10 %)');
    expect(texte).toContain('1 071 000');
    expect(texte).toMatch(/Remise sur le total\n-5 000 FCFA/);
    expect(texte).toMatch(/Total\n1 176 000 FCFA/);
    expect(texte).not.toContain('1 181 000 FCFA');

    // Bon de tout le devis : mêmes remises, même total (lots 03-A, 02-A).
    const ok = await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const bon = await request(app).post('/api/bons-livraison').set(auth()).send({
      tiers_id: tiersId,
      devis_id: res.body.data.id,
      lignes: [
        { produit_id: portable, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 595000 },
        { produit_id: sac, quantite_commandee: 1, quantite_livree: 1, prix_unitaire: 110000 },
      ],
    });
    expect(bon.status, JSON.stringify(bon.body)).toBe(201);
    const { rows: [bl] } = await pool.query('SELECT id, total::float FROM bons_livraison WHERE id = $1', [bon.body.data.id]);
    blIds.push(bl.id);
    expect(bl.total).toBe(1176000);
    const texteBl = await pdf(`/api/bons-livraison/${bl.id}/pdf`);
    expect(texteBl).toContain('Qté livrée');
    expect(texteBl).toMatch(/Total\n1 176 000 FCFA/);
    expect(texteBl).not.toContain('1 181 000 FCFA');
  });

  it('bon de livraison : une ligne livrée 0 s’imprime 0, au total enregistré', async () => {
    const cable = await produit('CBL', 6500);
    const souris = await produit('SRS', 5000);
    const res = await request(app).post('/api/devis').set(auth()).send({
      tiers_id: tiersId,
      lignes: [
        { produit_id: souris, quantite: 2, prix_unitaire: 5000 },
        { produit_id: cable, quantite: 3, prix_unitaire: 6500 },
      ],
    });
    devisIds.push(res.body.data.id);
    await request(app).patch(`/api/devis/${res.body.data.id}/statut`).set(auth()).send({ statut: 'accepte' });
    const bon = await request(app).post('/api/bons-livraison').set(auth()).send({
      tiers_id: tiersId,
      devis_id: res.body.data.id,
      lignes: [
        { produit_id: souris, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 5000 },
        { produit_id: cable, quantite_commandee: 3, quantite_livree: 3, prix_unitaire: 6500 },
      ],
    });
    expect(bon.status, JSON.stringify(bon.body)).toBe(201);
    const auto = { id: bon.body.data.id as number };
    blIds.push(auto.id);
    const put = await request(app).put(`/api/bons-livraison/${auto.id}`).set(auth()).send({
      lignes: [
        { produit_id: souris, quantite_commandee: 2, quantite_livree: 2, prix_unitaire: 5000 },
        { produit_id: cable, quantite_commandee: 3, quantite_livree: 0, prix_unitaire: 6500 },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const texte = await pdf(`/api/bons-livraison/${auto.id}/pdf`);
    // Ligne du câble : rang 2, désignation, quantité livrée 0, prix, pas de remise, 0.
    expect(texte).toMatch(new RegExp(`2\\nTest Product[^\\n]*\\n0\\n6 500\\n-\\n0`));
    expect(texte).toMatch(/Total\n10 000 FCFA/);
  });

  it('facture payée en partie : total, déjà payé, reste dû ; annulée : bandeau, ni payé ni reste', async () => {
    const ecran = await produit('ECR', 295500);
    const f = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: [{ produit_id: ecran, quantite: 1, prix_unitaire: 295500 }],
    });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    factureIds.push(f.body.data.id);
    const pay = await request(app).post(`/api/factures/${f.body.data.id}/paiements`).set(auth())
      .send({ montant: 150000, methode_paiement: 'virement', reference: `VIR-PAP-${suffix}` });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const texte = await pdf(`/api/factures/${f.body.data.id}/pdf`);
    expect(texte).toMatch(/Total de la facture\n295 500 FCFA/);
    expect(texte).toMatch(/Déjà payé\n150 000 FCFA/);
    expect(texte).toMatch(/Reste dû\n145 500 FCFA/);

    const g = await request(app).post('/api/factures').set(auth()).send({
      tiers_id: tiersId,
      location_id: locationId,
      lignes: [{ produit_id: ecran, quantite: 1, prix_unitaire: 9000 }],
    });
    factureIds.push(g.body.data.id);
    const cancel = await request(app).put(`/api/factures/${g.body.data.id}/statut`).set(auth()).send({ statut: 'annulee' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    const annulee = await pdf(`/api/factures/${g.body.data.id}/pdf`);
    expect(annulee).toContain('FACTURE ANNULÉE – NE PAS PAYER');
    expect(annulee).not.toContain('Reste dû');
    expect(annulee).toMatch(/Total\n9 000 FCFA/);
  });
});
