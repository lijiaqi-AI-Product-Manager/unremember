#!/usr/bin/env node
import { createRequire } from 'node:module'
import { applyPlan, inspectPlan, rollbackPlan } from './apply.js'
import { parseCommand, readTarget } from './arguments.js'
import { sha256 } from './fsx.js'
import { buildPlan, formatPlan } from './plan.js'
import { reviewHtml } from './review.js'
import { formatReport, planReport } from './report.js'
import { findSession, listSessions } from './sessions.js'
import { Store } from './store.js'
import { claudeConfigDir, dshHome } from './paths.js'
import { semanticConfig } from './semantic.js'
import type { Plan } from './types.js'
import { verifySession } from './verify.js'
import { resumeSession } from './resume.js'

const VERSION: string = createRequire(import.meta.url)('../package.json').version
const USAGE = [
  'unremember ' + VERSION + '  本地会话清理与可回滚修改',
  '',
  '建议先查会话，再预演，最后执行。所有命令均支持 --json。',
  '  unremember doctor [--show-paths]',
  '  unremember sessions [--platform cc|dsh] [--cwd <目录>] [--since YYYY-MM-DD] [--limit N] [--show-preview] [--show-paths]',
  '  unremember plan <会话> --stdin [--scope span|turn] [--stores session|related|all] [--no-save] [--html]',
  '  unremember plans',
  '  unremember inspect <计划> [--html|--show-paths] [--max-files N] [--max-ops N]',
  '  unremember apply <计划> [--yes] [--expect-review <指纹>] [--max-files N] [--max-ops N]',
  '  unremember verify <会话> --stdin [--stores session|related|all]',
  '  unremember verify <会话> --canary <虚构标记> --agent --yes [--probes 1..20] [--timeout-ms 1..600000] [--semantic]',
  '  unremember pending <会话> --stdin [--scope span|turn] [--stores session|related|all]',
  '  unremember requests | cancel <会话id> --yes',
  '  unremember resume <会话> [--yes] [--semantic] [--preview|--launch]',
  '  unremember backups | rollback <计划> [--yes] [--allow-legacy]',
  '  unremember purge-plans <计划或 --all> --dry-run|--yes',
  '  unremember purge-backups <计划或 --all> --dry-run|--yes',
  '',
  '会话可用 id、唯一前缀、日志路径或当前目录下的 last。计划和待办也支持重复的 --text、--message。',
  '默认 scope 为 turn，stores 为 related。--stores all 还会纳入共享缓存及附件。',
  '--stdin-json 可代替 --stdin，一次传入 1 到 100 个目标组成的 JSON 字符串数组。',
  '--stdin 读取一个完整目标并去掉最后一个换行。--about <描述> 须配合 --semantic。',
  '语义定位和代理探针会向配置的服务发送数据，启动前须明确 --yes。默认 verify 只在本机检查。',
].join('\n')

const display = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ')

