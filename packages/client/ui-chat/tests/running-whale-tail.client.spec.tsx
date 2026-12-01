// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { RunningWhaleTail } from '../src/client/chat/RunningWhaleTail.tsx'

afterEach(cleanup)

it('renders a decorative activity ring that follows the status text color', () => {
  const view = render(<RunningWhaleTail />)
  const icon = view.container.firstElementChild
  expect(icon?.getAttribute('aria-hidden')).toBe('true')
  expect(icon?.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
  expect(icon?.querySelector('circle')?.getAttribute('stroke')).toBe('currentColor')
  expect(icon?.querySelector('circle')?.getAttribute('stroke-dasharray')).toBe('25 10')
})
