import type { ComponentDef } from '../shared/components.ts'
import { restingHtml } from './frameRest.ts'
import { workerOperation } from './workerOperation.ts'

type CompactInput = { canvasId: string; html: string; defs: ComponentDef[]; storedIds: string[] }

export default function compactFrame({ canvasId, html, defs, storedIds }: CompactInput) {
  const stored = new Set(storedIds)
  return workerOperation('compact frame', canvasId, () =>
    restingHtml(html, defs, { stored: (def) => stored.has(def.id) }),
  )
}
