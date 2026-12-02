import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ParserError } from './quota-parsers/common.js';

const MAX_BYTES = 16 * 1024;

export async function readCodexPoolSnapshotFile(path: string | undefined, signal: AbortSignal): Promise<unknown> {
  if (!path || !isAbsolute(path)) throw new ParserError('not-configured');
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new ParserError('schema-mismatch');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return JSON.parse(buffer.toString('utf8', 0, offset));
  } finally {
    await file.close();
  }
}
