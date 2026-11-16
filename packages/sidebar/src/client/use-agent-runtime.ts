import { useEffect, useRef, useState } from 'react'
import { readAgentRuntime, type AgentRuntime, type RuntimeRpc } from './agent-runtime.ts'
/** One visible topology owns one poll; cleanup discards late replies after navigation. */
export function useAgentRuntime(rpc: RuntimeRpc | undefined, ids: readonly string[], active: boolean): Readonly<Record<string, AgentRuntime>> {
  const key = JSON.stringify([...new Set(ids)].sort())
  const [snapshot, setSnapshot] = useState<{ key: string; rows: Record<string, AgentRuntime> }>({ key: '', rows: {} })
  const published = useRef('')
  useEffect(() => {
    if (!active) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const rows = await readAgentRuntime(rpc, JSON.parse(key) as string[])
      if (cancelled) return
      const serialized = key + JSON.stringify(rows)
      if (published.current !== serialized) { published.current = serialized; setSnapshot({ key, rows }) }
      if (rpc) timer = setTimeout(() => { void poll() }, 5000)
    }
    void poll()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [rpc, key, active])
  return snapshot.key === key ? snapshot.rows : {}
}
