import { describe, expect, it, onTestFinished } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { PassThrough } from 'node:stream'
import { spawnSubprocess, bindManagedProcess } from '../src/spawn.ts'
import type { SubprocessSpawnSpec, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'

const secret = 'FAKE_T3_STREAM_密钥/+/end'
const marker = '[redacted]'
const sanitizeText = (value: string) => value.replaceAll(secret, marker)
const make = () => ({
  sanitizeText,
  createStream() {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    return {
      push(chunk: Uint8Array): Uint8Array {
        pending = sanitizeText(pending + decoder.write(Buffer.from(chunk)))
        const end = Math.max(0, pending.length - secret.length + 1)
        const boundary = /[\uD800-\uDBFF]/u.test(pending[end - 1] ?? '') ? end - 1 : end
        const output = Buffer.from(pending.slice(0, boundary))
        pending = pending.slice(boundary)
        return output
      },
      finish(): Uint8Array {
        const output = Buffer.from(sanitizeText(pending + decoder.end()))
        pending = ''
        return output
      },
    }
  },
})
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-subprocess-redaction-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}
function spec(script = '', signal?: AbortSignal): SubprocessSpawnSpec {
  return {
    argv: [process.execPath, '-e', script], cwd: process.cwd(), graceMs: 100,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 64, spill: { maxBytes: 1048576 } }, stderr: { maxBytes: 64, spill: { maxBytes: 1048576 } } },
    ...signal === undefined ? {} : { signal },
  }
}

describe('collect-mode source redaction', () => {
  it('cleans independent streams before tail, live read and spill, then flushes the EOF tail', async () => {
    const dir = await directory()
    const r = make()
    const stdout = new PassThrough(), stderr = new PassThrough()
    let settle!: (value: SubprocessOutcome) => void
    const direct = new Promise<SubprocessOutcome>(resolve => { settle = resolve })
    const handle = bindManagedProcess(spec(), {
      stdin: null, stdout, stderr, direct,
      owner: { signal() {}, waitForExit: async () => {}, terminateForHostExit() {} },
    }, { spillDir: dir, outputSanitizer: r })
    const out = Buffer.from('中文🙂' + 'x'.repeat(200) + secret + ' safe-tail')
    for (const byte of out) stdout.write(Buffer.from([byte]))
    stderr.write('err ' + secret)
    expect(handle.collected.stdout?.readFrom(0).text).not.toContain(secret)
    expect(handle.collected.stderr?.readFrom(0).text).not.toContain(secret)
    stdout.end(); stderr.end(); settle({ exitCode: 0, signal: null })
    await handle.done
    const read = handle.collected.stdout!.readFrom(0)
    expect(read.spillPath).toBeDefined()
    const stored = await readFile(read.spillPath!, 'utf8')
    expect(stored).toBe('中文🙂' + 'x'.repeat(200) + marker + ' safe-tail')
    expect(handle.collected.stderr!.readFrom(0).text).toContain(marker)
    expect(stored).not.toContain(secret)
  })

  it('flushes cancellation tails through the same sanitizer and never exposes raw abort reason', async () => {
    const dir = await directory()
    const controller = new AbortController()
    const handle = spawnSubprocess(spec(`process.stdout.write('x'.repeat(1000) + ${JSON.stringify(secret)}); process.stderr.write(${JSON.stringify(secret)}); setInterval(()=>{},1000)`, controller.signal), { spillDir: dir, outputSanitizer: make() })
    await expect.poll(() => handle.collected.stdout?.readFrom(0).nextOffset, { timeout: 5000 }).toBeGreaterThan(0)
    controller.abort(new Error(secret))
    await handle.done
    await handle.waitForExit()
    for (const stream of [handle.collected.stdout!, handle.collected.stderr!]) {
      const read = stream.readFrom(0)
      expect(read.text).not.toContain(secret)
      if (read.spillPath) expect(await readFile(read.spillPath, 'utf8')).not.toContain(secret)
    }
    expect(handle.collected.stderr!.readFrom(0).text).toContain(marker)
  })

  it.each(['push', 'finish', 'factory'] as const)('contains %s faults without raw bytes or exception payload in collectors', async fault => {
    const dir = await directory()
    const stdout = new PassThrough(), stderr = new PassThrough()
    let settle!: (value: SubprocessOutcome) => void
    const direct = new Promise<SubprocessOutcome>(resolve => { settle = resolve })
    const handle = bindManagedProcess(spec(), {
      stdin: null, stdout, stderr, direct,
      owner: { signal() {}, waitForExit: async () => {}, terminateForHostExit() {} },
    }, { spillDir: dir, outputSanitizer: {
      sanitizeText: text => text,
      createStream() {
        if (fault === 'factory') throw new Error(secret)
        return {
          push() { if (fault === 'push') throw new Error(secret); return new Uint8Array() },
          finish() { throw new Error(secret) },
        }
      },
    } })
    stdout.write(secret); stderr.write(secret); stdout.end(); stderr.end()
    settle({ exitCode: 0, signal: null })
    await expect(handle.done).rejects.toThrow(/^REDACTION_UNAVAILABLE$/)
    expect(handle.collected.stdout!.readFrom(0).text).toBe('')
    expect(handle.collected.stderr!.readFrom(0).text).toBe('')
  })

  it('discards raw spawn rejection payloads while leaving unregistered behavior unchanged', async () => {
    const launch = () => ({
      stdin: null, stdout: null, stderr: null,
      direct: Promise.reject(new Error(secret)),
      owner: { signal() {}, waitForExit: async () => {}, terminateForHostExit() {} },
    })
    const firstDir = await directory(), secondDir = await directory()
    await expect(bindManagedProcess(spec(), launch(), { outputSanitizer: make(), spillDir: firstDir }).done).rejects.toThrow(/^REDACTION_UNAVAILABLE$/)
    await expect(bindManagedProcess(spec(), launch(), { spillDir: secondDir }).done).rejects.toThrow(secret)
  })
})
