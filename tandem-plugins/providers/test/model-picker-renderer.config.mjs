import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// This integration lane intentionally uses the host's source renderer and its
// test runtime, so a separately built or outdated lib cannot hide ABI drift.
// Run with the host checkout's Vitest; DSH_SOURCE_ROOT may override its location.
const require = createRequire(import.meta.url);
const nativeRoot = process.env.DSH_SOURCE_ROOT ?? resolve(dirname(require.resolve('@deepseek-ai/dsh-client-test-runtime/package.json')), '../../..');
const nativeRequire = createRequire(resolve(nativeRoot, 'package.json'));
const runtimeRequire = createRequire(resolve(nativeRoot, 'packages/test-support/client-runtime/package.json'));
const resolveDependency = name => { try { return nativeRequire.resolve(name); } catch { return runtimeRequire.resolve(name); } };
const ts = nativeRequire('typescript');
const parsed = ts.readConfigFile(resolve(nativeRoot, 'tsconfig.base.json'), ts.sys.readFile);
if (parsed.error) throw new Error('Could not read the DSH source aliases');
const aliases = Object.entries(parsed.config.compilerOptions.paths).map(([name, paths]) => ({
  find: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\*', '(.*)')}$`),
  replacement: resolve(nativeRoot, paths[0]).replace('*', '$1'),
}));
aliases.push({ find: /^vitest$/, replacement: resolve(dirname(nativeRequire.resolve('vitest/package.json')), 'dist/index.js') });
for (const name of ['@testing-library/react', 'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']) {
  aliases.push({ find: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), replacement: resolveDependency(name) });
}
const { standardDecoratorPlugin, vitestExecArgv } = await import(pathToFileURL(resolve(nativeRoot, 'vitest.shared.ts')).href);

export default {
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { fs: { allow: [nativeRoot, fileURLToPath(new URL('..', import.meta.url))] } },
  plugins: [standardDecoratorPlugin()],
  resolve: { alias: aliases },
  test: {
    pool: 'forks', maxWorkers: 1, execArgv: vitestExecArgv,
    include: [fileURLToPath(new URL('./model-picker-renderer.client.spec.tsx', import.meta.url)), fileURLToPath(new URL('./model-picker-instant.client.spec.tsx', import.meta.url))],
    setupFiles: [resolve(nativeRoot, 'scripts/test-dom-environment.ts')],
  },
};
