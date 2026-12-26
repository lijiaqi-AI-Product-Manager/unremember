import { isAbsolute, resolve } from 'node:path'
import type { Op, Plan, StoreRef } from './types.js'

const hash = /^[a-f0-9]{64}$/
const integer = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('拒绝执行计划：' + reason)
}

export function isJsonlKind(kind: string, _path?: string): boolean {
  return ['cc-history', 'cc-transcript', 'cc-subagent', 'dsh-session', 'dsh-session-old-gen'].includes(kind)
}

function validateOp(op: Op) {
  const jsonl = isJsonlKind(op.store.kind) || op.store.kind === 'dsh-storage'
  if (op.store.kind === 'dsh-storage') check(op.op === 'redact-span' && op.line === 0, '缓存只允许在已定位的字段内修改')
  if (op.op === 'delete-file') {
    check(op.store.kind === 'cc-memory', '只允许删除专用记忆文件')
    return
  }
  if (op.op === 'redact-span') {
    check(integer(op.start) && integer(op.end) && op.end > op.start && typeof op.replacement === 'string', '无效的文本区间')
    if (!jsonl) {
      check(op.line === undefined && op.pointer === undefined, '无效的文本位置')
      return
    }
  }
  check(integer(op.line), '无效的行号')
  if (op.op === 'delete-line') return
  check(jsonl, '操作不适用于纯文本')
  if (op.op === 'delete-entry') return
  check(['set-field', 'blank-field', 'redact-span', 'remove-element', 'relink'].includes(op.op), '无法识别的操作')
  check(typeof op.pointer === 'string' && op.pointer.startsWith('/'), '缺少 JSON 指针')
  if (op.op === 'set-field') check(op.value !== undefined, '缺少字段值')
  if (op.op === 'blank-field') {
    check(op.value === '' || (op.value !== null && typeof op.value === 'object' && !Object.keys(op.value).length), '清空操作含有新内容')
  }
  if (op.op === 'relink') check([op.from, op.to].every(v => v === null || typeof v === 'string'), '无效的会话连接')
}

/** Validate a saved plan against freshly enumerated stores, including their kinds. */
export function validatePlan(plan: Plan, stores: StoreRef[]): Map<string, Op[]> {
  check(plan?.v === 1 && typeof plan.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(plan.id), '计划标识或版本不正确')
  const { session } = plan
  check(['claude-code', 'dsh'].includes(session?.platform) && plan.fingerprint?.platform === session.platform, '会话平台不匹配')
  check(isAbsolute(session.file) && session.sessionId && !/[\\/\0]/.test(session.sessionId) && !/^\.{1,2}$/.test(session.sessionId), '会话标识无效')
  check(Array.isArray(plan.blockers) && !plan.blockers.length, '存在未解决的阻断项')
  check(plan.residualHits === 0, '仍有命中或未完成模拟')
  check(Array.isArray(plan.ops) && plan.ops.length, '没有操作')
  check(Array.isArray(plan.files) && plan.files.length, '没有文件记录')
  const allowed = new Map(stores.map(s => [resolve(s.path), s.kind]))
  check(allowed.get(resolve(session.file)) === (session.platform === 'claude-code' ? 'cc-transcript' : 'dsh-session'), '会话文件与存储类型不匹配')
  const files = new Set<string>()
  for (const f of plan.files) {
    check(isAbsolute(f.path) && resolve(f.path) === f.path && allowed.has(f.path), '计划路径不在当前会话的 store 集合内')
    check(!files.has(f.path) && typeof f.sha256Before === 'string' && hash.test(f.sha256Before), '文件记录重复或缺少哈希')
    files.add(f.path)
  }
  const groups = new Map<string, Op[]>()
  for (const op of plan.ops) {
    const { path, kind } = op.store
    check(files.has(path) && allowed.get(path) === kind, '操作和文件记录不匹配')
    validateOp(op)
    const group = groups.get(path) ?? []
    check(!group.length || (group[0]!.op !== 'delete-file' && op.op !== 'delete-file'), '文件删除和其他操作冲突')
    group.push(op)
    groups.set(path, group)
  }
  check(groups.size === files.size, '计划含有未操作的文件')
  return groups
}
