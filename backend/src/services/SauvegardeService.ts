import { readFile } from 'node:fs/promises';

/**
 * État des sauvegardes du client (lot 28-A), lu dans le fichier que
 * `scripts/backup-db.sh` écrit à chaque passage horaire
 * (`~/backups/<slug>/derniere-sauvegarde.json`, chemin dans `BACKUP_STATUS_FILE`).
 *
 * Aucune base de données : le fichier est la seule source, et son absence se
 * dit « inconnu », jamais « tout va bien ».
 */
export interface EtatSauvegarde {
  /** `ok` : dernier passage complet ; `echec` : dernier passage en échec ; `inconnu` : pas d'état lisible. */
  etat: 'ok' | 'echec' | 'inconnu';
  derniere_tentative: string | null;
  /** Dernier dump local relu. */
  derniere_sauvegarde: string | null;
  /** Dernière copie confirmée sur le stockage distant. */
  derniere_copie_hors_serveur: string | null;
  etape_en_echec: string | null;
  /** Vrai quand la dernière sauvegarde, ou la dernière copie hors serveur, a plus de 2 heures (le cron passe chaque heure). */
  en_retard: boolean;
}

/** Au-delà, un passage horaire a été manqué. */
const RETARD_MS = 2 * 60 * 60 * 1000;

const INCONNU: EtatSauvegarde = {
  etat: 'inconnu',
  derniere_tentative: null,
  derniere_sauvegarde: null,
  derniere_copie_hors_serveur: null,
  etape_en_echec: null,
  en_retard: true,
};

function date(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function texte(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function lireEtatSauvegarde(
  fichier: string | undefined = process.env.BACKUP_STATUS_FILE,
  maintenant: Date = new Date()
): Promise<EtatSauvegarde> {
  if (!fichier) return INCONNU;
  let brut: unknown;
  try {
    brut = JSON.parse(await readFile(fichier, 'utf8'));
  } catch {
    return INCONNU;
  }
  if (!brut || typeof brut !== 'object') return INCONNU;
  const s = brut as Record<string, unknown>;

  const derniereSauvegarde = date(s.derniere_reussie);
  const derniereCopie = date(s.derniere_hors_serveur);
  const trop = (iso: string | null) => !iso || maintenant.getTime() - Date.parse(iso) > RETARD_MS;

  return {
    etat: s.succes === true ? 'ok' : s.succes === false ? 'echec' : 'inconnu',
    derniere_tentative: date(s.derniere_tentative),
    derniere_sauvegarde: derniereSauvegarde,
    derniere_copie_hors_serveur: derniereCopie,
    etape_en_echec: s.succes === false ? texte(s.etape_en_echec) : null,
    en_retard: trop(derniereSauvegarde) || trop(derniereCopie),
  };
}
