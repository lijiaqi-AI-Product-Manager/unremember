// Matching that survives the ways a secret gets disguised on disk: full-width forms,
// zero-width characters and case. Spans are reported in the original string's indices so
// a redaction cuts exactly what was matched.

const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g
const mark = /\p{M}/u
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' })
const normalize = (s: string) => s.replace(ZERO_WIDTH, '').normalize('NFKC').toLowerCase().replace(/\u03c2/g, '\u03c3')

interface Folded {
  text: string
  /** Original start offset of each folded code unit, followed by the original length. */
  map: number[]
}

function mapped(input: string) {
  const map: number[] = []
  const ends: number[] = []
  let text = ''
  for (let i = 0; i < input.length;) {
    const start = i
    const ch = String.fromCodePoint(input.codePointAt(i)!)
    i += ch.length
    // Keep a base and its combining marks together when they compose into one character.
    while (i < input.length) {
      const next = String.fromCodePoint(input.codePointAt(i)!)
      if (!mark.test(next)) break
      i += next.length
    }
    const out = normalize(input.slice(start, i))
    for (let j = 0; j < out.length; j++) { map.push(start); ends.push(i) }
    text += out
  }
  // Some syllables (e.g. Hangul jamo) compose across several base characters.
  if (text !== normalize(input)) {
    map.length = ends.length = 0
    let clean = ''
    const original: number[] = []
    for (let i = 0; i < input.length; i++) {
      const unit = input[i]!
      if (!unit.replace(ZERO_WIDTH, '')) continue
      clean += unit
      original.push(i)
    }
    text = ''
    for (const { segment, index } of graphemes.segment(clean)) {
      const out = normalize(segment)
      for (let j = 0; j < out.length; j++) {
        map.push(original[index]!)
        ends.push(original[index + segment.length - 1]! + 1)
      }
      text += out
    }
  }
  map.push(input.length)
  return { text, map, ends }
}

export function fold(input: string): Folded {
  const { text, map } = mapped(input)
  return { text, map }
}

export interface Span {
  start: number
  end: number
  /** Index into the needles list. */
  needle: number
}

/** Compile literals once per request. Most leaves never need an offset table. */
export function compileMatcher(needles: readonly string[]): (input: string) => Span[] {
  const targets = new Map<string, number>()
  needles.forEach((s, i) => {
    const needle = normalize(s)
    if (needle && !targets.has(needle)) targets.set(needle, i)
  })
  const variants = [...targets.keys()]
  return (input) => {
    if (!targets.size || !input) return []
    const plain = !/[^\x00-\x7f]/.test(input)
    const normalized = plain ? input.toLowerCase() : normalize(input)
    if (!variants.some(target => normalized.includes(target))) return []
    const direct = plain || (normalized.length === input.length &&
      !/[\u200b-\u200d\u2060\ufeff\p{M}\u1100-\u11ff]/u.test(input) && input.toLowerCase() === normalized)
    const offsets = direct ? undefined : mapped(input)
    const text = offsets?.text ?? normalized
    const spans: Span[] = []
    for (const [target, needle] of targets) {
      let at = text.indexOf(target)
      while (at >= 0) {
        const start = offsets ? offsets.map[at]! : at
        const end = offsets ? offsets.ends[at + target.length - 1]! : at + target.length
        spans.push({ start, end, needle })
        at = text.indexOf(target, at + 1)
      }
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end)
    const merged: Span[] = []
    for (const s of spans) {
      const last = merged[merged.length - 1]
      if (last && s.start < last.end) last.end = Math.max(last.end, s.end)
      else merged.push(s)
    }
    return merged
  }
}

export function findSpans(haystack: string, needles: string[]): Span[] {
  return compileMatcher(needles)(haystack)
}

export function redact(input: string, spans: Array<{ start: number; end: number }>, replacement = ''): string {
  let out = ''
  let at = 0
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    out += input.slice(at, s.start) + replacement
    at = s.end
  }
  return out + input.slice(at)
}

/** Show enough of a secret to recognise it, not enough to recover it: 青柠绿-7429 -> 青柠█-74██ */
export function mask(secret: string): string {
  const masked = secret.replace(/[\p{L}\p{N}]+/gu, (token) => {
    const chars = [...token]
    const keep = chars.length === 1 ? 0 : Math.ceil(chars.length / 2)
    return chars.slice(0, keep).join('') + '█'.repeat(chars.length - keep)
  })
  return secret && masked === secret ? '█' : masked
}

export function excerpt(input: string, span: { start: number; end: number }, radius = 24): string {
  const left = input.slice(Math.max(0, span.start - radius), span.start)
  const right = input.slice(span.end, span.end + radius)
  const oneLine = (s: string) => s.replace(/\s+/g, ' ')
  return `${span.start > radius ? '…' : ''}${oneLine(left)}[${mask(input.slice(span.start, span.end))}]${oneLine(right)}${span.end + radius < input.length ? '…' : ''}`
}

// ---- JSON pointers (RFC 6901) ----

const escapeToken = (t: string) => t.replace(/~/g, '~0').replace(/\//g, '~1')
const unescapeToken = (t: string) => t.replace(/~1/g, '/').replace(/~0/g, '~')

/** Every string leaf under `value`, with its JSON pointer. */
export function* stringLeaves(value: unknown, pointer = ''): Generator<{ pointer: string; value: string }> {
  if (typeof value === 'string') {
    yield { pointer, value }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* stringLeaves(value[i], `${pointer}/${i}`)
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) yield* stringLeaves(v, `${pointer}/${escapeToken(k)}`)
  }
}

function tokens(pointer: string) {
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw new Error('invalid JSON pointer')
  return pointer.slice(1).split('/').map(unescapeToken)
}

function hasKey(value: unknown, key: string): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
    && (!Array.isArray(value) || /^(0|[1-9][0-9]*)$/.test(key)) && Object.hasOwn(value, key)
}

export function getAt(root: unknown, pointer: string): unknown {
  if (pointer === '') return root
  let cur = root
  for (const token of tokens(pointer)) {
    if (!hasKey(cur, token)) return undefined
    cur = cur[token]
  }
  return cur
}

export function setAt(root: unknown, pointer: string, value: unknown) {
  if (pointer === '') throw new Error('cannot replace the root')
  const keys = tokens(pointer)
  const last = keys.pop()!
  const parent = getAt(root, keys.length ? '/' + keys.map(escapeToken).join('/') : '')
  if (!hasKey(parent, last) || value === undefined) throw new Error('JSON field is missing')
  parent[last] = value
}
