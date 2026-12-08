import { afterAll, describe, expect, it } from 'vitest';
import bcrypt from 'bcrypt';
import pool from './connection';

/**
 * Lot 26-B : sur une base sortie de ci-db-setup.mjs, le journal d'audit
 * n'accepte que l'ajout. UPDATE, DELETE et TRUNCATE sont refusés ; supprimer
 * un compte ne touche à aucune de ses lignes.
 */
describe('audit_log en ajout seul (migration 119)', () => {
  afterAll(async () => {
    await pool.end();
  });

  async function nouvelleLigne(userId: number | null = null): Promise<number> {
    const { rows } = await pool.query(
      `INSERT INTO audit_log (action, table_name, record_id, new_values, user_id)
       VALUES ('test-26b', 'produits', 1, '{"a":1}'::jsonb, $1) RETURNING id`,
      [userId]
    );
    return rows[0].id;
  }

  it('accepte l\'insertion', async () => {
    const id = await nouvelleLigne();
    const { rows } = await pool.query('SELECT action FROM audit_log WHERE id = $1', [id]);
    expect(rows[0].action).toBe('test-26b');
  });

  it('refuse UPDATE', async () => {
    const id = await nouvelleLigne();
    await expect(pool.query("UPDATE audit_log SET action = 'falsifie' WHERE id = $1", [id])).rejects.toThrow(
      /Journal d'audit : ajout seul \(UPDATE refusé\)/
    );
    const { rows } = await pool.query('SELECT action FROM audit_log WHERE id = $1', [id]);
    expect(rows[0].action).toBe('test-26b');
  });

  it('refuse DELETE', async () => {
    const id = await nouvelleLigne();
    await expect(pool.query('DELETE FROM audit_log WHERE id = $1', [id])).rejects.toThrow(
      /Journal d'audit : ajout seul \(DELETE refusé\)/
    );
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM audit_log WHERE id = $1', [id]);
    expect(rows[0].n).toBe(1);
  });

  it('refuse TRUNCATE', async () => {
    await nouvelleLigne();
    const { rows: avant } = await pool.query('SELECT count(*)::int AS n FROM audit_log');
    await expect(pool.query('TRUNCATE audit_log')).rejects.toThrow(/Journal d'audit : ajout seul \(TRUNCATE refusé\)/);
    const { rows: apres } = await pool.query('SELECT count(*)::int AS n FROM audit_log');
    expect(apres[0].n).toBe(avant[0].n);
  });

  it('supprimer un compte garde ses lignes et son numéro', async () => {
    const hash = await bcrypt.hash('Inutile12345', 4);
    const { rows } = await pool.query(
      `INSERT INTO utilisateurs (username, email, password_hash, nom_complet, role_id, actif)
       SELECT 'journal-26b', 'journal-26b@test.local', $1, 'Témoin 26-B', r.id, true FROM roles r WHERE r.nom = 'viewer'
       RETURNING id`,
      [hash]
    );
    const userId: number = rows[0].id;
    const ligne = await nouvelleLigne(userId);
    await pool.query('DELETE FROM utilisateurs WHERE id = $1', [userId]);
    const { rows: reste } = await pool.query('SELECT user_id FROM audit_log WHERE id = $1', [ligne]);
    expect(reste[0].user_id).toBe(userId);
  });
});
