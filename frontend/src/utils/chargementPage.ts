/**
 * Lot 29-C — une page qui ne se charge pas.
 *
 * Les écrans sont chargés à la demande (React.lazy). Deux cas faisaient
 * tomber l'écran sur « Cette page a rencontré un problème… prévenez votre
 * administrateur » :
 *   - une nouvelle version a été déployée : les morceaux de l'ancienne n'existent
 *     plus sur le serveur ;
 *   - le réseau est coupé et la page n'avait jamais été ouverte.
 * Le premier se règle en rechargeant une fois (jamais en boucle, jamais pendant
 * une saisie en cours) ; le second se dit tel quel.
 */

const MORCEAU_INTROUVABLE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError|Loading chunk [\w-]+ failed/i;

/** Erreur d'un écran qui n'a pas pu être téléchargé. */
export function estEchecChargementPage(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && MORCEAU_INTROUVABLE.test(message);
}

const CLE_RECHARGEMENT = 'nolyx:rechargement-nouvelle-version';
/** Un seul rechargement automatique par minute : jamais de boucle. */
const DELAI_ENTRE_RECHARGEMENTS_MS = 60_000;

/**
 * Recharge la page une fois pour prendre la nouvelle version. Renvoie `false`
 * (sans recharger) si un rechargement automatique vient d'avoir lieu.
 */
export function rechargerUneFois(
  stockage: Pick<Storage, 'getItem' | 'setItem'> | undefined = typeof sessionStorage !== 'undefined' ? sessionStorage : undefined,
  recharger: () => void = () => window.location.reload(),
  maintenant: number = Date.now()
): boolean {
  try {
    const dernier = Number(stockage?.getItem(CLE_RECHARGEMENT) || 0);
    if (dernier && maintenant - dernier < DELAI_ENTRE_RECHARGEMENTS_MS) return false;
    stockage?.setItem(CLE_RECHARGEMENT, String(maintenant));
  } catch {
    /* stockage indisponible : on recharge quand même, une fois par affichage */
  }
  recharger();
  return true;
}

/** Saisies qu'un rechargement ferait perdre (vente comptoir avec un panier…). */
const saisies = new Set<string>();

export function signalerSaisieEnCours(id: string, enCours: boolean): void {
  if (enCours) saisies.add(id);
  else saisies.delete(id);
}

export function saisieEnCours(): boolean {
  return saisies.size > 0;
}

export function horsLigne(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}
