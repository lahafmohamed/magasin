#!/usr/bin/env node
/**
 * Vérifie une base restaurée, par les chiffres (lot 28-B).
 *
 * Usage (base désignée par DB_* / .env) :
 *   node scripts/verifier-base.mjs                 # chiffres + contrôles, code 1 si un contrôle échoue
 *   node scripts/verifier-base.mjs --json          # mêmes chiffres en JSON (à garder avant une opération)
 *   node scripts/verifier-base.mjs --comparer avant.json
 *       code 1 aussi si un chiffre diffère de ceux d'avant
 *
 * Chiffres : stock (quantité, valeur), dettes clients (nettes des acomptes et
 * avoirs à utiliser depuis le lot 04-A) et ce que la boutique doit à ses
 * clients, dettes fournisseurs, caisses ouvertes, grand livre, pièces jointes,
 * dernière facture et son heure, chiffre d'affaires net des avoirs (05-D).
 * Contrôles : grand livre équilibré, aucun stock négatif, valeur du stock =
 * quantité × coût moyen, valeur du stock justifiée par les mouvements (15-C),
 * payé des factures = somme de leurs paiements, ventes nettes rapprochées des
 * factures et des avoirs (05-D).
 * À vérifier (sans effet sur le code de sortie, lot 03-A) : bons de livraison
 * dont le total ≠ la somme des lignes, ou dont une ligne non rattachée au devis
 * ne vaut pas livré × prix — des bons d'avant 03-A, à corriger à la main avant
 * de les facturer, jamais en silence.
 */
import fs from 'node:fs';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();
const argv = process.argv.slice(2);
const option = (nom) => {
  const i = argv.indexOf(nom);
  return i >= 0 ? argv[i + 1] : undefined;
};

const client = new pg.Client({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'magasin_db',
});

const un = async (sql) => (await client.query(sql)).rows[0];

/**
 * Lot 05-B (migration 137) : ce qui reste d'un avoir (alias `fa`) = total −
 * déduit − remboursé, pour un avoir validé ou utilisé. Sur une base d'avant la
 * 137 (colonnes absentes) : le total d'un avoir validé, rien d'un avoir utilisé.
 */
const RESTE_AVOIR = `CASE WHEN to_jsonb(fa) ? 'montant_impute'
            THEN fa.total - (to_jsonb(fa)->>'montant_impute')::numeric - (to_jsonb(fa)->>'montant_rembourse')::numeric
            WHEN fa.statut = 'valide' THEN fa.total ELSE 0 END`;

/**
 * Lot 04-A : le solde de chaque client, écrit ici sans la vue `soldes_clients`
 * (le script tourne aussi sur une base d'avant la 136) — reste dû des factures
 * vivantes − reste des acomptes − reste des avoirs validés (lot 05-B).
 */
const SOLDES_CLIENTS = `
  WITH soldes AS (
    SELECT t.id, t.code, t.raison_sociale, t.prenom, t.est_client, t.deleted_at, t.credit_max,
           COALESCE((SELECT SUM(f.remaining_due) FROM factures f
                      WHERE f.tiers_id = t.id AND f.statut <> 'annulee' AND f.deleted_at IS NULL), 0) AS factures_dues,
           COALESCE((SELECT SUM(a.montant_restant) FROM acomptes_clients a
                      WHERE a.tiers_id = t.id AND a.deleted_at IS NULL AND a.statut <> 'rembourse'), 0)
         + COALESCE((SELECT SUM(${RESTE_AVOIR}) FROM factures_avoir fa
                      WHERE fa.tiers_id = t.id AND fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL), 0) AS a_deduire
      FROM tiers t
  ), s AS (SELECT soldes.*, soldes.factures_dues - soldes.a_deduire AS solde FROM soldes)`;

async function chiffres() {
  const stock = await un(`SELECT COALESCE(sum(quantite), 0)::bigint AS quantite, COALESCE(sum(valeur_stock), 0)::numeric(15,2) AS valeur FROM stock_par_location`);
  // Lot 04-A : ce que les clients doivent (soldes positifs) et ce que la
  // boutique leur doit (soldes négatifs : acomptes et avoirs à utiliser).
  const clients = await un(`${SOLDES_CLIENTS}
    SELECT COALESCE(SUM(solde) FILTER (WHERE solde > 0), 0)::numeric(15,2) AS du,
           COALESCE(-SUM(solde) FILTER (WHERE solde < 0), 0)::numeric(15,2) AS credits
      FROM s`);
  const fournisseurs = await un(`SELECT COALESCE(sum(reste_due), 0)::numeric(15,2) AS du FROM factures_fournisseur`);
  const caisses = await un(`SELECT count(*)::int AS ouvertes FROM sessions_caisse WHERE statut = 'ouverte'`);
  const gl = await un(`SELECT count(*)::int AS lignes, COALESCE(sum(debit), 0)::numeric(15,2) AS debit, COALESCE(sum(credit), 0)::numeric(15,2) AS credit FROM ecritures_comptables`);
  const pj = await un(`SELECT count(*)::int AS nombre, COALESCE(sum(octet_length(contenu)), 0)::bigint AS octets FROM attachments`);
  const derniere = await un(`SELECT numero_facture, created_at FROM factures ORDER BY id DESC LIMIT 1`);
  // Lot 05-D : le chiffre d'affaires net (ventes − avoirs), sur une base qui a
  // la vue (migration 138) ; absent avant, il ne se compare pas (--comparer).
  const ventes = (await un(`SELECT to_regclass('public.ventes_nettes') IS NOT NULL AS ok`)).ok
    ? await un(`SELECT COALESCE(sum(montant), 0)::numeric(15,2) AS net FROM ventes_nettes`)
    : null;
  return {
    base: process.env.DB_NAME,
    stock_quantite: Number(stock.quantite),
    stock_valeur: stock.valeur,
    dettes_clients: clients.du,
    credits_clients: clients.credits,
    dettes_fournisseurs: fournisseurs.du,
    caisses_ouvertes: caisses.ouvertes,
    ecritures: gl.lignes,
    ecritures_debit: gl.debit,
    ecritures_credit: gl.credit,
    pieces_jointes: pj.nombre,
    pieces_jointes_octets: Number(pj.octets),
    derniere_facture: derniere?.numero_facture ?? null,
    derniere_facture_le: derniere?.created_at ? new Date(derniere.created_at).toISOString() : null,
    ...(ventes ? { chiffre_affaires_net: ventes.net } : {}),
  };
}

