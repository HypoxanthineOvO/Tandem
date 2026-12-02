import { describe, expect, it } from 'vitest'
import {
  SECRET_MASK, clearNoticeKey, concealDeadline, concealSecondsLeft, copySecret,
  verifyAndClearClipboard, type ClipboardLike,
} from '../src/client/security.ts'

function clipboard(initial = ''): ClipboardLike & { text: string; failRead?: boolean; failClear?: boolean } {
  const state = {
    text: initial,
    failRead: false,
    failClear: false,
    async writeText(value: string) {
      if (value === '' && state.failClear) throw new Error('denied')
      state.text = value
    },
    async readText() {
      if (state.failRead) throw new Error('denied')
      return state.text
    },
  }
  return state
}

describe('reveal concealment', () => {
  it('masks itself ten seconds after reveal', () => {
    const deadline = concealDeadline(1_000)
    expect(deadline).toBe(11_000)
    expect(concealSecondsLeft(deadline, 1_000)).toBe(10)
    expect(concealSecondsLeft(deadline, 10_999)).toBe(1)
    expect(concealSecondsLeft(deadline, 11_000)).toBe(0)
    expect(SECRET_MASK).not.toContain('•' + 'x')
  })
})

describe('clipboard copy and verified clear', () => {
  it('copies on demand and clears later only while the clipboard still holds this value', async () => {
    const board = clipboard()
    let scheduled: (() => void) | undefined
    await copySecret(board, 'secret-value', action => { scheduled = action })
    expect(board.text).toBe('secret-value')
    scheduled?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(board.text).toBe('')
  })

  it('leaves the clipboard alone when it already holds other content', async () => {
    const board = clipboard('someone-else')
    expect(await verifyAndClearClipboard(board, 'secret-value')).toBe('changed')
    expect(board.text).toBe('someone-else')
  })

  it('reports an unreadable or unclearable clipboard instead of claiming success', async () => {
    const unreadable = clipboard('secret-value')
    unreadable.failRead = true
    expect(await verifyAndClearClipboard(unreadable, 'secret-value')).toBe('unavailable')
    const unclearable = clipboard('secret-value')
    unclearable.failClear = true
    expect(await verifyAndClearClipboard(unclearable, 'secret-value')).toBe('unavailable')
    expect(clearNoticeKey('unavailable')).toBe('editorCopyClearUnavailable')
    expect(clearNoticeKey('cleared')).toBe('editorCopyCleared')
    expect(clearNoticeKey('changed')).toBe('editorCopyChanged')
  })
})
