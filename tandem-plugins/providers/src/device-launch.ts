import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

/** Local SSH clients can read this private capability; it is never served over HTTP. */
export async function publishDeviceLaunch(path: string, url: string): Promise<() => Promise<void>> {
  if (!isAbsolute(path)) throw new Error('Device launch file must be an absolute path.');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw new Error('Device launch must use a loopback URL.');
  const owner = randomUUID();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${owner}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, owner, url, pid: process.pid }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
  return async () => {
    let current: { owner?: string };
    try { current = JSON.parse(await readFile(path, 'utf8')); } catch { return; }
    if (current.owner === owner) await unlink(path).catch(() => {});
  };
}
