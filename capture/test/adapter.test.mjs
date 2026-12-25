import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CappyAdapter, readReplayHandoff } from '@uppercut-labs/cappy-adapter';
import { adapterOptions, decodeReplay, encodeReplay, requireLoopback, runBlender, scenarios, validateRecipe } from '../adapter.mjs';

const recipe = { format: 'blender-lab-recipe-v1', lab: 'BL-001', value: 1.25 };
const standIn = { executable: process.execPath, executableArgs: [fileURLToPath(new URL('stand-in-blender.mjs', import.meta.url))] };
const passes = async received => ({ output: 'test-only', evidence: { lab: received.lab, passed: true } });

async function decode(handoff) { return decodeReplay(await readReplayHandoff(handoff), handoff); }

test('all implemented recipes, numeric parameter validation and digest verification', async () => {
  const catalog = JSON.parse(await readFile(new URL('../../catalog.json', import.meta.url), 'utf8'));
  assert.deepEqual(new Set(scenarios.map(s => s.id.toUpperCase())),
    new Set(catalog.experiments.filter(entry => entry.implementation === 'implemented').map(entry => entry.id)));
  for (const lab of scenarios) assert.equal(validateRecipe({ ...recipe, lab: lab.id.toUpperCase() }).lab, lab.id.toUpperCase());
  for (const value of [NaN, Infinity, '1', 0, 2.1, 4]) assert.throws(() => validateRecipe({ ...recipe, value }));
  for (const value of [0.1, 2]) assert.equal(validateRecipe({ ...recipe, value }).value, value);
  assert.equal(scenarios.every(s => s.parameters.value.maximum === 2), true);
  assert.throws(() => validateRecipe({ ...recipe, lab: '../not-a-lab' }));
  assert.deepEqual(await decode(encodeReplay(recipe)), recipe);
  await assert.rejects(decode({ ...encodeReplay(recipe), sha256: '0'.repeat(64) }), { code: 'REPLAY_CORRUPT' });
});

test('the replay format has not changed', () => {
  // The bytes and digest an earlier version of this adapter stored for this recipe.
  assert.deepEqual(encodeReplay(recipe), {
    kind: 'inline', encoding: 'base64', format: 'blender-lab-recipe-v1',
    data: Buffer.from('{"format":"blender-lab-recipe-v1","lab":"BL-001","value":1.25}').toString('base64'),
    sha256: 'b3de61074b68320035616da4ef04c93eb558e65b680b2be52adb4f1dba2fb586',
  });
});

test('only a loopback endpoint is accepted', () => {
  for (const endpoint of ['ws://127.0.0.1:47100', 'ws://localhost:47100/x', 'ws://[::1]:47100']) requireLoopback(endpoint);
  for (const endpoint of ['ws://example.com:47100', 'wss://127.0.0.1:1', 'ws://user:pass@127.0.0.1:1', 'nonsense']) {
    assert.throws(() => requireLoopback(endpoint), { code: 'ENDPOINT_REFUSED' });
  }
});

async function outputFolder(t) {
  const outputRoot = await mkdtemp(path.join(os.tmpdir(), 'blender-lab-cappy-test-'));
  t.after(() => rm(outputRoot, { recursive: true, force: true }));
  return outputRoot;
}

async function readLog(outputRoot) {
  const [id] = await readdir(path.join(outputRoot, recipe.lab));
  return readFile(path.join(outputRoot, recipe.lab, id, 'blender.log'), 'utf8');
}

function standInMode(t, mode) {
  process.env.STAND_IN_BLENDER = mode;
  t.after(() => { delete process.env.STAND_IN_BLENDER; });
}

test('Blender runner rejects invalid recipes and already cancelled work before launch', async t => {
  const outputRoot = await outputFolder(t);
  await assert.rejects(runBlender({ ...recipe, value: 2.1 }, { ...standIn, outputRoot }), /0.1 to 2/);
  await assert.rejects(runBlender({ ...recipe, lab: '../escape' }, { ...standIn, outputRoot }), /supported/);
  await assert.rejects(runBlender(recipe, { ...standIn, outputRoot, signal: AbortSignal.abort() }));
  assert.deepEqual(await readdir(outputRoot), []);
});

