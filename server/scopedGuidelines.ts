import express from 'express'
import * as actions from './actions.ts'
import * as persist from './db/persist.ts'
import { store } from './store.ts'
import { requireWorkspace } from './workspaces.ts'
import { isGuidelineKind } from '../shared/types.ts'
import type { GuidelineDoc, InheritedScope } from '../shared/types.ts'

/**
 * The REST bodies for workspace and instance guidelines, shared by the
 * workspace routes below and the admin router (server/admin.ts). Each route
 * checks who may read or write first; these mirror the canvas guideline
 * routes in server/routes/designTokens.ts. The workspace routes live here, not
 * in server/workspaces.ts, which the actions depend on.
 */

export function listScoped(res: express.Response, scope: InheritedScope, scopeId: string) {
  res.json(store.getScopedGuidelines(scope, scopeId))
}

/* doc history, newest first — '' markdown rows mark deletions */
export async function sendScopedHistory(
  req: express.Request<{ name: string }>,
  res: express.Response,
  scope: InheritedScope,
  scopeId: string,
) {
  const rows = await persist.listScopedGuidelineVersions(scope, scopeId, req.params.name.toLowerCase())
  res.json(rows.map((v) => ({ markdown: v.markdown, savedAt: v.savedAt, savedBy: v.savedBy })))
}

/* upsert a named doc; empty markdown deletes it */
export async function putScoped(
  req: express.Request<{ name: string }>,
  res: express.Response,
  scope: InheritedScope,
  scopeId: string,
) {
  const { markdown, title, kind } = req.body ?? {}
  if (kind !== undefined && !isGuidelineKind(kind))
    return res.status(400).json({ error: "kind must be 'style' or 'instructions'" })
  const actor = actions.resolveActor({ name: req.user!.name, kind: 'user' })
  let doc: GuidelineDoc | null
  try {
    doc = actions.setScopedGuideline(
      scope,
      scopeId,
      req.params.name,
      String(markdown ?? ''),
      actor,
      typeof title === 'string' ? title : undefined,
      kind,
    )
  } catch (e) {
    return res.status(400).json({ error: e instanceof Error ? e.message : 'invalid doc' })
  }
  if (!doc) return res.json({ ok: true, deleted: true })
  /* a rule hides any same-named canvas doc below it: say which */
  const hidden = doc.kind === 'instructions' ? await actions.shadowedCanvasDocs(scope, scopeId, doc.name) : []
  res.json({ ok: true, doc, ...(hidden.length ? { hidden } : {}) })
}

/** /api/workspaces/:id/guidelines: the docs every canvas in the workspace
 *  inherits. Members read them (an agent on any of its canvases does anyway),
 *  admins write them. */
export const workspaceGuidelinesRouter = express.Router()

workspaceGuidelinesRouter.get('/:id/guidelines', (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (ws) listScoped(res, 'workspace', ws.id)
})

workspaceGuidelinesRouter.get('/:id/guidelines/:name/history', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (ws) await sendScopedHistory(req, res, 'workspace', ws.id)
})

workspaceGuidelinesRouter.put('/:id/guidelines/:name', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (ws) await putScoped(req, res, 'workspace', ws.id)
})
