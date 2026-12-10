import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { FactureService } from './FactureService';
import { costedStockIn } from './StockCostingService';
import { TestDB, assurerCaissesOuvertes } from '../test/helpers';
import { formatDatePdf, relevePdf } from './PDFService';

const factureService = new FactureService();

/**
 * Texte de chaque page d'un PDF pdfkit : un flux de contenu par page,
 * décompressé, chaînes des opérateurs TJ/Tj (WinAnsi). Voir PapierMontants.test.ts
 * pour la fin de flux sans `\r`.
 */
function texteDesPages(pdf: Buffer): string[] {
  const brut = pdf.toString('latin1');
  const pages: string[] = [];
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
    const morceaux: string[] = [];
    for (const t of contenu.matchAll(/\[(.*?)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
      const hex = t[1] !== undefined ? [...t[1].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]) : [t[2]];
      morceaux.push(hex.map((h) => winAnsi.decode(Buffer.from(h, 'hex'))).join(''));
    }
    if (morceaux.length) pages.push(morceaux.join('\n'));
  }
  return pages;
}

const texteDuPdf = (pdf: Buffer) => texteDesPages(pdf).join('\n');
const nombreDePages = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page(?!s)/g) ?? []).length;

/** Date locale AAAA-MM-JJ décalée de `jours`. */
function jour(jours = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + jours);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Lot 27-B1 — relevé client juste (fiche 27 : D5, D14, relevé en dates ISO).
 *
 * Avant le lot : le PDF imprimait « 2026-11-27 », sans adresse ni téléphone de
 * la boutique, « PAIEMENT VIREMENT », une colonne « Versement » qui comptait
 * aussi les avoirs, et des lignes de 14 pt fixes où une longue désignation ou
 * un numéro de remboursement débordait sur la ligne suivante. Règle : le PDF
 * montre les mêmes mouvements et le même solde que l'écran (`mouvements_client`,
 * `soldes_clients`), avec ou sans période ; un contact sans mouvement client
 * n'a pas de relevé client.
 */
