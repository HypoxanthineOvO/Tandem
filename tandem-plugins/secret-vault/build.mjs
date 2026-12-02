import { build } from 'esbuild'
await build({
  entryPoints: { index: 'src/index.ts', contract: 'src/contract/index.ts', private: 'src/contract/private.ts', modules: 'src/contract/modules.ts', fake: 'src/store/fake.ts' },
  outdir: 'lib', bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24', sourcemap: true,
})
await build({
  entryPoints: ['src/client/index.tsx'], outfile: 'lib/client.js', bundle: true,
  packages: 'external', platform: 'browser', format: 'cjs', target: 'es2022', sourcemap: true,
  banner: { js: 'window.__ModuleLoader__.load({id:"dsh-secret-vault",factory:(require)=>{var module={exports:{}};var exports=module.exports;' },
  footer: { js: 'return module.exports;}});' },
})
// The browser bundle may only request modules the Web shell seeds (packages/client/web/src/platform.ts PLATFORM_MODULES).
const { readFileSync } = await import('node:fs')
const shellModules = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', 'zod', '@tanstack/react-virtual', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit'])
const unseeded = [...new Set([...readFileSync('lib/client.js', 'utf8').matchAll(/require\("([^"./][^"]*)"\)/g)].map(m => m[1]))].filter(m => !shellModules.has(m))
if (unseeded.length) throw new Error(`lib/client.js requests modules the Web shell does not provide: ${unseeded.join(', ')}`)
console.log('Built external secret-vault host, client, contracts and fake adapter')
