// Writes schema/roboserver.config.schema.json from the spec. Run by the root `build` script.
// With --check, exits 1 if the file on disk is out of date instead of writing it.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfigJsonSchema } from './schema.js';

const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../schema/roboserver.config.schema.json');
const text = `${JSON.stringify(buildConfigJsonSchema(), null, 2)}\n`;

if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '');
  if (current !== text) {
    console.error(`${target} is out of date. Run npm run build.`);
    process.exit(1);
  }
} else {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}