test('a passing Blender run returns its evidence and keeps its log', async t => {
  const outputRoot = await outputFolder(t);
  const { evidence } = await runBlender(recipe, { ...standIn, outputRoot });
  assert.deepEqual(evidence.labs, [{ id: 'BL-001', status: 'passed', value: 1.25 }]);
  assert.equal(await readLog(outputRoot), 'Building\n');
});

test('Blender cancellation waits for the process to end and writes its final output', { skip: process.platform === 'win32' }, async t => {
  standInMode(t, 'hang');
  const outputRoot = await outputFolder(t);
  const abort = new AbortController();
  const task = runBlender(recipe, { ...standIn, outputRoot, signal: abort.signal });
  const isRunning = async () => (await readdir(outputRoot, { recursive: true })).some(name => name.endsWith('running'));
  while (!await isRunning()) await new Promise(done => setTimeout(done, 20));
  abort.abort();
  await assert.rejects(task, { code: 'OPERATION_CANCELLED' });
  assert.equal(await readLog(outputRoot), 'Building\nFinal Blender output\n');
});

test('each cause of a failed Blender run has its own code', async t => {
  const outputRoot = await outputFolder(t);
  const run = (mode, options) => { standInMode(t, mode); return runBlender(recipe, { ...standIn, outputRoot, ...options }); };
  await assert.rejects(run('hang', { timeoutMs: 300 }), { code: 'BLENDER_TIMEOUT', message: /exceeded 0.3 seconds/ });
  await assert.rejects(run('fail'), { code: 'BLENDER_SCENARIO_FAILED', message: /AssertionError.*blender\.log/ });
  await assert.rejects(run('no-evidence'), { code: 'BLENDER_EVIDENCE_INVALID' });
  await assert.rejects(run('other-value'), { code: 'BLENDER_EVIDENCE_INVALID' });
  await assert.rejects(run('pass', { executable: path.join(outputRoot, 'no-blender') }), { code: 'BLENDER_NOT_FOUND', message: /BLENDER_BIN/ });
});

