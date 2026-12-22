import { Piscina } from 'piscina'
import { afterEach, expect, it, vi } from 'vitest'
import { propertyRequest } from '../shared/componentPropertyCommand.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import type { Frame } from '../shared/types.ts'
import { deleteFrame, restFramesThrough, saveFrame, settleWrites } from '../server/db/persist.ts'

const insert = vi.hoisted(() => vi.fn())
vi.mock('../server/db/index.ts', () => ({
  db: {
    insert: () => ({ values: (row: unknown) => ({ onConflictDoUpdate: async () => insert(row) }) }),
    delete: () => ({ where: async () => {} }),
  },
}))

restFramesThrough(() => [])
afterEach(() => {
  vi.restoreAllMocks()
  insert.mockClear()
})

function large(id: string): Frame {
  return {
    id,
    canvasId: 'canvas',
    name: id,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    html: `<div ${DOOP_ATTR.instance}="chip">${id}${'x'.repeat(35000)}</div>`,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  }
}

function pauseCompaction() {
  let finish!: () => void
  const paused = new Promise<void>((resolve) => {
    finish = resolve
  })
  const started = new Promise<void>((resolve) => {
    vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async () => {
      resolve()
      await paused
      return { ok: true, parsedBytes: 10, parseMs: 1, output: 'old' }
    })
  })
  return { started, finish }
}

it('does not insert an old row after deletion, even if its id is reused', async () => {
  const frame = large('deleted')
  const work = pauseCompaction()
  saveFrame(frame, true)
  await work.started
  deleteFrame(frame.id, frame.canvasId)
  const replacement = { ...frame, html: 'replacement' }
  saveFrame(replacement)
  work.finish()
  await settleWrites(() => replacement)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'replacement' }))
})

it('cannot let an earlier compaction overwrite a newer save', async () => {
  const frame = large('updated')
  const work = pauseCompaction()
  saveFrame(frame, true)
  await work.started
  frame.html = 'newer'
  frame.updatedAt++
  saveFrame(frame, true)
  work.finish()
  await settleWrites(() => frame)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'newer', updatedAt: 2 }))
})

it('keeps a guarded edit possible when a burst leaves the fifth save expanded', async () => {
  const def = {
    ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
    rev: 1,
    template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
    props: [{ name: 'label', type: 'text' as const }],
  }
  const source = '<!--' + 'x'.repeat(35000) + '--><doop-use component="cbutton001" id="abc123" label="Old"></doop-use>'
  const frames = Array.from({ length: 5 }, (_, i) => large('burst-' + i))
  const target = frames[4]!
  target.html = wakingHtml(source, [def], target.id)
  const work = pauseCompaction()
  for (const frame of frames) saveFrame(frame, true)
  await work.started
  try {
    expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: target.html }))
    const { canvasId, id: frameId } = target
    const request = propertyRequest('server', canvasId, 'ada', {
      type: 'set-component-property',
      canvasId,
      frameId,
      requestId: 'server:' + Date.now() + ':burst',
      baseVersion: 1,
      componentId: def.id,
      revision: def.rev,
      instanceId: 'abc123',
      property: 'label',
      expected: { kind: 'literal', value: 'Old' },
      expectedValue: 'Old',
      next: { kind: 'literal', value: 'New' },
    })
    if (request.kind !== 'request') throw new Error(request.kind)
    const stored = insert.mock.calls[0]![0] as { html: SourceHtml }
    const patch = request.prepare({ canvasId, frameId, version: 1, source: stored.html, components: [def] })
    expect(patch).toMatchObject({ kind: 'ready', source: source.replace('Old', 'New') })
  } finally {
    work.finish()
    await settleWrites(() => undefined)
  }
  expect(insert).toHaveBeenCalledTimes(5)
})

it('keeps the full document if the compaction worker fails', async () => {
  const frame = large('fallback')
  vi.spyOn(Piscina.prototype, 'run').mockRejectedValueOnce(new Error('worker stopped'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  saveFrame(frame, true)
  await settleWrites(() => frame)
  expect(log).toHaveBeenCalledWith(expect.stringContaining('compact'), frame.canvasId, expect.any(Error))
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: frame.html }))
})

it('coalesces a burst and drains the latest state exactly once before the timer fires', async () => {
  const frame = { ...large('burst'), html: 'first' }
  saveFrame(frame)
  frame.html = 'second'
  saveFrame(frame)
  expect(insert).not.toHaveBeenCalled()
  await settleWrites(() => frame)
  await settleWrites(() => frame)
  expect(insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ html: 'second' }))
})
