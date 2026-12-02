export interface FileTarget { path: string; line?: number }

// Keep ambiguous code tokens inert unless they use a familiar suffix or filename.
const extensionlessNames = new Set(['Makefile', 'Dockerfile', 'Containerfile', 'Gemfile', 'Rakefile', 'Jenkinsfile', 'LICENSE', 'COPYING']);
const basenameSuffixes = new Set('mp4 webm mov mkv avi m4v mp3 wav ogg opus flac m4a aac png jpg jpeg gif webp avif svg bmp ico tif tiff md mdx markdown txt pdf html htm css js jsx ts tsx py ipynb json jsonl yaml yml toml xml csv tsv sh bash c cpp h hpp rs go java kt sql vue svelte log zip gz tar'.split(' '));
const commandPrefix = /^(?:sudo|env|cd|ls|cat|cp|mv|rm|mkdir|touch|chmod|chown|find|rg|grep|git|npm|npx|pnpm|yarn|make|node|python\d*|pip\d*|uv|bash|sh|zsh|ffmpeg|curl|wget|echo|printf|open)\s/iu;

/** Parse a complete inline-code token, never an embedded path in a command. */
export function parseInlineFile(value: string): FileTarget | undefined {
  if (!value || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  if (value.startsWith('~') || /^[\\/]{2}/u.test(value) || commandPrefix.test(value)) return undefined;
  if (/[`<>|;&=$*]/u.test(value) || value.includes('?')) return undefined;
  const fragment = value.indexOf('#');
  let destination = fragment < 0 ? value : value.slice(0, fragment);
  let line: number | undefined;
  if (fragment >= 0) {
    const match = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(value.slice(fragment + 1));
    if (!match) return undefined;
    line = Number(match[1]);
    const end = match[2] === undefined ? line : Number(match[2]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(end) || end < line) return undefined;
  } else {
    const match = /:([1-9]\d*)(?::([1-9]\d*))?$/u.exec(destination);
    if (match) {
      line = Number(match[1]);
      if (!Number.isSafeInteger(line) || (match[2] && !Number.isSafeInteger(Number(match[2])))) return undefined;
      destination = destination.slice(0, match.index);
    }
  }
  if (/^[a-z][a-z\d+.-]*:/iu.test(destination) && !/^[a-z]:[\\/]/iu.test(destination)) return undefined;
  const parts = destination.split(/[\\/]/u);
  const basename = parts.at(-1) ?? '';
  const suffix = /\.([a-z\d]{1,12})$/iu.exec(basename)?.[1]?.toLowerCase();
  if (!extensionlessNames.has(basename) && (!suffix || (parts.length === 1 && !basenameSuffixes.has(suffix)))) return undefined;
  return line === undefined ? { path: destination } : { path: destination, line };
}

/** Session-scoped native address; no filename search across workspaces. */
export function fileResource(sessionId: string, path: string): string {
  const encode = (part: string) => encodeURIComponent(part).replace(/%3A/giu, ':');
  const normalized = path.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '');
  return `dsh-resource://file/session/${encode(sessionId)}/${normalized.split('/').map(encode).join('/')}`;
}
