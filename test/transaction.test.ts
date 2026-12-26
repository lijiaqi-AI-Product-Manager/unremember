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

describe('multi-file transactions', () => {
  it('prepares every output before backing up the first file', () => {
    const { path, dir, allowed, plan, original, store, apply } = sample()
    const other = { path: join(dir, 'second.jsonl'), kind: 'cc-transcript' as const }
    writeFileSync(other.path, '{"torn":')
    allowed.push(other)
    plan.ops.push({ op: 'delete-entry', store: other, line: 0, reason: 'test' })
    plan.files.push({ path: other.path, sha256Before: sha256File(other.path) })
    expect(() => apply()).toThrow(/无法解析/)
    expect(store.listBackups()).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('cancels when a previously idle session restarts during backup', () => {
    const { apply, path, original } = sample()
    let calls = 0
    expect(() => apply(() => ++calls === 1 ? 'idle' : 'live')).toThrow(/运行/)
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('does not overwrite a file changed between backup and commit', () => {
    const { apply, path, store } = sample()
    const backup = store.backup.bind(store)
    vi.spyOn(store, 'backup').mockImplementation((...a) => {
      const copy = backup(...a)
      writeFileSync(path, 'a new edit')
      return copy
    })
    expect(() => apply()).toThrow(/改过/)
    expect(readFileSync(path, 'utf8')).toBe('a new edit')
  })

  it('rolls back the first write only if a subsequent target changed', () => {
    const { apply, path, plan, original, allowed, dir } = sample()
    const other = { path: join(dir, 'other.md'), kind: 'cc-memory' as const }
    writeFileSync(other.path, original)
    allowed.push(other)
    plan.ops.push({ ...plan.ops[0]!, store: other })
    plan.files.push({ path: other.path, sha256Before: sha256File(other.path) })
    let calls = 0
    expect(() => apply(() => {
      if (++calls === 2) writeFileSync(other.path, 'new')
      return 'idle'
    })).toThrow(/改过/)
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(readFileSync(other.path, 'utf8')).toBe('new')
  })

  it('reports a failed journal write without leaving committed edits', () => {
    const { path, original, store, apply } = sample()
    vi.spyOn(store, 'journal').mockImplementation(() => { throw new Error('journal full') })
    expect(() => apply()).toThrow(/journal full/)
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('preserves an external edit made just before automatic recovery', () => {
    const { path, store, apply } = sample()
    vi.spyOn(store, 'journal').mockImplementation(() => {
      writeFileSync(path, 'external')
      throw new Error('disk full')
    })
    expect(() => apply()).toThrow(/恢复未完成/)
    expect(readFileSync(path, 'utf8')).toBe('external')
    expect(store.listBackups()).toHaveLength(1)
  })

  it('locks shared history across plans and releases both locks', () => {
    const { store, apply, path } = sample()
    const release = store.lockWriter('other-plan')
    expect(() => apply()).toThrow(/正在执行/)
    release()
    apply()
    expect(readFileSync(path, 'utf8')).toBe('\nkeep\n')
    store.lockWriter('other-plan')()
  })
})

describe('tracked rollback', () => {
  it('preserves changes made after a successful apply', () => {
    const { plan, store, path, apply } = sample()
    apply()
    writeFileSync(path, 'newer notes')
    expect(() => store.restore(plan.id)).toThrow(/执行后/)
    expect(readFileSync(path, 'utf8')).toBe('newer notes')
  })

  it('checks the after hash and supports idempotent recovery', () => {
    const { plan, store, path, original, apply } = sample()
    apply()
    expect(store.inspectBackup(plan.id)).toMatchObject({ changes: 1, untracked: 0 })
    store.restore(plan.id)
    expect(store.inspectBackup(plan.id)).toMatchObject({ changes: 0 })
    expect(store.restore(plan.id).mismatched).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('never replaces a recreated deleted note', () => {
    const { plan, store, path, apply } = sample()
    plan.ops = [{ op: 'delete-file', store: plan.ops[0]!.store, reason: 'fixture' }]
    apply()
    writeFileSync(path, 'recreated')
    expect(() => store.restore(plan.id)).toThrow(/执行后/)
    expect(readFileSync(path, 'utf8')).toBe('recreated')
  })
})
