import { createHash } from 'node:crypto'
import { parseFragment, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { IF_ATTR, type ComponentCode, type ComponentProp } from './components.ts'
import type { DesignTokenInput } from './designTokens.ts'
import type { ComponentCapture, CapturedProp } from './storybookAcquire.ts'
import type { StoryCapture } from './storybookCapture.ts'

/**
 * Captures of a Storybook component made into what Doop's component and token tools take.
 * Pure: no store, no browser. Spec: .context/specs/storybook-import.md, "Building a component".
 */

export interface KitComponent {
  title: string
  name: string
  description: string
  code?: ComponentCode
  props: ComponentProp[]
  html: string
  css: string
  width: number
  height: number
  /** what it was built to, for sync: unchanged means nothing to send */
  hash: string
  /** `@font-face` rules for the families it names */
  fontFaces: string[]
  notes: string[]
  screenshot?: string
}

export interface Kit {
  components: KitComponent[]
  tokens: DesignTokenInput[]
  /** components that could not be built, and why */
  skipped: { title: string; reason: string }[]
}

export const ROOT_CLASS = 'sb-root'
export const MAX_COMPONENT_CSS = 400_000
const DARK = '[data-doop-theme="dark"]'

/* ------------------------------------------------------------------ */
/* Markup                                                              */

type Element = Tree.Element
const isElement = (node: Tree.Node): node is Element => 'tagName' in node

function rootOf(html: string): Element {
  const fragment = parseFragment(html)
  const root = fragment.childNodes.find(isElement)
  if (!root) throw new Error('the story drew no element')
  return root
}

/** Every element, root first, in document order. */
function elementsOf(root: Element): Element[] {
  const out: Element[] = []
  const visit = (el: Element) => {
    out.push(el)
    for (const child of el.childNodes) if (isElement(child)) visit(child)
    if (el.tagName === 'template' && 'content' in el)
      for (const child of (el as Tree.Template).content.childNodes) if (isElement(child)) visit(child)
  }
  visit(root)
  return out
}

const attr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value
function setAttr(el: Element, name: string, value: string | undefined) {
  const at = el.attrs.findIndex((a) => a.name === name)
  if (value === undefined) {
    if (at >= 0) el.attrs.splice(at, 1)
  } else if (at >= 0) el.attrs[at]!.value = value
  else el.attrs.push({ name, value })
}
const classesOf = (el: Element) => (attr(el, 'class') ?? '').split(/\s+/).filter(Boolean)
const setClasses = (el: Element, classes: string[]) =>
  setAttr(el, 'class', classes.length ? classes.join(' ') : undefined)
const shapeOf = (els: Element[]) =>
  JSON.stringify(
    els.map((el) => [
      el.tagName,
      el.childNodes.map((child) => child.nodeName),
      el.attrs
        .filter((a) => a.name !== 'class')
        .map((a) => [a.name, a.value])
        .sort(),
      el.childNodes.filter((child): child is Tree.TextNode => child.nodeName === '#text').map((child) => child.value),
    ]),
  )

/* ------------------------------------------------------------------ */
/* CSS text                                                            */

/** CSSOM's serialization of a class name (`hover:bg-x` → `hover\:bg-x`, a leading digit as `\32 `). */
export function cssEscape(ident: string): string {
  let out = ''
  for (let i = 0; i < ident.length; i++) {
    const char = ident[i]!
    const code = char.charCodeAt(0)
    if (code === 0) out += '�'
    else if (
      (code >= 1 && code <= 0x1f) ||
      code === 0x7f ||
      (i === 0 && /[0-9]/.test(char)) ||
      (i === 1 && /[0-9]/.test(char) && ident[0] === '-')
    )
      out += `\\${code.toString(16)} `
    else if (i === 0 && char === '-' && ident.length === 1) out += '\\-'
    else if (/[A-Za-z0-9_-]/.test(char) || code >= 0x80) out += char
    else out += `\\${char}`
  }
  return out
}

const regexEscape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** `.name` as a whole class in selector text, not the start of a longer one. */
const classPattern = (name: string) =>
  new RegExp(`\\.${regexEscape(cssEscape(name))}(?![\\w\\u0080-\\uffff-]|\\\\)`, 'g')

/** Top-level blocks of a stylesheet text, escapes and strings respected. */
export function topLevelRules(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') i++
    else if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) {
      out.push(text.slice(start, i + 1).trim())
      start = i + 1
    }
  }
  return out.filter(Boolean)
}

/** The first `{` outside strings and escapes. */
function openBrace(text: string): number {
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') i++
    else if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '{') return i
  }
  return -1
}

interface Peeled {
  wrappers: string[]
  selector: string
  body: string
}

/** `@media x{@supports y{sel{body}}}` → its wrappers, selector and body; null for an at-rule
 *  that is not a style rule (keyframes, font-face). */
