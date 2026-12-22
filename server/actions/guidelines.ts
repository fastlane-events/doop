import { atomic } from '../journal.ts'
import { store } from '../store.ts'
import * as persist from '../db/persist.ts'
import { mergeGuidelines } from '../../shared/types.ts'
import type {
  Actor,
  GuidelineDoc,
  GuidelineKind,
  InheritedScope,
  ScopedGuidelineDoc,
  ServerMessage,
} from '../../shared/types.ts'
import { broadcast, openRooms, stored, logActivity, touch } from './effects.ts'

/* ------------------------------------------------------------------ */
/* Design guidelines: named markdown docs on a canvas (brand rules,    */
/* style recipes). Written mostly for agents; humans read/edit them    */
/* in the Guidelines panel.                                            */
/* ------------------------------------------------------------------ */

export const MAX_GUIDELINE_CHARS = 24_000
const MAX_GUIDELINE_DOCS = 20
export const GUIDELINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const MAX_GUIDELINE_TITLE_CHARS = 80

/** Display name of a design guide: the pretty title, else the prettified slug. */
export function guidelineTitle(doc: Pick<GuidelineDoc, 'name' | 'title'>): string {
  return doc.title ?? doc.name.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

/** First heading or non-empty line — the one-liner shown before an agent
 *  decides whether to fetch the full doc. */
export function guidelineSummary(doc: GuidelineDoc): string {
  for (const raw of doc.markdown.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line) return line.length > 120 ? line.slice(0, 117) + '…' : line
  }
  return ''
}

/** Validate a doc write. Returns the normalized slug, markdown and title;
 *  throws with a message meant for the caller's error channel. */
function cleanGuideline(name: string, markdown: string, title?: string) {
  const slug = name.trim().toLowerCase()
  if (!GUIDELINE_NAME_RE.test(slug))
    throw new Error(`invalid doc name “${name}” — use a lowercase slug like "feature-image" (a-z, 0-9, hyphens)`)
  const clean = markdown.replace(/\r\n/g, '\n').trim()
  if (clean.length > MAX_GUIDELINE_CHARS)
    throw new Error(`doc is ${clean.length} chars — the limit is ${MAX_GUIDELINE_CHARS}`)
  const cleanTitle =
    title === undefined ? undefined : title.replace(/\s+/g, ' ').trim().slice(0, MAX_GUIDELINE_TITLE_CHARS)
  return { slug, clean, cleanTitle }
}

/** Upsert (or, with empty markdown, delete) a design doc. Returns the doc,
 *  null for a deletion, undefined when the canvas is missing; throws on
 *  invalid input with a message meant for the caller's error channel. */
export const setGuideline = atomic(function setGuideline(
  canvasId: string,
  name: string,
  markdown: string,
  actor: Actor,
  pos?: { x: number; y: number },
  title?: string,
  kind?: GuidelineKind,
): GuidelineDoc | null | undefined {
  const { slug, clean, cleanTitle } = cleanGuideline(name, markdown, title)

  if (!clean) {
    const existing = store.getGuidelines(canvasId).find((d) => d.name === slug)
    if (!store.deleteGuideline(canvasId, slug)) return store.getCanvas(canvasId) ? null : undefined
    stored.saveGuidelineVersion(canvasId, slug, '', actor.name, Date.now())
    broadcast(canvasId, { type: 'guidelines', name: slug, doc: null, actor })
    logActivity(canvasId, actor, `deleted the design guide “${existing ? guidelineTitle(existing) : slug}”`)
    touch(canvasId, actor)
    return null
  }

  const rule = reservedGuidelineNames(canvasId).get(slug)
  if (rule) throw new ReservedGuidelineName(slug, rule)
  const existing = store.getGuidelines(canvasId)
  if (!existing.some((d) => d.name === slug) && existing.length >= MAX_GUIDELINE_DOCS)
    throw new Error(`this canvas already has ${MAX_GUIDELINE_DOCS} design guides — delete one first`)
  const doc = store.setGuideline(canvasId, slug, clean, actor.name, pos, cleanTitle, kind)
  if (!doc) return undefined
  stored.saveGuidelineVersion(canvasId, slug, clean, actor.name, doc.updatedAt)
  broadcast(canvasId, { type: 'guidelines', name: slug, doc, actor })
  logActivity(canvasId, actor, `updated the design guide “${guidelineTitle(doc)}”`)
  touch(canvasId, actor)
  return doc
})

/* ------------------------------------------------------------------ */
/* fork: scoped guidelines. Docs on a workspace and on the whole       */
/* install, inherited by every canvas below them.                      */
/* ------------------------------------------------------------------ */

