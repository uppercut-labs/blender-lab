// @ts-check
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CappyAdapterError, ENDPOINT_ENV, failureCode, failureMessage, inlineReplay, ProcessExitError, ProcessSupervisor, runAdapter } from '@uppercut-labs/cappy-adapter';

/** @import { AdapterHandler, InlineReplay, Operation, OperationContext, OperationResult, ReplayHandoff, RunAdapterOptions, ScenarioDefinition } from '@uppercut-labs/cappy-adapter' */

/** @typedef {{ readonly format: string, readonly lab: string, readonly value: number }} Recipe */
/** @typedef {{ readonly output: string, readonly evidence: Readonly<Record<string, unknown>> }} LabResult */
/** @typedef {(recipe: Recipe, options: { readonly signal: AbortSignal }) => Promise<LabResult>} Runner */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECIPE_FORMAT = 'blender-lab-recipe-v1';
/** How much of Blender's output `blender.log` keeps, from the end. */
const LOG_CHARACTERS = 1_000_000;
/** Blender gets this long to exit by itself before it is forced. */
const GRACE_MS = 2000;

/** @type {readonly ScenarioDefinition[]} */
export const scenarios = [
  ['BL-016', 'Bake and material bridge'], ['BL-033', 'Geometry Nodes repeat machine'],
  ['BL-035', 'Typed node-group interface'], ['BL-036', 'Material graph migration'],
  ['BL-037', 'Drivers and constraint observatory'], ['BL-038', 'Inverse-kinematics reach desk'],
  ['BL-039', 'Pose asset library'], ['BL-040', 'Animation bake interchange'],
  ['BL-058', 'World environment forge'], ['BL-059', 'Procedural material spectrum'],
  ['BL-001', 'Silhouette Foundry'], ['BL-002', 'Pixel Surface Studio'],
  ['BL-003', 'Instance Conservatory'], ['BL-004', 'Motion Signal'],
  ['BL-005', 'Gravity Bench'], ['BL-006', 'Portable Artifact'],
  ['BL-007', 'Modular environment kit'], ['BL-008', 'Vertex shade composition'],
  ['BL-009', 'Gradient-card atmosphere'],
  ['BL-010', 'Rig and deformation desk'],
  ['BL-011', 'Action and NLA bench'],
  ['BL-012', 'Camera and staging lab'],
  ['BL-013', 'Geometry Nodes scatter'],
  ['BL-014', 'Geometry Nodes field inspector'],
  ['BL-015', 'UV and texel audit'],
  ['BL-019', 'Compositor bench'],
  ['BL-020', 'Lighting observatory'],
  ['BL-021', 'Asset-browser kit'],
  ['BL-022', 'Sprite-sheet camera'],
  ['BL-025', 'Topology surgery'],
  ['BL-026', 'Boolean assembly'],
  ['BL-027', 'Retopology projection desk'],
  ['BL-028', 'Mesh attribute contracts'],
  ['BL-029', 'Shape-key expression desk'],
  ['BL-030', 'Curve path and profile forge'],
  ['BL-031', 'Typography geometry desk'],
].map(([id, name]) => ({ id: id.toLowerCase(), name, parameters: { value: { type: 'number', minimum: 0.1, maximum: 2, default: 1 } }, requiredCapabilities: ['scenarios'] }));

/**
 * Checks a recipe and returns only the fields a recipe has.
 * @param {unknown} candidate
 * @returns {Recipe}
 */
export function validateRecipe(candidate) {
  const recipe = /** @type {Partial<Recipe> | null | undefined} */ (candidate);
  if (!recipe || recipe.format !== RECIPE_FORMAT || !scenarios.some(s => s.id.toUpperCase() === recipe.lab)) {
    throw new CappyAdapterError('INVALID_PARAMETERS', 'A recipe must name a supported Blender Lab lab');
  }
  if (typeof recipe.value !== 'number' || !Number.isFinite(recipe.value) || recipe.value < 0.1 || recipe.value > 2) {
    throw new CappyAdapterError('INVALID_PARAMETERS', 'value must be a finite number from 0.1 to 2');
  }
  return { format: recipe.format, lab: /** @type {string} */ (recipe.lab), value: recipe.value };
}

/**
 * The recipe in a replay whose digest the kit has already checked.
 * @param {Uint8Array} bytes
 * @param {ReplayHandoff} handoff
 * @returns {Recipe}
 */
