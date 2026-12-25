// Stands in for Blender: takes its arguments, prints a line and does what STAND_IN_BLENDER says.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const option = name => process.argv[process.argv.indexOf(name) + 1];
const mode = process.env.STAND_IN_BLENDER ?? 'pass';
process.stdout.write('Building\n');
if (mode === 'hang') {
  process.on('SIGTERM', () => { process.stdout.write('Final Blender output\n', () => process.exit(1)); });
  setInterval(() => {}, 1000);
  writeFileSync(path.join(option('--output'), 'running'), '');
} else if (mode === 'fail') {
  process.stderr.write('Python: AssertionError\n');
  process.exitCode = 1;
} else if (mode !== 'no-evidence') {
  const value = Number(option('--value'));
  const labs = [{ id: option('--lab'), status: 'passed', value: mode === 'other-value' ? value + 1 : value }];
  writeFileSync(path.join(option('--output'), 'evidence.json'), JSON.stringify({ labs }));
}
