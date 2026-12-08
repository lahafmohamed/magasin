#!/usr/bin/env node
/**
 * Contrôle du schéma (lot 28-E) : dit en une seconde si une base diffère de la
 * version attendue.
 *
 * Empreinte = colonnes (type, NOT NULL, défaut), contraintes, index, triggers,
 * fonctions (empreinte du corps), séquences et vues du schéma public, hors
 * objets d'extension (pg_trgm). Ni les données ni les commentaires.
 *
 * Usage (base désignée par DB_* / .env) :
 *   node scripts/schema-check.mjs empreinte [--sortie fichier.json]
 *   node scripts/schema-check.mjs comparer [--reference src/db/schema-empreinte.json]
 *       écarts listés, code 1 s'il y en a (référence par défaut : celle du dépôt)
 *   node scripts/schema-check.mjs baseline-a-jour
 *       code 1 si une migration est plus récente que la dernière contenue dans
 *       ci-baseline.sql (ligne « -- nolyx-derniere-migration: »)
 *   node scripts/schema-check.mjs verifier-baseline --precedente ancien-baseline.sql [--marqueur NNN_x.sql]
 *       charge l'ancien baseline dans une base temporaire, y joue les migrations
 *       qui le suivent, et compare à la base désignée (bâtie avec le baseline
 *       actuel) : code 1 si le baseline actuel ne reproduit pas ses migrations.
 *
 * Régénérer la référence après un changement de schéma, sur une base neuve :
 *   node scripts/ci-db-setup.mjs && node scripts/schema-check.mjs empreinte --sortie src/db/schema-empreinte.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(__dirname, '..');
const DB_DIR = path.join(BACKEND, 'src', 'db');
const REFERENCE = path.join(DB_DIR, 'schema-empreinte.json');

const argv = process.argv.slice(2);
const commande = argv[0];
const option = (nom) => {
  const i = argv.indexOf(nom);
  return i >= 0 ? argv[i + 1] : undefined;
};

const connexion = (database) => ({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database,
});
const DB_NAME = process.env.DB_NAME || 'magasin_db';

/** Requêtes de l'empreinte : chaque ligne est une chaîne, la liste est triée. */
const REQUETES = {
  colonnes: `
    SELECT c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
      || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
      || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS l
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
  contraintes: `
    SELECT cl.relname || ' ' || co.conname || ' ' || pg_get_constraintdef(co.oid) AS l
    FROM pg_constraint co JOIN pg_class cl ON cl.oid = co.conrelid
    WHERE co.connamespace = 'public'::regnamespace`,
  index: `SELECT indexdef AS l FROM pg_indexes WHERE schemaname = 'public'`,
  triggers: `
    SELECT c.relname || ' ' || pg_get_triggerdef(t.oid) AS l
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace`,
  fonctions: `
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || md5(pg_get_functiondef(p.oid)) AS l
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = p.oid AND dep.deptype = 'e')`,
  sequences: `SELECT sequencename AS l FROM pg_sequences WHERE schemaname = 'public'`,
  vues: `SELECT viewname || ' ' || md5(definition) AS l FROM pg_views WHERE schemaname = 'public'`,
};

async function empreinte(database) {
  const client = new pg.Client(connexion(database));
  await client.connect();
  try {
    await client.query('SET search_path TO public');
    const out = {};
    for (const [nom, sql] of Object.entries(REQUETES)) {
      const { rows } = await client.query(sql);
      out[nom] = rows.map((r) => r.l).sort();
    }
    return out;
  } finally {
    await client.end();
  }
}

/** Écarts entre deux empreintes : [{ categorie, seulementA, seulementB }]. */
function ecarts(a, b) {
  const res = [];
  for (const cat of Object.keys(REQUETES)) {
    const A = new Set(a[cat] || []);
    const B = new Set(b[cat] || []);
    const seulementA = [...A].filter((x) => !B.has(x));
    const seulementB = [...B].filter((x) => !A.has(x));
    if (seulementA.length || seulementB.length) res.push({ categorie: cat, seulementA, seulementB });
  }
  return res;
}

function afficher(liste, nomA, nomB) {
  if (!liste.length) {
    console.log(`✅ Schéma identique (${nomA} = ${nomB}).`);
    return;
  }
  const total = liste.reduce((n, e) => n + e.seulementA.length + e.seulementB.length, 0);
  console.log(`❌ ${total} écart(s) de schéma entre ${nomA} et ${nomB} :`);
  for (const e of liste) {
    console.log(`  ${e.categorie} :`);
    for (const x of e.seulementA) console.log(`    - seulement dans ${nomA} : ${x}`);
    for (const x of e.seulementB) console.log(`    + seulement dans ${nomB} : ${x}`);
  }
}

function migrations() {
  return fs
    .readdirSync(DB_DIR)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort((x, y) => parseInt(x, 10) - parseInt(y, 10) || x.localeCompare(y));
}

function marqueurDe(sql) {
  const m = /^-- nolyx-derniere-migration: (\S+)/m.exec(sql);
  return m ? m[1] : null;
}

const sansMetaCommandes = (sql) => sql.split('\n').filter((l) => !l.startsWith('\\')).join('\n');

async function main() {
  if (commande === 'empreinte') {
    const e = await empreinte(DB_NAME);
    const json = JSON.stringify(e, null, 1) + '\n';
    const sortie = option('--sortie');
    if (sortie) {
      fs.writeFileSync(sortie, json);
      console.log(`Empreinte de ${DB_NAME} écrite dans ${sortie} (${Object.values(e).reduce((n, l) => n + l.length, 0)} objets).`);
    } else process.stdout.write(json);
    return 0;
  }

  if (commande === 'comparer') {
    const fichier = option('--reference') || REFERENCE;
    const reference = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    const liste = ecarts(reference, await empreinte(DB_NAME));
    afficher(liste, `la référence (${path.basename(fichier)})`, `la base ${DB_NAME}`);
    return liste.length ? 1 : 0;
  }

  if (commande === 'baseline-a-jour') {
    const marqueur = marqueurDe(fs.readFileSync(path.join(DB_DIR, 'ci-baseline.sql'), 'utf8'));
    const toutes = migrations();
    if (!marqueur || !toutes.includes(marqueur)) {
      console.log(`❌ ci-baseline.sql ne nomme pas une migration existante (« -- nolyx-derniere-migration: ${marqueur ?? '?'} »).`);
      return 1;
    }
    const apres = toutes.slice(toutes.indexOf(marqueur) + 1);
    if (apres.length) {
      console.log(`❌ ${apres.length} migration(s) plus récente(s) que le baseline (${marqueur}) : ${apres.join(', ')}.`);
      console.log('   Ajoutez leur effet à ci-baseline.sql (régénération ou à la main), mettez la ligne « -- nolyx-derniere-migration: » à jour,');
      console.log('   puis régénérez src/db/schema-empreinte.json.');
      return 1;
    }
    console.log(`✅ Le baseline contient toutes les migrations (jusqu'à ${marqueur}).`);
    return 0;
  }

  if (commande === 'verifier-baseline') {
    const fichier = option('--precedente');
    if (!fichier) throw new Error('--precedente <ancien-baseline.sql> manquant');
    const sql = fs.readFileSync(fichier, 'utf8');
    const marqueur = option('--marqueur') || marqueurDe(sql);
    if (!marqueur) {
      console.log('ℹ️  L’ancien baseline ne nomme pas sa dernière migration : vérification sautée (passez --marqueur NNN_….sql).');
      return 0;
    }
    const temp = `${DB_NAME}_baseline_prec`;
    const admin = new pg.Client(connexion('postgres'));
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${temp}"`);
      await admin.query(`CREATE DATABASE "${temp}"`);
      const c = new pg.Client(connexion(temp));
      await c.connect();
      try {
        await c.query(sansMetaCommandes(sql));
      } finally {
        await c.end();
      }
      const env = { ...process.env, DB_NAME: temp };
      const run = (args) => spawnSync(process.execPath, [path.join(BACKEND, 'migrate.mjs'), ...args], { env, encoding: 'utf8' });
      let r = run(['--baseline', `--jusqua=${marqueur}`]);
      if (r.status !== 0) throw new Error('marquage de l’ancien baseline : ' + r.stdout + r.stderr);
      r = run([]);
      if (r.status !== 0) throw new Error('migrations jouées sur l’ancien baseline : ' + r.stdout + r.stderr);
      const joues = (r.stdout.match(/▶️ {2}\S+/g) || []).map((x) => x.replace('▶️  ', ''));
      console.log(`Ancien baseline (${marqueur}) + migrations suivantes jouées : ${joues.length ? joues.join(', ') : 'aucune'}.`);
      const liste = ecarts(await empreinte(temp), await empreinte(DB_NAME));
      afficher(liste, 'ancien baseline + migrations', `le baseline actuel (${DB_NAME})`);
      return liste.length ? 1 : 0;
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${temp}" WITH (FORCE)`).catch(() => {});
      await admin.end();
    }
  }

  console.log('Usage : node scripts/schema-check.mjs empreinte | comparer | baseline-a-jour | verifier-baseline (voir l’en-tête du fichier)');
  return 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('schema-check : ' + err.message);
    process.exit(1);
  }
);
