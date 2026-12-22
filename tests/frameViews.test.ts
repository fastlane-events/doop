import { expect, it } from 'vitest'
import type { Frame } from '../shared/types.ts'
import { frameView, viewQuery, viewPage } from '../server/frameViews.ts'
import { viewMode, type FrameView } from '../shared/frameViews.ts'

it('negotiates only supported views and bounds the number of frame ids', () => {
  expect(viewMode({ mode: 'source', version: 1 }, true)).toBe('source')
  expect(viewMode({ mode: 'source', version: 1 }, false)).toBe('fallback')
  expect(viewMode({ mode: 'composed', version: 1 }, false)).toBe('composed')
  expect(viewMode({ mode: 'composed', version: 2 }, true)).toBe('fallback')
  expect(viewQuery.parse({ frameId: 'one' })).toEqual({ mode: 'composed', version: 1, frameId: ['one'] })
  for (const frameId of ['', [], ['repeated', 'repeated'], Array.from({ length: 33 }, (_, i) => 'f' + i)])
    expect(viewQuery.safeParse({ frameId }).success).toBe(false)
})

it('limits the serialized UTF-8 response and always advances beyond oversized frames', () => {
  const ordinary = '🦀'.repeat(260000)
  const values = [
    ordinary,
    ordinary,
    'x'.repeat(90000),
    'x'.repeat(3 * 1024 * 1024),
    '"'.repeat(5 * 1024 * 1024),
    'last',
  ]
  const read = (frameId: string): FrameView => ({
    kind: 'composed',
    frameId,
    updatedAt: 1,
    rendered: 0,
    html: values[Number(frameId)]!,
  })
  const ids = values.map((_, i) => String(i))
  const seen: string[] = []
  while (ids.length) {
    const page = viewPage(ids, read)
    expect(page.views.length).toBeGreaterThan(0)
    const bytes = Buffer.byteLength(JSON.stringify(page))
    expect(bytes).toBeLessThanOrEqual((page.views.length === 1 ? 8 : 2) * 1024 * 1024)
    expect(page.views.map((view) => view.frameId)).toEqual(ids.splice(0, page.views.length))
    for (const view of page.views) seen.push(view.kind)
  }
  expect(seen).toEqual(['composed', 'composed', 'composed', 'composed', 'too-large', 'composed'])
})

it.each(['<main>plain</main>', '<main><b data-doop-instance="old">Old</b><i>beside</i></main>'])(
  'uses exact expansion for ordinary and mixed documents while retaining fallback boundaries: %s',
  (html) => {
    const frame = { id: 'f', canvasId: 'c', html, updatedAt: 2, rendered: 3 } as Frame
    const resources = { tokens: [], themes: [], components: [] }
    for (const renderer of ['worker', 'server'] as const) {
      const mode = viewMode({ mode: 'source', version: 1 }, true)
      expect(frameView(frame, resources, mode, false, renderer)).toEqual({
        frameId: 'f',
        html,
        kind: 'expanded',
        updatedAt: 2,
        rendered: 3,
      })
      expect(frameView(frame, resources, mode, true, renderer)).toMatchObject({
        kind: 'fallback',
        readOnly: true,
        streaming: true,
        html,
      })
      const outside = viewMode({ mode: 'source', version: 1 }, false)
      expect(frameView(frame, resources, outside, false, renderer)).toMatchObject({
        kind: 'fallback',
        readOnly: true,
        html,
      })
    }
  },
)
