import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { companySettingsService } from './CompanySettingsService';
import pool from '../db/connection';

describe('CompanySettingsService', () => {
  // La ligne des paramètres est partagée par toute la suite : elle est remise
  // telle quelle à la fin. Sans cela, la devise « EUR » et le nom « Partial
  // Update » restaient pour les fichiers suivants, et le papier (27-A, 27-B1)
  // échouait dès que l'ordre des fichiers mettait ce test avant lui.
  // Gardée en JSON et rendue par `jsonb_populate_record` : chaque colonne
  // reprend son type (dates, tableaux JSON comme `modules_desactives`).
  let avant: unknown = null;

  beforeAll(async () => {
    const { rows } = await pool.query('SELECT to_jsonb(cs) AS ligne FROM company_settings cs WHERE id = 1');
    avant = rows[0]?.ligne ?? null;
    await pool.query('DELETE FROM company_settings WHERE id = 1');
  });

  afterAll(async () => {
    await pool.query('DELETE FROM company_settings WHERE id = 1');
    if (!avant) return;
    await pool.query(
      'INSERT INTO company_settings SELECT * FROM jsonb_populate_record(NULL::company_settings, $1::jsonb)',
      [JSON.stringify(avant)]
    );
  });

  it('getSettings() should create table if absent and return defaults', async () => {
    const settings = await companySettingsService.getSettings();
    expect(settings).toBeDefined();
    expect(settings.id).toBe(1);
    expect(settings.nom).toBe('Mon entreprise');
    expect(settings.devise).toBe('FCFA');
  });

  it('updateSettings() should modify and return new values', async () => {
    const updated = await companySettingsService.updateSettings({
      nom: 'Test Corp',
      devise: 'EUR',
      nif: '123456789',
    });
    expect(updated.nom).toBe('Test Corp');
    expect(updated.devise).toBe('EUR');
    expect(updated.nif).toBe('123456789');

    const fetched = await companySettingsService.getSettings();
    expect(fetched.nom).toBe('Test Corp');
    expect(fetched.devise).toBe('EUR');
    expect(fetched.nif).toBe('123456789');
  });

  it('updateSettings() should keep defaults for omitted fields', async () => {
    await companySettingsService.updateSettings({ nom: 'Partial Update' });
    const settings = await companySettingsService.getSettings();
    expect(settings.nom).toBe('Partial Update');
    expect(settings.devise).toBe('EUR');
  });
});
