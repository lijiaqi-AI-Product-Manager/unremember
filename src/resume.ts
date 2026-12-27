import { applyPlan } from './apply.js'
import { buildPlan } from './plan.js'
import { ClaudeAdapter } from './claude.js'
import { DshAdapter } from './dsh.js'
import { sha256 } from './fsx.js'
import { formatReport, planReport } from './report.js'
import { childEnvironment, runAgent } from './runner.js'
import type { Store } from './store.js'
import type { SessionRef } from './types.js'

export interface ResumeOptions {
  store: Store
  yes?: boolean
  semantic?: boolean
  launch?: boolean
  preview?: boolean
  json?: boolean
}

export async function resumeSession(session: SessionRef, opts: ResumeOptions): Promise<number> {
  const pending = opts.store.loadPending(session.sessionId)
  if (!pending) throw new Error('没有与此会话对应的待办请求')
  if (pending.platform !== session.platform || (pending.fileHash && pending.fileHash !== sha256(session.file))) {
    throw new Error('待办不属于当前平台或文件')
  }
  const semantic = !!pending.options?.semantic || !!pending.target.about
  if (semantic && (!opts.semantic || !opts.yes)) throw new Error('语义待办会发送目标和候选，请显式确认 --semantic --yes')
  if (opts.preview && opts.launch) throw new Error('预览时不能启动客户端')
  if (opts.launch && (!opts.yes || opts.json)) throw new Error('启动交互会话需要 --yes 且不可与 --json 同用')
  const adapter = session.platform === 'claude-code' ? new ClaudeAdapter() : new DshAdapter()
  const { draft } = await adapter.plan(session, pending.target, { ...pending.options, semantic })
  const plan = buildPlan(opts.store, draft, pending.target)
  const report = planReport(plan)
  if (opts.preview || !opts.yes || report.status !== 'planned') {
    console.log(opts.json ? JSON.stringify({ ...report, saved: false, applied: false }) : formatReport(report))
    return opts.preview && report.status !== 'blocked' ? 0 : 1
  }
  opts.store.checkPending(pending)
  opts.store.savePlan(plan)
  applyPlan(plan, opts.store)
  opts.store.checkPending(pending)
  opts.store.removePending(session.sessionId)
  console.log(opts.json ? JSON.stringify({ ...report, saved: true, applied: true }) : '已执行计划 ' + plan.id + '，可用 rollback 预览恢复')
  if (!opts.launch) return 0
  const claude = session.platform === 'claude-code'
  const command = claude ? process.env.CLAUDE_BIN || 'claude' : process.env.DSH_BIN || 'dsh'
  const args = claude ? ['--resume', session.sessionId] : ['--profile', process.env.DSH_PROFILE || 'web', '--session-id', session.sessionId]
  const r = runAgent(command, args, {
    cwd: session.cwd ?? session.projectDir ?? process.cwd(),
    encoding: 'utf8', env: childEnvironment(), stdio: 'inherit',
  })
  if (r.error) throw new Error('计划已执行，但启动器无法运行。请单独重新打开会话')
  return r.status ?? 1
}
