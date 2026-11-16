import { defaultUiText, type UiText } from './copy.ts'
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { clientStyles } from './styles.ts'
import { InstantModelPicker } from './model-picker-instant.tsx'

type Model = { id: string; name: string; reasoning?: { efforts?: { id: string; name?: string }[]; defaultEffort?: string } }
type Group = { id: string; name: string; models: readonly Model[] }
type Selection = { provider: string; model: string; reasoningEffort?: string }
type Directory = { store: { getSnapshot(): any; subscribe(listener: () => void): () => void }; load(): Promise<unknown>; select(selection: Selection): Promise<{ ok: boolean; error?: { code?: string; message?: string } }> }
type Props = { ui?: UiText; sessionId: string; available: boolean; directory: Directory; locked?: boolean; registerOpen(handler: () => void): () => void }
export function ModelPicker({ sessionId, available, directory, locked, registerOpen, ui = defaultUiText }: Props) {
  const subscribe = useCallback((listener: () => void) => directory.store.subscribe(listener), [directory])
  const snapshot = useCallback(() => directory.store.getSnapshot(), [directory])
  const state = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [loadError, setLoadError] = useState('')
  const reload = useCallback(async () => { setLoadError(''); try { await directory.load() } catch (caught) { setLoadError(caught instanceof Error ? caught.message : String(caught)) } }, [directory])
  const [open, setOpen] = useState(false)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const groups = useMemo(() => state.groups as readonly Group[], [state.groups])
  const current = state.current as Selection | null
  const openPicker = useCallback(() => { if (locked || !available || state.pending) return; setOpen(true); void reload() }, [locked, available, state.pending, reload])
  const closePicker = () => { setOpen(false); trigger.current?.focus() }
  useEffect(() => registerOpen(openPicker), [registerOpen, openPicker])
  if (!available) return null
  const select = async (selection: Selection) => {
    const result = await directory.select(selection)
    if (!result.ok) throw new Error(result.error?.message || result.error?.code || ui('selectionFailed'))
  }
  return <div className="at-root">
    <button ref={trigger} className="at-action" type="button" disabled={locked || state.pending !== null} aria-haspopup="dialog" aria-expanded={open} onClick={openPicker}>{current ? `${current.provider} / ${current.model}` : state.status === 'loading' ? ui('readingModels') : ui('chooseModel')}{current?.reasoningEffort ? ` · ${current.reasoningEffort}` : ''}</button>
    {state.error && <span className="at-alert" role="status">{state.error}</span>}
    {open && <InstantModelPicker ui={ui} groups={groups} current={current} pending={state.pending !== null} loading={state.status === 'loading' && groups.length === 0} onSelect={select} onReload={() => void reload()} failures={state.failures} error={loadError || state.error} onCancel={closePicker} />}
    <style>{clientStyles}</style>
  </div>
}

export function installModelPicker(ctx: any) {
  const openers = new Map<string, () => void>()
  ctx.effect(() => ctx.reflect.provide('modelSelectionPresenter', { open(sessionId: string) { const open = openers.get(sessionId); if (!open) throw new Error(ctx.get('locale').bind('agent-teams.ui')('directoryNotReady')); open() } }), 'AgentTeams model selection presenter')
  ctx.inject(['slots', 'modelDirectories', 'sessions', 'remote', 'remote.session'], (scope: any) => {
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model', priority: -20, locale: 'agent-teams.ui',
      inject(sessionId: string) {
        const available = scope.sessions.subagentAddress(sessionId) === undefined
        const directory = scope.modelDirectories.directoryFor(sessionId)
        const registerOpen = (handler: () => void) => { openers.set(sessionId, handler); return () => { if (openers.get(sessionId) === handler) openers.delete(sessionId) } }
        return { sessionId, available, directory, registerOpen, ui: ctx.get('locale').bind('agent-teams.ui') }
      },
    }, ModelPicker))
    scope.effect(() => () => openers.clear(), 'AgentTeams model selection sessions')
  })
}
