import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import pool from './connection';

/**
 * Lot 28-G1 : seed-hitek-demo.mjs vide les tables métier de la base désignée
 * par DB_NAME. Il doit refuser toute base qui n'est pas marquée démo
 * (company_settings.mode_demo), sans rien toucher. La base de test ne l'est
 * jamais : ce test le vérifie avant de lancer le script.
 */
const TABLES = ['tiers', 'produits', 'factures', 'paiements', 'utilisateurs', 'stock_locations'];

async function compter(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
    out[table] = rows[0].n;
  }
  return out;
}

describe('seed-hitek-demo.mjs sur une base non marquée démo', () => {
  it('refuse (code 2) et ne vide rien', async () => {
    const { rows } = await pool.query('SELECT mode_demo FROM company_settings WHERE id = 1');
    // Garde du test lui-même : jamais lancer le seed sur une base marquée.
    expect(rows[0]?.mode_demo ?? false).toBe(false);

    await pool.query(
      "INSERT INTO tiers (code, raison_sociale, est_client, est_fournisseur) VALUES ('SEED-GUARD', 'Témoin 28-G1', true, false) ON CONFLICT (code) DO NOTHING"
    );
    try {
      const avant = await compter();
      const res = spawnSync(process.execPath, ['seed-hitek-demo.mjs'], {
        cwd: path.resolve(__dirname, '../..'),
        env: process.env,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(res.status, res.stdout + res.stderr).toBe(2);
      expect(res.stderr).toMatch(/REFUS : la base .* n'est pas marquée démo/);
      expect(await compter()).toEqual(avant);
    } finally {
      await pool.query("DELETE FROM tiers WHERE code = 'SEED-GUARD'");
    }
  }, 90_000);
});