async function controles() {
  const echecs = [];
  const gl = await un(`SELECT COALESCE(sum(debit), 0) - COALESCE(sum(credit), 0) AS ecart FROM ecritures_comptables`);
  if (Number(gl.ecart) !== 0) echecs.push(`grand livre déséquilibré (écart ${gl.ecart})`);
  const neg = await un(`SELECT count(*)::int AS n FROM stock_par_location WHERE quantite < 0`);
  if (neg.n) echecs.push(`${neg.n} stock(s) négatif(s)`);
  // Lots 10-A / 07-C : le total d'un produit = la somme de ses emplacements
  // actifs. À lancer AVANT une mise à jour vers 121 : les produits listés sont
  // ceux que la reprise rangera (mouvements REPRISE-10A).
  // Lot 05-C/2 (migration 140) : le total est le stock vendable, hors
  // « Défectueux » — `stock_vendable()`, seule définition ; avant la 140, la
  // somme des emplacements actifs.
  const avec140 = await un(`SELECT to_regprocedure('public.stock_vendable(integer)') IS NOT NULL AS ok`);
  const sommeSql = avec140.ok
    ? 'stock_vendable(p.id)'
    : `COALESCE((SELECT sum(spl.quantite) FROM stock_par_location spl
                 JOIN stock_locations sl ON sl.id = spl.location_id AND sl.actif
                 WHERE spl.produit_id = p.id), 0)::int`;
  const { rows: totaux } = await client.query(`
    SELECT p.reference, p.stock, ${sommeSql} AS somme
      FROM produits p
     WHERE p.stock IS DISTINCT FROM ${sommeSql}
     ORDER BY p.reference`);
  if (totaux.length) {
    const liste = totaux.slice(0, 10).map((t) => `${t.reference} (${t.stock} au total, ${t.somme} aux emplacements)`).join(', ');
    echecs.push(`${totaux.length} produit(s) dont le stock total ≠ la somme des emplacements : ${liste}${totaux.length > 10 ? ', …' : ''}`);
  }
  if (avec140.ok) {
    // Chaque boutique a son « Défectueux », qui suit son état (trigger 140).
    const { rows: sansDefectueux } = await client.query(`
      SELECT b.nom FROM stock_locations b
       WHERE b.location_type = 'magasin'
         AND NOT EXISTS (SELECT 1 FROM stock_locations d
                          WHERE d.boutique_id = b.id AND d.location_type = 'defectueux')
       ORDER BY b.nom`);
    if (sansDefectueux.length) {
      echecs.push(`${sansDefectueux.length} boutique(s) sans emplacement « Défectueux » : ${sansDefectueux.map((b) => b.nom).join(', ')}`);
    }
    const { rows: decales } = await client.query(`
      SELECT d.nom FROM stock_locations d JOIN stock_locations b ON b.id = d.boutique_id
       WHERE d.location_type = 'defectueux' AND d.actif IS DISTINCT FROM b.actif
       ORDER BY d.nom`);
    if (decales.length) {
      echecs.push(`${decales.length} « Défectueux » actif(s) ou inactif(s) autrement que leur boutique : ${decales.map((d) => d.nom).join(', ')}`);
    }
  }
  const val = await un(`SELECT count(*)::int AS n FROM stock_par_location WHERE valeur_stock IS DISTINCT FROM round(quantite * cmp, 2)`);
  if (val.n) echecs.push(`${val.n} ligne(s) de stock dont la valeur ≠ quantité × coût moyen`);
  // Lot 15-C : chaque ligne de stock se justifie par ses mouvements —
  // valeur à l'ouverture (migration 126) + somme des valeurs des mouvements
  // écrits depuis = valeur du stock. Un écart = un chemin qui bouge le stock
  // sans mouvement, ou un mouvement écrit avant la mise à jour du stock.
  const ouverture = await un(`SELECT to_regclass('public.stock_valeur_ouverture') IS NOT NULL AS ok`);
  if (ouverture.ok) {
    const { rows: ecarts } = await client.query(`
      SELECT p.reference, sl.nom AS site, COALESCE(spl.valeur_stock, 0)::numeric(15,2) AS valeur,
             (COALESCE(o.valeur, 0) + COALESCE(m.somme, 0))::numeric(15,2) AS justifie
        FROM stock_par_location spl
        JOIN produits p ON p.id = spl.produit_id
        JOIN stock_locations sl ON sl.id = spl.location_id
        LEFT JOIN stock_valeur_ouverture o ON o.produit_id = spl.produit_id AND o.location_id = spl.location_id
        LEFT JOIN (SELECT produit_id, location_id, sum(valeur) AS somme
                     FROM mouvements_stock WHERE valeur IS NOT NULL
                    GROUP BY produit_id, location_id) m
               ON m.produit_id = spl.produit_id AND m.location_id = spl.location_id
       WHERE COALESCE(spl.valeur_stock, 0) <> COALESCE(o.valeur, 0) + COALESCE(m.somme, 0)
       ORDER BY p.reference, sl.nom`);
    if (ecarts.length) {
      const liste = ecarts.slice(0, 10).map((e) => `${e.reference} à ${e.site} (${e.valeur} en stock, ${e.justifie} justifiés)`).join(', ');
      echecs.push(`${ecarts.length} ligne(s) de stock dont la valeur n'est pas justifiée par les mouvements : ${liste}${ecarts.length > 10 ? ', …' : ''}`);
    }
  }
  const pay = await un(`
    SELECT count(*)::int AS n FROM factures f
     WHERE f.deleted_at IS NULL AND f.statut <> 'annulee'
       AND f.montant_paye <> COALESCE((SELECT sum(p.montant) FROM paiements p WHERE p.facture_id = f.id AND p.deleted_at IS NULL), 0)`);
  if (pay.n) echecs.push(`${pay.n} facture(s) dont le payé ≠ la somme des paiements`);
  // Lot 05-D : `ventes_nettes`, seule définition du chiffre d'affaires, se
  // rapproche des pièces — Σ montant = Σ total des factures vivantes − Σ total
  // des avoirs validés ou utilisés (hors avoirs d'une facture annulée ou
  // supprimée : sa vente est déjà hors du chiffre d'affaires).
  const vueVentes = await un(`SELECT to_regclass('public.ventes_nettes') IS NOT NULL AS ok`);
  if (vueVentes.ok) {
    const r = await un(`
      SELECT (SELECT COALESCE(sum(montant), 0) FROM ventes_nettes)::numeric(15,2) AS vue,
             ((SELECT COALESCE(sum(total), 0) FROM factures WHERE statut <> 'annulee' AND deleted_at IS NULL)
            - (SELECT COALESCE(sum(fa.total), 0) FROM factures_avoir fa
                 LEFT JOIN factures fo ON fo.id = fa.facture_origine_id
                WHERE fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL
                  AND (fa.facture_origine_id IS NULL OR (fo.statut <> 'annulee' AND fo.deleted_at IS NULL))))::numeric(15,2) AS pieces`);
    if (Number(r.vue) !== Number(r.pieces)) {
      echecs.push(`ventes nettes ne se rapprochent pas des pièces : ${r.vue} dans la vue, ${r.pieces} d'après les factures et les avoirs`);
    }
  }
  return echecs;
}

