// @vitest-environment jsdom
/** P2-17: a diff opened from the Changes list returns to the Files page with the changed file selected. */
import { expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
vi.mock('../src/client/diff/use-git-diff.ts', () => ({
  useGitDiffTarget: () => ({ loading: false, error: null, diffText: '', untracked: undefined, refresh: () => {}, resolveFold: undefined }),
}))
import { DiffTab } from '../src/client/DiffTab.tsx'
import { renderRoot, setupReactAct } from './test-utils.ts'
setupReactAct()

it('Back hands the absolute changed path to the Files page', () => {
  const onBack = vi.fn()
  const view = renderRoot(createElement(DiffTab, { sessionId: 's', cwd: '/w', diff: { kind: 'worktree', path: 'src/a.ts', repoRoot: '/w', xy: ' M' } as never, onBack }))
  try {
    const back = view.container.querySelector<HTMLButtonElement>('[data-diff-back]')!
    act(() => { back.click() })
    expect(onBack).toHaveBeenCalledWith('/w/src/a.ts')
  } finally { view.unmount() }
})
