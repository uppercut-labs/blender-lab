// @ts-check

/**
 * One JSON result of the Cappy command line.
 * @typedef {{ readonly kind: 'succeeded' | 'failed', readonly data: any, readonly error: unknown }} CappyResult
 */

/**
 * Reads the result a Cappy command prints with `--json`. Cappy 2.0 says how it ended in `kind`; 1.x said it in `ok`.
 * @param {string} text
 * @returns {CappyResult}
 */
export function readCappyResult(text) {
  const envelope = JSON.parse(text);
  const kind = typeof envelope?.ok === 'boolean' ? (envelope.ok ? 'succeeded' : 'failed') : envelope?.kind;
  if (kind !== 'succeeded' && kind !== 'failed') throw new Error('Cappy returned a result that says neither succeeded nor failed');
  return { kind, data: envelope.data, error: envelope.error };
}

/**
 * How a session ended: `state.kind` in Cappy 2.0, `status` in 1.x.
 * @param {any} session
 * @returns {string | undefined}
 */
export function sessionState(session) {
  return session?.state?.kind ?? session?.status;
}
