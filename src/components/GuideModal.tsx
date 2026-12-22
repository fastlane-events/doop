import { useCallback, useEffect, useMemo, useState } from 'react'
import type { GuidelineDoc, GuidelineKind } from '../../shared/types'
import type { GuidelineSaveResult, GuidelineVersion } from '../lib/api'
import { Callout } from './ui/callout'
import { timeAgo } from '../lib/time'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { ListHint, ListMeta, ListRow, ListSection, ListSummary, ListTitle } from './ui/list'
import { MarkdownBlock, Modal, ModalActions, ModalLede, ModalSpacer, ModalTitle } from './ui/modal'
import { ConfirmDialog } from './ui/alert-dialog'
import { getLocale, t as translate, useT } from '@/lib/i18n'

const MAX_GUIDELINE_CHARS = 24_000
const MAX_TITLE_CHARS = 80

/* Timestamp/author line under a modal heading. */
const meta = 'mt-1.5 text-caption text-ink-faint'
const errorText = 'mt-2.5 text-copy text-accent-ink'
const modalHead = 'flex flex-wrap items-baseline gap-2.5'

const KIND_LABELS: Record<GuidelineKind, string> = { style: 'Style guide', instructions: 'Agent instructions' }

/** Pretty display name: explicit title, else the prettified slug. */
export function guideTitle(doc: Pick<GuidelineDoc, 'name' | 'title'>): string {
  return doc.title ?? doc.name.replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function summarize(markdown: string): string {
  for (const raw of markdown.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim()
    if (line) return line.length > 90 ? line.slice(0, 87) + '…' : line
  }
  return ''
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** Where a set of guides is read and written: a canvas, a workspace, or the
 *  install. Saving empty markdown deletes the guide. */
export interface GuideSource {
  history(name: string): Promise<GuidelineVersion[]>
  save(name: string, markdown: string, title?: string, kind?: GuidelineKind): Promise<unknown>
}

type Mode = 'read' | 'edit' | 'history'

/** One design guide in a modal: read, edit (title, kind + markdown), version
 *  history with restore, delete. creating opens in create mode; no source
 *  makes it read-only, with `badge` naming where the guide comes from. */
export function GuideModal({
  doc,
  creating,
  source,
  badge,
  onClose,
}: {
  doc: GuidelineDoc | null
  creating: boolean
  source: GuideSource | null
  badge?: string
  onClose: () => void
}) {
  const [mode, setMode] = useState<Mode>('read')
  const [titleDraft, setTitleDraft] = useState('')
  const [kindDraft, setKindDraft] = useState<GuidelineKind>('style')
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const t = useT()

  async function save(slug: string, markdown: string, title?: string, kind?: GuidelineKind) {
    if (busy || !source) return
    setBusy(true)
    setError(null)
    try {
      await source.save(slug, markdown, title, kind)
      if (markdown.trim() && !creating) setMode('read')
      else onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : t('panels.memorySaveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const editing = !!source && (creating || mode === 'edit')

  return (
    <Modal size="xl" onClose={() => !busy && onClose()}>
      <>
        {editing ? (
          <>
            <ModalTitle className="sr-only">
              {creating ? t('panels.memoryNewRule') : t('panels.memoryEditRule')}
            </ModalTitle>
            <Input
              variant="well"
              inputSize="lg"
              className="font-display font-semibold md:text-heading"
              autoFocus={creating}
              placeholder={t('panels.memoryNamePlaceholder')}
              value={titleDraft}
              maxLength={MAX_TITLE_CHARS}
              disabled={busy}
              onChange={(e) => setTitleDraft(e.target.value)}
            />
            <div className="flex flex-wrap items-center gap-2.5">
              <div className={meta}>
                {t('panels.memoryId')} {creating ? slugify(titleDraft) || '…' : doc?.name}
              </div>
              <ModalSpacer />
              <Select value={kindDraft} disabled={busy} onValueChange={(v) => setKindDraft(v as GuidelineKind)}>
                <SelectTrigger size="sm" className="mt-1.5" aria-label="Kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="style">{KIND_LABELS.style} — how frames look</SelectItem>
                  <SelectItem value="instructions">{KIND_LABELS.instructions} — how agents work</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Textarea
              className="mt-3 min-h-[38dvh] resize-y rounded-card bg-surface px-4 py-3.5 font-mono leading-relaxed focus:ring-0 sm:min-h-[46vh] md:text-body"
              autoFocus={!creating}
              placeholder={t('panels.memoryRulePlaceholder')}
              value={draft}
              maxLength={MAX_GUIDELINE_CHARS}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />
            {error && <p className={errorText}>{error}</p>}
            <ModalActions className="items-center">
              <span className={meta}>
                {draft.length.toLocaleString(getLocale())} / {MAX_GUIDELINE_CHARS.toLocaleString(getLocale())}
              </span>
              <ModalSpacer />
              <Button variant="ghost" disabled={busy} onClick={() => (creating ? onClose() : setMode('read'))}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={busy || !draft.trim() || (creating && !slugify(titleDraft))}
                onClick={() =>
                  creating
                    ? save(slugify(titleDraft), draft, titleDraft.trim(), kindDraft)
                    : save(doc!.name, draft, titleDraft.trim() || undefined, kindDraft)
                }
              >
                {busy ? t('panels.memorySaving') : t('common.save')}
              </Button>
            </ModalActions>
          </>
        ) : !doc ? (
          /* deleted while open (possibly by someone else) */
          <>
            <ModalTitle className="sr-only">{t('panels.memoryRule')}</ModalTitle>
            <ModalLede>{t('panels.memoryGuideGone')}</ModalLede>
            <ModalActions>
              <Button variant="ghost" onClick={onClose}>
                {t('common.close')}
              </Button>
            </ModalActions>
          </>
        ) : mode === 'history' && source ? (
          <GuideHistory
            source={source}
            doc={doc}
            busy={busy}
            onRestore={(markdown) => save(doc.name, markdown)}
            onBack={() => setMode('read')}
          />
        ) : (
          <>
            <div className={modalHead}>
              <ModalTitle>{guideTitle(doc)}</ModalTitle>
              <Badge tone="outline" className="rounded-full px-2 py-px">
                {doc.name}
              </Badge>
              {doc.kind === 'instructions' && (
                <Badge className="rounded-full px-2 py-px">{KIND_LABELS.instructions}</Badge>
              )}
              {badge && (
                <Badge tone="accent" className="rounded-full px-2 py-px">
                  {badge}
                </Badge>
              )}
            </div>
            <div className={meta}>
              {t('panels.memoryEditedBy', {
                name: doc.updatedBy,
                date: new Date(doc.updatedAt).toLocaleString(getLocale()),
              })}
              {!source && badge ? ` — inherited from the ${badge.toLowerCase()}; only its admins can change it` : ''}
            </div>
            <MarkdownBlock>{doc.markdown}</MarkdownBlock>
            {error && <p className={errorText}>{error}</p>}
            <ModalActions>
              {source && (
                <>
                  <Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>
                    {t('common.delete')}
                  </Button>
                  <ConfirmDialog
                    open={confirmDelete}
                    onOpenChange={setConfirmDelete}
                    title={t('panels.memoryDeleteTitle', { title: guideTitle(doc) })}
                    description={t('panels.memoryDeleteDescription')}
                    confirmLabel={t('panels.memoryDeleteConfirm')}
                    destructive
                    onConfirm={() => save(doc.name, '')}
                  />
                </>
              )}
              <ModalSpacer />
              <Button variant="ghost" disabled={busy} onClick={onClose}>
                {t('common.close')}
              </Button>
              {source && (
                <>
                  <Button variant="ghost" disabled={busy} onClick={() => setMode('history')}>
                    {t('panels.memoryHistory')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => {
                      setTitleDraft(guideTitle(doc))
                      setKindDraft(doc.kind)
                      setDraft(doc.markdown)
                      setError(null)
                      setMode('edit')
                    }}
                  >
                    {t('panels.memoryEdit')}
                  </Button>
                </>
              )}
            </ModalActions>
          </>
        )}
      </>
    </Modal>
  )
}

function GuideHistory({
  source,
  doc,
  busy,
  onRestore,
  onBack,
}: {
  source: GuideSource
  doc: GuidelineDoc
  busy: boolean
  onRestore: (markdown: string) => void
  onBack: () => void
}) {
  const [versions, setVersions] = useState<GuidelineVersion[] | null>(null)
  const [previewIdx, setPreviewIdx] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const t = useT()

  useEffect(() => {
    let alive = true
    source
      .history(doc.name)
      .then((h) => alive && setVersions(h))
      .catch(
        (e) =>
          alive &&
          setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : translate('panels.memoryHistoryFailed')),
      )
    return () => {
      alive = false
    }
  }, [source, doc.name])

  const preview = previewIdx !== null ? versions?.[previewIdx] : undefined

  return (
    <>
      <div className={modalHead}>
        <ModalTitle>{t('panels.memoryHistoryTitle', { title: guideTitle(doc) })}</ModalTitle>
      </div>
      {error && <p className={errorText}>{error}</p>}
      {preview ? (
        <>
          <div className={meta}>
            {t(preview.markdown ? 'panels.memorySavedBy' : 'panels.memoryDeletedBy', {
              name: preview.savedBy,
              date: new Date(preview.savedAt).toLocaleString(getLocale()),
            })}
          </div>
          {preview.markdown ? (
            <MarkdownBlock>{preview.markdown}</MarkdownBlock>
          ) : (
            <ModalLede>{t('panels.memoryDeletionVersion')}</ModalLede>
          )}
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={() => setPreviewIdx(null)}>
              {t('common.back')}
            </Button>
            <ModalSpacer />
            <Button
              variant="primary"
              disabled={busy || !preview.markdown || preview.markdown === doc.markdown}
              onClick={() => onRestore(preview.markdown)}
            >
              {busy ? t('panels.memoryRestoring') : t('panels.memoryRestore')}
            </Button>
          </ModalActions>
        </>
      ) : (
        <>
          <div className="mt-3.5 overflow-hidden rounded-card border border-line bg-surface">
            {versions?.length === 0 && <ModalLede>{t('panels.memoryNoVersions')}</ModalLede>}
            {(versions ?? []).map((v, i) => (
              <ListRow
                key={v.savedAt + v.savedBy}
                className="border-b-0 border-t border-line-soft first:border-t-0"
                onClick={() => setPreviewIdx(i)}
              >
                <ListTitle>
                  {v.markdown === ''
                    ? t('panels.memoryVersionDeleted')
                    : v.markdown === doc.markdown
                      ? t('panels.memoryVersionCurrent')
                      : `v${(versions?.length ?? 0) - i}`}
                </ListTitle>
                <ListSummary>{v.markdown ? summarize(v.markdown) : '—'}</ListSummary>
                <ListMeta>
                  {v.savedBy} · {new Date(v.savedAt).toLocaleString(getLocale())}
                </ListMeta>
              </ListRow>
            ))}
          </div>
          <ModalActions>
            <Button variant="ghost" disabled={busy} onClick={onBack}>
              {t('common.back')}
            </Button>
          </ModalActions>
        </>
      )}
    </>
  )
}

/** The rows of a guide list: title, a one-line summary, who edited it last.
 *  `badge` marks a row's origin (an inherited scope) or its kind. */
export function GuideRow({
  doc,
  badge,
  warning,
  onOpen,
}: {
  doc: GuidelineDoc
  badge?: string
  /** why this doc is not in effect, shown under its summary */
  warning?: string
  onOpen: () => void
}) {
  return (
    <ListRow onClick={onOpen}>
      <ListTitle>
        {guideTitle(doc)}
        {badge && (
          <Badge tone="accent" className="ml-1.5 rounded-full px-1.5 py-0 text-micro">
            {badge}
          </Badge>
        )}
        {doc.kind === 'instructions' && (
          <Badge className="ml-1.5 rounded-full px-1.5 py-0 text-micro">{KIND_LABELS.instructions}</Badge>
        )}
      </ListTitle>
      <ListSummary>{summarize(doc.markdown)}</ListSummary>
      {warning && <span className="text-caption text-accent-ink">{warning}</span>}
      <ListMeta>
        {doc.updatedBy} · {timeAgo(doc.updatedAt)}
      </ListMeta>
    </ListRow>
  )
}

/** A whole scope's guides — a workspace's or the install's — for the settings
 *  pages: the list, a "+ New" for those who may write, and the modal. */
function GuideList({
  docs,
  source,
  hint,
}: {
  docs: GuidelineDoc[]
  /** null = read-only */
  source: GuideSource | null
  hint: string
}) {
  const t = useT()
  /** slug of the open guide, '' = create a new one, null = closed */
  const [open, setOpen] = useState<string | null>(null)
  return (
    <div className="flex flex-col">
      <ListSection>
        <span>{t('panels.memoryRules')}</span>
        {source && (
          <Button variant="solid" size="sm" className="flex-none" onClick={() => setOpen('')}>
            {t('panels.memoryNew')}
          </Button>
        )}
      </ListSection>
      {docs.length === 0 && <ListHint>{hint}</ListHint>}
      {docs.map((d) => (
        <GuideRow key={d.name} doc={d} onOpen={() => setOpen(d.name)} />
      ))}
      {open !== null && (
        <GuideModal
          doc={docs.find((d) => d.name === open) ?? null}
          creating={open === ''}
          source={source}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  )
}

/** Reads and writes one scope's guides over REST. */
export interface ScopeGuidesApi extends GuideSource {
  list(): Promise<GuidelineDoc[]>
  save(name: string, markdown: string, title?: string, kind?: GuidelineKind): Promise<GuidelineSaveResult>
}

/** A workspace's or the install's guides, loaded from `scopeApi` and
 *  reloaded after every save. Pass a stable (memoized) `scopeApi`. */
export function ScopedGuides({
  scopeApi,
  canEdit,
  hint,
}: {
  scopeApi: ScopeGuidesApi
  canEdit: boolean
  hint: string
}) {
  const [docs, setDocs] = useState<GuidelineDoc[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** canvases whose same-named doc the last saved rule now hides */
  const [hidden, setHidden] = useState<{ rule: string; canvases: { id: string; name: string }[] } | null>(null)
  const reload = useCallback(
    () =>
      scopeApi
        .list()
        .then(setDocs)
        .catch((e) => setError(e instanceof Error ? e.message.replace(/^\d+\s*/, '') : 'could not load the rules')),
    [scopeApi],
  )
  useEffect(() => {
    void reload()
  }, [reload])
  const source = useMemo<GuideSource | null>(
    () =>
      canEdit
        ? {
            history: (name) => scopeApi.history(name),
            save: async (name, markdown, title, kind) => {
              const saved = await scopeApi.save(name, markdown, title, kind)
              setHidden(saved.hidden?.length ? { rule: name, canvases: saved.hidden } : null)
              await reload()
            },
          }
        : null,
    [canEdit, scopeApi, reload],
  )
  if (error) return <p className={errorText}>{error}</p>
  if (!docs) return <ListHint>…</ListHint>
  return (
    <>
      {hidden && (
        <Callout tone="error" className="mx-4 mt-3">
          “{hidden.rule}” now hides the canvas doc of the same name on {hidden.canvases.length}{' '}
          {hidden.canvases.length === 1 ? 'canvas' : 'canvases'}: {hidden.canvases.map((c) => c.name).join(', ')}. Their
          editors see it flagged in Memory and can delete or rename it.
        </Callout>
      )}
      <GuideList docs={docs} source={source} hint={hint} />
    </>
  )
}
