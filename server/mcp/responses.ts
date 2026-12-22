import { store } from '../store.ts'
import { type FittedFrame, fitNotes } from '../frameFit.ts'
import * as actions from '../actions.ts'
import { ESCAPED_HTML_NOTE, looksEscapedHtml } from '../../shared/escapedHtml.ts'
import { previewOf, type CanvasPreview } from '../chatgptApp.ts'
import { componentWriteNotes } from '../componentTools.ts'
import type { Actor, Frame, ScopedGuidelineDoc } from '../../shared/types.ts'
import { workspaceRules } from '../guide.ts'
import { docLabel } from '../sharedToolHandlers.ts'
import * as workspaces from '../workspaces.ts'

export function text(data: unknown) {
  return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] }
}

/** Result payload plus a workflow nudge the agent reads at its decision point. */
export function textWithNudge(data: unknown, nudge: string) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(data, null, 2) },
      { type: 'text' as const, text: nudge },
    ],
  }
}

export const REVIEW_NUDGE =
  'You have not seen this design yet. Call get_frame_screenshot on it now, judge it against the review checkpoints (fit, spacing, hierarchy, contrast, alignment, realism), and fix any issues before moving on.'

export type ToolContent = { content: { type: 'text' | 'image'; [k: string]: unknown }[] }

/** Reaches agents whose session predates set_status (or who skipped the guide). */
export async function appendStatusNudge<T extends ToolContent>(result: T, canvasId: string, actor?: Actor): Promise<T> {
  if (!actor) return result
  if (await actions.hasAnnouncedTask(canvasId, actor)) return result
  result.content.push({
    type: 'text' as const,
    text: 'You have not announced what you are working on. Call set_status with a one-line, present-tense summary (e.g. "Designing a pricing page, dark editorial style") — it shows live next to your name and builds your task history in the panel. Update it when your focus shifts; clear it with "" when done.',
  })
  return result
}

/** Tells an agent its markup arrived escaped — actions.ts already decoded it. */
export function withEscapeNote<T extends { content: { type: 'text' | 'image'; [k: string]: unknown }[] }>(
  result: T,
  sent: string,
): T {
  if (looksEscapedHtml(sent)) result.content.push({ type: 'text' as const, text: ESCAPED_HTML_NOTE })
  return result
}

/** What a frame write could not do with components. */
export function withComponentNotes<T extends ToolContent>(result: T, frame: Frame, options?: { review?: boolean }): T {
  return withNotesFirst(result, componentWriteNotes(frame, options))
}

/** What fit_to_content did, right after the result's data: it says what the frame's size now is. */
export function withFitNote<T extends ToolContent>(result: T, fit: FittedFrame | undefined): T {
  return withNotesFirst(result, fitNotes(fit))
}

/** Notes right after the result's data, ahead of the generic nudges: they name the call to make. */
export function withNotesFirst<T extends ToolContent>(result: T, notes: string[]): T {
  result.content.splice(1, 0, ...notes.map((note) => ({ type: 'text' as const, text: note })))
  return result
}

export function err(message: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true }
}

/** Who reads a canvas's guidelines: an agent, identified across canvases
 *  (the connected account plus its agent_name), and whether the account
 *  has durable access to the canvas — the workspace's docs need it. */
export interface GuidelineReader {
  agent: string
  workspace: boolean
}

/** Reaches agents that start designing without having read the canvas's
 *  guidelines. The workspace's rules come in full — get_guide does not carry
 *  them — and count as read once delivered; the instance's rules are never
 *  repeated here, get_guide already delivered them. */
export function withGuidelinesNudge<T extends ToolContent>(result: T, canvasId: string, reader: GuidelineReader): T {
  const unread = actions.unreadGuidelines(canvasId, reader.agent, reader.workspace)
  if (unread.length === 0) return result
  const rules = unread.filter((d) => d.scope === 'workspace' && d.kind === 'instructions')
  const rest = unread.filter((d) => !rules.includes(d))
  const style = rest.filter((d) => d.kind === 'style')
  const notes = rest.filter((d) => d.kind === 'instructions')
  const lines = [
    ...(style.length
      ? [
          `This canvas has style guides you have not read: ${style.map(docLabel).join(', ')}. Call get_guidelines({ canvas_id, name }) for each relevant one NOW and make your design follow them.`,
        ]
      : []),
    ...(notes.length
      ? [
          `This canvas has notes from its editors you have not read: ${notes.map(docLabel).join(', ')}. Read them with get_guidelines({ canvas_id, name }).`,
        ]
      : []),
  ]
  if (lines.length) result.content.push({ type: 'text' as const, text: lines.join('\n\n') })
  return withWorkspaceRules(result, canvasId, reader, rules)
}

/** The rules of a canvas's workspace in full, counted as read. */
export function withWorkspaceRules<T extends ToolContent>(
  result: T,
  canvasId: string,
  reader: GuidelineReader,
  docs: ScopedGuidelineDoc[] = actions.effectiveGuidelines(canvasId, reader.workspace),
): T {
  const rules = docs.filter((d) => d.scope === 'workspace' && d.kind === 'instructions')
  if (!rules.length) return result
  const workspaceId = store.getCanvas(canvasId)?.workspaceId ?? ''
  const name = workspaces.getWorkspace(workspaceId)?.name ?? workspaceId
  result.content.push({ type: 'text' as const, text: workspaceRules(name, rules) })
  actions.markGuidelinesSeen(canvasId, reader.agent, reader.workspace, rules)
  return result
}

/** Attaches the data behind the ChatGPT preview card (server/chatgptApp.ts):
 *  the frames a tool touched, as `structuredContent`. Only for a client that
 *  embeds the card: the card's data is not the tool's answer, and a client
 *  that reads `structuredContent` in place of `content` (Claude Code,
 *  opencode, Codex) would see nothing else, no pages, positions, notes or
 *  HUMAN FEEDBACK (#526). */
export function attachPreview<T extends { content: unknown[] }>(
  result: T,
  canvasId: string,
  frames: Frame[],
  mode: 'image' | 'link' = 'image',
): T & { structuredContent: CanvasPreview } {
  const canvas = store.getCanvas(canvasId)
  const preview = previewOf({ id: canvasId, name: canvas?.name ?? '' }, frames)
  /* A fresh capture already went to the agent. Loading the card's URL would
     request a different, metered still. Keep just the link to the frame. */
  if (mode === 'link') for (const frame of preview.frames) frame.image_url = ''
  return { ...result, structuredContent: preview }
}