export function decodeReplay(bytes, handoff) {
  if (handoff.kind !== 'inline' || handoff.format !== RECIPE_FORMAT) {
    throw new CappyAdapterError('REPLAY_UNSUPPORTED', 'Only inline Blender Lab recipe replays are supported');
  }
  try {
    return validateRecipe(JSON.parse(Buffer.from(bytes).toString('utf8')));
  } catch (error) {
    throw new CappyAdapterError('REPLAY_UNSUPPORTED', `The replay is not a Blender Lab recipe: ${failureMessage(error)}`);
  }
}

/**
 * @param {Recipe} recipe
 * @returns {InlineReplay}
 */
export function encodeReplay(recipe) {
  return inlineReplay(Buffer.from(JSON.stringify(validateRecipe(recipe))), RECIPE_FORMAT);
}

/**
 * Names the cause of a Blender process that did not finish well.
 * @param {Error} error
 * @param {{ readonly executable: string, readonly timeoutMs: number, readonly logPath: string }} run
 * @returns {CappyAdapterError}
 */
function blenderFailure(error, { executable, timeoutMs, logPath }) {
  const code = failureCode(error, 'BLENDER_SCENARIO_FAILED');
  // The kit keeps the operating system's own code on the cause.
  const systemCode = failureCode(error.cause, '');
  if (code === 'OPERATION_CANCELLED') return new CappyAdapterError(code, 'Blender scenario cancelled');
  if (code === 'OPERATION_TIMEOUT') return new CappyAdapterError('BLENDER_TIMEOUT', `Blender scenario exceeded ${timeoutMs / 1000} seconds`);
  if (systemCode === 'ENOENT') return new CappyAdapterError('BLENDER_NOT_FOUND', `Blender was not found at "${executable}"; set BLENDER_BIN to its executable`);
  if (systemCode === 'EACCES') return new CappyAdapterError('BLENDER_NOT_FOUND', `"${executable}" is not an executable; set BLENDER_BIN to Blender's`);
  return new CappyAdapterError('BLENDER_SCENARIO_FAILED', `Blender failed (${failureMessage(error)}); see ${logPath}`);
}

/**
 * Whether the evidence says that this lab passed with this value.
 * @param {any} evidence
 * @param {Recipe} recipe
 * @returns {boolean}
 */
function confirms(evidence, recipe) {
  const lab = evidence?.labs?.[0];
  return evidence?.labs?.length === 1 && lab.id === recipe.lab && lab.status === 'passed' && lab.value === recipe.value;
}

/**
 * Builds and verifies one lab in background Blender.
 * @param {Recipe} candidate
 * @param {{
 *   readonly outputRoot?: string,
 *   readonly signal?: AbortSignal,
 *   readonly executable?: string,
 *   readonly executableArgs?: readonly string[],
 *   readonly timeoutMs?: number,
 *   readonly supervisor?: ProcessSupervisor,
 * }} [options] `executableArgs` go before Blender's own, for a wrapper or a stand-in.
 * @returns {Promise<LabResult>}
 */
export async function runBlender(candidate, {
  outputRoot = path.join(root, 'build', 'cappy'), signal, executable = process.env.BLENDER_BIN || 'blender',
  executableArgs = [], timeoutMs = 120_000, supervisor = new ProcessSupervisor(),
} = {}) {
  const recipe = validateRecipe(candidate);
  signal?.throwIfAborted();
  const output = path.join(outputRoot, recipe.lab, crypto.randomUUID());
  await mkdir(output, { recursive: true });
  const args = [...executableArgs, '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', path.join(root, 'scripts', 'entry.py'), '--', '--action', 'scenario', '--lab', recipe.lab, '--output', output, '--value', String(recipe.value)];
  const logPath = path.join(output, 'blender.log');
  let blender = supervisor.start(executable, args, { cwd: root, ringChars: LOG_CHARACTERS, timeoutMs, graceMs: GRACE_MS, ...(signal === undefined ? {} : { signal }) });
  // Settles once the process has exited and its output has been read.
  const exit = await blender.exit;
  await writeFile(logPath, blender.output.toString());
  if (exit.error !== undefined || exit.code !== 0) {
    throw blenderFailure(exit.error ?? new ProcessExitError(executable, args, exit, blender.output), { executable, timeoutMs, logPath });
  }
  /** @type {any} */
  let evidence;
  try {
    evidence = JSON.parse(await readFile(path.join(output, 'evidence.json'), 'utf8'));
  } catch (error) {
    throw new CappyAdapterError('BLENDER_EVIDENCE_INVALID', `Blender left no readable evidence: ${failureMessage(error)}`);
  }
  if (!confirms(evidence, recipe)) throw new CappyAdapterError('BLENDER_EVIDENCE_INVALID', 'Blender evidence did not confirm this lab and parameter passed');
  return { output, evidence };
}