/** A canvas doc name taken by an organisation rule the canvas inherits: the
 *  write is refused, since the rule cannot be shadowed. */
export class ReservedGuidelineName extends Error {
  readonly slug: string
  readonly scope: InheritedScope
  constructor(slug: string, scope: InheritedScope) {
    super(`“${slug}” is the name of an organisation rule this canvas follows — pick another name`)
    this.slug = slug
    this.scope = scope
  }
}

/** The organisation rules' names on a canvas (instance and workspace
 *  `instructions` docs), with the scope of each — what no canvas doc may be
 *  called. */
export function reservedGuidelineNames(canvasId: string): Map<string, InheritedScope> {
  return new Map(
    inheritedGuidelines(canvasId, true)
      .filter((d) => d.kind === 'instructions')
      .map((d) => [d.name, d.scope as InheritedScope]),
  )
}

/** A guideline write's error as one caller may read it. A workspace rule's
 *  name is the members' business: a caller without durable access to the
 *  canvas learns only that the name is taken. */
export function guidelineErrorFor(e: unknown, durable: boolean): string {
  if (e instanceof ReservedGuidelineName && e.scope === 'workspace' && !durable)
    return `“${e.slug}” cannot be used for a doc on this canvas — pick another name`
  return e instanceof Error ? e.message : 'invalid doc'
}

/** Canvases whose own doc of this name an organisation rule now hides — the
 *  admin saving the rule is told, and the canvas's Memory flags the doc. */
export async function shadowedCanvasDocs(scope: InheritedScope, scopeId: string, name: string) {
  const filed = await persist.canvasesWithGuideline(scope, scopeId, name)
  /* a canvas in memory answers for itself: its row may still be on its way */
  const open = [...store.canvases.values()].filter(
    (c) => (scope === 'instance' || c.workspaceId === scopeId) && c.guidelines?.some((d) => d.name === name),
  )
  return [...filed.filter((c) => !store.canvasIfLoaded(c.id)), ...open.map((c) => ({ id: c.id, name: c.name }))]
}

/** The instance scope has one id: the install itself. */
export const INSTANCE_SCOPE_ID = ''

/** Upsert (or, with empty markdown, delete) a workspace doc (scopeId = the
 *  workspace id) or an instance doc (scopeId INSTANCE_SCOPE_ID). Same rules
 *  and history as setGuideline; every open canvas that inherits the doc
 *  hears about it. Permission is the caller's job. Returns the doc, or null
 *  for a deletion (of a doc that may not have existed). */
export const setScopedGuideline = atomic(function setScopedGuideline(
  scope: InheritedScope,
  scopeId: string,
  name: string,
  markdown: string,
  actor: Actor,
  title?: string,
  kind?: GuidelineKind,
): GuidelineDoc | null {
  const { slug, clean, cleanTitle } = cleanGuideline(name, markdown, title)

  if (!clean) {
    if (!store.deleteScopedGuideline(scope, scopeId, slug)) return null
    stored.saveScopedGuidelineVersion(scope, scopeId, slug, '', actor.name, Date.now())
    broadcastScoped(scope, scopeId, { type: 'guidelines', name: slug, doc: null, actor, scope })
    return null
  }

  if (
    scope === 'workspace' &&
    store.getScopedGuidelines('instance', INSTANCE_SCOPE_ID).some((d) => d.name === slug && d.kind === 'instructions')
  )
    throw new Error(`“${slug}” is the name of an instance rule — pick another name`)
  const existing = store.getScopedGuidelines(scope, scopeId)
  if (!existing.some((d) => d.name === slug) && existing.length >= MAX_GUIDELINE_DOCS)
    throw new Error(`this ${scope} already has ${MAX_GUIDELINE_DOCS} guidelines — delete one first`)
  const doc = store.setScopedGuideline(scope, scopeId, slug, clean, actor.name, cleanTitle, kind)
  stored.saveScopedGuidelineVersion(scope, scopeId, slug, clean, actor.name, doc.updatedAt)
  broadcastScoped(scope, scopeId, { type: 'guidelines', name: slug, doc, actor, scope })
  return doc
})

/** Tell every open canvas below a scope: the workspace's canvases (only to
 *  viewers with durable access — see inheritedGuidelines), or all of them. A
 *  canvas with no room open has nobody to tell, and is not read for this. */
function broadcastScoped(scope: InheritedScope, scopeId: string, msg: ServerMessage) {
  for (const canvasId of openRooms()) {
    if (scope === 'instance') broadcast(canvasId, msg)
    else if (store.canvasIfLoaded(canvasId)?.workspaceId === scopeId)
      broadcast(canvasId, msg, undefined, { durableOnly: true })
  }
}

