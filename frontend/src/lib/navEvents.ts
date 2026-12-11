import type { User } from '@/types/auth';
import { formatRole } from '@/utils/roles';

/** Événement explicite qui ouvre la palette de recherche globale (sans simuler Ctrl+K). */
export const OPEN_GLOBAL_SEARCH_EVENT = 'recherche-globale:ouvrir';

export function ouvrirRechercheGlobale(): void {
  window.dispatchEvent(new CustomEvent(OPEN_GLOBAL_SEARCH_EVENT));
}

/**
 * Initiales d'un nom complet : première lettre du premier mot et du dernier
 * (« Moussa Koné » → « MK », « Awa Diallo » → « AD »). Un nom d'un seul mot
 * renvoie ses deux premières lettres (« Admin » → « AD »).
 */
export function getUserInitials(name: string): string {
  const parts = name.normalize('NFC').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) {
    return Array.from(parts[0]).slice(0, 2).join('').toLocaleUpperCase('fr-FR');
  }
  const first = Array.from(parts[0])[0] ?? '';
  const last = Array.from(parts[parts.length - 1])[0] ?? '';
  return `${first}${last}`.toLocaleUpperCase('fr-FR');
}

/**
 * Résumé rôle · lieu affiché dans l'en-tête du menu utilisateur (lot 13-C).
 * Exemple : « Gérant · tous les emplacements », « Caissier · Hitek Plateau »,
 * « Personnel magasin · Hitek Plateau et 1 autre ». Repli sur le rôle seul
 * quand `emplacements` n'est pas encore hydraté juste après la connexion.
 */
export function formatUserScope(user: Pick<User, 'role' | 'emplacements' | 'emplacement_defaut_id' | 'tous_emplacements'>): string {
  const roleLabel = formatRole(user.role);
  if (user.tous_emplacements) {
    return `${roleLabel} · tous les emplacements`;
  }
  if (!user.emplacements || user.emplacements.length === 0) {
    return roleLabel;
  }
  const actifs = user.emplacements.filter((e) => e.actif && e.location_type !== 'defectueux');
  if (actifs.length === 0) {
    return roleLabel;
  }
  const ordered = [...actifs].sort((a, b) => {
    const aDef = a.est_defaut || a.id === user.emplacement_defaut_id ? 1 : 0;
    const bDef = b.est_defaut || b.id === user.emplacement_defaut_id ? 1 : 0;
    return bDef - aDef;
  });
  const primary = ordered[0].nom;
  const rest = ordered.length - 1;
  if (rest === 0) return `${roleLabel} · ${primary}`;
  return `${roleLabel} · ${primary} et ${rest} autre${rest > 1 ? 's' : ''}`;
}
