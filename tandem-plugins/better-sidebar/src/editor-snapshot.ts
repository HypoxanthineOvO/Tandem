import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { SidebarError } from './wire.ts'

/** Metadata that must not change across a read or before an editor write. */
export function editorFileIdentity(info: BigIntStats): string {
  const { dev, ino, size, mode, uid, gid, nlink, mtimeNs, ctimeNs } = info
  return [dev, ino, size, mode, uid, gid, nlink, mtimeNs, ctimeNs].join(':')
}

/** Combine identity and raw bytes before encoding or newline normalization. */
export function editorVersion(info: BigIntStats, bytes: Uint8Array): string {
  return createHash('sha256').update(editorFileIdentity(info)).update('\0').update(bytes).digest('hex')
}

/** Read file metadata and bytes from the same descriptor. Oversized files only yield a preview head. */
export async function readEditorSnapshot(path: string, limit: number, headLimit: number): Promise<{
  info: BigIntStats
  bytes: Buffer
  complete: boolean
}> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) throw new SidebarError('fs-error', `"${path}" is not a regular file`)
    const complete = info.size <= BigInt(limit)
    const bytes = Buffer.alloc(complete ? Number(info.size) : headLimit)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (offset !== bytes.length || editorFileIdentity(info) !== editorFileIdentity(after)) {
      throw new SidebarError('fs-conflict', `"${path}" changed while it was being read`, 409)
    }
    return { info, bytes, complete }
  } finally {
    await handle.close()
  }
}
