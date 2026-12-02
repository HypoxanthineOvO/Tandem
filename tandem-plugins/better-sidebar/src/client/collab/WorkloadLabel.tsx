/** Render the Host label; the browser does not recompute workload or elapsed time. */
import type { ReactNode } from 'react'
import { isZh } from '../locales.ts'
import type { CollabNode } from './collab-snapshot.ts'
import css from './collab.module.css'

/** @param props - a node from either tree resource. @returns the localized v1 label, or nothing for old Hosts. */
export function WorkloadLabel({ node }: { node: Pick<CollabNode, 'workload' | 'workloadText'> }): ReactNode {
  if (!node.workloadText || (node.workload && node.workload.v !== 1)) return null
  const label = isZh() ? node.workloadText.zh : node.workloadText.en
  if (typeof label !== 'string') return null
  return <p className={css.workload} data-collab-workload={node.workload?.freshness ?? 'unknown'}>{label}</p>
}
