/** Build the plugin with host primitives shared and native Tool CSS scoped to plugin lifetime. */
import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';

export async function buildClient(outfile = 'lib/client.js') {
  const options = {
    entryPoints: ['src/client/index.tsx'], outfile, bundle: true,
    platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic',
    tsconfigRaw: {},
    loader: { '.module.css': 'local-css', '.css': 'text' },
    external: ['react', 'react/jsx-runtime', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-ui-primitives'],
    define: { 'process.env.NODE_ENV': '"production"', __VSP_NATIVE_TOOL_CSS__: '""' },
    banner: { js: 'window.__ModuleLoader__.load({id:"tandem-providers",factory:(require)=>{var module={exports:{}};var exports=module.exports;' },
    footer: { js: 'return module.exports;}});' }, write: false,
  };
  const styles = await build(options);
  const css = styles.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
  const result = await build({ ...options, define: { ...options.define, __VSP_NATIVE_TOOL_CSS__: JSON.stringify(css) } });
  for (const file of result.outputFiles) if (file.path.endsWith('.js')) await writeFile(file.path, file.contents);
}
