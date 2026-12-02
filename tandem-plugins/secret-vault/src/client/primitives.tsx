/** Shared visual primitives: buttons, modal shell and secret fields. */
import {
  createElement, Fragment, useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type ReactNode,
} from 'react'
import { IconClose, IconCopy, IconEye } from './icons.tsx'
import { useT, useVault } from './react.ts'
import { clearNoticeKey, copySecret, concealDeadline, concealSecondsLeft, SECRET_MASK, verifyAndClearClipboard } from './security.ts'

/** Plain inline icon button. */
export function IconButton({ label, onClick, children, title }: {
  readonly label: string
  readonly onClick?: () => void
  readonly children?: ReactNode
  readonly title?: string
}): ReactNode {
  return createElement('button', {
    type: 'button', className: 'sv-iconbtn', 'aria-label': label, title: title ?? label,
    ...(onClick === undefined ? {} : { onClick }),
  }, children)
}

/** Button with an optional tone class. */
export function Button({ children, onClick, tone = 'default', small = false, disabled = false, type = 'button', title }: {
  readonly children?: ReactNode
  readonly onClick?: () => void
  readonly tone?: 'default' | 'primary' | 'ghost' | 'danger'
  readonly small?: boolean
  readonly disabled?: boolean
  readonly type?: 'button' | 'submit'
  readonly title?: string
}): ReactNode {
  const className = `sv-btn${tone === 'default' ? '' : ` ${tone}`}${small ? ' sm' : ''}`
  return createElement('button', {
    type, className, disabled, title,
    ...(onClick === undefined ? {} : { onClick }),
  }, children)
}

/** Segment control: one active value out of a small list. */
export function Segmented<T extends string>({ value, options, onChange }: {
  readonly value: T
  readonly options: readonly { readonly value: T; readonly label: string }[]
  readonly onChange: (value: T) => void
}): ReactNode {
  return createElement('div', { className: 'sv-seg', role: 'tablist' }, options.map(option => createElement('button', {
    key: option.value, type: 'button', role: 'tab', 'aria-selected': option.value === value,
    className: option.value === value ? 'on' : '',
    onClick: () => onChange(option.value),
  }, option.label)))
}

/**
 * Portal modal shell. Rendered into the document body so the sidebar's overflow
 * cannot clip it.
 * @param props - title, icon, width, close handler, body and footer.
 * @returns the mask element.
 */
export function Modal({ title, icon, wide = false, narrow = false, onClose, children, footer }: {
  readonly title: string
  readonly icon?: ReactNode
  readonly wide?: boolean
  readonly narrow?: boolean
  readonly onClose: () => void
  readonly children?: ReactNode
  readonly footer?: ReactNode
}): ReactNode {
  const t = useT()
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [onClose])
  return createElement('div', { className: 'sv-mask', 'data-secret-vault': '', role: 'presentation', onMouseDown: (event: { target: unknown; currentTarget: unknown }) => { if (event.target === event.currentTarget) onClose() } },
    createElement('div', { className: `sv-dlg${wide ? ' wide' : narrow ? ' narrow' : ''}`, role: 'dialog', 'aria-modal': true, 'aria-label': title },
      createElement('div', { className: 'sv-dh' }, icon, title,
        createElement('span', { className: 'sv-grow' }),
        createElement(IconButton, { label: t.t('close'), onClick: onClose }, createElement(IconClose, { size: 14 }))),
      createElement('div', { className: 'sv-db' }, children),
      footer === undefined ? null : createElement('div', { className: 'sv-df' }, footer)))
}

/**
 * Interaction state of one plaintext field. The value is held here only; it is
 * masked after 10 seconds and cleared when the owner unmounts.
 */
interface RevealState {
  readonly visible: boolean
  readonly deadline: number
}

/**
 * One secret field: masked value, user-initiated reveal for ten seconds and
 * user-initiated copy with a verified clipboard clear.
 * @param props - label, value and optional change handler for editable fields.
 * @returns the field element.
 */
