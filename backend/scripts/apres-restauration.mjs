#!/usr/bin/env node
/**
 * Après une restauration (lot 28-B) : les numéros ne reviennent jamais.
 *
 * Une sauvegarde fige les séquences de numérotation. Restaurée, la base
 * redonnait FAC-…-00204 alors que ce numéro avait déjà été remis à un client
 * après la sauvegarde. Chaque séquence de numérotation (celles qui ne servent
 * pas d'identifiant à une table) saute de N (1 000 par défaut) : un trou
 * visible, jamais un numéro remis deux fois. Le saut est écrit au journal
 * d'audit, avec la date de la sauvegarde restaurée.
 *
 * Usage (base désignée par DB_* / .env) :
 *   node scripts/apres-restauration.mjs [--saut 1000] [--sauvegarde "2026-11-29T13:00"]
 */
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();
const argv = process.argv.slice(2);
const option = (nom) => {
  const i = argv.indexOf(nom);
  return i >= 0 ? argv[i + 1] : undefined;
};
const saut = Number(option('--saut') ?? 1000);
if (!Number.isInteger(saut) || saut < 1) {
  console.error('--saut doit être un entier positif.');
  process.exit(1);
}

const client = new pg.Client({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'magasin_db',
});

await client.connect();
try {
  await client.query('BEGIN');
  // Séquences de numérotation = celles du schéma public qu'aucune colonne ne possède.
  const { rows: sequences } = await client.query(`
    SELECT s.relname AS nom
      FROM pg_class s
      JOIN pg_namespace n ON n.oid = s.relnamespace
     WHERE s.relkind = 'S' AND n.nspname = 'public'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = s.oid AND d.deptype IN ('a', 'i'))
     ORDER BY 1`);
  const sauts = {};
  for (const { nom } of sequences) {
    const { rows } = await client.query(`SELECT last_value, is_called FROM public."${nom}"`);
    const actuel = Number(rows[0].last_value) - (rows[0].is_called ? 0 : 1);
    const nouveau = actuel + saut;
    await client.query('SELECT setval($1::regclass, $2, true)', [`public."${nom}"`, nouveau]);
    sauts[nom] = { avant: actuel, apres: nouveau };
  }
  await client.query(
    `INSERT INTO audit_log (action, table_name, new_values) VALUES ('restauration', 'sequences', $1)`,
    [JSON.stringify({ saut, sauvegarde: option('--sauvegarde') ?? null, sequences: sauts })]
  );
  await client.query('COMMIT');
  console.log(`Numérotation avancée de ${saut} sur ${sequences.length} séquence(s) :`);
  for (const [nom, v] of Object.entries(sauts)) console.log(`  ${nom.padEnd(32)} ${v.avant} → ${v.apres}`);
} catch (err) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('apres-restauration : ' + err.message);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
