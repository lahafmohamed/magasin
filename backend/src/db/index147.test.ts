import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import pool from './connection';

/**
 * Migration 147 : les index admis sur mesure (scripts/mesure-index.mjs)
 * existent sur une base neuve, avec leur définition — colonnes et prédicat
 * partiel. Un index retiré ou réécrit à la main ferait revenir un parcours
 * séquentiel (liste des retours : 1,8 s au banc sans idx_avoir_retour).
 */
const ATTENDUS: Array<{ nom: string; table: string; definition: RegExp }> = [
  { nom: 'idx_ff_lignes_facture', table: 'facture_fournisseur_lignes', definition: /USING btree \(facture_id\)$/ },
  { nom: 'idx_bl_devis', table: 'bons_livraison', definition: /USING btree \(devis_id\) WHERE \(devis_id IS NOT NULL\)$/ },
  { nom: 'idx_bl_facture', table: 'bons_livraison', definition: /USING btree \(facture_id\) WHERE \(facture_id IS NOT NULL\)$/ },
  { nom: 'idx_devis_facture', table: 'devis', definition: /USING btree \(facture_id\) WHERE \(facture_id IS NOT NULL\)$/ },
  { nom: 'idx_avoir_retour', table: 'factures_avoir', definition: /USING btree \(retour_id\) WHERE \(retour_id IS NOT NULL\)$/ },
  {
    nom: 'idx_mouvements_stock_reference',
    table: 'mouvements_stock',
    definition: /USING btree \(reference_liee\) WHERE \(reference_liee IS NOT NULL\)$/,
  },
  {
    nom: 'idx_factures_jour',
    table: 'factures',
    definition: /USING btree \(\(\(date_facture\)::date\)\) WHERE \(deleted_at IS NULL\)$/,
  },
];

describe('index mesurés (migration 147)', () => {
  afterAll(async () => {
    await pool.end();
  });

  it.each(ATTENDUS)('$nom existe sur $table avec sa définition', async ({ nom, table, definition }) => {
    const { rows } = await pool.query(
      `SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`,
      [nom]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tablename).toBe(table);
    expect(rows[0].indexdef).toMatch(definition);
  });

  it('la migration et la base neuve posent les mêmes index', () => {
    const dossier = __dirname;
    const migration = fs.readFileSync(path.join(dossier, '147_index_mesures.sql'), 'utf8');
    const baseline = fs.readFileSync(path.join(dossier, 'ci-baseline.sql'), 'utf8');
    expect(baseline.split(/\r?\n/, 1)[0]).toBe('-- nolyx-derniere-migration: 147_index_mesures.sql');
    for (const { nom } of ATTENDUS) {
      expect(migration).toContain(`CREATE INDEX IF NOT EXISTS ${nom}`);
      expect(baseline).toContain(`CREATE INDEX IF NOT EXISTS ${nom}`);
    }
  });

  it('le jour de la vue ventes_nettes passe par idx_factures_jour', async () => {
    // Sur une base de test presque vide le planificateur préfère un parcours
    // séquentiel : on le lui interdit, pour vérifier seulement que l'index
    // correspond au prédicat de la vue (date_facture::date).
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query(
        `EXPLAIN (COSTS OFF) SELECT COALESCE(SUM(v.montant), 0) FROM ventes_nettes v
          WHERE v.jour BETWEEN '2026-12-01'::date AND '2026-12-31'::date`
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_factures_jour');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
