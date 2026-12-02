import { pathToFileURL } from 'node:url';

/** Node-test loader: redirect plugin React imports to the host renderer's copy and empty CSS modules. */
const reactRoot = process.env.VSP_TEST_REACT_ROOT;
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives' || specifier === '@deepseek-ai/dsh-client-ui-primitives/client') {
    return nextResolve(new URL('../../../packages/client/ui-primitives/src/client/index.ts', import.meta.url).href, context);
  }
  if (reactRoot && (specifier === 'react' || specifier.startsWith('react/'))) {
    const suffix = specifier === 'react' ? '/index.js' : `/${specifier.slice('react/'.length)}.js`;
    return { url: pathToFileURL(reactRoot + suffix).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (new URL(url).pathname.endsWith('.module.css')) return { format: 'module', shortCircuit: true, source: 'export default new Proxy({}, { get: (_target, key) => String(key) })' };
  if (new URL(url).pathname.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default ""' };
  return nextLoad(url, context);
}
