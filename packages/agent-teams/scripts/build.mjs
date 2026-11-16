import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
await mkdir('lib', { recursive: true })
await build({ entryPoints: ['src/index.ts'], outfile: 'lib/index.js', bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*', 'yaml', 'node:*'], sourcemap: true })
await build({ entryPoints: ['src/client/index.ts'], outfile: 'lib/client.js', bundle: true, platform: 'browser', format: 'cjs', minify: true, legalComments: 'none', target: 'es2022', external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui', '@deepseek-ai/dsh-client-connection', 'react', 'react/jsx-runtime'], banner: { js: 'window.__ModuleLoader__.load({id:"@tandem-dsh/agent-teams",factory:(require)=>{var module={exports:{}};var exports=module.exports;' }, footer: { js: 'return module.exports;}});' } })
console.log('Built Tandem Host and browser service.')
