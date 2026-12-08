#!/usr/bin/env node
/**
 * Ordered, tracked database migration runner.
 *
 * Applies every src/db/NNN_*.sql file in ascending numeric order, exactly once,
 * recording each in a `schema_migrations` table. Each migration runs inside its
 * own transaction; a failure rolls that migration back and stops the run.
 *
 * Usage:
 *   node migrate.mjs            # apply all pending migrations
 *   node migrate.mjs --status   # list applied vs pending, apply nothing
 *   node migrate.mjs --dry-run  # show what would run, apply nothing
 *   node migrate.mjs --baseline # mark ALL existing files as applied WITHOUT running
 *                               # (use once on a DB already set up via the old scripts)
 *   node migrate.mjs --baseline --jusqua=114_mode_demo.sql
 *                               # mark only up to that file (the last one contained in
 *                               # ci-baseline.sql, see its `-- nolyx-derniere-migration:` line)
 *
 * This supersedes the ad-hoc setup-*.mjs / run-*.mjs scripts (which applied
 * hardcoded subsets in implicit order).
 */
import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_DIR = path.join(__dirname, 'src', 'db');

const args = new Set(process.argv.slice(2));
const STATUS_ONLY = args.has('--status');
const DRY_RUN = args.has('--dry-run');
const BASELINE = args.has('--baseline');
// Lot 28-E : `--baseline --jusqua=<fichier>` ne marque que les migrations déjà
// contenues dans ci-baseline.sql (jusqu'à ce fichier inclus) ; les suivantes
// restent en attente et sont jouées par un `node migrate.mjs` normal. Sans
// cela, une migration absente du baseline était marquée faite chez tout client
// neuf sans jamais tourner (mécanisme de l'incident 101/102).
const JUSQUA = (process.argv.find((a) => a.startsWith('--jusqua=')) || '').slice('--jusqua='.length) || null;

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'magasin_db',
});
// Lot 28-I : DB_OWNER_ROLE = rôle propriétaire de la base (sans connexion).
// L'utilisateur de déploiement, membre de ce rôle, s'y connecte par le socket
// et agit en son nom : l'API (rôle de backend/.env) ne crée ni ne supprime rien.
if (process.env.DB_OWNER_ROLE) {
  pool.on('connect', (c) => c.query(`SET ROLE ${c.escapeIdentifier(process.env.DB_OWNER_ROLE)}`));
}

/** All migration files, sorted by leading numeric prefix then name. */
function listMigrations() {
  return fs
    .readdirSync(DB_DIR)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort((a, b) => {
      const na = parseInt(a, 10);
      const nb = parseInt(b, 10);
      if (na !== nb) return na - nb;
      return a.localeCompare(b);
    });
}

async function ensureTable(client) {
  // Lot 28-I : sous le rôle de l'API (qui ne crée plus rien), --status et
  // « à jour » doivent rester possibles : on ne tente la création que si la
  // table manque.
  const { rows } = await client.query("SELECT to_regclass('public.schema_migrations') AS t");
  if (rows[0].t !== null) return;
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function appliedSet(client) {
  const { rows } = await client.query('SELECT filename FROM schema_migrations');
  return new Set(rows.map((r) => r.filename));
}

async function run() {
  const client = await pool.connect();
  // Une migration rend compte par NOTICE (factures arrondies par la 130, devis
  // passés à « Facturé » par la 133…) : sans écouteur, pg les jetait et la
  // sortie lue à la mise à jour d'un client ne disait rien.
  const notices = [];
  client.on('notice', (n) => notices.push(n.message));
  const direNotices = () => {
    for (const message of notices.splice(0)) console.log(`   NOTICE : ${message}`);
  };
  try {
    await ensureTable(client);
    const applied = await appliedSet(client);
    const all = listMigrations();
    const pending = all.filter((f) => !applied.has(f));

    if (BASELINE) {
      let aMarquer = pending;
      if (JUSQUA) {
        const limite = all.indexOf(JUSQUA);
        if (limite < 0) {
          console.error(`❌ --jusqua=${JUSQUA} : fichier de migration introuvable dans src/db.`);
          process.exitCode = 1;
          return;
        }
        aMarquer = pending.filter((f) => all.indexOf(f) <= limite);
      }
      for (const f of aMarquer) {
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING', [f]);
      }
      console.log(`✅ Baselined ${aMarquer.length} migration(s) as already-applied (none executed)${JUSQUA ? `, up to ${JUSQUA}` : ''}.`);
      const restantes = pending.length - aMarquer.length;
      if (restantes > 0) console.log(`   ${restantes} later migration(s) left pending — run \`node migrate.mjs\` to apply them.`);
      return;
    }

    if (STATUS_ONLY) {
      console.log(`Applied: ${all.length - pending.length} / ${all.length}`);
      for (const f of all) console.log(`  ${applied.has(f) ? '✓' : '·'} ${f}`);
      return;
    }

    if (pending.length === 0) {
      console.log('✅ Database is up to date — no pending migrations.');
      return;
    }

    console.log(`${pending.length} pending migration(s):`);
    pending.forEach((f) => console.log(`  · ${f}`));
    if (DRY_RUN) {
      console.log('\n(dry run — nothing applied)');
      return;
    }

    for (const file of pending) {
      const sql = fs.readFileSync(path.join(DB_DIR, file), 'utf-8');
      const isConcurrent = /create\s+index\s+concurrently/i.test(sql) || /drop\s+index\s+concurrently/i.test(sql);
      process.stdout.write(`▶️  ${file} ... `);
      try {
        if (!isConcurrent) {
          await client.query('BEGIN');
        }
        await client.query(sql);
        if (!isConcurrent) {
          await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } else {
          await client.query('INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING', [file]);
        }
        console.log('done');
        direNotices();
      } catch (err) {
        if (!isConcurrent) {
          await client.query('ROLLBACK');
        }
        console.error(`\n❌ ${file} failed: ${err.message}`);
        direNotices();
        if (err.code === '42501') {
          // Lot 28-I : droit refusé = migration lancée sous le rôle de l'API.
          console.error('Droit refusé : les migrations tournent sous le propriétaire de la base.');
          console.error('Relancez avec DB_OWNER_ROLE=<slug>_owner, par le socket (deploy/README.md, lot 28-I).');
        }
        console.error('Stopped. Fix the migration and re-run.');
        process.exit(1);
      }
    }
    console.log('\n🎉 All pending migrations applied.');
  } finally {
    client.release();
    await pool.end();
  }
}

run();