describe('Relevé client : le PDF dit ce que dit l’écran (lot 27-B1)', () => {
  const suffix = `${Date.now() % 1000000}-${Math.floor(Math.random() * 1000)}`;
  let token: string;
  let locationId: number;
  let tiersId: number;
  let fournisseurId: number;
  let reglages: Record<string, unknown> | null;
  const factureIds: number[] = [];
  const produitIds: number[] = [];
  const numeros: Record<string, string> = {};

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function vente(prix: number[]) {
    const lignes = [];
    for (const p of prix) {
      const id = await TestDB.createTestProduct({ reference: `TEST-REF-27B1-${suffix}-${produitIds.length}`, prix_vente: p, stock: 0 });
      produitIds.push(id);
      await costedStockIn(pool, { produitId: id, locationId, quantite: 5, unitCost: Math.round(p / 2) });
      lignes.push({ produit_id: id, quantite: 1, prix_unitaire: p });
    }
    const f = await factureService.create({ tiers_id: tiersId, location_id: locationId, lignes });
    factureIds.push(f.id);
    return { id: f.id as number, numero: f.numero_facture as string };
  }

  async function payer(factureId: number, montant: number, methode_paiement: string, reference: string) {
    const res = await request(app)
      .post(`/api/factures/${factureId}/paiements`)
      .set(auth())
      .send({ montant, methode_paiement, reference });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }

  async function avoirLibre(factureId: number, montant: number) {
    const res = await request(app)
      .post('/api/avoirs/manual')
      .set(auth())
      .send({
        tiers_id: tiersId,
        facture_origine_id: factureId,
        lignes: [{ description: 'Geste commercial', quantite: 1, prix_unitaire: montant }],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { id: res.body.data.avoir_id as number, numero: res.body.data.numero_avoir as string };
  }

  async function pdf(chemin: string) {
    const res = await request(app)
      .get(chemin)
      .set(auth())
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    return res;
  }

  beforeAll(async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
    token = login.body.data.token;
    const { rows: [r] } = await pool.query(
      'SELECT nom, adresse, telephone, nif, rc, ai, logo_url, devise FROM company_settings WHERE id = 1'
    );
    reglages = r ?? null;
    // La devise aussi : les montants attendus sont en FCFA, quel que soit
    // l'état laissé par un autre fichier de la suite.
    await pool.query(
      `INSERT INTO company_settings (id, nom, adresse, telephone, nif, rc, ai, logo_url, devise)
       VALUES (1, $1, $2, $3, $4, NULL, NULL, NULL, 'FCFA')
       ON CONFLICT (id) DO UPDATE SET nom = $1, adresse = $2, telephone = $3, nif = $4, rc = NULL, ai = NULL, logo_url = NULL, devise = 'FCFA'`,
      ['Boutique 27-B1', 'Boulevard de Marseille, Abidjan', '27 21 00 00 00', 'CI-27B1']
    );
    const { rows: [loc] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'magasin', true) RETURNING id`,
      [`T27B-${suffix}`.slice(0, 20), `Test 27-B1 ${suffix}`]
    );
    locationId = loc.id;
    // Lot 08-D : tout argent (virement, chèque compris) entre dans la caisse ouverte de la boutique.
    await assurerCaissesOuvertes();
    tiersId = await TestDB.createTestClient({ nom: `Client 27-B1 ${suffix}`, telephone: '07 07 07 07 07' });
    const { rows: [fo] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur 27-B1 ${suffix}`]
    );
    fournisseurId = fo.id;

    // Vente de 45 000 payée 25 500 par virement ; avoir de 45 000 : 19 500 déduits
    // d'office, 8 000 déduits d'une autre facture, 10 000 remboursés — il garde 7 500.
    const f1 = await vente([30000, 15000]);
    numeros.f1 = f1.numero;
    await payer(f1.id, 25500, 'virement', `VIR-27B1-${suffix}`);
    const a1 = await avoirLibre(f1.id, 45000);
    numeros.a1 = a1.numero;
    const f2 = await vente([10000]);
    numeros.f2 = f2.numero;
    const imp = await request(app)
      .post(`/api/avoirs/${a1.id}/apply-to-facture`)
      .set(auth())
      .send({ facture_id: f2.id, montant: 8000, reste_lu: 25500 });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    const remb = await request(app)
      .post(`/api/avoirs/${a1.id}/rembourser`)
      .set(auth())
      .send({ montant: 10000, reste_lu: 17500, methode_paiement: 'virement' });
    expect(remb.status, JSON.stringify(remb.body)).toBe(201);
    await payer(f2.id, 2000, 'cheque', `CHQ-27B1-${suffix}`);
    // Vente de 6 000 d'il y a 40 jours, soldée par un avoir (« utilisé »).
    const f3 = await vente([6000]);
    numeros.f3 = f3.numero;
    await pool.query(`UPDATE factures SET date_facture = $2::date WHERE id = $1`, [f3.id, jour(-40)]);
    const a2 = await avoirLibre(f3.id, 6000);
    numeros.a2 = a2.numero;
    const { rows: [etat] } = await pool.query('SELECT statut FROM factures_avoir WHERE id = $1', [a2.id]);
    expect(etat.statut).toBe('utilise');
  });

  afterAll(async () => {
    try {
      const { rows: avoirs } = await pool.query('SELECT id FROM factures_avoir WHERE tiers_id = $1', [tiersId]);
      const avoirIds = avoirs.map((a) => a.id);
      await pool.query('DELETE FROM paiements WHERE avoir_id = ANY($1::int[])', [avoirIds]);
      await pool.query('DELETE FROM paiements WHERE facture_id = ANY($1::int[])', [factureIds]);
      await pool.query('DELETE FROM compte_client_lignes WHERE tiers_id = $1', [tiersId]);
      await pool.query(`DELETE FROM document_lignes WHERE document_type = 'avoir' AND document_id = ANY($1::int[])`, [avoirIds]);
      await pool.query('DELETE FROM factures_avoir WHERE id = ANY($1::int[])', [avoirIds]);
      await TestDB.deleteInvoicesByIds(factureIds);
    } catch {
      /* nettoyage au mieux : la base de test est rejouée à chaque passage */
    }
    if (reglages) {
      await pool.query(
        `UPDATE company_settings SET nom = $1, adresse = $2, telephone = $3, nif = $4, rc = $5, ai = $6, logo_url = $7, devise = $8 WHERE id = 1`,
        [reglages.nom, reglages.adresse, reglages.telephone, reglages.nif, reglages.rc, reglages.ai, reglages.logo_url, reglages.devise]
      );
    } else {
      await pool.query('DELETE FROM company_settings WHERE id = 1');
    }
  });

  it('même solde partout : PDF, relevé à l’écran et soldes_clients ; chaque mouvement une fois', async () => {
    const compte = await request(app).get(`/api/tiers/${tiersId}/compte`).set(auth());
    expect(compte.status).toBe(200);
    const releve = await request(app).get(`/api/tiers/${tiersId}/releve-detaille`).set(auth());
    expect(releve.status).toBe(200);
    const { rows: [vue] } = await pool.query('SELECT solde FROM soldes_clients WHERE tiers_id = $1', [tiersId]);

    expect(Number(vue.solde)).toBe(-7500);
    expect(Number(compte.body.data.releve.client.solde_cloture)).toBe(-7500);
    expect(releve.body.data.solde_final).toBe(-7500);

    // Les mouvements de l'écran, un à un : mêmes sommes, même nombre de lignes hors articles.
    const mouvements = (compte.body.data.mouvements as any[]).filter((m) => m.role === 'Client');
    const lignes = releve.body.data.lignes as any[];
    const somme = (xs: any[], f: (x: any) => number) => xs.reduce((s, x) => s + f(x), 0);
    expect(somme(lignes, (l) => l.montant)).toBe(somme(mouvements, (m) => Number(m.debit)));
    expect(somme(lignes, (l) => l.versement)).toBe(somme(mouvements, (m) => Number(m.credit)));
    expect(somme(lignes, (l) => l.mention ?? 0)).toBe(somme(mouvements, (m) => Number(m.montant_mention ?? 0)));
    expect(lignes.filter((l) => l.quantite == null).length).toBe(mouvements.filter((m) => m.type !== 'facture_client').length);

    // Un paiement se lit en français, avec sa référence.
    const designations = lignes.map((l) => l.designation);
    expect(designations).toContain(`Paiement par virement · réf. VIR-27B1-${suffix}`);
    expect(designations).toContain(`Paiement par chèque · réf. CHQ-27B1-${suffix}`);
    expect(designations.join('\n')).not.toMatch(/PAIEMENT [A-Z]/);

    const res = await pdf(`/api/tiers/${tiersId}/releve-detaille/pdf`);
    expect(res.status).toBe(200);
    // Une désignation longue passe à la ligne : le texte se relit d'un seul tenant.
    const texte = texteDuPdf(res.body as Buffer).replace(/\n/g, ' ');
    // En-tête : la boutique, puis le client.
    for (const attendu of [
      'Boutique 27-B1',
      'Boulevard de Marseille, Abidjan',
      'Tél. : 27 21 00 00 00',
      'NIF : CI-27B1',
      'Relevé de compte client',
      `Client 27-B1 ${suffix}`,
      'Tél. : 07 07 07 07 07',
      'Toutes opérations',
      `Édité le ${formatDatePdf(jour())}`,
    ]) {
      expect(texte, attendu).toContain(attendu);
    }
    // Dates à la française, jamais l'ISO ; colonnes Débit / Crédit.
    expect(texte).toContain(formatDatePdf(jour(-40)));
    expect(texte).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b/);
    for (const colonne of ['Date', 'Pièce', 'Désignation', 'Débit', 'Crédit', 'Solde']) expect(texte).toContain(colonne);
    expect(texte).not.toMatch(/versement/i);
    // Les avoirs, leurs déductions et le remboursement.
    expect(texte).toContain(`Avoir ${numeros.a1}`);
    expect(texte).toContain(`Avoir ${numeros.a1} déduit de ${numeros.f1}`);
    expect(texte).toContain(`Avoir ${numeros.a1} déduit de ${numeros.f2}`);
    expect(texte).toContain(`Remboursement de l'avoir ${numeros.a1}`);
    expect(texte).toContain(`Avoir ${numeros.a2} déduit de ${numeros.f3}`);
    expect(texte).toContain(`Paiement par virement · réf. VIR-27B1-${suffix}`);
    // Totaux : débit, crédit, et ce que la boutique doit au client.
    expect(texte).toContain('Total débit');
    expect(texte).toContain('71 000 FCFA');
    expect(texte).toContain('Total crédit');
    expect(texte).toContain('78 500 FCFA');
    expect(texte).toMatch(/En faveur du client au [^\n]*/);
    expect(texte).toContain('7 500 FCFA');
  });

  it('sur une période : solde de la veille et solde de fin, les mêmes qu’à l’écran', async () => {
    const du = jour(-10);
    const au = jour();
    const compte = await request(app).get(`/api/tiers/${tiersId}/compte?from=${du}&to=${au}`).set(auth());
    expect(compte.status).toBe(200);
    expect(compte.body.data.releve.client).toMatchObject({ solde_ouverture: 6000, solde_cloture: -7500 });
    const releve = await request(app).get(`/api/tiers/${tiersId}/releve-detaille?from=${du}&to=${au}`).set(auth());
    expect(releve.body.data).toMatchObject({ solde_ouverture: 6000, solde_final: -7500 });
    expect(releve.body.data.lignes[0]).toMatchObject({ ouverture: true, solde: 6000 });

    const res = await pdf(`/api/tiers/${tiersId}/releve-detaille/pdf?from=${du}&to=${au}`);
    expect(res.status).toBe(200);
    // Une désignation longue passe à la ligne : le texte se relit d'un seul tenant.
    const texte = texteDuPdf(res.body as Buffer).replace(/\n/g, ' ');
    expect(texte).toContain(`Période : du ${formatDatePdf(du)} au ${formatDatePdf(au)}`);
    expect(texte).toContain(`Solde au ${formatDatePdf(jour(-11))}`);
    expect(texte).toContain('6 000 FCFA');
    expect(texte).toContain(`En faveur du client au ${formatDatePdf(au)}`);
    expect(texte).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b/);
  });

  it('un fournisseur sans mouvement client n’a pas de relevé client ; un client neuf a un relevé vide ; un contact inconnu, 404', async () => {
    const res = await request(app).get(`/api/tiers/${fournisseurId}/releve-detaille/pdf`).set(auth());
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('RELEVE_SANS_MOUVEMENT_CLIENT');
    expect(res.body.error).toContain(`Fournisseur 27-B1 ${suffix}`);
    const inconnu = await request(app).get('/api/tiers/999999999/releve-detaille/pdf').set(auth());
    expect(inconnu.status).toBe(404);
    // Un client sans aucun mouvement : un relevé vide, comme le propose la fiche.
    const nouveau = await TestDB.createTestClient({ nom: `Client neuf 27-B1 ${suffix}` });
    const vide = await pdf(`/api/tiers/${nouveau}/releve-detaille/pdf`);
    expect(vide.status).toBe(200);
    expect(texteDuPdf(vide.body as Buffer)).toContain('Aucun mouvement sur la période');
  });
});

