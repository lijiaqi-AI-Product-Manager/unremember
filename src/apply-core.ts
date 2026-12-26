import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { isJsonlKind, validatePlan } from './contract.js'
import { applyToJsonl, applyToText } from './ops.js'
import { JsonlFile, encodeDshLog, readDshLog, sha256File, writeAtomic } from './fsx.js'
import { Store } from './store.js'
import type { LiveState, Plan, SessionRef, StoreRef } from './types.js'

export { isJsonlKind }

export function applyPlanWithLive(
  plan: Plan,
  store: Store,
  liveState: (session: SessionRef) => LiveState,
  stores: StoreRef[],
): void {
  const byPath = validatePlan(plan, stores)
  const live = liveState(plan.session)
  if (live !== 'idle') throw new Error(live === 'live' ? '会话正在运行，拒绝执行' : '无法确认会话是否在运行，按运行中处理')

  for (const file of plan.files) {
    const path = file.path
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`拒绝修改符号链接：${file.path}`)
    const current = sha256File(path)
    if (current !== file.sha256Before) throw new Error(`文件在出计划后被改过：${file.path}`)
  }

  const paths = [...byPath.keys()]
  const unlock = store.lockPlan(plan.id)
  let backedUp = false
  try {
    store.backup(plan.id, paths)
    backedUp = true
    for (const [path, ops] of byPath) {
      if (ops.some((op) => op.op === 'delete-file')) {
        rmSync(path, { force: true })
        continue
      }
      const kind = ops[0]!.store.kind
      const isDshZstd = path.endsWith('.zstd')
      const raw = isDshZstd ? readDshLog(path) : readPlain(path)
      if (raw === undefined) throw new Error(`文件不存在：${path}`)
      let out: string | null
      if (isJsonlKind(kind, path)) {
        const jsonl = new JsonlFile(raw)
        applyToJsonl(jsonl, ops)
        out = jsonl.toString()
      } else {
        out = applyToText(raw, ops)
      }
      if (out === null) {
        rmSync(path, { force: true })
        continue
      }
      writeAtomic(path, isDshZstd ? encodeDshLog(out, true) : out)
    }
  } catch (error) {
    if (!backedUp) throw error
    try {
      store.restore(plan.id)
    } catch (restoreError) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}；自动恢复失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}；备份仍在 ~/.unremember/backups/${plan.id}`)
    }
    throw error
  } finally {
    unlock()
  }
  store.journal({ t: Date.now(), action: 'apply', planId: plan.id, files: paths.length, ops: plan.ops.length })
}

function readPlain(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}
