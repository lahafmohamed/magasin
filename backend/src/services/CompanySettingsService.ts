import pool from '../db/connection';
import { logger } from '../utils/logger';
import { AuditService, champsChanges } from './AuditService';

export interface CompanySettings {
  id: number;
  nom: string;
  adresse: string | null;
  telephone: string | null;
  email: string | null;
  site_web: string | null;
  nif: string | null;
  rc: string | null;
  ai: string | null;
  cb: string | null;
  devise: string;
  logo_url: string | null;
  taux_conversion: number;
  /**
   * Clés des modules masqués dans l'interface (liste d'EXCLUSION : un module
   * absent de cette liste est actif). Voir migration 098.
   */
  modules_desactives: string[];
  /** Métier du client (migration 109) : préréglage des modules, écran de vente. */
  type_activite: TypeActivite;
  /** Message imprimé en bas du ticket de caisse 80 mm (migration 109). */
  ticket_message: string | null;
  /** Lot 08-B : plafond d'une sortie d'argent sans accord du gérant (migration 145, 25 000 F). */
  plafond_sortie_caisse: number;
}

export const TYPES_ACTIVITE = ['general', 'informatique', 'habillement', 'libre_service'] as const;
export type TypeActivite = (typeof TYPES_ACTIVITE)[number];

export class CompanySettingsService {
  private cachedSettings: CompanySettings | null = null;
  private cacheTimestamp: number = 0;
  private readonly CACHE_TTL = 60_000; // 60 seconds

  /**
   * La ligne unique des paramètres existe (base restaurée ou vidée à la main).
   *
   * Lot 28-I : plus de CREATE TABLE ni d'ALTER TABLE ici. L'API n'est plus
   * propriétaire de sa base, elle ne crée ni ne modifie aucune table ; la
   * table et ses colonnes viennent des migrations (098, 109, 112, 114) et de
   * ci-baseline.sql.
   */
  private async ensureTable(): Promise<void> {
    try {
      // `logo_url` NULL explicite : le défaut de la colonne (« /logo.png », le
      // logo livré avec le programme) n'est la marque d'aucun client.
      await pool.query(`
        INSERT INTO company_settings (id, nom, adresse, telephone, email, devise, logo_url)
        VALUES (1, 'Mon entreprise', '', '', '', 'FCFA', NULL)
        ON CONFLICT (id) DO NOTHING;
      `);
    } catch (error) {
      logger.error({ error }, 'Failed to initialize company_settings table');
    }
  }

  /**
   * Get the global company settings with in-memory cache
   */
  async getSettings(): Promise<CompanySettings> {
    const now = Date.now();
    if (this.cachedSettings && (now - this.cacheTimestamp) < this.CACHE_TTL) {
      return this.cachedSettings;
    }
    await this.ensureTable();
    const { rows } = await pool.query('SELECT * FROM company_settings WHERE id = 1');
    this.cachedSettings = rows[0];
    this.cacheTimestamp = now;
    return rows[0];
  }

  /**
   * Update company settings
   */
  async updateSettings(settings: Partial<CompanySettings>): Promise<CompanySettings> {
    await this.ensureTable();
    const oldSettings = this.cachedSettings || await this.getSettings();

    const {
      nom = oldSettings.nom || 'Mon entreprise',
      adresse = oldSettings.adresse ?? '',
      telephone = oldSettings.telephone ?? '',
      email = oldSettings.email ?? '',
      site_web = oldSettings.site_web ?? '',
      nif = oldSettings.nif ?? '',
      rc = oldSettings.rc ?? '',
      ai = oldSettings.ai ?? '',
      cb = oldSettings.cb ?? '',
      devise = oldSettings.devise || 'FCFA',
      // Sans logo enregistré, aucun : plus de logo du programme imposé par défaut.
      logo_url = oldSettings.logo_url ?? null,
      taux_conversion = oldSettings.taux_conversion ?? 1,
      modules_desactives = oldSettings.modules_desactives ?? [],
      type_activite = oldSettings.type_activite ?? 'general',
      ticket_message = oldSettings.ticket_message ?? null,
      plafond_sortie_caisse = oldSettings.plafond_sortie_caisse ?? 25000
    } = settings;

    // Un message vide n'imprime rien : NULL plutôt qu'une chaîne blanche.
    const ticketMessage = typeof ticket_message === 'string' && ticket_message.trim()
      ? ticket_message.trim()
      : null;

    // Dédoublonnage : la liste sert de test d'appartenance, un doublon n'a pas
    // de sens et gonflerait le JSON à chaque enregistrement.
    const modules = [...new Set((modules_desactives ?? []).map((m) => String(m)))];

    const { rows } = await pool.query(
      `UPDATE company_settings
       SET nom = $1, adresse = $2, telephone = $3, email = $4, site_web = $5,
           nif = $6, rc = $7, ai = $8, cb = $9, devise = $10, logo_url = $11,
           taux_conversion = $12, modules_desactives = $13::jsonb,
           type_activite = $14, ticket_message = $15, plafond_sortie_caisse = $16
       WHERE id = 1
       RETURNING *`,
      [nom, adresse, telephone, email, site_web, nif, rc, ai, cb, devise, logo_url, taux_conversion, JSON.stringify(modules), type_activite, ticketMessage, plafond_sortie_caisse]
    );

    this.cachedSettings = rows[0];
    this.cacheTimestamp = Date.now();

    // Lot 26-A2 : seuls les champs changés, et jamais le logo lui-même (une
    // image entière à chaque enregistrement) — seulement le fait qu'il a changé.
    // Sans auteur : le service ne le reçoit pas encore (lot 25-F).
    const champs = ['nom', 'adresse', 'telephone', 'email', 'site_web', 'nif', 'rc', 'ai', 'cb', 'devise',
      'taux_conversion', 'modules_desactives', 'type_activite', 'ticket_message', 'plafond_sortie_caisse'];
    const diff = champsChanges(oldSettings ?? {}, rows[0], champs);
    const logoChange = (oldSettings?.logo_url ?? null) !== (rows[0].logo_url ?? null);
    if (diff || logoChange) {
      await AuditService.noter({
        userId: null,
        action: 'update',
        table: 'company_settings',
        recordId: 1,
        avant: diff?.avant ?? {},
        apres: { ...(diff?.apres ?? {}), ...(logoChange ? { logo_change: true } : {}) },
      });
    }

    return rows[0];
  }
}

export const companySettingsService = new CompanySettingsService();
