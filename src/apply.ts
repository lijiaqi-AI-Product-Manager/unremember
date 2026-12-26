import { dirname } from 'node:path'
import { ClaudeAdapter } from './claude.js'
import { DshAdapter } from './dsh.js'
import { Store } from './store.js'
import { applyPlanWithLive, preflight } from './apply-core.js'
import { planReport } from './report.js'
import type { Plan, SessionRef } from './types.js'

export { isJsonlKind } from './apply-core.js'

function adapterFor(session: SessionRef) {
  const root = dirname(dirname(dirname(session.file)))
  if (session.platform === 'claude-code') return new ClaudeAdapter(root)
  if (session.platform === 'dsh') return new DshAdapter(dirname(root))
  throw new Error('未知的会话平台')
}

/** A read-only rehearsal checks all inputs, file transforms and the current live state. */
export function inspectPlan(plan: Plan, store = new Store()) {
  const report = planReport(plan)
  if (report.status === 'blocked' || report.status === 'empty') return report
  if (store.readManifest(plan.id)) throw new Error('计划已有备份，请检查执行状态或创建新计划')
  const adapter = adapterFor(plan.session)
  const edits = preflight(plan, s => adapter.liveState(s), adapter.stores(plan.session))
  return planReport(plan, {
    bytesBefore: edits.reduce((n, f) => n + f.bytesBefore, 0),
    bytesAfter: edits.reduce((n, f) => n + f.bytesAfter, 0),
    deletedFiles: edits.filter(f => f.after === null).length,
  })
}

export function applyPlan(plan: Plan, store = new Store()): void {
  const adapter = adapterFor(plan.session)
  applyPlanWithLive(plan, store, s => adapter.liveState(s), adapter.stores(plan.session))
}

export function rollbackPlan(id: string, store = new Store(), options: { yes?: boolean; allowLegacy?: boolean } = {}) {
  const manifest = store.readManifest(id)
  if (!manifest) throw new Error('找不到备份')
  const summary = store.inspectBackup(id)
  if (!options.yes) return { ...summary, applied: false }
  const session = manifest.session ?? store.loadPlan(id)?.session
  if ((summary.untracked || !session) && !options.allowLegacy) throw new Error('旧备份缺少执行后记录，核对后加 --allow-legacy')
  if (session && adapterFor(session).liveState(session) !== 'idle') throw new Error('无法确认会话已关闭，拒绝还原')
  const result = store.restore(id)
  if (result.mismatched.length) throw new Error('恢复后的文件校验不一致，已保留备份')
  store.journal({ t: Date.now(), action: 'rollback', planId: id, files: result.restored.length })
  return { ...summary, applied: true }
}