/** The controller's end of the adapter's socket. */
class FakeSocket extends EventTarget {
  static last;
  readyState = 1;
  messages = [];
  waiters = [];
  constructor() {
    super();
    FakeSocket.last = this;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(text) {
    const message = JSON.parse(text);
    this.messages.push(message);
    for (const waiter of [...this.waiters]) if (waiter.match(message)) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.resolve(message); }
  }
  say(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  wait(type, op) {
    const match = m => m.type === type && (op === undefined || m.op === op);
    const prior = this.messages.find(match);
    if (prior) return Promise.resolve(prior);
    return new Promise((resolve, reject) => {
      this.waiters.push({ match, resolve });
      setTimeout(() => reject(new Error(`Timed out waiting for ${type}; received ${this.messages.map(m => m.type).join(', ')}`)), 3000).unref();
    });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

async function connect(t, runner, recording = {}) {
  const adapter = new CappyAdapter({ ...adapterOptions({ runner, ...recording }), endpoint: 'ws://127.0.0.1:1', token: 't'.repeat(32), WebSocket: FakeSocket });
  const connected = adapter.connect();
  const cappy = FakeSocket.last;
  t.after(async () => { adapter.close(); await adapter.closed; });
  const hello = await cappy.wait('hello');
  assert.deepEqual(hello.adapter, { name: 'blender-lab-cappy', version: '0.1.0' });
  assert.equal(hello.build, 'recipe-v1');
  assert.deepEqual(hello.capabilities, ['scenarios', 'freeform_recording', 'replay']);
  cappy.say({ type: 'welcome', protocol: 1, controller: { name: 'test', version: '0.1.0' } });
  await connected;
  return cappy;
}

test('immediate post-welcome preparation, heartbeat, scenario and hashed replay', async t => {
  const recipes = [];
  const cappy = await connect(t, async received => { recipes.push(received); return passes(received); });
  cappy.say({ type: 'prepare_scenario', op: 'op1', scenario: recipe.lab.toLowerCase(), parameters: { value: recipe.value } });
  await cappy.wait('ready', 'op1');
  cappy.say({ type: 'ping', nonce: 'alive' });
  assert.equal((await cappy.wait('pong')).nonce, 'alive');
  cappy.say({ type: 'start', op: 'op1' });
  const completed = await cappy.wait('completed', 'op1');
  assert.deepEqual(await decode(completed.replay), recipe);
  assert.equal(completed.result.captured, false);
  assert.deepEqual(cappy.messages.filter(m => m.type === 'event').map(m => m.event), ['SCENARIO_STARTED', 'SCENARIO_VERIFIED']);
  cappy.say({ type: 'prepare_replay', op: 'op2', replay: completed.replay });
  await cappy.wait('ready', 'op2');
  cappy.say({ type: 'start', op: 'op2' });
  await cappy.wait('completed', 'op2');
  assert.deepEqual(recipes, [recipe, recipe]);
});

test('each request the adapter refuses has its own code', async t => {
  const cappy = await connect(t, passes, { recordingLab: 'BL-999' });
  const refusals = {
    INVALID_PARAMETERS: { type: 'prepare_scenario', scenario: 'bl-001', parameters: { secretPath: 'no' } },
    SCENARIO_NOT_FOUND: { type: 'prepare_scenario', scenario: 'bl-999', parameters: {} },
    UNSUPPORTED_PRESENTATION: { type: 'prepare_scenario', scenario: 'bl-001', parameters: {}, presentation: { timeScale: 0.5 } },
    REPLAY_CORRUPT: { type: 'prepare_replay', replay: { ...encodeReplay(recipe), sha256: '0'.repeat(64) } },
    REPLAY_UNSUPPORTED: { type: 'prepare_replay', replay: { ...encodeReplay(recipe), format: 'other' } },
  };
  for (const [code, message] of Object.entries(refusals)) {
    cappy.say({ ...message, op: code });
    assert.equal((await cappy.wait('failed', code)).code, code);
  }
  cappy.say({ type: 'record_start', op: 'record' });
  assert.equal((await cappy.wait('failed', 'record')).code, 'INVALID_PARAMETERS');
});

test('a failed Blender runner cannot count as success', async t => {
  const cappy = await connect(t, async () => { throw Object.assign(new Error('Blender check failed'), { code: 'BLENDER_SCENARIO_FAILED' }); });
  cappy.say({ type: 'prepare_scenario', op: 'fail', scenario: 'bl-001', parameters: {} });
  await cappy.wait('ready', 'fail');
  cappy.say({ type: 'start', op: 'fail' });
  assert.equal((await cappy.wait('failed', 'fail')).code, 'BLENDER_SCENARIO_FAILED');
  assert.equal(cappy.messages.some(m => m.type === 'completed'), false);
});

test('an error message from Cappy ends neither the operation nor the connection', async t => {
  const cappy = await connect(t, passes);
  cappy.say({ type: 'prepare_scenario', op: 'op', scenario: 'bl-001', parameters: {} });
  await cappy.wait('ready', 'op');
  cappy.say({ type: 'error', code: 'PROTOCOL_OUT_OF_STATE', message: 'late', op: 'earlier' });
  cappy.say({ type: 'start', op: 'op' });
  await cappy.wait('completed', 'op');
  assert.equal(cappy.readyState, 1);
});

test('scripted recording completes with recipe and cancellation suppresses completion', async t => {
  let resolve, signal;
  const cappy = await connect(t, (_recipe, options) => { signal = options.signal; return new Promise(done => { resolve = done; }); });
  cappy.say({ type: 'record_start', op: 'record' });
  await cappy.wait('started', 'record');
  resolve({ output: 'test-only', evidence: { passed: true } });
  const recording = await cappy.wait('completed', 'record');
  assert.equal((await decode(recording.replay)).lab, 'BL-001');
  cappy.say({ type: 'prepare_scenario', op: 'cancelled', scenario: 'bl-002', parameters: {} });
  await cappy.wait('ready', 'cancelled');
  cappy.say({ type: 'start', op: 'cancelled' });
  await cappy.wait('started', 'cancelled');
  assert.equal(signal.aborted, false);
  cappy.say({ type: 'cancel', op: 'cancelled' });
  assert.equal(signal.aborted, true);
  resolve({ output: 'test-only', evidence: { passed: true } });
  await new Promise(done => setTimeout(done, 20));
  assert.equal(cappy.messages.some(m => m.type === 'completed' && m.op === 'cancelled'), false);
});

test('stopping a recording before Blender has verified it fails the recording', async t => {
  const cappy = await connect(t, (_recipe, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  cappy.say({ type: 'record_start', op: 'record' });
  await cappy.wait('started', 'record');
  cappy.say({ type: 'stop', op: 'record' });
  assert.equal((await cappy.wait('failed', 'record')).code, 'EARLY_STOP');
});
