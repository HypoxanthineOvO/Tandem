'use strict';

const WORKSPACE_PLUGINS = new Set([
  'tandem-providers',
  'dsh-hypo-collaboration',
  'dsh-better-sidebar',
  'dsh-hypo-audio-preview',
  'dsh-video-preview',
  'dsh-workspace-file-links',
  'dsh-secret-vault',
  'dsh-hypo-network-transport',
]);

function normalizeSection(deps) {
  if (!deps || typeof deps !== 'object') return;
  for (const name of Object.keys(deps)) {
    if (name === '@deepseek-ai/cordis' || name === '@deepseek-ai/schemastery' || name === '@deepseek-ai/cosmokit') {
      deps[name] = 'workspace:~';
    } else if (name.startsWith('@deepseek-ai/dsh-') || name.startsWith('@deepseek-ai/cordis-')) {
      deps[name] = 'workspace:*';
    } else if (WORKSPACE_PLUGINS.has(name)) {
      deps[name] = 'workspace:*';
    } else if (name === 'react' || name === 'react-dom') {
      deps[name] = '^19.3.1';
    } else if (name === '@types/react') {
      deps[name] = '~19.3.2';
    } else if (name === '@types/react-dom') {
      deps[name] = '~19.3.0';
    } else if (name === 'typescript') {
      deps[name] = '^6.0.3';
    } else if (name === 'vitest') {
      deps[name] = '^4.1.11';
    } else if (name === 'jsdom') {
      deps[name] = '^29.1.1';
    }
  }
}

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (!WORKSPACE_PLUGINS.has(pkg.name)) return pkg;
      normalizeSection(pkg.dependencies);
      normalizeSection(pkg.peerDependencies);
      normalizeSection(pkg.devDependencies);
      if (pkg.dsh?.engines?.dsh) {
        pkg.dsh.engines.dsh = '0.2.3-alpha.3';
      }
      return pkg;
    },
  },
};