/** Un relevé fictif de `n` lignes d'articles, dont une désignation longue sur trois. */
function releveFictif(n: number) {
  let solde = 0;
  const lignes = Array.from({ length: n }, (_, i) => {
    solde += 1000;
    return {
      date: '2026-12-01',
      facture: `FAC-2026-${String(i + 1).padStart(5, '0')}`,
      designation:
        i % 3 === 0
          ? `Câble HDMI 2.1 tressé de trois mètres, connecteurs plaqués or, compatible 8K et 120 Hz n° ${i + 1}`
          : `Souris sans fil n° ${i + 1}`,
      quantite: 1,
      prix_unitaire: 1000,
      montant: 1000,
      versement: 0,
      mention: null,
      solde,
    };
  });
  return {
    tiers: { raison_sociale: 'Client fictif', code: 'CL-0001', adresse: 'Rue 12, Treichville', telephone: '01 02 03 04 05' },
    from: null,
    to: null,
    solde_ouverture: null,
    lignes,
    total_facture: solde,
    total_versement: 0,
    solde_final: solde,
  };
}

describe('Relevé client : mise en page (lot 27-B1)', () => {
  const reglages = { devise: 'FCFA', nom: 'Boutique fictive', adresse: 'Plateau, Abidjan', telephone: '27 20 00 00 00' };

  it('de 0 à 80 lignes : chaque page numérotée « Page i / N », aucune page blanche, les totaux jamais seuls', async () => {
    for (let n = 0; n <= 80; n++) {
      const pdf = await relevePdf(releveFictif(n) as any, reglages, { edition: new Date(2026, 11, 6) });
      const pages = texteDesPages(pdf);
      const total = nombreDePages(pdf);
      expect(pages.length, `n = ${n}`).toBe(total);
      pages.forEach((texte, i) => {
        expect(texte, `n = ${n}, page ${i + 1}`).toContain(`Page ${i + 1} / ${total}`);
        // Une page porte au moins une ligne du tableau (ou l'état vide).
        expect(/FAC-2026-|Aucun mouvement/.test(texte), `n = ${n}, page ${i + 1} sans ligne`).toBe(true);
      });
      const pageTotaux = pages.findIndex((t) => t.includes('Total débit'));
      expect(pageTotaux, `n = ${n}`).toBeGreaterThanOrEqual(0);
      if (n > 0) expect(pages[pageTotaux], `n = ${n} : totaux sans ligne`).toMatch(/FAC-2026-/);
      if (n === 0) expect(pages[0]).toContain('Aucun mouvement');
    }
  });

  it('une longue désignation passe à la ligne sans chevaucher la suivante', async () => {
    const pdf = await relevePdf(releveFictif(4) as any, reglages, {});
    const texte = texteDuPdf(pdf);
    // Le texte entier est là (rien de coupé), sur plusieurs lignes du PDF.
    expect(texte.replace(/\n/g, ' ')).toContain('compatible 8K et 120 Hz n° 1');
    expect(nombreDePages(pdf)).toBe(1);
  });
});