export function SecretField({ value, onChange, placeholder, readOnly = false, initialVisible = false, onConceal, autoFocus, label, onEmptyReveal, savedShown, onHideSaved }: {
  readonly value: string
  readonly onChange?: (value: string) => void
  readonly placeholder?: string
  readonly readOnly?: boolean
  readonly initialVisible?: boolean
  readonly onConceal?: () => void
  readonly autoFocus?: boolean
  readonly label?: string
  readonly onEmptyReveal?: () => void
  readonly savedShown?: boolean
  readonly onHideSaved?: () => void
}): ReactNode {
  const t = useT()
  const [reveal, setReveal] = useState<RevealState>(() => ({ visible: initialVisible, deadline: initialVisible ? concealDeadline(Date.now()) : 0 }))
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [secondsLeft, setSecondsLeft] = useState(initialVisible ? 10 : 0)
  const concealRef = useRef(onConceal)
  concealRef.current = onConceal
  const conceal = useCallback(() => {
    setReveal({ visible: false, deadline: 0 })
    concealRef.current?.()
  }, [])

  useEffect(() => {
    if (!reveal.visible) return undefined
    const tick = (): void => {
      const left = concealSecondsLeft(reveal.deadline, Date.now())
      setSecondsLeft(left)
    }
    tick()
    const interval = setInterval(tick, 250)
    const expiry = setTimeout(conceal, Math.max(0, reveal.deadline - Date.now()))
    return () => { clearInterval(interval); clearTimeout(expiry) }
  }, [reveal, conceal])

  useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current) }, [])

  const show = useCallback(() => {
    setReveal({ visible: true, deadline: concealDeadline(Date.now()) })
    setNotice(undefined)
  }, [])

  const copy = useCallback(() => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard === undefined) {
      setNotice(t.t('editorCopyClearUnavailable'))
      return
    }
    void copySecret(clipboard, value).then(() => {
      setNotice(t.t('editorCopied'))
      timer.current = setTimeout(() => {
        void verifyAndClearClipboard(clipboard, value).then(outcome => { setNotice(t.t(clearNoticeKey(outcome))) })
      }, 30_000)
    }, () => { setNotice(t.t('editorCopyClearUnavailable')) })
  }, [t, value])

  const chars = onChange === undefined ? [] : [...value]
  const count = chars.length
  const han = chars.filter(char => /\p{Script=Han}/u.test(char)).length
  const whitespace = count > 0 && (value !== value.trim() || /[\r\n]/.test(value))
  const edge = (part: string[]) => part.join('').replace(/[\r\n]/g, '↵').replace(/\s/g, '␣')
  const inputProps = {
    className: 'sv-input', value, placeholder, readOnly, autoFocus, 'aria-label': label,
    spellCheck: false, autoComplete: 'off',
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      onChange?.(event.target.value)
      setNotice(undefined)
    },
  }
  const shown = reveal.visible ? value : SECRET_MASK
  return createElement('span', { className: 'sv-secret', 'data-secret-field': '' },
    onChange === undefined
      ? createElement('span', { className: reveal.visible ? 'sv-reveal' : 'sv-mono', title: shown }, shown)
      : reveal.visible && /[\r\n]/.test(value)
        ? createElement('textarea', { ...inputProps, rows: 2 })
        : createElement('input', {
          ...inputProps, type: reveal.visible ? 'text' : 'password',
          onPaste: (event: ClipboardEvent<HTMLInputElement>) => {
            const text = event.clipboardData.getData('text/plain')
            if (readOnly || !/[\r\n]/.test(text)) return
            event.preventDefault()
            const { selectionStart, selectionEnd } = event.currentTarget
            onChange(value.slice(0, selectionStart ?? 0) + text + value.slice(selectionEnd ?? value.length))
            setNotice(undefined)
          },
        }),
    reveal.visible
      ? createElement('span', { className: 'sv-countdown' }, t.t('editorConcealIn', { seconds: secondsLeft }))
      : null,
    createElement('button', {
      type: 'button', className: 'sv-iconbtn',
      title: (savedShown && value === '') || reveal.visible ? t.t('editorHide') : t.t('editorReveal', { seconds: 10 }),
      'aria-label': (savedShown && value === '') || reveal.visible ? t.t('editorHide') : t.t('editorReveal', { seconds: 10 }),
      onClick: () => {
        if (value === '' && savedShown && onHideSaved) { onHideSaved(); return }
        if (value === '' && onEmptyReveal) { onEmptyReveal(); return }
        reveal.visible ? conceal() : show()
      },
    }, createElement(IconEye, { size: 14 })),
    value === '' ? null : createElement('button', {
      type: 'button', className: 'sv-iconbtn', title: t.t('editorCopy'), 'aria-label': t.t('editorCopy'), onClick: copy,
    }, createElement(IconCopy, { size: 14 })),
    notice === undefined ? null : createElement('span', { className: 'sv-notice' }, notice),
    count === 0 ? null : count < 12
      ? createElement('span', { className: 'sv-secret-summary' },
          createElement('span', { className: 'sv-secret-shape' }, t.t('secretShapeCount', { count })))
      : createElement('span', { className: 'sv-secret-summary' },
          createElement('span', { className: 'sv-secret-shape' }, t.t('secretShapeEdges', { count, head: edge(chars.slice(0, 3)), tail: edge(chars.slice(-3)) })),
          han === 0 ? null : createElement('span', { className: 'sv-secret-warning' }, t.t('secretShapeHan', { count: han })),
          whitespace ? createElement('span', { className: 'sv-secret-warning' }, t.t('secretShapeWhitespace')) : null))
}

