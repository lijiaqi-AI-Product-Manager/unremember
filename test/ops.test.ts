import { describe, expect, it } from 'vitest'
import { JsonlFile } from '../src/fsx.js'
import { applyToJsonl, applyToText } from '../src/ops.js'
import { getAt, setAt } from '../src/text.js'
import type { Op, StoreRef } from '../src/types.js'

const store: StoreRef = { kind: 'cc-transcript', path: 'test.jsonl' }
const drop = (pointer: string): Op => ({ op: 'remove-element', line: 0, store, pointer, reason: 'fixture' })
const cut = (start: number, end: number, replacement = ''): Op => ({ op: 'redact-span', start, end, store, reason: 'fixture', replacement })

describe('original coordinates', () => {
  it('removes a repeated block once and keeps the following answer', () => {
    const f = new JsonlFile('{"blocks":["thinking","answer"]}\n')
    applyToJsonl(f, [drop('/blocks/0'), drop('/blocks/0')])
    expect(f.get(0).blocks).toEqual(['answer'])
  })
  it('removes nested elements before the outer array moves', () => {
    const f = new JsonlFile('{"a":[[1],[2,3],[4]]}\n')
    applyToJsonl(f, [drop('/a/0'), drop('/a/1/0')])
    expect(f.get(0).a).toEqual([[3], [4]])
  })
  it.each(['-1', '01', '2', '0.0', ''])('rejects invalid array index %j', index => {
    const f = new JsonlFile('{"a":[1,2]}')
    expect(() => applyToJsonl(f, [drop('/a/' + index)])).toThrow()
  })
  it.each(['a', '/a~3', '/b', '/list/8', '/list/length'])('does not invent field %s', p => {
    expect(() => setAt({ a: 2, list: [] }, p, 3)).toThrow()
  })
  it('interprets only JSON fields', () => {
    expect(getAt({}, '/toString')).toBeUndefined()
    expect(getAt({ 'a~/': 1 }, '/a~0~1')).toBe(1)
  })
  it('updates text spans and removes rows by original offset', () => {
    const dropLine: Op = { op: 'delete-line', store, line: 1, reason: 'fixture' }
    expect(applyToText('12\r\nab\n45\r\n', [cut(0, 1, '\n'), cut(4, 5), dropLine])).toBe('\n2\r\n45\r\n')
  })
  it('rejects edits that split a character or cross a boundary', () => {
    expect(() => applyToText('🙂', [cut(0, 1)])).toThrow()
    expect(() => applyToText('🙂', [cut(0, 3)])).toThrow()
    expect(() => applyToText('abc', [cut(0, 2), cut(1, 3)])).toThrow()
    expect(applyToText('🙂!', [cut(0, 2)])).toBe('!')
  })
})