async function main(argv: string[]) {
  const { command, query, values: v, options, selection } = parseCommand(argv)
  const print = (object: unknown, human: string | (() => string)) => {
    console.log(v.json ? JSON.stringify(object) : typeof human === 'string' ? human : human())
  }
  if (v.version) { print({ name: 'unremember', version: VERSION }, 'unremember ' + VERSION); return 0 }
  if (v.help || !command) {
    const lines = USAGE.split('\n')
    const focus = command ? lines.filter(l => l.trimStart().startsWith('unremember ' + command + ' ') ||
      l.trim() === 'unremember ' + command || (command === 'cancel' && l.includes(' | cancel '))) : []
    const text = focus.length ? [lines[0], '', ...focus, '', ...lines.slice(-5)].join('\n') : USAGE
    print({ schema: 'unremember.help.v1', usage: text }, text)
    return v.help ? 0 : 1
  }
  const store = new Store()
  const reportText = (plan: Plan, report: ReturnType<typeof planReport>) => {
    const lines = [formatReport(report)]
    if (v['show-paths']) lines.push(...formatPlan(plan).split('\n').map(display))
    else {
      lines.push(...plan.warnings.map(w => '  ' + display(w)))
      if (plan.blockers.length) lines.push('请在本机通过 --show-paths 查看具体阻断项')
    }
    return lines.join('\n')
  }
  switch (command) {
    case 'doctor': {
      const retained = store.backupSummary()
      const info = {
        schema: 'unremember.doctor.v2', version: VERSION, node: process.version, platform: process.platform,
        semanticConfigured: !!semanticConfig(), encryptionConfigured: !!(process.env.UNREMEMBER_ENCRYPTION_KEY?.trim() || process.env.UNREMEMBER_ENCRYPTION_KEY_FILE?.trim()),
        pending: store.pendingSummary(),
        plans: store.listPlans().length, backups: retained.total, retained,
      }
      print(info, () => [
        'unremember ' + VERSION + ' · ' + info.node + ' · ' + process.platform,
        '语义服务 ' + (info.semanticConfigured ? '已配置' : '关闭') + '，备份加密 ' + (info.encryptionConfigured ? '已配置' : '关闭'),
        '待办 ' + info.pending.total + '，明文 ' + info.pending.plaintext + '，加密标记 ' + info.pending.encrypted + '，未知 ' + info.pending.unknown,
        '计划 ' + info.plans + '，备份 ' + info.backups,
        '备份共含 ' + retained.files + ' 份文件副本，未加密备份 ' + retained.plaintext + '，缺少写后记录的备份 ' + retained.legacy,
        ...(v['show-paths'] ? [store.dir, claudeConfigDir(), dshHome()].map(display) : []),
      ].join('\n'))
      return 0
    }
    case 'sessions': {
      const since = v.since ? Date.parse(v.since) : undefined
      const list = listSessions(selection)
        .filter(s => since === undefined || (s.updatedAt ?? -Infinity) >= since)
        .slice(0, v.limit ? Number(v.limit) : undefined)
      print(list.map(({ platform, sessionId, startedAt, updatedAt }) => ({ platform, sessionId, startedAt, updatedAt })), () =>
        list.map(s => [
          s.platform + '  ' + display(s.sessionId) + '  ' + (s.updatedAt ? new Date(s.updatedAt).toLocaleString() : ''),
          ...(v['show-preview'] && s.preview ? ['  ' + display(s.preview)] : []),
          ...(v['show-paths'] ? ['  ' + display(s.file)] : []),
        ].join('\n')).join('\n') || '没有找到会话')
      return 0
    }
    case 'requests': {
      const items = store.listPending().map(({ platform, sessionId, createdAt }) => ({ platform, sessionId, createdAt }))
      print(items, () => items.map(i => i.platform + '  ' + display(i.sessionId)).join('\n') || '没有待办')
      return 0
    }
    case 'cancel': {
      if (!store.loadPending(query)) throw new Error('没有对应的待办')
      if (!v.yes) throw new Error('取消待办请加 --yes')
      store.removePending(query)
      print({ canceled: true }, '已取消待办')
      return 0
    }
    case 'pending':
    case 'plan': {
      if (command === 'plan' && v.semantic && !v.yes) throw new Error('语义定位将发送目标与候选内容，确认后加 --yes')
      const target = await readTarget(v)
      const { session, adapter } = findSession(query, selection)
      if (command === 'pending') {
        store.savePending({
          v: 1, platform: session.platform, sessionId: session.sessionId, fileHash: sha256(session.file),
          createdAt: Date.now(), target, options,
        }, v.yes)
        print({ pending: true, platform: session.platform }, '待办已保存，含目标原文。退出当前会话后用 resume 预览。')
        return 0
      }
      const { draft, hits } = await adapter.plan(session, target, options)
      const plan = buildPlan(store, draft, target)
      const report = planReport(plan)
      const saved = !v['no-save']
      if (saved) store.savePlan(plan)
      if (v.html) console.log(reviewHtml(report, saved))
      else print({ ...report, saved, hits: hits.length }, () => [
        reportText(plan, report), saved ? '计划已保存，执行前可运行 unremember inspect ' + plan.id : '本次预演没有保存计划',
      ].join('\n'))
      return report.status === 'blocked' ? 1 : 0
    }
    case 'plans': {
      const list = store.listPlans()
      print(list, list.join('\n') || '没有计划')
      return 0
    }
    case 'inspect':
    case 'apply': {
      const plan = store.loadPlan(query)
      if (!plan) throw new Error('找不到计划')
      const review = sha256(JSON.stringify(plan))
      if (v['expect-review'] !== undefined && v['expect-review'] !== review) throw new Error('审批指纹不一致，请重新 inspect 核对')
      if (v['max-files'] !== undefined && plan.files.length > Number(v['max-files'])) throw new Error('超出 --max-files 限制，请缩小范围')
      if (v['max-ops'] !== undefined && plan.ops.length > Number(v['max-ops'])) throw new Error('超出 --max-ops 限制，请核对操作')
      if (command === 'apply' && v.yes) {
        applyPlan(plan, store)
        print({ ...planReport(plan), status: 'applied' }, '已执行 ' + plan.id + '。可用 unremember rollback ' + plan.id + ' 预览恢复。')
        return 0
      }
      const report = inspectPlan(plan, store)
      if (v.html) console.log(reviewHtml(report, true))
      else print({ ...report, review }, () => reportText(plan, report) + '\n审批指纹 ' + review + (command === 'apply' ? '\n尚未执行，确认请加 --yes' : ''))
      return command === 'inspect' && report.status === 'ready' ? 0 : 1
    }
    case 'verify': {
      if (v.agent && !v.yes) throw new Error('代理探针可能产生费用并发送会话内容。请使用虚构标记并加 --yes 确认')
      if (!v.agent && (v.probes || v['timeout-ms'] || v.semantic)) throw new Error('探针选项需要 --agent --yes')
      if (v.agent && v.stores) throw new Error('--stores 只适用于本地验证')
      const target = await readTarget(v, true)
      const { session } = findSession(query, selection)
      return verifySession(session, target.text!, {
        probes: v.probes === undefined ? undefined : Number(v.probes), timeoutMs: v['timeout-ms'] === undefined ? undefined : Number(v['timeout-ms']),
        agent: v.agent, semantic: v.semantic, json: v.json, stores: options.stores,
      })
    }
    case 'resume': {
      const { session } = findSession(query, selection)
      return resumeSession(session, { store, yes: v.yes, semantic: v.semantic, launch: v.launch, preview: v.preview, json: v.json })
    }
    case 'rollback': {
      const r = rollbackPlan(query, store, { yes: v.yes, allowLegacy: v['allow-legacy'] })
      print({ schema: 'unremember.rollback.v2', ...r }, [
        (r.applied ? '已恢复 ' : '预计恢复 ') + r.changes + ' 个文件，共 ' + r.files + ' 个文件',
        ...(!r.applied ? ['确认请加 --yes' + (r.untracked ? '，旧版备份另需 --allow-legacy' : '')] : []),
      ].join('\n'))
      return r.applied ? 0 : 1
    }
    case 'backups': {
      const list = store.listBackups().map(m => ({ id: m.planId, createdAt: m.createdAt, files: m.files.length, encrypted: !!m.encrypted }))
      print(list, () => list.map(m => m.id + '  ' + m.files + ' 个文件  ' + (m.encrypted ? '已加密' : '未加密')).join('\n') || '没有备份')
      return 0
    }
    case 'purge-plans':
    case 'purge-backups': {
      const plans = command === 'purge-plans'
      const backups = plans ? [] : store.listBackups()
      const all = plans ? store.listPlans() : backups.map(m => m.planId)
      const ids = v.all ? all : all.filter(id => id === query)
      if (!v.all && !ids.length) throw new Error('找不到对应记录')
      if (v['dry-run']) {
        const selected = new Set(ids)
        const files = plans ? ids.length : backups.reduce((n, m) => n + (selected.has(m.planId) ? m.files.length : 0), 0)
        print({ schema: 'unremember.purge-preview.v1', records: ids.length, files, purged: 0, type: plans ? 'plans' : 'backups' },
          '预览，共 ' + ids.length + ' 条记录，涉及 ' + files + ' 个文件。' + (plans ? '不删除备份。' : '删除备份后无法依靠它恢复。'))
        return 0
      }
      if (!v.yes) throw new Error('将永久删除 ' + ids.length + ' 条记录，请加 --yes 确认')
      for (const id of ids) {
        if (plans) store.purgePlan(id)
        else {
          store.purgeBackup(id)
          store.journal({ t: Date.now(), action: 'purge', planId: id, files: 0 })
        }
      }
      print({ purged: ids.length }, '已永久删除 ' + ids.length + ' 条记录')
      return 0
    }
    default: throw new Error('未知命令')
  }
}

