import { eq } from 'drizzle-orm'
import { attrOf, findMarked, splice } from '../shared/componentEngine.ts'
import { referenceChange, type ReferenceChange, type PropertyPatch } from '../shared/componentPropertyCommand.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { approvalAfterDesignChange, nextVersion } from '../shared/frameFields.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { isFrameStreaming, updateFrame } from './actions.ts'
import { planHtmlChange, priorState } from './actions/versions.ts'
import { sameDefinitions } from './actorRender.ts'
import { appendFrameVersion, frameWriteBusy, loadFrameHtml, syncAssetRefs } from './db/persist.ts'
import { frames } from './db/schema.ts'
import { commitServerPropertyEdit } from './db/writes/componentTransaction.ts'
import { versionCanvas } from './db/writes/versionQueue.ts'
import { htmlLoaded } from './frameHtml.ts'
import { detached, transaction } from './journal.ts'
import { holdPropertyCommit, pendingPropertyCommit } from './propertyCommit.ts'
import { store } from './store.ts'

// Compare each affected outer reference against the original live view
// before publishing anything. Unrelated markup never gets reserialized.
function patchView(html: string, patch: PropertyPatch) {
  if ('view' in patch) return html === patch.view.before ? patch.view.after : undefined
  const { references, required, frameId } = patch
  const edits: { start: number; end: number; text: string }[] = []
  const found = new Set<string>()
  const report = { lost: 0, revived: [] }
  for (const { el, start, end } of findMarked(html, DOOP_ATTR.instance)) {
    const id = attrOf(el, DOOP_ATTR.id)
    if (!id) continue
    const reference = references.get(id)
    if (!reference) continue
    if (found.has(id) || html.slice(start, end) !== wakingHtml(reference.before, required, frameId, report)) return
    const text = wakingHtml(reference.after, required, frameId, report)
    if (report.lost || text === reference.after) return
    found.add(id)
    edits.push({ start, end, text })
  }
  if (found.size === references.size && found.size) return splice(html, edits)
}

export async function writeServerProperty(frame: Frame, input: unknown, actor: Actor, principal: string) {
  const { canvasId, id: frameId, updatedAt: version } = frame
  if (!htmlLoaded(frame)) return { kind: 'pending' } as const
  const html = frame.html
  const components = [...store.getComponents(canvasId)]
  const source = (await loadFrameHtml([frameId])).get(frameId) as SourceHtml | undefined
  if (source === undefined) return { kind: 'pending' } as const
  const busy = () =>
    frameWriteBusy(frameId) ||
    !!versionCanvas(frameId) ||
    isFrameStreaming(frameId) ||
    !!pendingPropertyCommit(canvasId)
  const isCurrent = () =>
    !busy() &&
    store.getFrame(frameId) === frame &&
    frame.updatedAt === version &&
    htmlLoaded(frame) &&
    frame.html === html &&
    sameDefinitions(store.getComponents(canvasId), components)
  let release: (() => void) | undefined
  const beforeCommit = () => {
    release = holdPropertyCommit(canvasId)
  }
  const unsupported = new Error('The live instance does not match its stored reference.')
  let reference: ReferenceChange | undefined
  let publish: (() => void) | undefined
  try {
    const result = await commitServerPropertyEdit(
      { canvasId, frameId, source, version, principal, components, busy, isCurrent, beforeCommit },
      input,
      async (tx, patch) => {
        const view = patchView(html, patch)
        if (view === undefined || view === html) throw unsupported
        const updatedAt = nextVersion(Date.now(), version)
        const history = planHtmlChange({ ...priorState(frame), html: source }, actor, 'tweak')
        const approval = approvalAfterDesignChange(frame.approval) ?? null
        await tx
          .update(frames)
          .set({ html: patch.source, updatedAt, updatedBy: actor.name, approval })
          .where(eq(frames.id, frameId))
        if (history.version) await appendFrameVersion(history.version, tx)
        await syncAssetRefs(frame, view, tx)
        reference = referenceChange(patch)
        publish = () => {
          history.publish()
          updateFrame(frameId, { html: view }, actor, { adopted: { updatedAt, stored: true, property: true } })
        }
        return updatedAt
      },
    )
    // Neither a duplicate receipt nor a rolled-back transaction publishes.
    // A later HTTP failure cannot roll back a commit the database already owns.
    release?.()
    release = undefined
    if (result.kind === 'committed' && publish) {
      detached(() => transaction(publish!))
      return { ...result, reference }
    }
    return result
  } catch (error) {
    if (error === unsupported) return { kind: 'unsupported', reason: unsupported.message } as const
    throw error
  } finally {
    release?.()
  }
}
