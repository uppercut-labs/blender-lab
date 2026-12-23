import assert from 'node:assert/strict';
import test from 'node:test';
import { readCappyResult, sessionState } from '../cappy-result.mjs';

test('a Cappy result is read from kind, and from the ok of 1.x', () => {
  const data = { session: { state: { kind: 'completed' } } };
  assert.deepEqual(readCappyResult(JSON.stringify({ schemaVersion: 2, kind: 'succeeded', data })), { kind: 'succeeded', data, error: undefined });
  const error = { code: 'ADAPTER_CONNECT_TIMEOUT' };
  assert.equal(readCappyResult(JSON.stringify({ schemaVersion: 2, kind: 'failed', error })).kind, 'failed');
  assert.equal(readCappyResult(JSON.stringify({ schemaVersion: 1, ok: true, data })).kind, 'succeeded');
  assert.equal(readCappyResult(JSON.stringify({ schemaVersion: 1, ok: false, error })).kind, 'failed');
});

test('output that is not a Cappy result is refused', () => {
  for (const text of ['', 'null', '{}', '{"kind":"done"}', '{"ok":"yes"}']) assert.throws(() => readCappyResult(text));
});

test('the state of a session is read from both session forms', () => {
  assert.equal(sessionState({ schemaVersion: 2, state: { kind: 'completed' } }), 'completed');
  assert.equal(sessionState({ schemaVersion: 1, status: 'failed' }), 'failed');
  assert.equal(sessionState(undefined), undefined);
});
