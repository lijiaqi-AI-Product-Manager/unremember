import { reviewHtml } from '../src/review.js'
import { mkdirSync, utimesSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/store.js'
import { buildPlan } from '../src/plan.js'
import { planReport } from '../src/report.js'
import { applyPlan, inspectPlan, rollbackPlan } from '../src/apply.js'
import { ClaudeAdapter } from '../src/claude.js'
import { DshAdapter } from '../src/dsh.js'
import { beginScan } from '../src/scope.js'
import { findSession } from '../src/sessions.js'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

function basic() {
  const dir = mkdtempSync(join(tmpdir(), 'unremember-scope-'))
  roots.push(dir)
  const cc = join(dir, 'cc')
  const dsh = join(dir, 'dsh')
  vi.stubEnv('CLAUDE_CONFIG_DIR', cc)
  vi.stubEnv('DSH_HOME', dsh)
  const project = join(cc, 'projects', 'example')
  const cache = join(cc, 'paste-cache')
  const id = 'session-123'
  const other = join(dsh, 'sessions', 'example', id)
  for (const folder of [join(project, 'memory'), cache, other]) mkdirSync(folder, { recursive: true })
  const file = join(project, id + '.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'user', sessionId: id, uuid: 'u', cwd: dir, message: { role: 'user', content: 'keep token keep' } }) + '\n')
  const dshFile = join(other, 'session.v4.jsonl')
  writeFileSync(dshFile, [{ type: 'session', version: 4, id, cwd: dir }, { type: 'user/message', seq: 0, data: { text: 'token' } }].map(e => JSON.stringify(e)).join('\n') + '\n')
  writeFileSync(join(cache, 'item.txt'), 'token')
  writeFileSync(join(project, 'memory', 'n.md'), 'unrelated\ntoken')
  writeFileSync(join(cc, 'history.jsonl'), [
    { sessionId: 'different', display: 'token' }, { display: 'token' }, { cwd: dir, display: 'token' },
  ].map(x => JSON.stringify(x)).join('\n') + '\n')
  const adapter = new ClaudeAdapter(cc)
  const session = adapter.listSessions()[0]!
  return { adapter, session, cc, dsh, id, file, dir, dshFile }
}

it('keeps unowned history and shared paste data outside the default scope', async () => {
  const { adapter, session } = basic()
  const { draft } = await adapter.plan(session, { text: ['token'] })
  expect(draft.coverage).toEqual({ mode: 'related', scanned: 3, excluded: 1 })
  expect(draft.ops.filter(o => o.store.kind === 'cc-history')).toEqual([expect.objectContaining({ line: 2 })])
  expect(draft.ops.some(o => o.store.kind === 'cc-paste-cache')).toBe(false)
  expect(draft.residualHits).toBe(0)
})
it('keeps session-only operations out of memory and global history', async () => {
  const { adapter, session } = basic()
  const { draft } = await adapter.plan(session, { text: ['token'] }, { stores: 'session' })
  expect(draft.files.map(f => f.path)).toEqual([session.file])
  expect(draft.coverage?.excluded).toBe(3)
})
it('includes shared copies only with explicit selection', async () => {
  const { adapter, session } = basic()
  const { draft } = await adapter.plan(session, { text: ['token'] }, { stores: 'all' })
  expect(draft.ops.some(o => o.store.kind === 'cc-paste-cache')).toBe(true)
  expect(draft.warnings).toHaveLength(1)
})
it('will not assume a different working directory for last', () => {
  const { dir, file, dshFile } = basic()
  for (const path of [file, dshFile]) utimesSync(path, 1760000000, 1760000000)
  expect(() => findSession('last', { cwd: dir })).toThrow(/platform/)
  utimesSync(file, 1760000001, 1760000001)
  expect(() => findSession('last', { cwd: join(dir, 'empty') })).toThrow(/目录/)
  expect(findSession('last', { cwd: dir }).session.cwd).toBe(dir)
})
it('asks for a platform when session IDs or prefixes collide', () => {
  const { id } = basic()
  for (const key of [id, id.slice(0, 7)]) expect(() => findSession(key)).toThrow(/platform/)
  expect(findSession(id, { platform: 'dsh' }).session.platform).toBe('dsh')
})
it('recognizes an explicit DSH transcript by its header', () => {
  const { dshFile } = basic()
  expect(findSession(dshFile).session.platform).toBe('dsh')
})
it('refuses a mismatch between scanned and final file hashes', () => {
  const { adapter, session, file } = basic()
  const { verify } = beginScan(session, adapter.stores(session), {})
  writeFileSync(file, 'new data')
  expect(() => verify([])).toThrow(/扫描期间/)
})
it.each([['0', '999'], ['0', 'NaN'], ['-1'], ['0.5']])('requires all explicit sequence numbers to resolve, starting with %s', async (...ids) => {
  const { dsh } = basic()
  const adapter = new DshAdapter(dsh)
  await expect(adapter.plan(adapter.listSessions()[0]!, { messageIds: ids })).rejects.toThrow(/seq/)
})

it('does not erase roles, IDs or structural metadata on a matching word', async () => {
  const { adapter, session } = basic()
  const { draft } = await adapter.plan(session, { text: ['user'] })
  expect(draft.ops).toEqual([])
  expect(draft.residualHits).toBe(0)
  expect(draft.warnings.some(w => w.includes('元数据'))).toBe(true)
})
it('does not claim a verified residual count on parse failure', async () => {
  const { adapter, session, file } = basic()
  writeFileSync(file, readFileSync(file, 'utf8') + '{"type":')
  const { draft } = await adapter.plan(session, { text: ['token'] })
  expect(draft.blockers.length).toBeGreaterThan(0)
  expect(draft.residualHits).toBeNull()
})
it('retains unrelated cache keys, whitespace style and session metadata', async () => {
  const { dsh, id, dir } = basic()
  vi.stubEnv('UNREMEMBER_DSH_LOCK_PROBE', 'off')
  const cache = join(dsh, 'storages', 'session_projcache', 'sessions')
  mkdirSync(cache, { recursive: true })
  const path = join(cache, id + '.json')
  writeFileSync(path, JSON.stringify({ id, token: 'inside token', title: 'token', other: [1, true] }, null, 2) + '\n')
  const adapter = new DshAdapter(dsh)
  const target = { text: ['token'] }
  const { draft } = await adapter.plan(adapter.listSessions()[0]!, target, { scope: 'span' })
  expect(draft.blockers).toEqual([])
  const store = new Store(join(dir, 'state'))
  const plan = buildPlan(store, draft, target)
  applyPlan(plan, store)
  const output = readFileSync(path, 'utf8')
  expect(output).toContain('\n  "token":')
  expect(JSON.parse(output)).toEqual({ id, token: 'inside （已删除）', title: '（已删除）', other: [1, true] })
  store.restore(plan.id)
  expect(JSON.parse(readFileSync(path, 'utf8')).title).toBe('token')
})
it('blocks edits to an older generation with a different event schema', async () => {
  const { dsh, dshFile, id } = basic()
  writeFileSync(join(dshFile, '..', 'session.v3.jsonl'), [
    { type: 'session', version: 4, id }, { type: 'unknown/event', data: { text: 'token' } },
  ].map(o => JSON.stringify(o)).join('\n'))
  const adapter = new DshAdapter(dsh)
  const { draft } = await adapter.plan(adapter.listSessions()[0]!, { text: ['token'] })
  expect(draft.blockers.some(b => b.includes('未知'))).toBe(true)
})
it('detects a stale session header before processing a previous generation', async () => {
  const { dsh, dshFile } = basic()
  writeFileSync(join(dshFile, '..', 'session.v3.jsonl'), JSON.stringify({ type: 'session', version: 4, id: 'different' }))
  const adapter = new DshAdapter(dsh)
  const { draft } = await adapter.plan(adapter.listSessions()[0]!, { text: ['token'] })
  expect(draft.blockers.some(b => b.includes('标识不匹配'))).toBe(true)
})

it('previews a count-only plan and rollback without mutating the session', async () => {
  const { adapter, session, dir, file } = basic()
  vi.stubEnv('UNREMEMBER_CLAUDE_LIVE_PROBE', 'off')
  const target = { text: ['token'] }
  const store = new Store(join(dir, 'data'))
  const { draft } = await adapter.plan(session, target, { scope: 'span' })
  const plan = buildPlan(store, draft, target)
  const before = readFileSync(file)
  const report = inspectPlan(plan, store)
  expect(report.status).toBe('ready')
  expect(report.total.files).toBe(3)
  expect(report.sizes!.bytesBefore).toBeGreaterThan(0)
  for (const raw of [dir, 'token', session.sessionId, plan.targetSha256[0]!]) expect(JSON.stringify(report)).not.toContain(raw)
  expect(readFileSync(file)).toEqual(before)
  expect(store.listBackups()).toEqual([])
  applyPlan(plan, store)
  expect(() => inspectPlan(plan, store)).toThrow(/已有备份/)
  const preview = rollbackPlan(plan.id, store)
  expect(preview).toMatchObject({ changes: 3, applied: false })
  expect(readFileSync(file)).not.toEqual(before)
  expect(rollbackPlan(plan.id, store, { yes: true }).applied).toBe(true)
  expect(readFileSync(file)).toEqual(before)
})
it('tells a no-match plan apart from a blocked one', async () => {
  const { adapter, session, dir } = basic()
  const target = { text: ['never-seen'] }
  const store = new Store(join(dir, 'state'))
  const { draft } = await adapter.plan(session, target)
  const plan = buildPlan(store, draft, target)
  expect(planReport(plan).status).toBe('empty')
  expect(planReport({ ...plan, blockers: ['missing'] }).status).toBe('blocked')
})
it('requires a second decision for legacy restoration without post-edit tracking', () => {
  const { file, dir } = basic()
  const store = new Store(join(dir, 'state'))
  store.backup('legacy', [file])
  writeFileSync(file, 'user changes')
  expect(() => rollbackPlan('legacy', store, { yes: true })).toThrow(/allow-legacy/)
  expect(readFileSync(file, 'utf8')).toBe('user changes')
  expect(rollbackPlan('legacy', store, { yes: true, allowLegacy: true }).applied).toBe(true)
})

it('recognizes equivalent working directory aliases without changing the selected files', () => {
  const { dir, file, dshFile } = basic()
  const parent = mkdtempSync(join(tmpdir(), 'unremember-aliased-dir-'))
  roots.unshift(parent)
  const cwd = join(parent, 'alias')
  symlinkSync(dir, cwd, process.platform === 'win32' ? 'junction' : 'dir')
  expect(findSession('last', { cwd, platform: 'claude-code' }).session.file).toBe(file)
  expect(findSession('last', { cwd, platform: 'dsh' }).session.file).toBe(dshFile)
})

it('distinguishes log-only edits from shared-file exposure', async () => {
  const { adapter, session, dir } = basic()
  for (const stores of ['session', 'all'] as const) {
    const { draft } = await adapter.plan(session, { text: ['token'] }, { stores })
    const summary = planReport(buildPlan(new Store(dir), draft, { text: ['token'] }))
    expect(summary.impact.sharedScope).toBe(stores === 'all')
    expect(summary.impact.outsideSession > 0).toBe(stores === 'all')
    expect(JSON.stringify(summary)).not.toContain('token')
  }
})

it('never reflects free-form text into the offline preview', async () => {
  const { adapter, session, dir } = basic()
  const { draft } = await adapter.plan(session, { text: ['token'] })
  const r = planReport(buildPlan(new Store(dir), draft, { text: ['token'] }))
  const html = reviewHtml(r)
  for (const s of [session.sessionId, r.id, dir, 'token', '<script>']) expect(html).not.toContain(s)
  expect(html).toContain('未保存计划')
  const sizes = { bytesBefore: 800, bytesAfter: 410, deletedFiles: 0 }
  expect(reviewHtml({ ...r, sizes })).toContain('800 字节变为 410 字节')
  expect(html).toContain('@media print')
  expect(reviewHtml({ ...r, status: 'blocked' })).toContain('阻断原因')
  expect(reviewHtml({ ...r, status: 'empty' })).toContain('没有动作')
  expect(reviewHtml({ ...r, status: 'ready' }, true)).toContain('verify')
  expect(html).toContain('会话日志')
  const strange = { kind: '<script>', files: 1, operations: { 'private-name': 1 } }
  expect(reviewHtml({ ...r, stores: [strange] })).not.toMatch(/private-name|<script>/)
  expect(html).toContain('未纳入 1 个文件')
  expect(html).toContain('Copyright (c) 2025 Hugeicons')
  expect(reviewHtml({ ...r, coverage: null })).toContain('无法判断')
  expect(reviewHtml({ ...r, platform: '<script>' as any }, true)).not.toContain('<script>')
})

it('summarizes retained requests even when the key is unavailable', () => {
  const { dir, id } = basic()
  const store = new Store(dir)
  expect(store.pendingSummary().total).toBe(0)
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY', 'fixture-only')
  store.savePending({ v: 1, createdAt: 1, sessionId: id, platform: 'dsh', target: { text: ['sensitive'] } })
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY', '')
  writeFileSync(join(dir, 'pending', 'bad.json'), '{')
  expect(store.pendingSummary()).toEqual({ total: 2, encrypted: 1, plaintext: 0, unknown: 1 })
})

it('reports plaintext backup retention independently of the current key', () => {
  const { dir, file } = basic()
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY', '')
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY_FILE', '')
  const store = new Store(dir)
  store.backup('example', [file])
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY', 'later')
  expect(store.backupSummary()).toEqual({ total: 1, files: 1, plaintext: 1, legacy: 1 })
})

it('prevents purge while another operation is writing', async () => {
  const { adapter, session, dir } = basic()
  const store = new Store(dir)
  const { draft } = await adapter.plan(session, { text: ['token'] })
  const plan = buildPlan(store, draft, { text: ['token'] })
  store.savePlan(plan)
  mkdirSync(join(dir, 'plans', 'folder.json'))
  const release = store.lockWriter('other')
  try {
    expect(() => store.purgePlan(plan.id)).toThrow()
    expect(store.listPlans()).toEqual([plan.id])
  } finally { release() }
  store.purgePlan(plan.id)
  expect(store.listPlans()).toEqual([])
})
