import { logger } from './logger';

/**
 * Business errors carry an HTTP status so controllers can surface the
 * (French, user-facing) message without leaking internal errors: any error
 * WITHOUT a statusCode must be answered with a generic 500.
 */
export interface BusinessError extends Error {
  statusCode: number;
  code?: string;
  /** Champs ajoutés tels quels à la réponse (ex. `inventaire_id` pour un lien). */
  details?: Record<string, unknown>;
}

export function businessError(
  statusCode: number,
  message: string,
  code?: string,
  details?: Record<string, unknown>
): BusinessError {
  const err = new Error(message) as BusinessError;
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Lot 08-A : une transaction d'argent annulée par PostgreSQL pour
 * interblocage (40P01) ou sérialisation (40001) n'a rien écrit : elle est
 * rejouée une fois. Si elle échoue encore, l'utilisateur lit « réessayez »
 * (409), jamais une erreur 500.
 */
export async function rejouerSurInterblocage<T>(operation: () => Promise<T>): Promise<T> {
  const interblocage = (e: unknown) => ['40P01', '40001'].includes((e as { code?: string })?.code ?? '');
  try {
    return await operation();
  } catch (premier) {
    if (!interblocage(premier)) throw premier;
    try {
      return await operation();
    } catch (second) {
      if (!interblocage(second)) throw second;
      throw businessError(409, 'Plusieurs encaissements au même moment : réessayez dans un instant.', 'INTERBLOCAGE');
    }
  }
}

/** HTTP status carried by the error, or null when it is not a business error. */
export function businessStatusOf(error: unknown): number | null {
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) return status;
  // Lot 03-B : une fonction SQL qui refuse en français (SQLSTATE HK4xx, comme
  // les montants en centimes de la migration 130) est une erreur métier — le
  // statut HTTP est dans le code — et non une panne (500).
  const code = (error as { code?: unknown })?.code;
  const match = typeof code === 'string' ? /^HK(4\d\d)$/.exec(code) : null;
  return match ? Number(match[1]) : null;
}

interface ErrorResponder {
  status(code: number): { json(body: unknown): unknown };
}

/**
 * Send an error to the client without leaking internals. A business error
 * (one carrying a 4xx `statusCode`) surfaces its French, user-facing message;
 * any other error — including raw `pg` errors whose text exposes table names,
 * constraint identifiers and SQL — is logged server-side and answered with a
 * generic 500, never echoed back.
 */
export function respondWithError(
  res: ErrorResponder,
  error: unknown,
  logContext: string,
  fallbackMessage = 'Erreur interne du serveur'
): void {
  const status = businessStatusOf(error);
  if (status) {
    // Le code métier et les détails (lot 12-B : `a_recompter`) suivent le
    // message : l'écran réagit au code, jamais au texte.
    const { code, details } = error as BusinessError;
    res.status(status).json({
      success: false,
      error: (error as Error).message,
      ...(code ? { code } : {}),
      ...(details ?? {}),
    });
    return;
  }
  logger.error({ err: error }, logContext);
  res.status(500).json({ success: false, error: fallbackMessage });
}
