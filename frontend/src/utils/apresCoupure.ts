import { attendreReseau } from '@/hooks/useNetworkStatus';
import { issueIncertaine } from './errors';

/**
 * Lot 29-B : après une coupure, relire l'état pour savoir si le geste est
 * passé, au lieu de laisser le caissier deviner (et refaire).
 *
 * `lire` renvoie la trace du geste (la vente, le paiement, la session) ou
 * `null` si le serveur ne l'a pas. On attend d'abord le retour du réseau,
 * puis un court délai : si la coupure a eu lieu pendant que le serveur
 * travaillait, il doit avoir fini avant qu'on conclue « pas enregistré ».
 *
 * Résultat :
 *   - `{ etat: 'fait', valeur }` : le serveur a le geste ;
 *   - `{ etat: 'pas_fait' }` : le serveur répond et ne l'a pas — on peut refaire
 *     (avec la même clé anti-doublon, gardée par l'écran) ;
 *   - `{ etat: 'inconnu' }` : toujours pas de réseau — ne rien conclure.
 */
export type VerdictApresCoupure<T> = { etat: 'fait'; valeur: T } | { etat: 'pas_fait' } | { etat: 'inconnu' };

/** Réglages (modifiables par les tests). */
export const APRES_COUPURE = {
  /** Délai laissé au serveur pour finir une requête partie avant la coupure. */
  delaiMs: 1500,
  /** Attente du retour du réseau avant chaque lecture. */
  attenteReseauMs: 8000,
  essais: 3,
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function verifierApresCoupure<T>(lire: () => Promise<T | null>): Promise<VerdictApresCoupure<T>> {
  for (let essai = 0; essai < APRES_COUPURE.essais; essai++) {
    const revenu = await attendreReseau(APRES_COUPURE.attenteReseauMs);
    if (!revenu) continue;
    if (APRES_COUPURE.delaiMs > 0) await pause(APRES_COUPURE.delaiMs);
    try {
      const valeur = await lire();
      return valeur === null || valeur === undefined ? { etat: 'pas_fait' } : { etat: 'fait', valeur };
    } catch (err) {
      if (!issueIncertaine(err)) throw err;
    }
  }
  return { etat: 'inconnu' };
}