function peel(rule: string): Peeled | null {
  const wrappers: string[] = []
  let text = rule.trim()
  for (;;) {
    const open = openBrace(text)
    if (open < 0 || !text.endsWith('}')) return null
    const prelude = text.slice(0, open).trim()
    const inner = text.slice(open + 1, -1).trim()
    if (!prelude.startsWith('@')) return { wrappers, selector: prelude, body: inner }
    if (!/^@(media|supports|container|layer)\b/i.test(prelude)) return null
    const blocks = topLevelRules(inner)
    if (blocks.length !== 1) return null
    wrappers.push(prelude)
    text = blocks[0]!
  }
}

const wrap = ({ wrappers, selector, body }: Peeled) =>
  wrappers.reduceRight((inner, at) => `${at}{${inner}}`, `${selector} { ${body} }`)

/** A selector list split at its top-level commas. */
export function selectorList(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') i++
    else if (char === '(' || char === '[') depth++
    else if (char === ')' || char === ']') depth--
    else if (char === ',' && depth === 0) {
      out.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(text.slice(start).trim())
  return out.filter(Boolean)
}

/* `.dark`, not `.dark\:bg-x` (Tailwind's escaped `dark:` class) nor `.dark-blue` */
const DARK_MARKER = String.raw`(?:\.dark|\.theme-dark|\[data-(?:theme|mode|color-scheme)=["']?dark["']?\])(?![\w\\-])`
const DARK_GROUP = new RegExp(
  String.raw`:(?:is|where)\((?:[^()]|\([^()]*\))*${DARK_MARKER}(?:[^()]|\([^()]*\))*\)`,
  'g',
)
const DARK_COMPOUND = new RegExp(String.raw`(^|[\s>+~])(?:html|:root|body)?${DARK_MARKER}\s*([>+~]\s*)?`, 'g')
const DARK_ANY = new RegExp(DARK_MARKER)

/** A selector conditioned on the app's dark switch, conditioned on Doop's instead:
 *  `.x:is(.dark *)`, `.dark .x`, `html.dark .x` → `[data-doop-theme="dark"] .x`. */
export function darkSelector(selector: string): string {
  if (!DARK_ANY.test(selector)) return selector
  let rest = selector.replace(DARK_GROUP, '').replace(DARK_COMPOUND, '$1')
  rest = rest.replace(new RegExp(DARK_MARKER, 'g'), '').replace(/\s+/g, ' ').trim()
  return rest ? `${DARK} ${rest}` : DARK
}

const JUNK =
  /scrollbar-color|::-webkit-search|-webkit-date|calendar-picker|spin-button|::-webkit-scrollbar|#storybook|\.sb-show|\.sb-main/

/** The captured rules as a component's stylesheet: one rule a block, desktop pointer, Doop's
 *  dark, Tailwind's defaults trimmed, duplicates out. */
export function cleanRules(rules: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (rule: string) => {
    if (!seen.has(rule)) {
      seen.add(rule)
      out.push(rule)
    }
  }
  for (const block of rules.flatMap(topLevelRules)) {
    if (JUNK.test(block)) continue
    let text = block
    /* the canvas is a desktop with a mouse: hover-only rules always, the touch layout never */
    if (
      /^@media\s*\(\s*(?:any-)?hover\s*:\s*none\s*\)\s*\{/i.test(text) ||
      /^@media\s*\(\s*(?:any-)?pointer\s*:\s*coarse\s*\)\s*\{/i.test(text)
    )
      continue
    while (
      /^@media\s*\(\s*(?:any-)?hover\s*:\s*hover\s*\)\s*\{/i.test(text) ||
      /^@media\s*\(\s*(?:any-)?pointer\s*:\s*fine\s*\)\s*\{/i.test(text)
    ) {
      const open = openBrace(text)
      text = text.slice(open + 1, text.lastIndexOf('}')).trim()
      if (topLevelRules(text).length !== 1) break
    }
    /* Tailwind's --tw-* defaults sit behind an @supports only some browsers pass: always here */
    if (/^@supports\s*\(\(-webkit-hyphens/.test(text) || /^@layer\s+properties\b/.test(text)) {
      const open = openBrace(text)
      for (const inner of topLevelRules(text.slice(open + 1, text.lastIndexOf('}')))) push(inner)
      continue
    }
    const peeled = peel(text)
    if (peeled) {
      const selectors = selectorList(peeled.selector).map(darkSelector)
      push(wrap({ ...peeled, selector: [...new Set(selectors)].join(', ') }))
    } else push(text)
  }
  /* Tailwind's universal --tw-* defaults: only the ones something reads */
  const used = new Set([...out.join('\n').matchAll(/var\(\s*(--tw-[\w-]+)/g)].map((match) => match[1]!))
  return out
    .map((rule) => {
      const peeled = peel(rule)
      if (!peeled || !/^\*\s*,|^\*$/.test(peeled.selector) || !/--tw-/.test(peeled.body)) return rule
      const declarations = peeled.body
        .split(';')
        .map((d) => d.trim())
        .filter((d) => d && (!d.startsWith('--tw-') || used.has(d.split(':')[0]!.trim())))
      return declarations.length ? wrap({ ...peeled, body: `${declarations.join('; ')};` }) : ''
    })
    .filter(Boolean)
}

/* ------------------------------------------------------------------ */
/* Variants                                                            */

interface Render {
  /** the value each prop shows in this render */
  shows: Record<string, string>
  elements: Element[]
  capture: StoryCapture
}

const attrSelector = (prop: string, values: string[]) =>
  values.length === 1
    ? `[data-${prop}="${values[0]!.replace(/"/g, '\\"')}"]`
    : `:is(${values.map((value) => `[data-${prop}="${value.replace(/"/g, '\\"')}"]`).join(', ')})`

/** For a class some renders have and others not, the prop whose values say where: present in
 *  exactly the renders showing some of its values. Fewest values first (an outline button's
 *  colours, not every size). */
function ownerOf(has: boolean[], renders: Render[], props: CapturedProp[]): { prop: string; values: string[] } | null {
  const fits: { prop: string; values: string[] }[] = []
  for (const prop of props) {
    const yes = new Set<string>()
    const no = new Set<string>()
    renders.forEach((render, i) => (has[i] ? yes : no).add(render.shows[prop.name]!))
    if (!yes.size || [...yes].some((value) => no.has(value))) continue
    fits.push({ prop: prop.name, values: [...yes] })
  }
  fits.sort((a, b) => a.values.length - b.values.length)
  return fits[0] ?? null
}

interface VariantPlan {
  /** class → the selectors it is rewritten to */
  owned: Map<string, string[]>
  /** classes still worn somewhere in the base markup, whose rules stay as they are too */
  stillWorn: Set<string>
  /** values that change the markup, kept as conditional elements */
  alternates: { prop: string; value: string; markup: Alternate }[]
  notes: string[]
}

function planVariants(baseRoot: Element, capture: ComponentCapture): VariantPlan {
  const defaults = Object.fromEntries(capture.props.map((prop) => [prop.name, prop.default]))
  const base: Render = { shows: defaults, elements: elementsOf(baseRoot), capture: capture.base }
  const notes: string[] = []
  const renders: Render[] = [base]
  for (const variant of capture.variants) {
    if (!variant.capture) {
      notes.push(`${variant.prop}=${variant.value} could not be rendered${variant.error ? `: ${variant.error}` : ''}`)
      continue
    }
    renders.push({
      shows: { ...defaults, [variant.prop]: variant.value },
      elements: elementsOf(rootOf(variant.capture.html)),
      capture: variant.capture,
    })
  }
  const baseShape = shapeOf(base.elements)
  const sameShape = renders.filter((render) => shapeOf(render.elements) === baseShape)
  const sameRoot = renders.filter((render) => render.elements[0]!.tagName === baseRoot.tagName)
  /* worked out on the markup as drawn, before the classes below move into rules */
  const alternates: VariantPlan['alternates'] = []
  const reads = relativeReads(renders.flatMap((render) => render.capture.rules))
  for (const render of renders)
    if (render !== base && shapeOf(render.elements) !== baseShape) {
      const [prop, value] = Object.entries(render.shows).find(([name, shown]) => shown !== defaults[name]) ?? ['', '']
      const markup =
        conditionValue(value) && conditionValue(defaults[prop] ?? '')
          ? alternateOf(baseRoot, render.elements[0]!)
          : null
      if (markup && !readRelatively(markup, reads)) alternates.push({ prop, value, markup })
      else
        notes.push(
          `${prop}=${value} changes the markup, not only classes: Doop variants are CSS, so only its root's classes were kept`,
        )
    }

  const owned = new Map<string, string[]>()
  const ownedAt = new Map<Element, Set<string>>()
  const own = (cls: string, selector: string, el: Element) => {
    owned.set(cls, [...new Set([...(owned.get(cls) ?? []), selector])])
    ownedAt.set(el, new Set([...(ownedAt.get(el) ?? []), cls]))
  }
  /* a descendant's marker is its class's, not its place's: a story drawing twelve tags marks
     each with the one marker of the class, so a rule reads one selector, not twelve */
  const markers = new Map<string, string>()
  const markerOf = (cls: string) => {
    if (!markers.has(cls)) markers.set(cls, `sb-v${markers.size + 1}`)
    return markers.get(cls)!
  }
  base.elements.forEach((el, index) => {
    /* the root in every render whose root is the same element (an older CLI unwrapped a wrapper
       that lost a child down to that child); a descendant only where the tree is the same */
    const group = index === 0 ? sameRoot : sameShape
    if (group.length < 2) return
    const classSets = group.map((render) => new Set(classesOf(render.elements[index]!)))
    const all = new Set(classSets.flatMap((set) => [...set]))
    const marks = new Set<string>()
    for (const cls of all) {
      /* the import's own marks are not the story's */
      if (cls === ROOT_CLASS || /^sb-v\d+$/.test(cls)) continue
      const has = classSets.map((set) => set.has(cls))
      if (has.every(Boolean)) continue
      const owner = ownerOf(has, group, capture.props)
      if (!owner) {
        notes.push(`class “${cls}” follows no single prop, so it was left as the default render has it`)
        continue
      }
      if (index === 0) own(cls, `.${ROOT_CLASS}${attrSelector(owner.prop, owner.values)}`, el)
      else {
        const marker = markerOf(JSON.stringify([cls, owner.prop, owner.values]))
        marks.add(marker)
        own(cls, `.${marker}:is(.${ROOT_CLASS}${attrSelector(owner.prop, owner.values)} *)`, el)
      }
    }
    if (marks.size) setClasses(el, [...classesOf(el), ...marks])
  })
  /* owned classes leave the elements they were worked out on; one still worn elsewhere stays */
  for (const [el, classes] of ownedAt)
    setClasses(
      el,
      classesOf(el).filter((cls) => !classes.has(cls)),
    )
  const stillWorn = new Set(base.elements.flatMap(classesOf))
  return { owned, stillWorn, alternates, notes }
}

/* ------------------------------------------------------------------ */
/* Markup a value changes                                              */

/** past this many elements of its own a value's markup is not kept: Doop draws every one */
const MAX_ALTERNATE_ELEMENTS = 200

interface Alternate {
  /** base elements the value does not draw: dropped, or drawn otherwise */
  hidden: Element[]
  /** the value's own elements, each in a base parent after a base element (null: first) */
  shown: { el: Element; parent: Element; after: Element | null }[]
}

const isText = (node: Tree.Node): node is Tree.TextNode => node.nodeName === '#text'
/** An element apart from its child elements: tag, attributes (classes too, or not), own text. */
const ownOf = (el: Element, withClass = true) =>
  JSON.stringify([
    el.tagName,
    el.attrs
      .filter((a) => withClass || a.name !== 'class')
      .map((a) => [a.name, a.value])
      .sort(),
    el.childNodes.filter(isText).map((child) => child.value.trim()),
  ])
const elementKids = (el: Element) => el.childNodes.filter(isElement)

/** Index pairs of the longest run of children with the same tag in both lists, in order. */
function sameTags(a: Element[], b: Element[]): [number, number][] {
  const length = a.map(() => b.map(() => 0))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      length[i]![j] =
        a[i]!.tagName === b[j]!.tagName
          ? 1 + (length[i + 1]?.[j + 1] ?? 0)
          : Math.max(length[i + 1]?.[j] ?? 0, length[i]![j + 1] ?? 0)
  const pairs: [number, number][] = []
  for (let i = 0, j = 0; i < a.length && j < b.length;)
    if (a[i]!.tagName === b[j]!.tagName) pairs.push([i++, j++])
    else if ((length[i + 1]?.[j] ?? 0) >= (length[i]![j + 1] ?? 0)) i++
    else j++
  return pairs
}

/** What a value draws otherwise than the base: the elements it drops or draws differently, and
 *  its own in their place. Null when its root differs (a component's root is never conditional)
 *  or it draws too much of its own. */
function alternateOf(base: Element, other: Element): Alternate | null {
  if (ownOf(base, false) !== ownOf(other, false)) return null
  const markup: Alternate = { hidden: [], shown: [] }
  const walk = (a: Element, b: Element) => {
    const as = elementKids(a)
    const bs = elementKids(b)
    let i = 0
    let j = 0
    let last: Element | null = null
    for (const [pi, pj] of [...sameTags(as, bs), [as.length, bs.length]] as const) {
      for (; i < pi; i++) markup.hidden.push((last = as[i]!))
      for (; j < pj; j++) markup.shown.push({ el: bs[j]!, parent: a, after: last })
      if (pi === as.length) break
      if (ownOf(as[pi]!) === ownOf(bs[pj]!)) walk(as[pi]!, bs[pj]!)
      else {
        markup.hidden.push(as[pi]!)
        markup.shown.push({ el: bs[pj]!, parent: a, after: as[pi]! })
      }
      last = as[pi]!
      i++
      j++
    }
  }
  walk(base, other)
  const own = markup.shown.reduce((sum, { el }) => sum + elementsOf(el).length, 0)
  return own <= MAX_ALTERNATE_ELEMENTS ? markup : null
}

/** `\:` → `:`, `\31 ` → `1`: an identifier as the markup writes it. */
const unescapeCss = (text: string) =>
  text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|(.))/g, (_, hex: string | undefined, char: string | undefined) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : char!,
  )

const COMPOUND_PART =
  /([.#]?)((?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-])+)|\[\s*([\w-]+)\s*(?:(\S?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*(?:([is])\s*)?)?\]|:{1,2}[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|\*/g

/** Whether an element could match a compound selector: its tag, classes, id and attributes.
 *  Pseudo-classes are not read, so it says yes to at least what the compound matches. */
function compoundMatches(el: Element, compound: string): boolean {
  for (const [, sigil, name, attrName, op, double, single, bare, flag] of compound.matchAll(COMPOUND_PART)) {
    if (name !== undefined) {
      const ident = unescapeCss(name)
      const holds =
        sigil === '.'
          ? classesOf(el).includes(ident)
          : sigil === '#'
            ? attr(el, 'id') === ident
            : el.tagName === ident.toLowerCase()
      if (!holds) return false
    } else if (attrName !== undefined) {
      const actual = attr(el, attrName.toLowerCase())
      if (actual === undefined) return false
      const wanted = unescapeCss(double ?? single ?? bare ?? '')
      const same = flag === 'i' ? actual.toLowerCase() === wanted.toLowerCase() : actual === wanted
      if (op === '=' && !same) return false
    }
  }
  return true
}

/** Whether a compound names a tag, class, id or attribute (`:not([hidden])` and `*` name none). */
const namesSomething = (compound: string) =>
  [...compound.matchAll(COMPOUND_PART)].some(([, , name, attrName]) => name !== undefined || attrName !== undefined)

/** One escape at `at`: `\:` or a hex escape with the space that ends it. */
const escapeAt = (text: string, at: number) => /^\\(?:[0-9a-fA-F]{1,6}\s?|.)/s.exec(text.slice(at))?.[0] ?? '\\'

/** A selector's compounds, each with the combinator after it: `.a > .b ~ .c` →
 *  `.a` `>`, `.b` `~`, `.c` ``. */
function compoundsOf(selector: string): { compound: string; combinator: string }[] {
  const out: { compound: string; combinator: string }[] = []
  let depth = 0
  let compound = ''
  for (let i = 0; i < selector.length; i++) {
    const char = selector[i]!
    if (depth === 0 && /[\s>+~]/.test(char)) {
      if (compound) out.push({ compound, combinator: ' ' })
      compound = ''
      if (!/\s/.test(char) && out.length) out[out.length - 1]!.combinator = char
      continue
    }
    if (char === '\\') {
      const escape = escapeAt(selector, i)
      compound += escape
      i += escape.length - 1
      continue
    }
    if (char === '(' || char === '[') depth++
    else if (char === ')' || char === ']') depth--
    compound += char
  }
  if (compound) out.push({ compound, combinator: '' })
  return out
}

/** The selector lists inside a selector's own `:is()`, `:where()`, `:not()` and `:has()`. */
function pseudoArgs(selector: string): { name: string; arg: string }[] {
  const out: { name: string; arg: string }[] = []
  for (let i = 0; i < selector.length; i++) {
    if (selector[i] === '\\') {
      i += escapeAt(selector, i).length - 1
      continue
    }
    const name = /^:(is|where|not|has)\(/.exec(selector.slice(i))?.[1]
    if (!name) continue
    const start = i + name.length + 2
    let depth = 1
    let at = start
    for (; at < selector.length && depth; at++) {
      if (selector[at] === '\\') at += escapeAt(selector, at).length - 1
      else if (selector[at] === '(') depth++
      else if (selector[at] === ')') depth--
    }
    out.push({ name, arg: selector.slice(start, at - 1) })
    i = at - 1
  }
  return out
}

/** What the component's rules read off an element's neighbours or descendants: every compound of
 *  a `:has()`, the compound before a `~` or `+`, the compound after a `+`, and the classes of a
 *  rule that counts siblings, inside `:is()` and the like too. The main only hides an element a
 *  value adds, so those rules still see it there (a `has-[[data-variant=inset]]:` wrapper, a
 *  `peer-data-[variant=inset]:` sibling, the element after it no longer adjacent, a `last:pb-0`
 *  step no longer the last). */
interface RelativeReads {
  /** an added element matching one of these changes what a rule matches; one that names nothing
   *  (`space-y`'s `:not([hidden]) ~`) only under the parent the rule names */
  seen: { compound: string; parent?: string }[]
  /** a base element matching one of these must keep the element before it */
  adjacent: string[]
  /** an element added beside or into an element wearing one of these changes what a rule counts */
  counted: Set<string>
}

const STRUCTURAL = /:(?:first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|nth-[\w-]+\(|empty)/
const CLASS_TOKEN = /\.((?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-])+)/g

function readSelector(selector: string, reads: RelativeReads) {
  if (STRUCTURAL.test(selector))
    for (const [, name] of selector.matchAll(CLASS_TOKEN)) reads.counted.add(unescapeCss(name!))
  const parts = compoundsOf(selector)
  parts.forEach(({ compound, combinator }, i) => {
    if (combinator !== '~' && combinator !== '+') return
    const before = parts[i - 1]
    reads.seen.push(
      !namesSomething(compound) && before?.combinator === '>' ? { compound, parent: before.compound } : { compound },
    )
    if (combinator === '+' && parts[i + 1]) reads.adjacent.push(parts[i + 1]!.compound)
  })
  for (const { name, arg } of pseudoArgs(selector))
    for (const each of selectorList(arg)) {
      if (name === 'has') for (const { compound } of compoundsOf(each)) reads.seen.push({ compound })
      readSelector(each, reads)
    }
}

function relativeReads(rules: string[]): RelativeReads {
  const reads: RelativeReads = { seen: [], adjacent: [], counted: new Set() }
  for (const rule of rules) {
    const peeled = peel(rule)
    if (peeled && (/:has\(|[~+]/.test(peeled.selector) || STRUCTURAL.test(peeled.selector)))
      for (const selector of selectorList(peeled.selector)) readSelector(selector, reads)
  }
  return reads
}

/** Whether a value's markup, hidden in the main, would still change what a relative rule matches. */
function readRelatively(markup: Alternate, reads: RelativeReads): boolean {
  const added = markup.shown.flatMap(({ el, parent }) =>
    elementsOf(el).map((each) => ({ el: each, parent: each === el ? parent : (each.parentNode as Element) })),
  )
  const seen = ({ el, parent }: (typeof added)[number]) =>
    reads.seen.some(
      (read) =>
        compoundMatches(el, read.compound) && (read.parent === undefined || compoundMatches(parent, read.parent)),
    )
  if (added.some(seen)) return true
  return markup.shown.some(({ parent, after }) => {
    const kids = elementKids(parent)
    if ([parent, ...kids].some((el) => classesOf(el).some((cls) => reads.counted.has(cls)))) return true
    const next = after ? kids[kids.indexOf(after) + 1] : kids[0]
    return next !== undefined && reads.adjacent.some((compound) => compoundMatches(next, compound))
  })
}

/** a value a `data-doop-if` can name */
const conditionValue = (value: string) => value === value.trim() && value !== '' && !value.includes('&&')

/** One `prop=value` (or `prop!=value`) of a `data-doop-if`. */
type Clause = { prop: string; value: string; holds: boolean }
const clauseText = ({ prop, value, holds }: Clause) => `${prop}${holds ? '=' : '!='}${value}`
const quoted = (value: string) => `"${value.replace(/["\\]/g, '\\$&')}"`

/** Instances draw an element only where its conditions hold; the main is drawn as written, so a
 *  rule hides it there unless the main's own prop values hold them. */
function mainRule(conditions: Clause[]): string {
  const fails = conditions.map(({ prop, value, holds }) => {
    const shows = `[data-${prop}=${quoted(value)}]`
    return holds ? `:not(${shows})` : shows
  })
  const own = quoted(conditions.map(clauseText).join(' && '))
  return `.${ROOT_CLASS}:is(${fails.join(', ')}) [${IF_ATTR}=${own}] { display: none !important; }`
}

/** Each value's markup into the template as conditional elements: its own elements drawn when
 *  the prop has that value, the base elements it replaces drawn only when no such value is set.
 *  Returns the value's elements (whose rules must stay as they are) and the main's rules. */
function applyAlternates(capture: ComponentCapture, plan: VariantPlan): { added: Element[]; css: string[] } {
  const hiddenBy = new Map<Element, Map<string, Set<string>>>()
  const added: Element[] = []
  const css = new Set<string>()
  /* the last element put after a base element (or first in a parent), so values keep their order */
  const lastAfter = new Map<Element, Element>()
  const lastFirst = new Map<Element, Element>()
  for (const { prop, value, markup } of plan.alternates) {
    for (const el of markup.hidden) {
      const byProp = hiddenBy.get(el) ?? new Map<string, Set<string>>()
      byProp.set(prop, (byProp.get(prop) ?? new Set()).add(value))
      hiddenBy.set(el, byProp)
    }
    const shows: Clause = { prop, value, holds: true }
    if (markup.shown.length) css.add(mainRule([shows]))
    for (const { el, parent, after } of markup.shown) {
      setAttr(el, IF_ATTR, clauseText(shows))
      const anchor = after ? (lastAfter.get(after) ?? after) : lastFirst.get(parent)
      el.parentNode = parent
      parent.childNodes.splice(anchor ? parent.childNodes.indexOf(anchor) + 1 : 0, 0, el)
      if (after) lastAfter.set(after, el)
      else lastFirst.set(parent, el)
      added.push(el)
    }
  }
  for (const [el, byProp] of hiddenBy) {
    const conditions = [...byProp].flatMap(([name, values]): Clause[] => {
      const prop = capture.props.find((p) => p.name === name)
      const others = prop?.options.filter((option) => option !== prop.default) ?? []
      return prop && others.every((option) => values.has(option))
        ? [{ prop: name, value: prop.default, holds: true }]
        : [...values].map((value) => ({ prop: name, value, holds: false }))
    })
    setAttr(el, IF_ATTR, conditions.map(clauseText).join(' && '))
    css.add(mainRule(conditions))
  }
  return { added, css: [...css] }
}

/* a rule naming several variant classes, each decided more than one way, multiplies: past this
   the rest are cut (a prop decided in many ways is rare; what is left still draws the defaults) */
const MAX_SELECTORS_A_RULE = 48

/* A variant's rule reads up to two classes more than the class it was written for (a descendant's
   `.sb-v1:is(.sb-root[data-tone="ok"] *)`). A dark rule beat that class in the story (Tailwind's
   `dark:` reads `.dark` beside it) and must beat what it became: two more there as well. */
const DARK_OVER_VARIANTS = DARK.repeat(3)

/** Rules naming an owned class, rewritten to the selectors it now goes by; dark rules stay above
 *  them. */
function rewriteRules(rules: string[], plan: VariantPlan): string[] {
  if (!plan.owned.size) return rules
  const out: string[] = []
  for (const rule of rules) {
    const peeled = peel(rule)
    if (!peeled) {
      out.push(rule)
      continue
    }
    let selectors = selectorList(peeled.selector)
    for (const [cls, targets] of plan.owned) {
      const pattern = classPattern(cls)
      const next: string[] = []
      for (const selector of selectors) {
        if (!selector.match(pattern)) next.push(selector)
        else {
          if (plan.stillWorn.has(cls)) next.push(selector)
          for (const target of targets.slice(0, MAX_SELECTORS_A_RULE - next.length))
            next.push(selector.replace(pattern, () => target))
        }
        if (next.length >= MAX_SELECTORS_A_RULE) break
      }
      selectors = next
    }
    if (selectors.length > MAX_SELECTORS_A_RULE) selectors = selectors.slice(0, MAX_SELECTORS_A_RULE)
    selectors = selectors.map((selector) =>
      selector.startsWith(`${DARK} `) ? DARK_OVER_VARIANTS + selector.slice(DARK.length) : selector,
    )
    out.push(wrap({ ...peeled, selector: [...new Set(selectors)].join(', ') }))
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Text props                                                          */

function bindTexts(root: Element, texts: ComponentCapture['texts']): string[] {
  const bound: string[] = []
  const marks = new Map<Element, string[]>()
  for (const text of texts) {
    const wanted = text.value.trim()
    let found: Element | null = null
    for (const el of elementsOf(root).reverse()) {
      const node = el.childNodes.find(
        (child): child is Tree.TextNode =>
          child.nodeName === '#text' && (child as Tree.TextNode).value.trim() === wanted,
      )
      if (!node) continue
      if (
        el.childNodes.filter(
          (child) => isElement(child) || (child.nodeName === '#text' && (child as Tree.TextNode).value.trim()),
        ).length === 1
      )
        found = el
      else {
        const span = parseFragment('<span></span>').childNodes[0] as Element
        const at = el.childNodes.indexOf(node)
        span.parentNode = el
        node.parentNode = span
        span.childNodes = [node]
        el.childNodes.splice(at, 1, span)
        found = span
      }
      break
    }
    if (!found) continue
    marks.set(found, [...(marks.get(found) ?? []), text.name])
    bound.push(text.name)
  }
  for (const [el, names] of marks) setAttr(el, 'data-doop-prop', names.join(','))
  return bound
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */

const COLOR = /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^;{}]*\)|transparent)$/i
const LENGTH = /^-?(?:\d*\.)?\d+(?:px|rem|em)$|^0$/

export function tokenType(name: string, value: string): DesignTokenInput['type'] | null {
  if (name.startsWith('--tw-')) return null
  if (COLOR.test(value)) return 'color'
  if (/radius/i.test(name) && LENGTH.test(value)) return 'radius'
  if (/^--font(?!-(?:weight|size))/i.test(name) && /[,"']|^[a-z][\w -]*$/i.test(value) && !/^\d/.test(value))
    return 'fontFamily'
  return null
}

function capturedVars(capture: ComponentCapture) {
  const vars = { ...capture.base.vars }
  for (const variant of capture.variants)
    for (const [name, value] of Object.entries(variant.capture?.vars ?? {})) vars[name] ??= value
  return vars
}

function rootRule(capture: ComponentCapture, tokenNames: Set<string>): string {
  const own = Object.entries(capturedVars(capture)).filter(
    ([name]) => !tokenNames.has(name) && !name.startsWith('--tw-'),
  )
  const { 'font-family': family, ...otherText } = capture.base.text
  const text = Object.entries(otherText).filter(([, value]) => value)
  const declarations = [
    ...own.map(([name, value]) => `${name}: ${value}`),
    ...text.map(([name, value]) => `${name}: ${value}`),
  ]
  /* no specificity: it stands in for what the page and the browser gave the root, so any rule of
     the component's own (a variant's font size) wins over it, as it did in the story */
  let css = `:where(.${ROOT_CLASS}) { ${declarations.join('; ')}${declarations.length ? ';' : ''} }`
  /* A tag reset such as div { font-family: inherit } used to inherit from the story page.
     Give the captured family class specificity. Component classes and variant rules follow. */
  if (family) css += `\n.${ROOT_CLASS} { font-family: ${family}; }`
  const dark = own.filter(([name]) => capture.darkVars?.[name]).map(([name]) => `${name}: ${capture.darkVars![name]}`)
  if (dark.length) css += `\n${DARK} :where(.${ROOT_CLASS}) { ${dark.join('; ')}; }`
  /* the page's ink in dark (the root rule above holds the light one), with no more weight than it */
  const darkText = text
    .filter(([name]) => capture.darkText?.[name])
    .map(([name]) => `${name}: ${capture.darkText![name]}`)
  if (darkText.length) css += `\n:where(${DARK} .${ROOT_CLASS}) { ${darkText.join('; ')}; }`
  return css
}

/* ------------------------------------------------------------------ */
/* The kit                                                             */

const clampSize = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)))
/** the width the server and the CLI render stories at */
export const STORY_VIEWPORT_WIDTH = 1280
const RESPONSIVE = /^@media[^{]*(?:(?:min|max)-width|width\s*[<>=])/i

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

function buildComponent(capture: ComponentCapture, tokenNames: Set<string>): KitComponent {
  const root = rootOf(capture.base.html)
  setClasses(root, [ROOT_CLASS, ...classesOf(root).filter((cls) => cls !== ROOT_CLASS)])
  const plan = planVariants(root, capture)
  /* instances wear their values (the engine sets them); the main is the template as written,
     so it wears the defaults its variant rules read */
  for (const prop of capture.props) setAttr(root, `data-${prop.name}`, prop.default)
  const bound = bindTexts(root, capture.texts)
  const alternates = applyAlternates(capture, plan)
  for (const el of alternates.added) {
    bound.push(...bindTexts(el, capture.texts))
    for (const worn of elementsOf(el).flatMap(classesOf)) plan.stillWorn.add(worn)
  }
  const allRules = [...capture.base.rules, ...capture.variants.flatMap((variant) => variant.capture?.rules ?? [])]
  const rules = rewriteRules(cleanRules(allRules), plan)
  const css = [rootRule(capture, tokenNames), ...rules, ...alternates.css].join('\n')
  const props: ComponentProp[] = [
    ...capture.props.map((prop) => ({
      name: prop.name,
      type: 'enum' as const,
      options: prop.options,
      default: prop.default,
      ...(prop.description ? { description: prop.description } : {}),
    })),
    ...capture.texts
      .filter((text) => bound.includes(text.name))
      .map((text) => ({
        name: text.name,
        type: 'text' as const,
        ...(text.description ? { description: text.description } : {}),
      })),
  ]
  const html = serializeOuter(root)
  const notes = [...capture.warnings, ...plan.notes]
  const unbound = capture.texts.filter((text) => !bound.includes(text.name)).map((text) => text.arg)
  if (unbound.length) notes.push(`text args not found in what it drew: ${unbound.join(', ')}`)
  const code: ComponentCode = {
    ...(capture.codePath ? { path: capture.codePath } : {}),
    name: capture.name.replace(/\s+/g, ''),
    snippet: `Storybook: ${capture.title} (${capture.storyId})`,
  }
  const built = {
    title: capture.title,
    name: capture.name,
    description: capture.description ?? `${capture.title}, from Storybook.`,
    code,
    props,
    html,
    css,
    /* media queries on width read the frame: a main narrower than the story's viewport would
       draw another breakpoint than the story did */
    width: rules.some((rule) => RESPONSIVE.test(rule))
      ? Math.max(STORY_VIEWPORT_WIDTH, clampSize(capture.base.width + 48, 160, 1600))
      : clampSize(capture.base.width + 48, 160, 1600),
    height: clampSize(capture.base.height + 48, 80, 1200),
  }
  const fontFaces = [
    ...new Set(
      [capture.base, ...capture.variants.flatMap((v) => (v.capture ? [v.capture] : []))].flatMap(
        (story) => story.fontFaces,
      ),
    ),
  ]
  return {
    ...built,
    hash: hashOf({ ...built, fontFaces }),
    fontFaces,
    notes,
    ...(capture.screenshot ? { screenshot: capture.screenshot } : {}),
  }
}

/** Every capture's theme values as tokens: the first value a name shows wins, dark as a theme. */
export function kitTokens(captures: ComponentCapture[]): DesignTokenInput[] {
  const tokens = new Map<string, DesignTokenInput>()
  for (const capture of captures) {
    for (const [name, value] of Object.entries(capturedVars(capture))) {
      if (tokens.has(name)) continue
      const type = tokenType(name, value)
      if (!type) continue
      const dark = capture.darkVars?.[name]
      tokens.set(name, { name, type, value, ...(dark && dark !== value ? { themes: { dark } } : {}) })
    }
  }
  /* semantic before palette, as create_tokens asks: names without a step number first */
  return [...tokens.values()].sort((a, b) => Number(/\d/.test(a.name)) - Number(/\d/.test(b.name)))
}

export function buildKit(captures: ComponentCapture[]): Kit {
  const tokens = kitTokens(captures)
  const tokenNames = new Set(tokens.map((token) => token.name))
  const components: KitComponent[] = []
  const skipped: Kit['skipped'] = []
  for (const capture of captures) {
    try {
      const component = buildComponent(capture, tokenNames)
      if (component.css.length > MAX_COMPONENT_CSS) {
        skipped.push({
          title: capture.title,
          reason: `its CSS is ${Math.round(component.css.length / 1024)} KB, past the ${MAX_COMPONENT_CSS / 1000} KB a component may hold`,
        })
        continue
      }
      components.push(component)
    } catch (error) {
      skipped.push({ title: capture.title, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { components, tokens, skipped }
}
