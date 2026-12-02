import { stat } from 'node:fs/promises'

/** Check only file metadata; distinguish an absent database from an unreadable path. */
export async function databasePresence(path: string): Promise<'present' | 'missing' | 'unavailable'> {
  try { return (await stat(path)).isFile() ? 'present' : 'unavailable' }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' }
}
