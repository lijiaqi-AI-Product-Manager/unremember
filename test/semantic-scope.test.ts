import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildCandidates, mergeHits, semanticLocate } from '../src/semantic.js'
import type { SessionRef, StoreRef } from '../src/types.js'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function mock(rows: unknown[], hits: unknown[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'unremember-local-'))
  dirs.push(dir)
  const path = join(dir, 'session.jsonl')
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n'))
  const store: StoreRef = { kind: 'cc-transcript', path }
  const session: SessionRef = { platform: 'claude-code', sessionId: 's', file: path }
  vi.stubEnv('UNREMEMBER_SEMANTIC_BASE_URL', 'http://127.0.0.1:1234/v1')
  vi.stubEnv('UNREMEMBER_SEMANTIC_MODEL', 'fixture')
  const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ hits }) } }] }))
  vi.stubGlobal('fetch', fetch)
  return { store, session, fetch }
}

it('uses the requested field even when a metadata string is identical', async () => {
  const { session, store } = mock([{ uuid: 'same', message: { text: 'same', content: 'same' } }], [
    { id: 'c1', quote: 'same', confidence: 0.9 }, { id: 'c0', quote: 'SAME', confidence: 0.9 },
  ])
  const hits = await semanticLocate(session, [store], 'example')
  expect(hits.map(h => h.pointer)).toEqual(['/message/content'])
})
it('excludes unrelated history from provider candidates', () => {
  const { session, store } = mock([{ sessionId: 'other', display: 'private' }, { sessionId: 's', display: 'local text' }])
  store.kind = 'cc-history'
  expect(buildCandidates([store], session).map(c => c.text)).toEqual(['local text'])
  expect(buildCandidates([store])).toEqual([])
})
it('ignores replies referring to a different batch or invalid confidence', async () => {
  const { session, store, fetch } = mock(Array.from({ length: 9 }, () => ({ text: 'example' })), [
    { id: 'c8', quote: 'example', confidence: 1 }, { id: 'c0', quote: 'example', confidence: 2 },
    { id: 'c0', quote: 'example', confidence: null }, { id: 'c7', quote: 'missing', confidence: 1 },
  ])
  expect(await semanticLocate(session, [store], 'test')).toEqual([expect.objectContaining({ line: 8 })])
  expect(fetch).toHaveBeenCalledTimes(2)
})
it('rejects oversized candidates before issuing a request', async () => {
  const { session, store, fetch } = mock([{ text: 'a'.repeat(5001) }])
  await expect(semanticLocate(session, [store], 'test')).rejects.toThrow(/过长/)
  expect(fetch).not.toHaveBeenCalled()
})
it('keeps overlapping exact and suggested spans as one edit without changing the inputs', () => {
  const { store } = mock([])
  const base = { store, how: 'exact' as const, confidence: 1, locator: { start: 1, end: 4 } }
  const extra = { ...base, locator: { start: 2, end: 7 } }
  const hits = mergeHits([base], [extra])
  expect(hits).toHaveLength(1)
  expect(hits[0]!.locator).toEqual({ start: 1, end: 7 })
  expect(base.locator.end).toBe(4)
})
it('never sends candidates to a nonlocal plaintext endpoint', async () => {
  const { session, store, fetch } = mock([{ text: 'example' }])
  vi.stubEnv('UNREMEMBER_SEMANTIC_BASE_URL', 'http://host.invalid/v1')
  await expect(semanticLocate(session, [store], 'test')).rejects.toThrow(/HTTPS/)
  expect(fetch).not.toHaveBeenCalled()
})