export function recovery(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  for (const [pattern, reason, next] of [
    [/找不到指定会话|多个会话|多个平台|当前目录没有会话/, 'session_selection', 'sessions'],
    [/找不到计划/, 'plan_missing', 'plans'],
    [/找不到备份/, 'backup_missing', 'backups'],
    [/备份，请检查/, 'already_backed_up', 'backups'],
    [/超出 --max-|审批指纹/, 'approval_mismatch', 'inspect'],
    [/出计划后被改过|重新生成计划/, 'plan_stale', 'plan'],
    [/会话正在运行|会话是否在运行/, 'session_busy', 'close_session'],
    [/语义定位将发送|探针可能产生/, 'consent_required', 'review_network_use'],
    [/标准输入|目标文本|--stdin/, 'invalid_input', 'check_input'],
  ] as const) if (pattern.test(message)) return { reason, next }
  return { reason: 'request_failed', next: 'help' }
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ schema: 'unremember.error.v2', status: 'error', code: 'request_failed', ...recovery(error) }))
  else if ((error as NodeJS.ErrnoException)?.code?.startsWith('ERR_PARSE_ARGS')) console.error('无法解析参数，请用 --help 核对命令和选项')
  else console.error(display(error instanceof Error ? error.message : '执行失败'))
  process.exitCode = 1
}
