// Applying a plan's ops to file contents in memory. The same code runs twice: once at
// plan time on copies (to prove nothing is left and nothing is broken) and once in apply.
import { JsonlFile } from './fsx.js'
import { getAt, setAt } from './text.js'
import type { Op } from './types.js'

type LineOp = Exclude<Op, { op: 'delete-file' }>

/** Apply ops to one JSONL file. Field edits first, then element removals, then line deletes. */
export function applyToJsonl(file: JsonlFile, ops: Op[]) {
  const byLine = new Map<number, LineOp[]>()
  for (const op of ops) {
    if (op.op === 'delete-file') throw new Error('delete-file on a JSONL store')
    if (!('line' in op) || op.line === undefined) throw new Error(`${op.op} without a line on a JSONL store`)
    const list = byLine.get(op.line) ?? []
    list.push(op as LineOp)
    byLine.set(op.line, list)
  }
  for (const [line, list] of byLine) {
    if (list.some((o) => o.op === 'delete-entry' || o.op === 'delete-line')) {
      file.remove(line)
      continue
    }
    const entry = file.get(line)
    if (entry === undefined) throw new Error(`line ${line} is not JSON`)
    const spans = new Map<string, Array<{ start: number; end: number; replacement: string }>>()
    for (const o of list) {
      if (o.op === 'redact-span') {
        const p = o.pointer ?? ''
        const group = spans.get(p) ?? []
        group.push({ start: o.start, end: o.end, replacement: o.replacement })
        spans.set(p, group)
      }
    }
    // Cut spans first: a later set-field may remove the array/object that held them.
    for (const [pointer, list] of spans) {
      const value = getAt(entry, pointer)
      if (typeof value !== 'string') throw new Error(`line ${line}${pointer} is not a string`)
      setAt(entry, pointer, redactAll(value, list))
    }
    for (const o of list) {
      if (o.op === 'set-field' || o.op === 'blank-field') setAt(entry, o.pointer, o.value)
      else if (o.op === 'relink') {
        if (getAt(entry, o.pointer) !== o.from) throw new Error('relink source changed')
        setAt(entry, o.pointer, o.to)
      }
    }
    const pointers = new Set(list.filter(o => o.op === 'remove-element').map(o => o.pointer))
    const removals = Array.from(pointers, splitIndex).sort((a, b) =>
      b.depth - a.depth || (a.parent === b.parent ? b.index - a.index : a.parent < b.parent ? -1 : 1))
    for (const { parent, index } of removals) {
      const arr = getAt(entry, parent)
      if (!Array.isArray(arr)) throw new Error(`line ${line}${parent} is not an array`)
      if (index >= arr.length) throw new Error('array index out of range')
      arr.splice(index, 1)
    }
    file.set(line, entry)
  }
}

/** Apply ops to a plain text file; returns null when the file should be deleted. */
export function applyToText(text: string, ops: Op[]): string | null {
  if (ops.some(o => o.op === 'delete-file')) {
    if (ops.length !== 1) throw new Error('conflicting file operations')
    return null
  }
  const ranges: Edit[] = []
  const removed = new Set<number>()
  for (const op of ops) {
    if (op.op === 'delete-line') removed.add(op.line)
    else if (op.op === 'redact-span' && op.line === undefined && op.pointer === undefined) ranges.push(op)
    else throw new Error('unexpected operation on a text file')
  }
  if (removed.size) {
    const dropped: Edit[] = []
    let line = 0
    let start = text.startsWith('\uFEFF') ? 1 : 0
    while (start < text.length) {
      const newline = text.indexOf('\n', start)
      const end = newline < 0 ? text.length : newline + 1
      if (removed.delete(line++)) dropped.push({ start, end, replacement: '' })
      start = end
    }
    if (removed.size) throw new Error('text line out of range')
    // Match against original offsets. An index line may also contain a targeted word.
    const kept = ranges.filter(r => !dropped.some(d => d.start <= r.start && d.end >= r.end))
    return redactAll(text, [...kept, ...dropped])
  }
  return redactAll(text, ranges)
}

type Edit = { start: number; end: number; replacement: string }

function redactAll(value: string, spans: Edit[]): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  const splitsPair = (i: number) => /[\uD800-\uDBFF]/.test(value.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(value.charAt(i))
  const out: string[] = []
  let at = 0
  for (const s of sorted) {
    if (!Number.isSafeInteger(s.start) || !Number.isSafeInteger(s.end) || s.start < 0 || s.end <= s.start
      || s.end > value.length || splitsPair(s.start) || splitsPair(s.end)) throw new Error('invalid redaction range')
    if (s.start < at) throw new Error('overlapping redactions')
    out.push(value.slice(at, s.start), s.replacement)
    at = s.end
  }
  out.push(value.slice(at))
  return out.join('')
}

function splitIndex(pointer: string) {
  const at = pointer.lastIndexOf('/')
  const token = pointer.slice(at + 1)
  const index = Number(token)
  if (at < 0 || !/^(0|[1-9][0-9]*)$/.test(token) || !Number.isSafeInteger(index)) throw new Error('invalid array index')
  return { parent: pointer.slice(0, at), index, depth: pointer.split('/').length }
}
