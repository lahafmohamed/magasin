import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../server';
import pool from '../db/connection';
import { TestDB } from '../test/helpers';
import { createRoleFixtures, removeRoleFixtures, RoleFixture, SupportedTestRole } from '../test/roleFixtures';
import { commandeService } from './CommandeService';

/**
 * Lot 3 — masquage complet des coûts d'achat et des marges. Seuls
 * l'administrateur et le gérant voient ce que la boutique a payé sa
 * marchandise : prix d'achat, coût moyen, valeur du stock au coût, valeur
 * d'un mouvement, coût figé d'une ligne vendue, prix d'une commande
 * fournisseur. Avant, seul le dépôt était masqué : le vendeur, le caissier et
 * le lecteur lisaient tout, et même le dépôt lisait le coût en clair dans le
 * motif d'une réévaluation (« Coût corrigé à 12 500 FCFA »), la valeur des
 * « Défectueux » de la Valorisation du stock et le coût des lignes de facture.
 *
 * Chaque contrôle passe deux fois : par les clés (aucune clé de coût, à
 * aucune profondeur) et par des montants témoins à six chiffres, cherchés
 * dans toute la réponse — un coût sous un autre nom ou dans un texte se voit.
 * Les contrôles positifs (admin, gérant) prouvent que chaque coût cherché est
 * bien là pour eux : sans eux, une réponse vide passerait.
 */

const SANS_COUT: SupportedTestRole[] = ['depot_staff', 'magasin_staff', 'caissier', 'viewer'];
const AVEC_COUT: SupportedTestRole[] = ['admin', 'manager'];

/** Coûts d'un produit, d'un stock ou d'un mouvement. */
const CLES_COUT = [
  'prix_achat', 'prix_achat_unitaire', 'cmp', 'cmp_apres', 'cmp_emplacement', 'cout_moyen', 'cout_unitaire',
  'valeur', 'valeur_stock', 'valeur_achat', 'valeur_vente', 'valeur_defectueux', 'marge_potentielle',
];
/** Montants d'une commande ou d'une réception : des coûts, eux aussi. */
const CLES_ACHAT = [
  ...CLES_COUT,
  'prix_unitaire', 'total_ligne', 'sous_total', 'total_ht', 'total_ttc',
  'prix_commande', 'prix_facture', 'ecart_prix', 'ecart_prix_pct',
];

// Montants témoins : six chiffres, qu'aucun identifiant ni aucune référence
// (en lettres) ne peut contenir.
const COUT_INITIAL = 173317;
const COUT_CORRIGE = 182449;
const CHIFFRE_DU_MOTIF = 96553;
const PRIX_COMMANDE = 164221;
const QUANTITE_COMMANDEE = 2;
const PRIX_VENTE = 450000;
const TEMOINS = [COUT_INITIAL, COUT_CORRIGE, CHIFFRE_DU_MOTIF, PRIX_COMMANDE, PRIX_COMMANDE * QUANTITE_COMMANDEE];

/** « 182 449 FCFA » (espace ordinaire, insécable ou fine), « 182449.00 » : le témoin, écrit de toute façon. */
const ecritureDe = (n: number) => {
  const s = String(n);
  return new RegExp(`${s.slice(0, -3)}\\s?${s.slice(-3)}`);
};

/** Clés portant une valeur, à toute profondeur (`prix_achat: null` ne dit rien). */
function clesProfondes(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) {
    for (const x of v) clesProfondes(x, out);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (x !== null && x !== undefined) out.add(k);
      clesProfondes(x, out);
    }
  }
  return out;
}

function expectSansCout(body: unknown, contexte: string, cles: readonly string[] = CLES_COUT): void {
  const presentes = clesProfondes(body);
  for (const cle of cles) expect(presentes.has(cle), `${contexte} : clé « ${cle} »`).toBe(false);
  const texte = JSON.stringify(body);
  for (const t of TEMOINS) expect(texte, `${contexte} : montant ${t}`).not.toMatch(ecritureDe(t));
}

