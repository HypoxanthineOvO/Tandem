/**
 * Chat folder link glyphs: host file-link buttons whose path is spelled as a
 * directory (trailing separator) or was resolved as one by the editor get the
 * folder marker; everything else is left alone, and disposal clears markers.
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FOLDER_LINK_MARKER, registerChatFolderLinks } from '../src/client/chat-folder-links.ts'
import { forgetDirectory, looksLikeDirectory, markDirectories, resetDirectoryHints } from '../src/client/directory-hints.ts'

function link(path: string, className = '_fileMention_1ypvv_85 _fileLink_1ypvv_59'): HTMLButtonElement {
  const button = document.createElement('button')
  button.className = className
  button.title = path
  button.innerHTML = '<svg></svg>'
  button.append(path.split('/').filter(Boolean).pop() ?? path)
  document.body.append(button)
  return button
}

afterEach(() => { document.body.innerHTML = ''; resetDirectoryHints(); vi.restoreAllMocks() })

describe('directory hints', () => {
  it('treats trailing separators and resolved directories as folders, bounded and forgettable', () => {
    expect(looksLikeDirectory('demo/')).toBe(true)
    expect(looksLikeDirectory('C:\\work\\')).toBe(true)
    expect(looksLikeDirectory('/w/demo')).toBe(false)
    markDirectories(['/w/demo'])
    expect(looksLikeDirectory('/w/demo')).toBe(true)
    expect(looksLikeDirectory('/w/demo/')).toBe(true)
    forgetDirectory('/w/demo')
    expect(looksLikeDirectory('/w/demo')).toBe(false)
    markDirectories(Array.from({ length: 600 }, (_v, i) => `/x/${i}`))
    expect(looksLikeDirectory('/x/0')).toBe(false)
    expect(looksLikeDirectory('/x/599')).toBe(true)
  })
})

describe('chat folder links', () => {
  it('marks directory links, follows new hints and cleans up on dispose', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 1 })
    const folder = link('demo/')
    const file = link('notes/example.md')
    const absolute = link('/w/demo')
    const dispose = registerChatFolderLinks()
    expect(folder.hasAttribute(FOLDER_LINK_MARKER)).toBe(true)
    expect(file.hasAttribute(FOLDER_LINK_MARKER)).toBe(false)
    expect(absolute.hasAttribute(FOLDER_LINK_MARKER)).toBe(false)
    markDirectories(['/w/demo'])
    expect(absolute.hasAttribute(FOLDER_LINK_MARKER)).toBe(true)
    const late = link('later/')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(late.hasAttribute(FOLDER_LINK_MARKER)).toBe(true)
    const unrelated = document.createElement('button')
    unrelated.title = 'x/'
    document.body.append(unrelated)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(unrelated.hasAttribute(FOLDER_LINK_MARKER)).toBe(false)
    dispose()
    expect(document.querySelectorAll(`[${FOLDER_LINK_MARKER}]`)).toHaveLength(0)
  })
  it('reads inline-code mentions by their text', () => {
    const mention = link('src/', '_fileMention_1ypvv_85')
    mention.removeAttribute('title')
    mention.textContent = 'src/'
    const dispose = registerChatFolderLinks()
    expect(mention.hasAttribute(FOLDER_LINK_MARKER)).toBe(true)
    dispose()
  })
})