/** Fetch plaintext on demand for one mounted field revision and drop it on conceal. */
export function SavedSecretField({ fieldRef }: { fieldRef: string }): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const [value, setValue] = useState<string>()
  const [busy, setBusy] = useState(false)
  if (value !== undefined) return createElement(SecretField, { value, initialVisible: true, onConceal: () => setValue(undefined) })
  return createElement(Button, { small: true, tone: 'ghost', disabled: busy, onClick: () => {
    setBusy(true)
    void controller.fetchPlaintext(fieldRef, 'reveal').then(setValue).finally(() => setBusy(false))
  } }, t.t('editorReveal', { seconds: 10 }))
}

/** Editable secret slot whose eye button (when draft is empty) triggers a 10s reveal of `fieldRef`. */
export function EditableSavedSecretField({ value, onChange, placeholder, label, fieldRef }: {
  readonly value: string
  readonly onChange: (next: string) => void
  readonly placeholder?: string
  readonly label?: string
  readonly fieldRef?: string
}): ReactNode {
  const t = useT()
  const { controller } = useVault()
  const [saved, setSaved] = useState<string>()
  const [busy, setBusy] = useState(false)
  const activeRef = useRef(fieldRef)
  const valueRef = useRef(value)
  const reqTokenRef = useRef(0)
  activeRef.current = fieldRef
  valueRef.current = value
  useEffect(() => {
    reqTokenRef.current += 1
    setSaved(undefined)
    setBusy(false)
  }, [fieldRef])
  const triggerReveal = () => {
    const reqRef = fieldRef
    if (!reqRef || busy || valueRef.current !== '') return
    const token = ++reqTokenRef.current
    setBusy(true)
    void controller.fetchPlaintext(reqRef, 'reveal')
      .then(secret => {
        if (reqTokenRef.current === token && activeRef.current === reqRef && valueRef.current === '') {
          setSaved(secret)
        }
      })
      .finally(() => {
        if (reqTokenRef.current === token) setBusy(false)
      })
  }
  const canRevealSaved = fieldRef !== undefined && value === ''
  return createElement(
    Fragment,
    null,
    createElement(SecretField, {
      label,
      value,
      placeholder,
      onChange: next => {
        if (next !== valueRef.current) {
          reqTokenRef.current += 1
          setBusy(false)
        }
        if (next !== '' && saved !== undefined) setSaved(undefined)
        onChange(next)
      },
      ...(canRevealSaved ? { savedShown: saved !== undefined, onEmptyReveal: triggerReveal, onHideSaved: () => setSaved(undefined) } : {}),
    }),
    fieldRef === undefined
      ? null
      : saved !== undefined
        ? createElement(SecretField, { key: `preview:${fieldRef}`, value: saved, initialVisible: true, onConceal: () => setSaved(undefined) })
        : createElement(Button, { small: true, tone: 'ghost', disabled: busy, onClick: triggerReveal }, t.t('editorReveal', { seconds: 10 })),
  )
}