describe('Lot 3 : coûts d’achat et marges au gérant et à l’admin seulement', () => {
  // Lettres seulement : une référence ne doit jamais ressembler à un témoin.
  const suffixe = Math.random().toString(36).replace(/[^a-z]/g, '').padEnd(6, 'x').slice(0, 6);
  const tokens = new Map<SupportedTestRole, string>();
  const as = (role: SupportedTestRole) => ({ Authorization: `Bearer ${tokens.get(role)}` });
  let fixtures: RoleFixture[] = [];

  let magasinId: number;
  let depotId: number;
  let clientId: number;
  let fournisseurId: number;
  /** Vendu : stock initial, coût corrigé (réévaluation), une facture. */
  let produitVenduId: number;
  /** Acheté : commande envoyée, une réception au dépôt. */
  let produitAcheteId: number;
  let factureId: number;
  let commandeId: number;
  let receptionId: number;
  const referenceVendu = `LOT-TROIS-V-${suffixe}`.toUpperCase();
  const referenceAchete = `LOT-TROIS-A-${suffixe}`.toUpperCase();

  beforeAll(async () => {
    fixtures = await createRoleFixtures();
    for (const f of fixtures) {
      const login = await request(app).post('/api/auth/login').send({ username: f.username, password: f.password });
      expect(login.status, `connexion ${f.role}`).toBe(200);
      tokens.set(f.role, login.body.data.token);
    }

    const { rows: [magasin] } = await pool.query(
      `SELECT id FROM stock_locations WHERE location_type = 'magasin' AND actif ORDER BY est_principal DESC, id LIMIT 1`
    );
    magasinId = magasin.id;
    // Le vendeur et le caissier travaillent à cette boutique (lot 13-D1).
    for (const f of fixtures.filter((x) => x.role === 'magasin_staff' || x.role === 'caissier')) {
      await pool.query(
        'INSERT INTO user_location_roles (utilisateur_id, location_id, est_defaut) VALUES ($1, $2, true)',
        [f.id, magasinId]
      );
    }
    const { rows: [depot] } = await pool.query(
      `INSERT INTO stock_locations (code, nom, location_type, actif) VALUES ($1, $2, 'depot', true) RETURNING id`,
      [`L3D-${suffixe}`.toUpperCase(), `Dépôt lot trois ${suffixe}`]
    );
    depotId = depot.id;
    clientId = await TestDB.createTestClient({ nom: `Client lot trois ${suffixe}`, credit_max: null });
    const { rows: [fournisseur] } = await pool.query(
      `INSERT INTO tiers (raison_sociale, est_client, est_fournisseur) VALUES ($1, false, true) RETURNING id`,
      [`Fournisseur lot trois ${suffixe}`]
    );
    fournisseurId = fournisseur.id;

    // Produit vendu : 10 en stock au coût initial, puis le coût corrigé — la
    // réévaluation écrit « Coût corrigé à 182 449 FCFA : … » dans son motif.
    const vendu = await request(app).post('/api/produits').set(as('manager')).send({
      reference: referenceVendu,
      nom: `Écran lot trois ${suffixe}`,
      categorie: `Lot trois ${suffixe}`,
      prix_achat: COUT_INITIAL,
      prix_vente: PRIX_VENTE,
      initial_stock: 10,
      location_id: magasinId,
    });
    expect(vendu.status, JSON.stringify(vendu.body)).toBe(201);
    produitVenduId = vendu.body.data.id;
    const correction = await request(app)
      .post(`/api/produits/${produitVenduId}/corriger-cout`)
      .set(as('manager'))
      .send({ cout: COUT_CORRIGE, motif: `Facture fournisseur ${CHIFFRE_DU_MOTIF}` });
    expect(correction.status, JSON.stringify(correction.body)).toBe(200);

    const facture = await request(app).post('/api/factures').set(as('manager')).send({
      tiers_id: clientId,
      location_id: magasinId,
      lignes: [{ produit_id: produitVenduId, quantite: 1, prix_unitaire: PRIX_VENTE }],
    });
    expect(facture.status, JSON.stringify(facture.body)).toBe(201);
    factureId = facture.body.data.id;

    // Produit acheté : une commande envoyée, une unité reçue au dépôt.
    const achete = await request(app).post('/api/produits').set(as('manager')).send({
      reference: referenceAchete,
      nom: `Câble lot trois ${suffixe}`,
      categorie: `Lot trois ${suffixe}`,
      prix_achat: PRIX_COMMANDE,
      prix_vente: PRIX_VENTE,
    });
    expect(achete.status, JSON.stringify(achete.body)).toBe(201);
    produitAcheteId = achete.body.data.id;
    const commande = await commandeService.create({
      tiersId: fournisseurId,
      lignes: [{ produit_id: produitAcheteId, quantite: QUANTITE_COMMANDEE, prix_unitaire: PRIX_COMMANDE }],
      userId: null,
    } as any);
    commandeId = commande.id;
    await commandeService.updateStatut(commandeId, 'envoyee');
    const reception = await request(app).post('/api/receptions').set(as('manager')).send({
      commande_id: commandeId,
      location_id: depotId,
      lignes: [{ produit_id: produitAcheteId, quantite_commandee: QUANTITE_COMMANDEE, quantite_recue: 1, cout_unitaire: PRIX_COMMANDE }],
    });
    expect(reception.status, JSON.stringify(reception.body)).toBe(201);
    receptionId = reception.body.data.id;
    // Six connexions (bcrypt) et onze écritures : plus que les 10 s par défaut sur une suite chargée.
  }, 60_000);

  afterAll(async () => {
    try {
      await pool.query(`DELETE FROM ecritures_comptables WHERE piece_type = 'facture' AND piece_id = $1`, [factureId]);
      if (factureId) await TestDB.deleteInvoicesByIds([factureId]);
      await pool.query('DELETE FROM reception_lignes WHERE reception_id = $1', [receptionId]);
      await pool.query('DELETE FROM receptions WHERE id = $1', [receptionId]);
      await pool.query('DELETE FROM commande_lignes WHERE commande_id = $1', [commandeId]);
      await pool.query('DELETE FROM commandes_fournisseur WHERE id = $1', [commandeId]);
      await pool.query('UPDATE produits SET deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [
        [produitVenduId, produitAcheteId],
      ]);
      await pool.query('UPDATE stock_locations SET actif = false WHERE id = $1', [depotId]);
      await removeRoleFixtures(fixtures);
    } catch {
      // le nettoyage ne fait jamais échouer la suite (la base jetable est remise à zéro)
    } finally {
      await pool.end();
    }
  });

  it('admin et gérant voient le coût d’achat, le coût figé de la vente et le motif chiffré de la réévaluation', async () => {
    for (const role of AVEC_COUT) {
      const fiche = await request(app).get(`/api/produits/${produitVenduId}`).set(as(role));
      expect(fiche.status).toBe(200);
      expect(Number(fiche.body.data.prix_achat), role).toBe(COUT_CORRIGE);
      expect(Number(fiche.body.data.prix_vente), role).toBe(PRIX_VENTE);

      const liste = await request(app).get(`/api/produits?search=${referenceVendu}&limit=5`).set(as(role));
      const ligne = liste.body.data.find((p: any) => p.id === produitVenduId);
      expect(Number(ligne.cout_moyen), role).toBe(COUT_CORRIGE);
      expect(Number(ligne.valeur_stock), role).toBe(9 * COUT_CORRIGE);

      const historique = await request(app).get(`/api/produits/${produitVenduId}/mouvements`).set(as(role));
      expect(historique.status).toBe(200);
      const reevaluation = historique.body.data.find((m: any) => m.type_mouvement === 'reevaluation');
      expect(reevaluation, `${role} : la réévaluation existe`).toBeDefined();
      expect(reevaluation.raison).toMatch(ecritureDe(COUT_CORRIGE));
      expect(reevaluation.raison).toContain(String(CHIFFRE_DU_MOTIF));
      expect(reevaluation.valeur).toBe(10 * (COUT_CORRIGE - COUT_INITIAL));
      expect(reevaluation).toHaveProperty('cmp_apres', COUT_CORRIGE);

      const facture = await request(app).get(`/api/factures/${factureId}`).set(as(role));
      expect(facture.status).toBe(200);
      expect(Number(facture.body.data.lignes[0].prix_achat_unitaire), role).toBe(COUT_CORRIGE);

      const valorisation = await request(app).get('/api/produits/stock-valuation').set(as(role));
      expect(valorisation.status, role).toBe(200);
      expect(valorisation.body.data).toHaveProperty('valeur_achat');
      expect(valorisation.body.data).toHaveProperty('valeur_defectueux');
      expect(valorisation.body.data).toHaveProperty('marge_potentielle');

      // La catégorie : 9 écrans à la boutique, 1 câble au dépôt.
      const categories = await request(app).get('/api/produits/stock-by-category').set(as(role));
      const categorie = categories.body.data.find((c: any) => c.categorie === `Lot trois ${suffixe}`);
      expect(Number(categorie.valeur_achat), role).toBe(9 * COUT_CORRIGE + PRIX_COMMANDE);
      expect(Number(categorie.valeur_vente), role).toBe(10 * PRIX_VENTE);

      const commande = await request(app).get(`/api/commandes/${commandeId}`).set(as(role));
      expect(Number(commande.body.data.lignes[0].prix_unitaire), role).toBe(PRIX_COMMANDE);
      const recue = await request(app).get(`/api/receptions/${receptionId}`).set(as(role));
      expect(Number(recue.body.data.lignes[0].cout_unitaire), role).toBe(PRIX_COMMANDE);
      const achat = await request(app).get(`/api/produits/${produitAcheteId}/info-achat`).set(as(role));
      expect(achat.body.data.purchase_history[0].prix_unitaire, role).toBe(PRIX_COMMANDE);
    }
  });

  it.each(SANS_COUT)('%s : ni coût ni valeur dans les produits, le stock et la recherche', async (role) => {
    const vendeur = role !== 'depot_staff';
    const fiche = await request(app).get(`/api/produits/${produitVenduId}`).set(as(role));
    expect(fiche.status).toBe(200);
    expectSansCout(fiche.body, `${role} GET /produits/:id`);
    // Le prix de vente reste à qui vend ou consulte le catalogue ; le dépôt n'a que des quantités (E2).
    if (vendeur) expect(Number(fiche.body.data.prix_vente)).toBe(PRIX_VENTE);
    else expect(fiche.body.data).not.toHaveProperty('prix_vente');

    for (const url of [
      `/api/produits?search=${referenceVendu}&limit=5`,
      `/api/produits?search=${referenceVendu}&location_id=${magasinId}&limit=5`,
      `/api/produits/ventes?search=${referenceVendu}&location_id=${magasinId}`,
      `/api/produits/search/fuzzy?q=${encodeURIComponent(`Écran lot trois ${suffixe}`)}`,
      '/api/produits/reorder-suggestions',
    ]) {
      const res = await request(app).get(url).set(as(role));
      expect(res.status, `${role} ${url}`).toBe(200);
      expectSansCout(res.body, `${role} ${url}`);
    }
    const liste = await request(app).get(`/api/produits?search=${referenceVendu}&limit=5`).set(as(role));
    expect(liste.body.data.find((p: any) => p.id === produitVenduId)).toMatchObject({ stock: 9 });
  });

  it.each(SANS_COUT)('%s : l’historique n’a ni valeur ni coût, et la réévaluation n’a plus son motif chiffré', async (role) => {
    const res = await request(app).get(`/api/produits/${produitVenduId}/mouvements`).set(as(role));
    expect(res.status).toBe(200);
    expectSansCout(res.body, `${role} GET /produits/:id/mouvements`);
    const reevaluation = res.body.data.find((m: any) => m.type_mouvement === 'reevaluation');
    expect(reevaluation, 'la réévaluation reste dans l’historique').toBeDefined();
    expect(reevaluation.raison).toBe('Réévaluation du coût');
    // Les quantités restent : stock initial, vente.
    expect(res.body.data.map((m: any) => Number(m.quantite)).sort((a: number, b: number) => a - b)).toEqual([-1, 0, 10]);
  });

  it.each(SANS_COUT)('%s : ni valorisation au coût, ni valeur par catégorie, ni informations d’achat chiffrées', async (role) => {
    const valorisation = await request(app).get('/api/produits/stock-valuation').set(as(role));
    expect(valorisation.status).toBe(403);
    expectSansCout(valorisation.body, `${role} GET /produits/stock-valuation`);

    // Ouvert à tous (liste des catégories de l'Inventaire) : catégorie, produits, unités.
    const categories = await request(app).get('/api/produits/stock-by-category').set(as(role));
    expect(categories.status).toBe(200);
    expectSansCout(categories.body, `${role} GET /produits/stock-by-category`);
    const categorie = categories.body.data.find((c: any) => c.categorie === `Lot trois ${suffixe}`);
    expect(categorie).toBeDefined();
    expect(Number(categorie.nombre_produits)).toBe(2);
    expect(Number(categorie.total_unites)).toBe(10);

    const achat = await request(app).get(`/api/produits/${produitAcheteId}/info-achat`).set(as(role));
    expect(achat.status).toBe(200);
    expectSansCout(achat.body, `${role} GET /produits/:id/info-achat`, CLES_ACHAT);
    expect(achat.body.data).toMatchObject({ prix_achat: null, price_stats: null, top_buyer: null });
    expect(achat.body.data.purchase_history[0]).toMatchObject({ quantite: 1, source: 'reception' });
  });

  it.each(SANS_COUT)('%s : une facture se lit sans le coût figé de ses lignes', async (role) => {
    const res = await request(app).get(`/api/factures/${factureId}`).set(as(role));
    // La route des factures appartient à un autre lot : un refus est aussi un masquage.
    expect([200, 403]).toContain(res.status);
    if (role === 'magasin_staff' || role === 'caissier') expect(res.status).toBe(200);
    expectSansCout(res.body, `${role} GET /factures/:id`);
    if (res.status === 200) {
      expect(Number(res.body.data.lignes[0].prix_unitaire)).toBe(PRIX_VENTE);
      expect(Number(res.body.data.total)).toBe(PRIX_VENTE);
    }
  });

  it.each(SANS_COUT)('%s : commandes et réceptions sans prix d’achat', async (role) => {
    for (const url of [
      `/api/commandes/${commandeId}`,
      `/api/commandes?search=${encodeURIComponent(`Fournisseur lot trois ${suffixe}`)}&sort=montant`,
      `/api/commandes/${commandeId}/match`,
      '/api/receptions/pending',
      `/api/receptions/order/${commandeId}?location_id=${depotId}`,
      `/api/receptions/${receptionId}`,
      '/api/receptions',
    ]) {
      const res = await request(app).get(url).set(as(role));
      expect([200, 403], `${role} ${url}`).toContain(res.status);
      expectSansCout(res.body, `${role} ${url}`, CLES_ACHAT);
    }
    const commande = await request(app).get(`/api/commandes/${commandeId}`).set(as(role));
    if (commande.status === 200) {
      expect(commande.body.data.lignes[0]).toMatchObject({ produit_id: produitAcheteId, quantite: QUANTITE_COMMANDEE });
    }
  });
});
