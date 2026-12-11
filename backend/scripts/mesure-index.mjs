#!/usr/bin/env node
/**
 * Mesure, par EXPLAIN (ANALYZE, BUFFERS), les requêtes que la migration 147
 * (index mesurés) vise — lecture seule : aucune écriture, aucun index posé.
 *
 * Usage (base désignée par DB_* / .env — une base de banc peuplée, jamais
 * pendant un vitest, qui la vide) :
 *   node scripts/mesure-index.mjs                       # tableau des temps et des plans
 *   node scripts/mesure-index.mjs --sortie avant.json   # mêmes mesures, gardées
 *   node scripts/mesure-index.mjs --comparer avant.json # avant → après, gain par requête
 *
 * Chaque requête est jouée 5 fois cache chaud ; on garde la médiane du temps
 * d'exécution, les parcours séquentiels (table, lignes lues) et les index lus.
 * Le SQL est celui des services (mêmes jointures, ORDER BY, LIMIT), avec des
 * paramètres pris dans la base : une pièce qui a un bon, un devis, un retour.
 * Les fonctions SQL (`devis_livraison`, `retours_par_ligne`) sont inlinées par
 * PostgreSQL quand elles sont appelées en FROM : le plan montre leur corps.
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
const PASSES = 5;

const client = new pg.Client({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'magasin_db',
});

const un = async (sql) => (await client.query(sql)).rows[0] ?? {};

async function echantillon() {
  const facture = await un(`SELECT f.id, f.numero_facture FROM factures f
      WHERE f.deleted_at IS NULL AND EXISTS (SELECT 1 FROM bons_livraison b WHERE b.facture_id = f.id)
      ORDER BY f.id DESC LIMIT 1`);
  const factureSeule = await un(`SELECT id, numero_facture FROM factures WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
  const devis = await un(`SELECT b.devis_id AS id FROM bons_livraison b WHERE b.devis_id IS NOT NULL ORDER BY b.id DESC LIMIT 1`);
  const retour = await un(`SELECT r.id, (SELECT rl.facture_id FROM retour_lignes rl WHERE rl.retour_id = r.id LIMIT 1) AS facture_id
      FROM retours r ORDER BY r.id DESC LIMIT 1`);
  const ff = await un(`SELECT id FROM factures_fournisseur ORDER BY id DESC LIMIT 1`);
  const mois = await un(`SELECT to_char(date_trunc('month', max(date_facture)), 'YYYY-MM-DD') AS du,
      to_char(date_trunc('month', max(date_facture)) + interval '1 month' - interval '1 day', 'YYYY-MM-DD') AS au FROM factures`);
  return { facture, factureSeule, devis, retour, ff, mois };
}

/** Les requêtes, telles que les services les écrivent. */
function requetes(e) {
  return [
    {
      nom: 'ff_lignes',
      source: 'FactureFournisseurService.getById (lignes)',
      sql: `SELECT ffl.*, p.nom as produit_nom, p.reference as produit_reference
              FROM facture_fournisseur_lignes ffl LEFT JOIN produits p ON ffl.produit_id = p.id
             WHERE ffl.facture_id = $1`,
      params: [e.ff.id],
    },
    {
      nom: 'devis_livraison',
      source: 'devis_livraison() (LivraisonDevis, DevisService)',
      sql: `SELECT * FROM devis_livraison($1)`,
      params: [e.devis.id],
    },
    {
      nom: 'bl_vivant_du_devis',
      source: 'DevisService.bonVivant',
      sql: `SELECT bl.numero_bl, bl.statut, f.numero_facture
              FROM bons_livraison bl LEFT JOIN factures f ON f.id = bl.facture_id
             WHERE bl.devis_id = $1 AND bl.deleted_at IS NULL AND bl.statut <> 'annule'
             ORDER BY (bl.statut = 'facture') DESC, (bl.statut = 'livre') DESC, bl.id LIMIT 1`,
      params: [e.devis.id],
    },
    {
      nom: 'origine_facture',
      source: 'FactureService.getById (devis, bon, avoir d’origine)',
      sql: `SELECT d.id AS devis_id, d.numero_devis, bl.id AS bl_id, bl.numero_bl, av.id AS avoir_id, av.numero_avoir
              FROM factures f
              LEFT JOIN LATERAL (SELECT b.id, b.numero_bl, b.devis_id FROM bons_livraison b
                                  WHERE b.id = f.bl_id OR b.facture_id = f.id
                                  ORDER BY (b.id = f.bl_id) DESC NULLS LAST, b.id DESC LIMIT 1) bl ON TRUE
              LEFT JOIN LATERAL (SELECT dv.id, dv.numero_devis FROM devis dv
                                  WHERE dv.id = COALESCE(f.devis_id, bl.devis_id) OR dv.facture_id = f.id
                                  ORDER BY (dv.id = f.devis_id) DESC NULLS LAST, dv.id DESC LIMIT 1) d ON TRUE
              LEFT JOIN LATERAL (SELECT fa.id, fa.numero_avoir FROM factures_avoir fa
                                  WHERE fa.facture_origine_id = f.id AND fa.statut <> 'annule' AND fa.deleted_at IS NULL
                                  ORDER BY fa.id DESC LIMIT 1) av ON TRUE
             WHERE f.id = $1`,
      params: [e.facture.id],
    },
    {
      nom: 'retours_par_ligne',
      source: 'retours_par_ligne() (RetourParLigne, GET /factures/:id) — témoin',
      sql: `SELECT * FROM retours_par_ligne($1)`,
      params: [e.retour.facture_id],
    },
    {
      nom: 'avoir_du_retour',
      source: 'CreditNoteService (avoir déjà fait pour ce retour)',
      sql: `SELECT numero_avoir FROM factures_avoir
             WHERE retour_id = $1 AND deleted_at IS NULL AND statut IS DISTINCT FROM 'annule' LIMIT 1`,
      params: [e.retour.id],
    },
    {
      nom: 'retours_liste',
      source: 'ReturnService.getAll (avoir actif de chaque retour)',
      sql: `SELECT r.id, r.numero_retour, av.numero_avoir FROM retours r
              LEFT JOIN LATERAL (SELECT fa.id, fa.numero_avoir FROM factures_avoir fa
                 WHERE fa.retour_id = r.id AND fa.deleted_at IS NULL AND fa.statut IS DISTINCT FROM 'annule'
                 ORDER BY fa.id DESC LIMIT 1) av ON true
             ORDER BY r.date_retour DESC LIMIT 20`,
      params: [],
    },
    {
      nom: 'annulation_deja_restockee',
      source: 'FactureService (annulation : stock déjà rendu ?)',
      sql: `SELECT 1 FROM mouvements_stock
             WHERE reference_liee = $1 AND quantite > 0 AND raison LIKE 'Annulation facture%' LIMIT 1`,
      params: [e.factureSeule.numero_facture],
    },
    {
      nom: 'contacts_recherche',
      source: 'TiersService.search (« kou »)',
      sql: `SELECT id, code, raison_sociale, prenom, telephone, email, est_client, est_fournisseur
              FROM tiers
             WHERE deleted_at IS NULL AND archive_le IS NULL AND est_client = true
               AND (raison_sociale ILIKE $1 OR telephone ILIKE $1 OR email ILIKE $1 OR code ILIKE $1 OR nif ILIKE $1)
             ORDER BY raison_sociale ASC LIMIT 20`,
      params: ['%kou%'],
    },
    {
      nom: 'contacts_recherche_rare',
      source: 'TiersService.search (« 1234 », peu de réponses)',
      sql: `SELECT id, code, raison_sociale, prenom, telephone, email, est_client, est_fournisseur
              FROM tiers
             WHERE deleted_at IS NULL AND archive_le IS NULL
               AND (raison_sociale ILIKE $1 OR telephone ILIKE $1 OR email ILIKE $1 OR code ILIKE $1 OR nif ILIKE $1)
             ORDER BY raison_sociale ASC LIMIT 20`,
      params: ['%1234%'],
    },
    {
      nom: 'contacts_liste',
      source: 'TiersService.getAll (page 1, recherche « kou »)',
      sql: `SELECT t.*, ROUND(COALESCE(sc.solde, 0)) as solde_client_live,
                   ROUND(calculer_solde_fournisseur(t.id)) as solde_fournisseur_live,
                   ROUND(COALESCE(sc.solde, 0) - calculer_solde_fournisseur(t.id)) as solde_net
              FROM tiers t LEFT JOIN soldes_clients sc ON sc.tiers_id = t.id
             WHERE t.deleted_at IS NULL AND t.archive_le IS NULL
               AND (t.raison_sociale ILIKE $1 OR t.telephone ILIKE $1 OR t.email ILIKE $1 OR t.code ILIKE $1 OR t.nif ILIKE $1)
             ORDER BY t.raison_sociale ASC, t.id ASC LIMIT 20 OFFSET 0`,
      params: ['%kou%'],
    },
    {
      nom: 'factures_liste',
      source: 'FactureService.getAll (page 1, sans filtre)',
      sql: `SELECT f.*, t.raison_sociale as client_nom, t.prenom as client_prenom
              FROM factures f LEFT JOIN tiers t ON f.tiers_id = t.id
             WHERE f.deleted_at IS NULL AND true ORDER BY f.date_facture DESC LIMIT 20 OFFSET 0`,
      params: [],
    },
    {
      nom: 'factures_liste_resume',
      source: 'FactureService.getAll (compte et résumé)',
      sql: `SELECT COUNT(*) FILTER (WHERE true)::int AS lignes,
                   COUNT(*) FILTER (WHERE f.statut <> 'annulee')::int AS nombre,
                   COALESCE(SUM(f.total) FILTER (WHERE f.statut <> 'annulee'), 0) AS total,
                   COUNT(*) FILTER (WHERE f.statut IN ('en_attente', 'partielle'))::int AS non_soldees,
                   COALESCE(SUM(f.remaining_due) FILTER (WHERE f.statut IN ('en_attente', 'partielle')), 0) AS reste_du
              FROM factures f LEFT JOIN tiers t ON f.tiers_id = t.id WHERE f.deleted_at IS NULL`,
      params: [],
    },
    {
      nom: 'journal_liste',
      source: 'AuditService.getLogs (page 1, sans filtre)',
      sql: `SELECT al.*, u.username as user_nom, u.nom_complet as user_nom_complet,
                   COALESCE(pr.nom, ti.raison_sociale, tf.raison_sociale) AS libelle, mg.nom AS magasin_nom
              FROM audit_log al
              LEFT JOIN utilisateurs u ON al.user_id = u.id
              LEFT JOIN produits pr ON al.table_name = 'produits' AND pr.id = al.record_id
              LEFT JOIN tiers ti ON al.table_name = 'tiers' AND ti.id = al.record_id
              LEFT JOIN factures fa ON al.table_name = 'factures' AND fa.id = al.record_id
              LEFT JOIN tiers tf ON tf.id = fa.tiers_id
              LEFT JOIN magasins mg ON mg.id = al.magasin_id
             WHERE al.action <> 'login'
             ORDER BY al.created_at DESC, al.id DESC LIMIT 50 OFFSET 0`,
      params: [],
    },
    {
      nom: 'ventes_mois_accueil',
      source: 'ReportingService.getDashboardKPIs (ventes_nettes, mois en cours)',
      sql: `SELECT COALESCE(SUM(v.montant), 0) AS total,
                   COUNT(DISTINCT v.piece_id) FILTER (WHERE v.origine = 'facture') AS count,
                   COALESCE(SUM(v.montant - v.cout), 0) AS profit
              FROM ventes_nettes v
             WHERE v.jour >= date_trunc('month', $1::date) AND v.jour < date_trunc('month', $1::date) + INTERVAL '1 month'`,
      params: [e.mois.du],
    },
    {
      nom: 'chiffres_periode',
      source: 'ChiffresService.chiffres (ventes d’un mois)',
      sql: `SELECT COALESCE(SUM(v.montant), 0) AS vendu, COALESCE(SUM(v.cout), 0) AS cout
              FROM ventes_nettes v
             WHERE v.jour BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR v.location_id = $3)`,
      params: [e.mois.du, e.mois.au, null],
    },
    {
      nom: 'creances_accueil',
      source: 'ReportingService.getDashboardKPIs (soldes_clients)',
      sql: `SELECT (SELECT COALESCE(SUM(s.solde), 0) FROM soldes_clients s WHERE s.solde > 0) AS total,
                   (SELECT COUNT(*) FROM soldes_clients s WHERE s.solde > 0)::int AS clients,
                   (SELECT COUNT(*) FROM factures WHERE statut IN ('en_attente', 'partielle') AND deleted_at IS NULL) AS count`,
      params: [],
    },
  ];
}

