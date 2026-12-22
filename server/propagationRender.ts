import { type ComponentDef, markRenderRev } from '../shared/components.ts'
import { withCanvasSupplies, type CanvasSupplies } from '../shared/frameCommands.ts'
import { sameSource, storedForm } from '../shared/frameCompose.ts'
import { prepareFrameHtml, type FrameWriteStore } from '../shared/framePipeline.ts'
import { WorkBudgetError } from './workBudget.ts'
import { sameAtRest } from './frameRest.ts'
import { env } from './env.ts'

export interface RenderInput {
  canvasId: string
  frameId: string
  html: string
  by: string
  defs: ComponentDef[]
  supplies: CanvasSupplies
}

/** Identical finishing and comparison for a small frame here and a large one in the worker. */
export function finishRender(prepared: string, prior: string, defs: ComponentDef[], supplies: CanvasSupplies) {
  const composed = withCanvasSupplies(prepared, supplies)
  const html = storedForm(composed, defs, env.DOOP_LEAN_FRAME_STORAGE)
  const icons = composed.includes('/icons/iconify/') ? composed : undefined
  if (sameSource(html, prior, defs, env.DOOP_LEAN_FRAME_STORAGE)) return { kind: 'unchanged', icons } as const
  /* When the comparison runs out of budget, keep the ordinary write. */
  if (env.DOOP_COMPACT_FRAME_STORAGE) {
    try {
      if (sameAtRest(html, prior, defs)) return { kind: 'rerender', html, icons } as const
    } catch (error) {
      if (!(error instanceof WorkBudgetError)) console.error('[frames] comparing a frame at rest failed', error)
    }
  }
  return { kind: 'write', html, icons } as const
}

/** Each worker sees its own writes to a private copy of the definitions. External
 * reads need the live store. Discard the entire speculative pass in that case. */
export function inFrameSnapshot<T>(
  { canvasId, defs, supplies }: RenderInput,
  run: (snapshot: FrameWriteStore, saved: ComponentDef[]) => T,
): T | undefined {
  const saved: ComponentDef[] = []
  const needsStore = new Error('render needs the live store')
  function external(): never {
    throw needsStore
  }
  const snapshot: FrameWriteStore = {
    canvasId,
    components: () => defs,
    frameHtml: external,
    frameHoldsMain: external,
    missingComponent: external,
    iconOrigin: supplies.iconOrigin,
    leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
    compactFrames: env.DOOP_COMPACT_FRAME_STORAGE,
    saveComponent(def) {
      const index = defs.findIndex((other) => other.id === def.id)
      if (index < 0) throw needsStore
      markRenderRev(def, defs[index])
      defs[index] = def
      saved.push(def)
    },
  }
  try {
    return run(snapshot, saved)
  } catch (error) {
    if (error === needsStore) return undefined
    throw error
  }
}

export function renderSnapshot(input: RenderInput) {
  const { frameId, html, by, defs, supplies } = input
  return inFrameSnapshot(input, (snapshot, saved) => {
    const prepared = prepareFrameHtml(snapshot, frameId, html, by, html)
    return { saved, changed: prepared.changed, result: finishRender(prepared.html, html, defs, supplies) }
  })
}