/** The workspace and instance docs a canvas inherits, unmerged. The
 *  workspace's are the members' business: pass `withWorkspace` only for a
 *  reader with durable access to the canvas (hasDurableCanvasAccess) — a
 *  share-link visitor gets the instance's and the canvas's own. */
export function inheritedGuidelines(canvasId: string, withWorkspace: boolean): ScopedGuidelineDoc[] {
  const workspaceId = store.getCanvas(canvasId)?.workspaceId
  return [
    ...store.getScopedGuidelines('instance', INSTANCE_SCOPE_ID).map((d) => ({ ...d, scope: 'instance' as const })),
    ...(workspaceId && withWorkspace
      ? store.getScopedGuidelines('workspace', workspaceId).map((d) => ({ ...d, scope: 'workspace' as const }))
      : []),
  ]
}

/** Every doc a canvas follows: instance, then its workspace, then its own,
 *  merged by name — the nearest style doc wins, an organisation rule
 *  (instructions) is never shadowed. `withWorkspace` as for inheritedGuidelines. */
export function effectiveGuidelines(canvasId: string, withWorkspace: boolean): ScopedGuidelineDoc[] {
  const inherited = inheritedGuidelines(canvasId, withWorkspace)
  return mergeGuidelines([
    inherited.filter((d) => d.scope === 'instance'),
    inherited.filter((d) => d.scope === 'workspace'),
    store.getGuidelines(canvasId).map((d) => ({ ...d, scope: 'canvas' as const })),
  ])
}

/** Patch design-guide metadata (card position, display title) without touching
 *  the content: no version snapshot, position changes make no activity noise. */
export function patchGuideline(
  canvasId: string,
  name: string,
  patch: { x?: number; y?: number; title?: string },
  actor: Actor,
): boolean {
  const clean: { x?: number; y?: number; title?: string } = {}
  if (patch.x !== undefined || patch.y !== undefined) {
    if (!Number.isFinite(patch.x) || !Number.isFinite(patch.y)) return false
    clean.x = patch.x
    clean.y = patch.y
  }
  if (patch.title !== undefined)
    clean.title = patch.title.replace(/\s+/g, ' ').trim().slice(0, MAX_GUIDELINE_TITLE_CHARS)
  if (Object.keys(clean).length === 0) return false
  const doc = store.patchGuideline(canvasId, name.trim().toLowerCase(), clean)
  if (!doc) return false
  broadcast(canvasId, { type: 'guidelines', name: doc.name, doc, actor })
  if (clean.title !== undefined) logActivity(canvasId, actor, `renamed a design guide to “${guidelineTitle(doc)}”`)
  return true
}

/* Per-process memory of which docs each agent has read, keyed by doc: a
   workspace or instance doc read on one canvas is read on all of them; a
   canvas doc is read per canvas. A doc that appears later — a new
   workspace rule, the canvas moving into a workspace — is unread. Worst
   case after a restart is one extra nudge, same trade-off as the task
   log's announce tracking. `agent` identifies the agent across canvases
   (MCP: the connected account plus the agent_name). */
const guidelinesSeen = new Map<string, Set<string>>()

function docKey(canvasId: string, doc: ScopedGuidelineDoc): string {
  if (doc.scope === 'canvas') return `canvas:${canvasId}:${doc.name}`
  if (doc.scope === 'workspace') return `workspace:${store.getCanvas(canvasId)?.workspaceId ?? ''}:${doc.name}`
  return `instance::${doc.name}`
}

/** Mark docs read; with no `docs`, every doc the canvas follows right now —
 *  reading the list or any doc counts, the agent picks the relevant ones. */
export function markGuidelinesSeen(
  canvasId: string,
  agent: string,
  withWorkspace: boolean,
  docs: ScopedGuidelineDoc[] = effectiveGuidelines(canvasId, withWorkspace),
) {
  const seen = guidelinesSeen.get(agent) ?? new Set<string>()
  for (const doc of docs) seen.add(docKey(canvasId, doc))
  guidelinesSeen.set(agent, seen)
}

/** The docs this canvas follows that the agent has not seen yet — minus the
 *  instance's rules, which get_guide hands every agent up front. */
export function unreadGuidelines(canvasId: string, agent: string, withWorkspace: boolean): ScopedGuidelineDoc[] {
  const seen = guidelinesSeen.get(agent)
  return effectiveGuidelines(canvasId, withWorkspace).filter(
    (doc) => !(doc.scope === 'instance' && doc.kind === 'instructions') && !seen?.has(docKey(canvasId, doc)),
  )
}
