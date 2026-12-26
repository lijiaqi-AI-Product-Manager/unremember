import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyPlanWithLive } from '../src/apply-core.js'
import { sha256File } from '../src/fsx.js'
import { buildPlan } from '../src/plan.js'
import { Store } from '../src/store.js'
import type { Plan, LiveState, StoreRef } from '../src/types.js'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sample() {
  const dir = mkdtempSync(join(tmpdir(), 'unremember-transaction-'))
  roots.push(dir)
  const store = new Store(join(dir, 'local'))
  const path = join(dir, 'notes.md')
  const ref: StoreRef = { path, kind: 'cc-memory' }
  const original = 'test\nkeep\n'
  writeFileSync(path, original)
  const session = { platform: 'claude-code' as const, sessionId: 'fixture', file: join(dir, 'fixture.jsonl') }
  writeFileSync(session.file, '{}\n')
  const plan = buildPlan(store, {
    session, warnings: [], blockers: [], residualHits: 0,
    fingerprint: { platform: session.platform, versions: [], entryTypes: {}, unknownTypes: [] },
    files: [{ path, sha256Before: sha256File(path) }],
    ops: [{ op: 'redact-span', start: 0, end: 4, replacement: '', store: ref, reason: 'fixture' }],
  }, { text: ['test'] })
  const allowed = [ref, { path: session.file, kind: 'cc-transcript' as const }]
  const apply = (live: () => LiveState = () => 'idle') => applyPlanWithLive(plan, store, live, allowed)
  return { plan, path, store, apply, original, dir, allowed }
}

describe('plan execution contract', () => {
  it('never restores a pre-existing backup after a failed backup attempt', () => {
    const { path, store, plan, original, apply } = sample()
    writeFileSync(path, 'unrelated previous data')
    store.backup(plan.id, [path])
    writeFileSync(path, original)
    const restore = vi.spyOn(store, 'restore')
    expect(() => apply()).toThrow(/already exists/)
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(restore).not.toHaveBeenCalled()
  })
  const malformed: Array<[string, (p: Plan) => void]> = [
    ['unsupported version', p => Object.assign(p, { v: 0 })],
    ['unknown operation', p => Object.assign(p.ops[0]!, { op: 'other' })],
    ['residual hits', p => { p.residualHits = 1 }],
    ['unresolved blockers', p => p.blockers.push('torn record')],
    ['platform mismatch', p => { p.fingerprint.platform = 'dsh' }],
    ['missing recorded hash', p => { p.files = [] }],
    ['duplicate path', p => p.files.push(p.files[0]!)],
    ['missing store', p => { p.ops[0]!.store.path = 'relative.md' }],
    ['mismatched store type', p => { p.ops[0]!.store.kind = 'cc-history' }],
    ['negative span', p => Object.assign(p.ops[0]!, { start: -1 })],
    ['empty operation set', p => { p.ops = [] }],
    ['contradictory edits', p => p.ops.push({ op: 'delete-file', reason: '', store: p.ops[0]!.store })],
  ]
  it.each(malformed)('refuses %s before creating a backup', (_, change) => {
    const { plan, path, apply, original, store } = sample()
    change(plan)
    expect(() => apply()).toThrow()
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(store.listBackups()).toEqual([])
  })
  it.each(['live', 'unknown'] as const)('never applies while status is %s', state => {
    const { apply, store } = sample()
    expect(() => apply(() => state)).toThrow(/运行/)
    expect(store.listBackups()).toEqual([])
  })
})
