import { buildClient } from './build-client.mjs';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

await mkdir('lib', { recursive: true });
await copyFile('src/cpa-capacity.py', 'lib/cpa-capacity.py');
await build({ entryPoints: ['src/index.ts', 'src/source-health-worker.ts'], outdir: 'lib', bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', sourcemap: true });
await build({ entryPoints: ['scripts/check-cpa-inventory.mjs'], outfile: 'lib/check-cpa-inventory.mjs', bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', sourcemap: true });
await build({ entryPoints: ['src/routing-migration.ts'], outfile: 'lib/routing-migration.js', bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', sourcemap: true });
await buildClient();
const css = await readFile('src/client/styles.css', 'utf8');
await writeFile('lib/style.txt', css);
console.log('Built Tandem Providers host and browser modules.');