async function aVerifier() {
  const avis = [];
  const { rows: entetes } = await client.query(`
    SELECT bl.numero_bl, bl.statut, bl.total::numeric(15,2) AS total,
           COALESCE(sum(dl.total_ligne), 0)::numeric(15,2) AS lignes
      FROM bons_livraison bl
      LEFT JOIN document_lignes dl ON dl.document_type = 'bl' AND dl.document_id = bl.id
     WHERE bl.deleted_at IS NULL AND bl.statut <> 'annule'
     GROUP BY bl.id
    HAVING bl.total IS DISTINCT FROM COALESCE(sum(dl.total_ligne), 0)
     ORDER BY bl.id`);
  if (entetes.length) {
    const liste = entetes.slice(0, 10).map((b) => `${b.numero_bl} (${b.statut} : total ${b.total}, lignes ${b.lignes})`).join(', ');
    avis.push(`${entetes.length} bon(s) de livraison dont le total ≠ la somme des lignes : ${liste}${entetes.length > 10 ? ', …' : ''}`);
  }
  const { rows: lignes } = await client.query(`
    SELECT DISTINCT ON (bl.id) bl.numero_bl, bl.statut, COALESCE(dl.quantite_livree, dl.quantite) AS livree,
           dl.prix_unitaire, dl.total_ligne
      FROM bons_livraison bl
      JOIN document_lignes dl ON dl.document_type = 'bl' AND dl.document_id = bl.id
     WHERE bl.deleted_at IS NULL AND bl.statut <> 'annule' AND dl.parent_ligne_id IS NULL
       AND abs(COALESCE(dl.quantite_livree, dl.quantite) * dl.prix_unitaire * (1 - COALESCE(dl.remise_pct, 0) / 100)
               - COALESCE(dl.remise_montant, 0) - COALESCE(dl.total_ligne, 0)) > 0.5
     ORDER BY bl.id, dl.id`);
  if (lignes.length) {
    const liste = lignes.slice(0, 10).map((b) => `${b.numero_bl} (${b.statut} : ${b.livree} × ${b.prix_unitaire} ≠ ${b.total_ligne})`).join(', ');
    avis.push(`${lignes.length} bon(s) de livraison dont une ligne ne vaut pas livré × prix : ${liste}${lignes.length > 10 ? ', …' : ''}`);
  }
  // Lot 02-A : un devis livré au-delà de ses quantités (bon automatique + bons
  // partiels d'avant le lot) est listé, jamais corrigé en silence.
  const { rows: [fonction] } = await client.query(`SELECT to_regproc('public.devis_livraison') IS NOT NULL AS existe`);
  if (fonction.existe) {
    const { rows: surlivres } = await client.query(`
      SELECT d.numero_devis, x.quantite, x.livre, COALESCE(p.reference, dl.description) AS article
        FROM devis d
        CROSS JOIN LATERAL devis_livraison(d.id) x
        JOIN document_lignes dl ON dl.id = x.devis_ligne_id
        LEFT JOIN produits p ON p.id = x.produit_id
       WHERE d.deleted_at IS NULL AND x.livre > x.quantite
       ORDER BY d.id, x.devis_ligne_id`);
    if (surlivres.length) {
      const liste = surlivres.slice(0, 10).map((s) => `${s.numero_devis} (${s.article ?? 'ligne sans article'} : ${s.livre} livrés pour ${s.quantite})`).join(', ');
      avis.push(`${surlivres.length} ligne(s) de devis livrée(s) au-delà du devis : ${liste}${surlivres.length > 10 ? ', …' : ''}`);
    }
    // Lot 01-A : la facture qui solde un devis le passe à « Facturé »
    // (synchroniserStatutDevis) ; la migration 133 a passé ceux d'avant le
    // lot. Un devis soldé encore « Confirmé » est listé (même règle).
    const { rows: soldes } = await client.query(`
      SELECT d.numero_devis
        FROM devis d
       WHERE d.deleted_at IS NULL AND d.statut = 'accepte'
         AND EXISTS (SELECT 1 FROM devis_livraison(d.id) x)
         AND NOT EXISTS (SELECT 1 FROM devis_livraison(d.id, NULL, ARRAY['facture']) x WHERE x.livre < x.quantite)
         AND NOT EXISTS (SELECT 1 FROM bons_livraison b
                          WHERE b.devis_id = d.id AND b.deleted_at IS NULL
                            AND b.statut IN ('brouillon', 'valide', 'livre') AND b.facture_id IS NULL)
       ORDER BY d.id DESC`);
    if (soldes.length) {
      const liste = soldes.slice(0, 10).map((s) => s.numero_devis).join(', ');
      avis.push(
        `${soldes.length} devis tout livré(s) et tout facturé(s) encore « Confirmé » (lot 01-A : la migration 133 les passe à « Facturé ») : ${liste}${soldes.length > 10 ? ', …' : ''}`
      );
    }
  }
  // Lot 15-B : un bon livré garde son coût de livraison ; un bon livré avant le
  // lot n'en a pas et sa facture prendra le coût du jour. Les plus récents d'abord.
  const { rows: sansCout } = await client.query(`
    SELECT bl.numero_bl, count(*)::int AS lignes
      FROM bons_livraison bl
      JOIN document_lignes dl ON dl.document_type = 'bl' AND dl.document_id = bl.id
     WHERE bl.deleted_at IS NULL AND bl.statut = 'livre' AND dl.produit_id IS NOT NULL
       AND COALESCE(dl.quantite_livree, dl.quantite) > 0
       AND COALESCE(dl.prix_achat_unitaire, 0) = 0
     GROUP BY bl.id, bl.numero_bl
     ORDER BY bl.id DESC`);
  if (sansCout.length) {
    const liste = sansCout.slice(0, 10).map((b) => `${b.numero_bl} (${b.lignes} ligne${b.lignes > 1 ? 's' : ''})`).join(', ');
    avis.push(
      `${sansCout.length} bon(s) livré(s) non facturé(s) sans coût de livraison (livrés avant le lot 15-B) : ${liste}${sansCout.length > 10 ? ', …' : ''} ; leur facture prendra le coût moyen du jour de leur site`
    );
  }
  // Lot 06-A : un plafond de 0 veut dire « pas de crédit » (il voulait dire
  // « sans limite »). Les clients qui doivent déjà de l'argent sans crédit
  // accordé gardent leurs factures, mais toute nouvelle vente à crédit leur est
  // refusée. Les plus gros encours d'abord. Lot 04-A : ce qu'ils doivent, net
  // de leurs acomptes et avoirs.
  const { rows: sansCredit } = await client.query(`${SOLDES_CLIENTS}
    SELECT s.code, s.raison_sociale, ROUND(s.solde)::bigint AS encours
      FROM s
     WHERE s.deleted_at IS NULL AND s.est_client AND s.credit_max = 0 AND s.solde > 0
     ORDER BY s.solde DESC, s.id`);
  if (sansCredit.length) {
    const liste = sansCredit
      .slice(0, 10)
      .map((t) => `${t.raison_sociale} (${t.code} : ${Number(t.encours).toLocaleString('fr-FR').replace(/[\u00A0\u202F]/g, ' ')} F)`)
      .join(', ');
    avis.push(
      `${sansCredit.length} client(s) doivent de l'argent sans crédit accordé (plafond 0 = pas de crédit depuis le lot 06-A) : ${liste}${sansCredit.length > 10 ? ', …' : ''} ; leurs factures restent dues, toute nouvelle vente à crédit leur est refusée tant que le gérant n'ouvre pas leur crédit (le client comptoir, code PASS, jamais)`
    );
  }

  // Lot 02-C : l'encours contrôlé = reste dû des factures + bons non facturés
  // (à livrer ou livrés) — même définition que `CreditService.encours`. Lot
  // 04-A : moins les acomptes et avoirs du client pas encore utilisés.
  const encoursClients = `
    WITH bons AS (
      SELECT bl.id, bl.numero_bl, bl.tiers_id, bl.total, bl.statut
        FROM bons_livraison bl
       WHERE bl.deleted_at IS NULL AND bl.statut IN ('brouillon', 'valide', 'livre') AND bl.facture_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM factures fb WHERE fb.bl_id = bl.id AND fb.deleted_at IS NULL)
    ), encours AS (
      SELECT t.id, t.code, t.raison_sociale, t.credit_max, t.credit_bloque,
             COALESCE((SELECT SUM(f.remaining_due) FROM factures f
                        WHERE f.tiers_id = t.id AND f.statut <> 'annulee' AND f.deleted_at IS NULL), 0)
           + COALESCE((SELECT SUM(b.total) FROM bons b WHERE b.tiers_id = t.id), 0)
           - COALESCE((SELECT SUM(a.montant_restant) FROM acomptes_clients a
                        WHERE a.tiers_id = t.id AND a.deleted_at IS NULL AND a.statut <> 'rembourse'), 0)
           - COALESCE((SELECT SUM(${RESTE_AVOIR}) FROM factures_avoir fa
                        WHERE fa.tiers_id = t.id AND fa.statut IN ('valide', 'utilise') AND fa.deleted_at IS NULL), 0) AS encours
        FROM tiers t
       WHERE t.deleted_at IS NULL AND t.est_client
    )`;
  const francs = (n) => `${Number(n).toLocaleString('fr-FR').replace(/[\u00A0\u202F]/g, ' ')} F`;
  const { rows: bonsBloques } = await client.query(`${encoursClients}
    SELECT b.numero_bl, e.raison_sociale, ROUND(b.total)::bigint AS total,
           CASE WHEN e.code = 'PASS' THEN 'client comptoir'
                WHEN e.credit_bloque THEN 'crédit bloqué'
                WHEN e.credit_max = 0 THEN 'pas de crédit'
                ELSE 'plafond dépassé' END AS raison
      FROM bons b JOIN encours e ON e.id = b.tiers_id
     WHERE b.statut IN ('brouillon', 'valide')
       AND (e.code = 'PASS' OR e.credit_bloque OR e.credit_max = 0 OR (e.credit_max > 0 AND e.encours > e.credit_max))
     ORDER BY b.total DESC, b.id`);
  if (bonsBloques.length) {
    const liste = bonsBloques
      .slice(0, 10)
      .map((b) => `${b.numero_bl} (${b.raison_sociale}, ${francs(b.total)} : ${b.raison})`)
      .join(', ');
    avis.push(
      `${bonsBloques.length} bon(s) de livraison à livrer seront refusés à « livré » faute de crédit (l'encours compte les bons non facturés depuis le lot 02-C) : ${liste}${bonsBloques.length > 10 ? ', …' : ''} ; ouvrir ou relever le crédit du client, ou annuler le bon`
    );
  }
  const { rows: auDela } = await client.query(`${encoursClients}
    SELECT e.code, e.raison_sociale, ROUND(e.encours)::bigint AS encours, ROUND(e.credit_max)::bigint AS plafond
      FROM encours e
     WHERE e.credit_max > 0 AND e.encours > e.credit_max
     ORDER BY e.encours - e.credit_max DESC, e.id`);
  if (auDela.length) {
    const liste = auDela
      .slice(0, 10)
      .map((t) => `${t.raison_sociale} (${t.code} : ${francs(t.encours)} pour ${francs(t.plafond)})`)
      .join(', ');
    avis.push(
      `${auDela.length} client(s) au-delà de leur plafond, bons non facturés compris (lot 02-C) : ${liste}${auDela.length > 10 ? ', …' : ''} ; toute nouvelle vente à crédit leur est refusée tant que leur encours ne repasse pas sous le plafond`
    );
  }

  // Lot 05-A/1 : une facture ne crédite jamais plus que son total — avoirs
  // actifs + retours en cours sans leur avoir (même définition que
  // `CreditFacture.ts`). Avant le lot, un avoir libre n'avait aucun plafond.
  const { rows: surCredit } = await client.query(`
    SELECT f.numero_facture, ROUND(f.total)::bigint AS total, ROUND(x.credite)::bigint AS credite
      FROM factures f
      CROSS JOIN LATERAL (SELECT
          COALESCE((SELECT SUM(fa.total) FROM factures_avoir fa
                     WHERE fa.facture_origine_id = f.id
                       AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule'), 0)
        + COALESCE((SELECT SUM(rl.total_ligne) FROM retour_lignes rl
                      JOIN retours r ON r.id = rl.retour_id
                     WHERE rl.facture_id = f.id AND r.statut IS DISTINCT FROM 'annule'
                       AND NOT EXISTS (SELECT 1 FROM factures_avoir fa
                                        WHERE fa.retour_id = r.id AND fa.facture_origine_id = f.id
                                          AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule')), 0)
        AS credite) x
     WHERE f.deleted_at IS NULL AND x.credite > f.total
     ORDER BY x.credite - f.total DESC, f.id`);
  if (surCredit.length) {
    const liste = surCredit
      .slice(0, 10)
      .map((f) => `${f.numero_facture} (${francs(f.credite)} crédités pour ${francs(f.total)})`)
      .join(', ');
    avis.push(
      `${surCredit.length} facture(s) créditée(s) au-delà de leur total (avoirs et retours en cours, lot 05-A/1) : ${liste}${surCredit.length > 10 ? ', …' : ''} ; aucun nouvel avoir ni retour n'y passe, un retour en attente ne s'y approuve plus`
    );
  }
  const { rows: surAnnulees } = await client.query(`
    SELECT x.numero_facture, x.retours, x.avoirs FROM (
      SELECT f.id, f.numero_facture,
             (SELECT string_agg(r.numero_retour, ', ' ORDER BY r.id) FROM retours r
               WHERE r.statut IS DISTINCT FROM 'annule'
                 AND EXISTS (SELECT 1 FROM retour_lignes rl WHERE rl.retour_id = r.id AND rl.facture_id = f.id)) AS retours,
             (SELECT string_agg(fa.numero_avoir, ', ' ORDER BY fa.id) FROM factures_avoir fa
               WHERE fa.facture_origine_id = f.id AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule') AS avoirs
        FROM factures f
       WHERE f.statut = 'annulee' AND f.deleted_at IS NULL) x
     WHERE x.retours IS NOT NULL OR x.avoirs IS NOT NULL
     ORDER BY x.id DESC`);
  if (surAnnulees.length) {
    const liste = surAnnulees
      .slice(0, 10)
      .map((f) => `${f.numero_facture} (${[f.retours, f.avoirs].filter(Boolean).join(', ')})`)
      .join(', ');
    avis.push(
      `${surAnnulees.length} facture(s) annulée(s) avec un retour ou un avoir actif (lot 05-A/1 : refusé depuis) : ${liste}${surAnnulees.length > 10 ? ', …' : ''} ; un retour en attente s'y annule, un avoir non utilisé aussi`
    );
  }
  const { rows: sansOrigine } = await client.query(`
    SELECT fa.numero_avoir, ROUND(fa.total)::bigint AS total, fa.statut
      FROM factures_avoir fa
     WHERE fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule' AND fa.facture_origine_id IS NULL
     ORDER BY fa.id DESC`);
  if (sansOrigine.length) {
    const liste = sansOrigine
      .slice(0, 10)
      .map((a) => `${a.numero_avoir} (${francs(a.total)}, ${a.statut === 'utilise' ? 'utilisé' : a.statut === 'valide' ? 'validé' : a.statut})`)
      .join(', ');
    avis.push(
      `${sansOrigine.length} avoir(s) actif(s) sans facture d'origine, hors de tout plafond (ancien retour à plusieurs factures ou avoir d'avant) : ${liste}${sansOrigine.length > 10 ? ', …' : ''}`
    );
  }
  // Lot 05-B (migration 137) : un avoir ne rend que l'argent reçu pour sa
  // vente (D1 : des ventes jamais payées remboursées en espèces avant le lot),
  // et ses montants suivent ses déductions (paiements d'origine « avoir ») et
  // son statut (« utilisé » = plus de reste).
  const { rows: [recu] } = await client.query(`SELECT to_regproc('public.argent_recu_facture') IS NOT NULL AS existe`);
  if (recu.existe) {
    const { rows: renduAuDela } = await client.query(`
      SELECT f.numero_facture, ROUND(s.rendu)::bigint AS rendu, ROUND(argent_recu_facture(f.id))::bigint AS recu
        FROM factures f
        JOIN (SELECT fa.facture_origine_id, SUM(fa.montant_rembourse) AS rendu
                FROM factures_avoir fa
               WHERE fa.deleted_at IS NULL AND fa.statut IN ('valide', 'utilise') AND fa.montant_rembourse > 0
               GROUP BY fa.facture_origine_id) s ON s.facture_origine_id = f.id
       WHERE s.rendu > argent_recu_facture(f.id) + 0.5
       ORDER BY f.id DESC`);
    if (renduAuDela.length) {
      const liste = renduAuDela
        .slice(0, 10)
        .map((f) => `${f.numero_facture} (${francs(f.rendu)} rendus, ${francs(f.recu)} reçus)`)
        .join(', ');
      avis.push(
        `${renduAuDela.length} vente(s) dont les avoirs ont rendu plus que l'argent reçu (remboursements d'avant le lot 05-B) : ${liste}${renduAuDela.length > 10 ? ', …' : ''} ; plus rien ne s'y rembourse, vérifier la caisse de ces jours-là`
      );
    }
    const { rows: avoirsFaux } = await client.query(`
      SELECT fa.numero_avoir, ROUND(fa.total)::bigint AS total, ROUND(fa.montant_impute)::bigint AS impute,
             ROUND(fa.montant_rembourse)::bigint AS rembourse, ROUND(COALESCE(p.somme, 0))::bigint AS deductions, fa.statut
        FROM factures_avoir fa
        LEFT JOIN LATERAL (SELECT SUM(pa.montant) AS somme, count(*) AS n FROM paiements pa WHERE pa.avoir_id = fa.id) p ON true
       WHERE fa.deleted_at IS NULL
         AND ((p.n > 0 AND abs(p.somme - fa.montant_impute) >= 0.01)
              OR (fa.statut = 'annule' AND p.n > 0)
              OR (fa.statut = 'valide' AND fa.total - fa.montant_impute - fa.montant_rembourse <= 0)
              OR (fa.statut = 'utilise' AND fa.total - fa.montant_impute - fa.montant_rembourse > 0))
       ORDER BY fa.id DESC`);
    if (avoirsFaux.length) {
      const statut = { valide: 'validé', utilise: 'utilisé', annule: 'annulé', brouillon: 'brouillon' };
      const liste = avoirsFaux
        .slice(0, 10)
        .map((a) => `${a.numero_avoir} (${statut[a.statut] ?? a.statut}, ${francs(a.total)} : ${francs(a.impute)} déduits dont ${francs(a.deductions)} en paiements, ${francs(a.rembourse)} rendus)`)
        .join(', ');
      avis.push(
        `${avoirsFaux.length} avoir(s) dont les montants ne suivent pas les déductions ou le statut (lot 05-B) : ${liste}${avoirsFaux.length > 10 ? ', …' : ''}`
      );
    }
  }
  // Lot 05-A/2 : chaque ligne de retour rend une ligne vendue. Une ligne de
  // facture déjà rendue au-delà de sa quantité (retours d'avant le lot) et une
  // ligne de retour dont le produit n'est pas sur sa facture sont listées.
  const { rows: [parLigne] } = await client.query(`SELECT to_regproc('public.retours_par_ligne') IS NOT NULL AS existe`);
  if (parLigne.existe) {
    const { rows: surRendues } = await client.query(`
      SELECT f.numero_facture, COALESCE(p.nom, dl.description) AS article, x.quantite, x.rendu
        FROM factures f
        CROSS JOIN LATERAL retours_par_ligne(f.id) x
        JOIN document_lignes dl ON dl.id = x.ligne_id
        LEFT JOIN produits p ON p.id = x.produit_id
       WHERE EXISTS (SELECT 1 FROM retour_lignes rl WHERE rl.facture_id = f.id)
         AND x.rendu > x.quantite
       ORDER BY f.id DESC, x.ligne_id`);
    if (surRendues.length) {
      const liste = surRendues
        .slice(0, 10)
        .map((l) => `${l.numero_facture} (« ${l.article} » : ${l.rendu} rendus pour ${l.quantite})`)
        .join(', ');
      avis.push(
        `${surRendues.length} ligne(s) de facture rendue(s) au-delà de la quantité vendue (lot 05-A/2) : ${liste}${surRendues.length > 10 ? ', …' : ''} ; plus rien ne s'y rend`
      );
    }
    const { rows: horsFacture } = await client.query(`
      SELECT r.numero_retour, f.numero_facture, COALESCE(p.nom, '#' || rl.produit_id) AS article
        FROM retour_lignes rl
        JOIN retours r ON r.id = rl.retour_id AND r.statut IS DISTINCT FROM 'annule'
        JOIN factures f ON f.id = rl.facture_id
        LEFT JOIN produits p ON p.id = rl.produit_id
       WHERE rl.document_ligne_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM document_lignes dl
                          WHERE dl.document_type = 'facture' AND dl.document_id = rl.facture_id
                            AND dl.produit_id = rl.produit_id)
       ORDER BY rl.id DESC`);
    if (horsFacture.length) {
      const liste = horsFacture
        .slice(0, 10)
        .map((l) => `${l.numero_retour} (« ${l.article} », absent de ${l.numero_facture})`)
        .join(', ');
      avis.push(
        `${horsFacture.length} ligne(s) de retour dont le produit n'est pas sur la facture (lot 05-A/2) : ${liste}${horsFacture.length > 10 ? ', …' : ''}`
      );
    }
  }
  // Lot 19-A : une dette ne disparaît pas avec son contact. Un contact
  // supprimé qui a encore des pièces (la migration 135 les archive), un contact
  // qui doit sans être client (il reste aux Relances), un Client comptoir
  // absent ou abîmé et un second client de passage fait à la main sont listés.
  const { rows: [pieces] } = await client.query(`SELECT to_regproc('public.tiers_pieces') IS NOT NULL AS existe`);
  if (pieces.existe) {
    const nom = (t) => `${t.code ?? 'n° ' + t.id} (« ${[t.raison_sociale, t.prenom].filter(Boolean).join(' ')} »)`;
    const { rows: supprimes } = await client.query(`
      SELECT t.id, t.code, t.raison_sociale, t.prenom
        FROM tiers t
       WHERE t.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM tiers_pieces(t.id))
       ORDER BY t.id`);
    if (supprimes.length) {
      avis.push(
        `${supprimes.length} contact(s) supprimé(s) qui ont encore des pièces (lot 19-A) : ${supprimes.slice(0, 10).map(nom).join(', ')}${supprimes.length > 10 ? ', …' : ''} ; rejouer la migration 135 les archive`
      );
    }
    // Lot 04-A : ce qu'ils doivent, net de leurs acomptes et avoirs (Crédit clients).
    const { rows: nonClients } = await client.query(`${SOLDES_CLIENTS}
      SELECT s.id, s.code, s.raison_sociale, s.prenom, s.solde AS du
        FROM s
       WHERE NOT s.est_client AND s.solde > 0
       ORDER BY s.solde DESC, s.id`);
    if (nonClients.length) {
      avis.push(
        `${nonClients.length} contact(s) doivent sans être client (lot 19-A) : ${nonClients.slice(0, 10).map((t) => `${nom(t)} : ${francs(t.du)}`).join(', ')}${nonClients.length > 10 ? ', …' : ''} ; ils restent dans « Crédit clients », recochez « Client » sur leur fiche`
      );
    }
    const { rows: [pass] } = await client.query(`SELECT id, deleted_at, archive_le, est_client, credit_max FROM tiers WHERE code = 'PASS'`);
    const defauts = !pass
      ? ['absent']
      : [
          pass.deleted_at && 'supprimé',
          pass.archive_le && 'archivé',
          !pass.est_client && 'pas client',
          (pass.credit_max === null || Number(pass.credit_max) !== 0) && 'avec un crédit',
        ].filter(Boolean);
    if (defauts.length) {
      avis.push(`Client comptoir (code PASS) ${defauts.join(', ')} (lot 19-A) : la vente comptoir en dépend ; rejouer la migration 135 le rétablit`);
    }
    const { rows: doublons } = await client.query(`
      SELECT id, code, raison_sociale, prenom
        FROM tiers
       WHERE code IS DISTINCT FROM 'PASS' AND deleted_at IS NULL
         AND lower(regexp_replace(btrim(raison_sociale), '\\s+', ' ', 'g')) IN (
               'client comptoir', 'clients comptoir', 'comptoir',
               'client passager', 'clients passagers', 'passager',
               'client de passage', 'clients de passage',
               'client divers', 'clients divers', 'divers client', 'divers clients')
       ORDER BY id`);
    if (doublons.length) {
      avis.push(
        `${doublons.length} autre(s) client(s) de passage fait(s) à la main, à côté du Client comptoir (lot 19-A) : ${doublons.map(nom).join(', ')} ; leurs ventes restent à leur nom (fusion : lot 19-F)`
      );
    }
  }
  // Lot 04-A : le solde d'un client (les restes : factures dues − acomptes −
  // avoirs à utiliser) et la somme de ses mouvements (relevé) disent la même
  // chose. Un écart = un état d'avant l'imputation des acomptes (juillet 2026)
  // : acompte compté sur une facture sans paiement ni application. « Recalculer
  // les soldes » le range. Les plus récents d'abord.
  const { rows: [mouvementsClient] } = await client.query(`SELECT to_regproc('public.mouvements_client') IS NOT NULL AS existe`);
  // Lot 05-D : un retour compte dans le chiffre d'affaires à son avoir. Un
  // retour approuvé sans avoir a remis l'article en stock, mais la vente
  // compte encore (chiffre d'affaires, marge, plus vendus).
  const { rows: sansAvoir } = await client.query(`
    SELECT r.numero_retour FROM retours r
     WHERE r.statut = 'traite'
       AND NOT EXISTS (SELECT 1 FROM factures_avoir fa
                        WHERE fa.retour_id = r.id AND fa.deleted_at IS NULL AND fa.statut <> 'annule')
     ORDER BY r.id`);
  if (sansAvoir.length) {
    const liste = sansAvoir.slice(0, 10).map((r) => r.numero_retour).join(', ');
    avis.push(
      `${sansAvoir.length} retour(s) approuvé(s) sans avoir : l'article est revenu en stock mais la vente compte encore dans le chiffre d'affaires (lot 05-D) — « Créer l’avoir du retour » : ${liste}${sansAvoir.length > 10 ? ', …' : ''}`
    );
  }
  if (mouvementsClient.existe) {
    const { rows: desaccords } = await client.query(`${SOLDES_CLIENTS}
      SELECT s.id, s.code, s.raison_sociale, s.prenom, ROUND(s.solde)::bigint AS restes, ROUND(m.flux)::bigint AS flux
        FROM s
        CROSS JOIN LATERAL (SELECT COALESCE(SUM(mc.debit - mc.credit), 0) AS flux FROM mouvements_client(s.id) mc) m
       WHERE s.id IN (SELECT tiers_id FROM factures UNION SELECT tiers_id FROM acomptes_clients UNION SELECT tiers_id FROM factures_avoir)
         AND abs(s.solde - m.flux) >= 1
       ORDER BY s.id DESC`);
    if (desaccords.length) {
      const nomClient = (t) => `${t.code ?? 'n° ' + t.id} (« ${[t.raison_sociale, t.prenom].filter(Boolean).join(' ')} »)`;
      const liste = desaccords
        .slice(0, 10)
        .map((t) => `${nomClient(t)} : ${francs(t.restes)} d'après les restes, ${francs(t.flux)} d'après les mouvements`)
        .join(', ');
      avis.push(
        `${desaccords.length} client(s) dont le solde ne suit pas les mouvements (le plus souvent un acompte d'avant juillet 2026 compté sur une facture sans paiement, lot 04-A) : ${liste}${desaccords.length > 10 ? ', …' : ''} ; « Recalculer les soldes » les range (POST /api/tiers/recompute-allocations, deploy/README.md)`
      );
    }
  }

  // Lot 16-A : une commande ne crée plus de facture fournisseur. Les factures
  // automatiques encore vivantes sont celles payées avec de l'argent (laissées
  // par la migration 141), ou toutes celles d'une base d'avant la 141.
  const { rows: automatiques } = await client.query(`
    SELECT ff.numero_facture_interne, c.numero_commande, ff.total::numeric(15,2) AS total,
           COALESCE(ff.montant_paye, 0)::numeric(15,2) AS paye
      FROM factures_fournisseur ff
      JOIN commandes_fournisseur c ON c.id = ff.commande_id AND ff.numero_facture_fournisseur = c.numero_commande
     WHERE ff.statut <> 'annulee'
     ORDER BY ff.id`);
  if (automatiques.length) {
    const liste = automatiques
      .slice(0, 10)
      .map((f) => `${f.numero_facture_interne} (commande ${f.numero_commande}, ${francs(f.total)}, payé ${francs(f.paye)})`)
      .join(', ');
    avis.push(
      `${automatiques.length} facture(s) fournisseur créée(s) automatiquement à la commande encore active(s) (lot 16-A : payées avec de l'argent, ou base d'avant la migration 141) : ${liste}${automatiques.length > 10 ? ', …' : ''} ; à rapprocher de la vraie facture du fournisseur`
    );
  }
  // Lot 16-A : une facture fournisseur annulée a ses écritures contre-passées.
  const { rows: piecesOuvertes } = await client.query(`
    SELECT ff.numero_facture_interne
      FROM factures_fournisseur ff
     WHERE ff.statut = 'annulee'
       AND EXISTS (SELECT 1 FROM ecritures_comptables ec
                    WHERE ec.piece_type = 'facture_fournisseur' AND ec.piece_id = ff.id)
       AND EXISTS (
         SELECT 1 FROM (
           SELECT COALESCE(ec.compte_numero, ec.compte_id::text) AS compte, SUM(ec.debit - ec.credit) AS net
             FROM ecritures_comptables ec
            WHERE ec.piece_type = 'facture_fournisseur' AND ec.piece_id = ff.id
            GROUP BY 1) c
          WHERE c.net <> 0)
     ORDER BY ff.id`);
  if (piecesOuvertes.length) {
    const numeros = piecesOuvertes.map((f) => f.numero_facture_interne);
    avis.push(
      `${numeros.length} facture(s) fournisseur annulée(s) dont les écritures ne s'annulent pas compte par compte : ${numeros.slice(0, 10).join(', ')}${numeros.length > 10 ? ', …' : ''}`
    );
  }
  // Lot 16-B (migration 142) : le statut d'une commande suit ses réceptions.
  const avec142 = await un(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
                                            WHERE table_name = 'commandes_fournisseur' AND column_name = 'cloture_le') AS ok`);
  if (avec142.ok) {
    const { rows: decalees } = await client.query(`
      SELECT c.numero_commande, c.statut, q.recue, q.reste
        FROM commandes_fournisseur c
        CROSS JOIN LATERAL (
          SELECT COALESCE(SUM(LEAST(o.qte, COALESCE(x.qte, 0))), 0)::int AS recue,
                 COALESCE(SUM(GREATEST(o.qte - COALESCE(x.qte, 0), 0)), 0)::int AS reste
            FROM (SELECT produit_id, SUM(quantite) AS qte FROM commande_lignes
                   WHERE commande_id = c.id GROUP BY produit_id) o
            LEFT JOIN (SELECT rl.produit_id, SUM(rl.quantite_recue) AS qte
                         FROM reception_lignes rl JOIN receptions r ON r.id = rl.reception_id
                        WHERE r.commande_id = c.id GROUP BY rl.produit_id) x ON x.produit_id = o.produit_id) q
       WHERE (c.statut IN ('brouillon', 'envoyee', 'annulee') AND q.recue > 0)
          OR (c.statut = 'recue_partiel' AND (q.recue = 0 OR q.reste = 0))
          OR (c.statut = 'recue' AND q.reste > 0)
          OR (c.statut = 'soldee' AND q.recue = 0)
       ORDER BY c.id`);
    if (decalees.length) {
      const liste = decalees
        .slice(0, 10)
        .map((c) => `${c.numero_commande} (« ${c.statut} », reçu ${c.recue}, reste ${c.reste})`)
        .join(', ');
      avis.push(`${decalees.length} commande(s) fournisseur dont le statut ne suit pas les réceptions (lot 16-B) : ${liste}${decalees.length > 10 ? ', …' : ''}`);
    }
  }
  // Lot 17-A (migration 143) : une réception appartient à une commande.
  const { rows: orphelines } = await client.query(`
    SELECT r.numero_reception, r.commande_id
      FROM receptions r
     WHERE NOT EXISTS (SELECT 1 FROM commandes_fournisseur c WHERE c.id = r.commande_id)
     ORDER BY r.id`);
  if (orphelines.length) {
    avis.push(
      `${orphelines.length} réception(s) sans commande (commande supprimée avant le lot 17-A) : ${orphelines.slice(0, 10).map((r) => `${r.numero_reception} (commande n° ${r.commande_id})`).join(', ')}${orphelines.length > 10 ? ', …' : ''} ; à rattacher à la main`
    );
  }
  return avis;
}

await client.connect();
try {
  const c = await chiffres();
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(c, null, 1) + '\n');
    process.exit(0);
  }
  console.log(`Base ${c.base}`);
  for (const [k, v] of Object.entries(c)) if (k !== 'base') console.log(`  ${k.padEnd(22)} ${v}`);
  const echecs = await controles();
  const avis = await aVerifier();
  if (avis.length) {
    console.log(`\n⚠ ${avis.length} point(s) à vérifier (sans effet sur le résultat) :`);
    for (const a of avis) console.log(`  - ${a}`);
  }
  const avant = option('--comparer');
  if (avant) {
    const ref = JSON.parse(fs.readFileSync(avant, 'utf8'));
    for (const [k, v] of Object.entries(c)) {
      if (k === 'base') continue;
      // Un chiffre que la référence n'a pas (ajouté depuis, ex. credits_clients au lot 04-A) ne se compare pas.
      if (!(k in ref)) continue;
      if (String(ref[k]) !== String(v)) echecs.push(`${k} : ${ref[k]} avant, ${v} maintenant`);
    }
  }
  if (echecs.length) {
    console.log(`\n❌ ${echecs.length} contrôle(s) en échec :`);
    for (const e of echecs) console.log(`  - ${e}`);
    process.exit(1);
  }
  console.log('\n✅ Contrôles passés.');
  process.exit(0);
} finally {
  await client.end().catch(() => {});
}
