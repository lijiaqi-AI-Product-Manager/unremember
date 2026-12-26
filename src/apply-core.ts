import { readFileSync, unlinkSync } from 'node:fs'
import { isJsonlKind, validatePlan } from './contract.js'
import { applyToJsonl, applyToText } from './ops.js'
import { assertHash, assertRegularFile, decodeDshLog, decodeUtf8, encodeDshLog, JsonlFile, sha256, writeAtomic } from './fsx.js'
import { selectStores } from './scope.js'
import { Store } from './store.js'
import type { LiveState, Op, Plan, SessionRef, StoreRef } from './types.js'

export { isJsonlKind }

type LiveProbe = (session: SessionRef) => LiveState
type Prepared = {
  path: string
  before: string
  after: string | null
  bytesBefore: number
  bytesAfter: number
  output: () => Buffer | null
}

function assertIdle(session: SessionRef, probe: LiveProbe) {
  const state = probe(session)
  if (state !== 'idle') throw new Error(state === 'live' ? '会话正在运行，拒绝执行' : '无法确认会话是否在运行，按运行中处理')
}

function transform(input: Buffer, path: string, ops: Op[]): Buffer | null {
  if (ops[0]!.op === 'delete-file') return null
  const compressed = path.endsWith('.zstd') && ops[0]!.store.kind.startsWith('dsh-session')
  const raw = compressed ? decodeDshLog(input) : decodeUtf8(input)
  if (!isJsonlKind(ops[0]!.store.kind)) {
    const out = applyToText(raw, ops)
    return out === null ? null : Buffer.from(out)
  }
  const jsonl = new JsonlFile(raw)
  for (let i = 0; i < jsonl.length; i++) jsonl.get(i)
  if (jsonl.torn.size) throw new Error('JSONL 含有无法解析的行')
  applyToJsonl(jsonl, ops)
  return encodeDshLog(jsonl.toString(), compressed)
}

function prepare(path: string, before: string, ops: Op[], cacheBytes: number): Prepared {
  const read = () => {
    assertRegularFile(path)
    const input = readFileSync(path)
    if (sha256(input) !== before) throw new Error('文件在出计划后被改过，请重新生成计划')
    return input
  }
  const input = read()
  const out = transform(input, path, ops)
  const after = out === null ? null : sha256(out)
  if (after === before) throw new Error('文件操作没有生效，请重新生成计划')
  const bytesAfter = out?.length ?? 0
  // Recompute a large output on demand. Do not stage plaintext transcripts on disk.
  const output = bytesAfter > cacheBytes ? renderLater(read, path, ops) : cached(out)
  return { path, before, after, bytesBefore: input.length, bytesAfter, output }
}

const cached = (data: Buffer | null) => () => data
const renderLater = (read: () => Buffer, path: string, ops: Op[]) => () => transform(read(), path, ops)

/** Read-only. Validate every source and simulate all file edits before opening a backup. */
export function preflight(plan: Plan, probe: LiveProbe, stores: StoreRef[]): Prepared[] {
  const groups = validatePlan(plan, selectStores(plan.session, stores, plan.coverage?.mode ?? 'all'))
  assertIdle(plan.session, probe)
  let remaining = 32 * 1024 * 1024
  return plan.files.map(f => {
    const item = prepare(f.path, f.sha256Before!, groups.get(f.path)!, remaining)
    remaining = Math.max(0, remaining - item.bytesAfter)
    return item
  })
}

export function applyPlanWithLive(plan: Plan, store: Store, probe: LiveProbe, stores: StoreRef[]): void {
  const unlock = store.lockWriter(plan.id)
  const touched = new Map<string, string | null>()
  try {
    const edits = preflight(plan, probe, stores)
    const manifest = store.backup(plan.id, edits.map(e => e.path), Date.now(), new Map(edits.map(e => [e.path, e.after])))
    const copies = new Map(manifest.files.map(f => [f.path, f.sha256]))
    for (const edit of edits) {
      if (copies.get(edit.path) !== edit.before) throw new Error('备份内容与计划不符，未写入')
      assertHash(edit.path, edit.before)
    }
    assertIdle(plan.session, probe)
    for (const edit of edits) {
      const { path, before, after } = edit
      const out = edit.output()
      if ((out === null ? null : sha256(out)) !== after) throw new Error('执行结果与预演不一致')
      if (out === null) {
        assertHash(path, before)
        unlinkSync(path)
      } else {
        writeAtomic(path, out, () => assertHash(path, before))
      }
      touched.set(path, after)
    }
    for (const [path, hash] of touched) assertHash(path, hash)
    store.journal({ t: Date.now(), action: 'apply', planId: plan.id, files: edits.length, ops: plan.ops.length })
  } catch (error) {
    if (touched.size) {
      try {
        const result = store.restore(plan.id, touched)
        if (result.mismatched.length || result.restored.length !== touched.size) throw new Error('恢复校验未通过')
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], '写入中断，自动恢复未完成。请保留备份并检查计划 ' + plan.id)
      }
    }
    throw error
  } finally {
    unlock()
  }
}