/** Parcours séquentiels et index lus, dans tout l'arbre du plan. */
function resumePlan(noeud, acc = { seq: [], index: new Set() }) {
  if (noeud['Node Type'] === 'Seq Scan') {
    acc.seq.push(`${noeud['Relation Name']}(${(noeud['Actual Rows'] ?? 0) + (noeud['Rows Removed by Filter'] ?? 0)} lues × ${noeud['Actual Loops'] ?? 1})`);
  }
  if (noeud['Index Name']) acc.index.add(noeud['Index Name']);
  for (const enfant of noeud.Plans ?? []) resumePlan(enfant, acc);
  return acc;
}

async function mesurer(q) {
  const temps = [];
  let plan;
  for (let i = 0; i < PASSES + 1; i++) {
    const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.sql}`, q.params);
    const sortie = rows[0]['QUERY PLAN'][0];
    if (i > 0) temps.push(sortie['Execution Time']); // la première passe chauffe le cache
    plan = sortie.Plan;
  }
  temps.sort((a, b) => a - b);
  const r = resumePlan(plan);
  return {
    nom: q.nom,
    source: q.source,
    ms: Number(temps[Math.floor(temps.length / 2)].toFixed(3)),
    seq: r.seq,
    index: [...r.index].sort(),
    tampons: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
  };
}

async function volumes() {
  const { rows } = await client.query(
    `SELECT relname AS table, n_live_tup::int AS lignes FROM pg_stat_user_tables
      WHERE relname IN ('tiers','factures','document_lignes','paiements','mouvements_stock','factures_fournisseur',
                        'facture_fournisseur_lignes','devis','bons_livraison','retours','retour_lignes','factures_avoir','audit_log')
      ORDER BY relname`
  );
  return Object.fromEntries(rows.map((r) => [r.table, r.lignes]));
}

await client.connect();
try {
  const { rows: [{ base }] } = await client.query('SELECT current_database() AS base');
  const e = await echantillon();
  const resultats = [];
  for (const q of requetes(e)) resultats.push(await mesurer(q));
  const sortie = { base, le: new Date().toISOString(), volumes: await volumes(), echantillon: e, resultats };

  const fichier = option('--sortie');
  if (fichier) fs.writeFileSync(fichier, JSON.stringify(sortie, null, 2));

  const avantFichier = option('--comparer');
  const avant = avantFichier ? JSON.parse(fs.readFileSync(avantFichier, 'utf8')) : null;
  console.log(`Base ${base} — volumes : ${Object.entries(sortie.volumes).map(([t, n]) => `${t} ${n}`).join(', ')}`);
  for (const r of resultats) {
    const a = avant?.resultats.find((x) => x.nom === r.nom);
    const gain = a ? ` (avant ${a.ms} ms, ×${(a.ms / Math.max(r.ms, 0.001)).toFixed(1)})` : '';
    console.log(`${r.nom.padEnd(28)} ${String(r.ms).padStart(9)} ms${gain}`);
    console.log(`   seq : ${r.seq.join(', ') || '—'} · index : ${r.index.join(', ') || '—'} · tampons ${r.tampons}`);
    if (a && (a.seq.join() !== r.seq.join() || a.index.join() !== r.index.join())) {
      console.log(`   avant : seq ${a.seq.join(', ') || '—'} · index ${a.index.join(', ') || '—'}`);
    }
  }
} finally {
  await client.end();
}