/**
 * Runs one recipe as a Cappy operation. Event times measure the background run, because no picture is presented.
 * @param {Recipe} recipe
 * @param {OperationContext} context
 * @param {Runner} runner
 * @returns {Promise<OperationResult>}
 */
async function execute(recipe, context, runner) {
  const { lab, value } = recipe;
  context.started();
  const start = performance.now();
  context.event('SCENARIO_STARTED', 0, recipe);
  const { evidence, output } = await runner(recipe, { signal: context.signal });
  context.event('SCENARIO_VERIFIED', performance.now() - start, { lab, value });
  return { result: { lab, value, evidence, output, captured: false }, replay: encodeReplay(recipe) };
}

function stopEarly() {
  throw new CappyAdapterError('EARLY_STOP', 'Scenario stopped before Blender verification completed');
}

/** @param {Readonly<Record<string, unknown>> | undefined} presentation */
function refusePresentation(presentation) {
  if (Object.keys(presentation ?? {}).length) {
    throw new CappyAdapterError('UNSUPPORTED_PRESENTATION', 'Presentation overrides are not supported by this background adapter');
  }
}

/**
 * What the kit needs to run this adapter.
 * @param {{ readonly runner: Runner, readonly recordingLab?: string, readonly recordingValue?: number }} options
 * @returns {RunAdapterOptions}
 */
export function adapterOptions({ runner, recordingLab = process.env.BLENDER_LAB_SCENARIO || 'BL-001', recordingValue = Number(process.env.BLENDER_LAB_VALUE || 1) }) {
  /**
   * @param {Recipe} recipe
   * @returns {Operation}
   */
  function operation(recipe) {
    return { start: context => execute(recipe, context, runner), stop: stopEarly };
  }
  /** @type {AdapterHandler} */
  const handler = {
    prepareScenario({ scenario, parameters, presentation }) {
      refusePresentation(presentation);
      const unknown = Object.keys(parameters).find(key => key !== 'value');
      if (unknown !== undefined) throw new CappyAdapterError('INVALID_PARAMETERS', `Unknown scenario parameter: ${unknown}`);
      return operation(validateRecipe({ format: RECIPE_FORMAT, lab: scenario.id.toUpperCase(), value: parameters.value ?? 1 }));
    },
    prepareReplay({ bytes, handoff, presentation }) {
      refusePresentation(presentation);
      return operation(decodeReplay(bytes, handoff));
    },
    startRecording(_request, context) {
      const recipe = validateRecipe({ format: RECIPE_FORMAT, lab: recordingLab, value: recordingValue });
      // The recording completes by itself. Returning at once lets a stop that comes earlier reach `stopEarly`.
      execute(recipe, context, runner).then(
        ({ result, replay }) => context.completed(result, replay),
        error => context.failed(failureCode(error, 'RECORD_FAILED'), failureMessage(error)),
      );
      return { stop: stopEarly };
    },
  };
  return {
    adapter: { name: 'blender-lab-cappy', version: '0.1.0' },
    game: { id: 'blender-lab', name: 'Blender Lab' },
    build: 'recipe-v1',
    capabilities: ['scenarios', 'freeform_recording', 'replay'],
    scenarios,
    handler,
  };
}

/**
 * Cappy always listens on this computer, so an endpoint anywhere else is refused before the session token is sent.
 * @param {string} endpoint
 * @returns {void}
 */
export function requireLoopback(endpoint) {
  const url = URL.parse(endpoint);
  if (url?.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new CappyAdapterError('ENDPOINT_REFUSED', `${ENDPOINT_ENV} must be a loopback ws:// URL`);
  }
}

/** @returns {Promise<number>} */
async function main() {
  const endpoint = process.env[ENDPOINT_ENV];
  try {
    if (endpoint) requireLoopback(endpoint);
  } catch (error) {
    console.error(`blender-lab-cappy: ${failureMessage(error)}`);
    return 2;
  }
  let supervisor = new ProcessSupervisor();
  return runAdapter({ ...adapterOptions({ runner: (recipe, { signal }) => runBlender(recipe, { signal, supervisor }) }), supervisor });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
