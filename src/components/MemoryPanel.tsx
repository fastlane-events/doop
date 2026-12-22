import { useMemo, useState } from 'react'
import { mergeGuidelines } from '../../shared/types'
import type { InheritedScope } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { api, noticeFailure } from '../lib/api'
import { timeAgo } from '../lib/time'
import { Switch } from './ui/switch'
import { TrashIcon } from './ui/icons'
import { Button } from './ui/button'
import { PanelBody } from './ui/panel'
import { ListHint, ListItem, ListMeta, ListSection } from './ui/list'
import { ConfirmDialog } from './ui/alert-dialog'
import { DoopMark } from './Logo'
import { GuideModal, GuideRow, guideTitle, type GuideSource } from './GuideModal'
import { useT } from '@/lib/i18n'

const SCOPE_BADGES: Record<InheritedScope, string> = { workspace: 'Workspace', instance: 'Instance' }

/** Style guides, captured decisions and suggested rules for the canvas. */
export function MemoryPanel() {
  const canvasId = useStore((s) => s.canvas?.id)
  const docs = useStore((s) => s.canvas?.guidelines)
  const inheritedDocs = useStore((s) => s.canvas?.inheritedGuidelines)
  const decisions = useStore((s) => s.decisions)
  const captureEnabled = useStore((s) => s.canvas?.decisionCaptureEnabled !== false)
  const [savingCapture, setSavingCapture] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const deleting = decisions.find((d) => d.id === deleteId)
  const proposals = useStore((s) => s.proposals)
  /* view and comment links read Memory; they do not curate it */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  /** slug of the open guide, '' = create a new one, null = closed */
  const [openGuide, setOpenGuide] = useState<string | null>(null)
  /** name of the open inherited (read-only) guide */
  const [openInherited, setOpenInherited] = useState<string | null>(null)
  const t = useT()

  /* the workspace and instance docs this canvas follows: merged the way the
     server merges them — a style doc a canvas doc of the same name
     overrides drops out, an organisation rule (instructions) never does */
  const inherited = useMemo(() => {
    const own = new Set((docs ?? []).map((d) => d.name))
    const layers = inheritedDocs ?? []
    return mergeGuidelines([
      layers.filter((d) => d.scope === 'instance'),
      layers.filter((d) => d.scope === 'workspace'),
    ]).filter((d) => d.kind === 'instructions' || !own.has(d.name))
  }, [docs, inheritedDocs])
  /* a view or comment link reads the guides but gets no save or history */
  const source = useMemo<GuideSource | null>(
    () =>
      canvasId && !readOnly
        ? {
            history: (name) => api.guidelineHistory(canvasId, name),
            save: (name, markdown, title, kind) => api.setGuideline(canvasId, name, markdown, title, kind),
          }
        : null,
    [canvasId, readOnly],
  )

  if (!canvasId) return null

  const ownDocs = docs ?? []
  /* an organisation rule hides a canvas doc that shares its name (one that
     predates the rule — new ones are refused); it can still be deleted */
  const ruleNames = new Set(inherited.filter((d) => d.kind === 'instructions').map((d) => d.name))
  const inheritedOpen = inherited.find((d) => d.name === openInherited)
  const pending = readOnly ? [] : proposals.filter((p) => p.status === 'pending')
  const empty = ownDocs.length === 0 && inherited.length === 0 && decisions.length === 0 && pending.length === 0

  return (
    <PanelBody className="flex flex-col py-2">
      {empty && (
        <div className="border-b border-line-soft px-4 py-3.5">
          <p className="text-body font-semibold text-ink">{t('panels.memoryIntro')}</p>
          <ul className="mt-2.5 flex flex-col gap-2 pl-4">
            <li className="text-label leading-normal text-ink-soft">
              <b>{t('panels.memoryRules')}</b> {t('panels.memoryIntroRules')}
            </li>
            <li className="text-label leading-normal text-ink-soft">
              <b>{t('panels.memoryDecisions')}</b> {t('panels.memoryIntroDecisions')}
            </li>
          </ul>
        </div>
      )}

      {pending.map((p) => (
        <div key={p.id} className="mx-4 mt-3 rounded-card border border-brand bg-surface px-3.5 py-3 shadow-card">
          <div className="text-micro font-semibold uppercase tracking-wider text-accent-ink">
            <DoopMark size={11} /> {t('panels.memorySuggestion')}
          </div>
          <div className="mt-1.5 text-body font-semibold text-ink">{p.rule.replace(/^-\s*/, '')}</div>
          <div className="mt-1.5 text-caption text-ink-faint">
            {p.rationale} · {t('panels.memoryFromDecisions', { count: p.basedOn.length })} → “
            {p.guideTitle ?? guideTitle({ name: p.guideName })}”
          </div>
          <div className="mt-2.5 flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="text-caption"
              onClick={() =>
                api.resolveProposal(canvasId, p.id, false).catch(noticeFailure(t('panels.memoryProposalFailed')))
              }
            >
              {t('panels.memoryDismiss')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              className="text-caption"
              onClick={() =>
                api.resolveProposal(canvasId, p.id, true).catch(noticeFailure(t('panels.memoryProposalFailed')))
              }
            >
              {t('panels.memoryAddToRules')}
            </Button>
          </div>
        </div>
      ))}

      <ListSection>
        <span>{t('panels.memoryRules')}</span>
        {!readOnly && (
          <Button
            variant="solid"
            size="sm"
            className="flex-none text-caption font-semibold"
            onClick={() => setOpenGuide('')}
          >
            {t('panels.memoryNew')}
          </Button>
        )}
      </ListSection>
      {ownDocs.length === 0 && inherited.length === 0 && <ListHint>{t('panels.memoryRulesHint')}</ListHint>}
      {ownDocs.map((d) => (
        <GuideRow
          key={d.name}
          doc={d}
          warning={ruleNames.has(d.name) ? 'Hidden by an organisation rule of the same name' : undefined}
          onOpen={() => setOpenGuide(d.name)}
        />
      ))}
      {inherited.map((d) => (
        <GuideRow
          key={`${d.scope}:${d.name}`}
          doc={d}
          badge={SCOPE_BADGES[d.scope as InheritedScope]}
          onOpen={() => setOpenInherited(d.name)}
        />
      ))}

      {(!readOnly || decisions.length > 0) && (
        <>
          <ListSection>
            <span>{t('panels.memoryDecisions')}</span>
          </ListSection>
          {!readOnly && (
            <ListItem className="gap-1">
              <label className="flex items-center justify-between gap-2 text-body font-medium text-ink">
                {t('panels.memoryCapture')}
                <Switch
                  size="sm"
                  checked={captureEnabled}
                  disabled={savingCapture}
                  onCheckedChange={(enabled) => {
                    setSavingCapture(true)
                    void api
                      .setDecisionCapture(canvasId, enabled)
                      .catch(noticeFailure(t('panels.memoryCaptureFailed')))
                      .finally(() => setSavingCapture(false))
                  }}
                />
              </label>
              <ListMeta>{t('panels.memoryCaptureHint')}</ListMeta>
            </ListItem>
          )}
          {decisions.map((d) => (
            <ListItem key={d.id} title={d.summary ? `${d.from}: “${d.text}”` : undefined}>
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 text-body wrap-anywhere text-ink">{d.summary ?? `“${d.text}”`}</span>
                {!readOnly && (
                  <Button
                    variant="bare"
                    size="icon-sm"
                    className="hover:text-accent-ink"
                    title={t('panels.memoryDeleteDecision')}
                    aria-label={t('panels.memoryDeleteDecision')}
                    onClick={() => setDeleteId(d.id)}
                  >
                    <TrashIcon size="rail" />
                  </Button>
                )}
              </div>
              <ListMeta>
                {d.from}
                {d.agentName ? ` → ${d.agentName}` : ''} · {timeAgo(d.at)}
                {d.distilledAt ? ` · ${t('panels.memoryDistilled')}` : ''}
              </ListMeta>
            </ListItem>
          ))}
        </>
      )}

      {deleting && !readOnly && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleteId(null)
          }}
          title={t('panels.memoryDeleteDecisionTitle')}
          description={
            <>
              <span className="mb-2 line-clamp-3 wrap-anywhere">“{deleting.summary ?? deleting.text}”</span>
              {t('panels.memoryDeleteDecisionHint')}
            </>
          }
          confirmLabel={t('panels.memoryDeleteDecision')}
          destructive
          onConfirm={() => {
            void api.deleteDecision(canvasId, deleting.id).catch(noticeFailure(t('panels.memoryDeleteDecisionFailed')))
          }}
        />
      )}

      {openGuide !== null && (
        <GuideModal
          doc={ownDocs.find((d) => d.name === openGuide) ?? null}
          creating={openGuide === ''}
          source={source}
          onClose={() => setOpenGuide(null)}
        />
      )}
      {openInherited !== null && (
        <GuideModal
          doc={inheritedOpen ?? null}
          creating={false}
          source={null}
          badge={inheritedOpen && SCOPE_BADGES[inheritedOpen.scope as InheritedScope]}
          onClose={() => setOpenInherited(null)}
        />
      )}
    </PanelBody>
  )
}
