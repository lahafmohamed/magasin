import { Client } from 'pg';

/**
 * Compte les requêtes SQL envoyées pendant un geste (nuit 2026-12-11, W2).
 *
 * `pool.query` et chaque `client.query` d'une transaction passent tous par
 * `Client.prototype.query` de `pg` : on l'enveloppe le temps du geste, puis on
 * le rend. BEGIN, COMMIT et les requêtes des triggers ne comptent pas de la
 * même façon : BEGIN et COMMIT sont des requêtes envoyées (comptées), ce que
 * font les triggers reste côté serveur (non compté). Les fichiers de test
 * tournent l'un après l'autre (`fileParallelism: false`) : rien d'autre
 * n'envoie de requête pendant la mesure.
 */
export interface Mesure<T> {
  resultat: T;
  requetes: number;
  /** Les 80 premiers caractères de chaque requête, dans l'ordre. */
  detail: string[];
}

export async function compterRequetes<T>(geste: () => Promise<T>): Promise<Mesure<T>> {
  const proto = Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const origine = proto.query;
  const detail: string[] = [];
  proto.query = function (this: unknown, ...args: unknown[]) {
    const premier = args[0] as string | { text?: string } | undefined;
    const texte = typeof premier === 'string' ? premier : premier?.text ?? '';
    detail.push(texte.replace(/\s+/g, ' ').trim().slice(0, 80));
    return origine.apply(this, args);
  };
  try {
    const resultat = await geste();
    return { resultat, requetes: detail.length, detail };
  } finally {
    proto.query = origine;
  }
}
