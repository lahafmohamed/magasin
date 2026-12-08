import { useSyncExternalStore } from 'react';

/**
 * Lot 29-B : état du réseau, partagé par toute l'application.
 *
 * Deux sources, parce que `navigator.onLine` ment dans un sens : il dit
 * « en ligne » sur un Wi-Fi sans internet. Donc :
 *   - les événements `online` / `offline` du navigateur ;
 *   - les requêtes elles-mêmes : l'intercepteur d'`api.ts` signale une requête
 *     restée sans réponse (`signalerEchecReseau`) et chaque réponse reçue
 *     (`signalerReponse`).
 *
 * Hors ligne, une sonde interroge `/api/health` toutes les 5 s (et dès
 * l'événement `online`) : la première réponse, quelle qu'elle soit, ramène
 * l'état « en ligne ». La sonde passe par `fetch`, pas par axios, pour ne pas
 * se signaler elle-même.
 */

const SONDE_MS = 5000;

let enLigne = typeof navigator === 'undefined' || navigator.onLine !== false;
const abonnes = new Set<() => void>();
let sonde: ReturnType<typeof setInterval> | null = null;
let ecoute = false;

function publier(valeur: boolean) {
  if (valeur === enLigne) return;
  enLigne = valeur;
  if (valeur) arreterSonde();
  else demarrerSonde();
  for (const abonne of abonnes) abonne();
}

async function sonder(): Promise<void> {
  if (typeof fetch !== 'function') return;
  try {
    // Seul NOTRE serveur compte : un portail Wi-Fi (page HTML en 200) ou une
    // passerelle en 502 ne ramènent pas « en ligne ».
    const reponse = await fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
    if (!reponse.ok) return;
    const corps = (await reponse.json()) as { status?: unknown } | null;
    if (corps?.status === 'ok') publier(true);
  } catch {
    /* toujours coupé, ou réponse qui n'est pas la nôtre */
  }
}

function demarrerSonde() {
  if (sonde !== null || typeof window === 'undefined') return;
  sonde = setInterval(() => void sonder(), SONDE_MS);
}

function arreterSonde() {
  if (sonde === null) return;
  clearInterval(sonde);
  sonde = null;
}

function ecouterNavigateur() {
  if (ecoute || typeof window === 'undefined') return;
  ecoute = true;
  window.addEventListener('offline', () => publier(false));
  // `online` veut seulement dire « une interface réseau est revenue » : on
  // vérifie auprès du serveur avant de rendre les boutons.
  window.addEventListener('online', () => void sonder());
}

/** Une requête est restée sans réponse (coupure, serveur injoignable). */
export function signalerEchecReseau(): void {
  publier(false);
}

/** Une réponse est arrivée (même un refus) : le serveur est joignable. */
export function signalerReponse(): void {
  publier(true);
}

export function estEnLigne(): boolean {
  return enLigne;
}

function abonner(rappel: () => void): () => void {
  ecouterNavigateur();
  abonnes.add(rappel);
  return () => {
    abonnes.delete(rappel);
  };
}

/**
 * Attend le retour du réseau, au plus `maxMs`. Résout `true` si le réseau est
 * revenu (ou n'était pas coupé), `false` à l'expiration du délai.
 */
export function attendreReseau(maxMs: number): Promise<boolean> {
  if (enLigne) return Promise.resolve(true);
  // Qui attend veut savoir tout de suite : sonde immédiate, sans attendre le tour suivant.
  void sonder();
  return new Promise((resolve) => {
    let fini = false;
    const terminer = (valeur: boolean) => {
      if (fini) return;
      fini = true;
      clearTimeout(minuteur);
      desabonner();
      resolve(valeur);
    };
    const desabonner = abonner(() => {
      if (enLigne) terminer(true);
    });
    const minuteur = setTimeout(() => terminer(enLigne), maxMs);
  });
}

/** `true` tant que le serveur répond ; `false` après une coupure, jusqu'à la première réponse. */
export function useNetworkStatus(): { online: boolean } {
  const online = useSyncExternalStore(abonner, estEnLigne, () => true);
  return { online };
}

/** Réservé aux tests : remet l'état de départ. */
export function reinitialiserReseauPourTests(valeur = true): void {
  arreterSonde();
  enLigne = valeur;
  for (const abonne of abonnes) abonne();
}
