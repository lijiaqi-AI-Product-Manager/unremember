import { parseArgs } from 'node:util'
import { decodeUtf8 } from './fsx.js'
import type { PlanOptions, Platform, Target } from './types.js'

const choose = 'platform cwd'
const plan = choose + ' text stdin stdin-json message about semantic scope stores yes'
const commands: Record<string, [number, string]> = {
  doctor: [0, 'show-paths'],
  sessions: [0, choose + ' show-preview show-paths since limit'],
  pending: [1, plan],
  requests: [0, ''],
  cancel: [1, 'yes'],
  plan: [1, plan + ' no-save show-paths html'],
  plans: [0, ''],
  inspect: [1, 'show-paths max-files max-ops html'],
  apply: [1, 'yes show-paths max-files max-ops expect-review'],
  verify: [1, choose + ' canary stdin stdin-json probes timeout-ms agent semantic yes stores'],
  resume: [1, choose + ' yes semantic launch preview'],
  rollback: [1, 'yes allow-legacy'],
  backups: [0, ''],
  'purge-plans': [-1, 'yes all dry-run'],
  'purge-backups': [-1, 'yes all dry-run'],
}

export function parseCommand(argv: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true, tokens: true,
    options: {
      'expect-review': { type: 'string' },
      'max-files': { type: 'string' }, 'max-ops': { type: 'string' },
      since: { type: 'string' }, limit: { type: 'string' },
      platform: { type: 'string' }, cwd: { type: 'string' },
      text: { type: 'string', multiple: true }, message: { type: 'string', multiple: true },
      about: { type: 'string' }, canary: { type: 'string', multiple: true },
      probes: { type: 'string' }, 'timeout-ms': { type: 'string' },
      scope: { type: 'string' }, stores: { type: 'string' },
      semantic: { type: 'boolean' }, json: { type: 'boolean' }, stdin: { type: 'boolean' },
      'stdin-json': { type: 'boolean' },
      'show-preview': { type: 'boolean' }, 'show-paths': { type: 'boolean' },
      html: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'no-save': { type: 'boolean' }, 'allow-legacy': { type: 'boolean' },
      yes: { type: 'boolean' }, agent: { type: 'boolean' }, all: { type: 'boolean' },
      preview: { type: 'boolean' }, launch: { type: 'boolean' }, version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind !== 'option' || ['text', 'message', 'canary'].includes(token.name)) continue
    if (seen.has(token.name)) throw new Error('选项 --' + token.name + ' 只能指定一次')
    seen.add(token.name)
  }
  if (values.cwd !== undefined && !values.cwd.trim()) throw new Error('--cwd 需要明确的目录')
  const [command = '', query = ''] = positionals
  if (!values.version && !values.help && command) {
    if (!Object.hasOwn(commands, command)) throw new Error('未知命令，请查看 --help')
    const [arity, flags] = commands[command]!
    if (arity === -1) {
      if (values['dry-run'] && values.yes) throw new Error('预览不能与 --yes 同时使用')
      if (positionals.length > 2 || !!query === !!values.all) throw new Error('指定一个计划 id，或用 --all 明确选择全部')
    } else if (positionals.length !== arity + 1 || (arity && !query.trim())) throw new Error('缺少参数或有多余参数，请查看 --help')
    const allowed = new Set(['json', ...flags.split(' ')])
    for (const flag of Object.keys(values)) if (!allowed.has(flag)) throw new Error('此命令不接受 --' + flag)
    if (values.html && (values.json || values['show-paths'])) throw new Error('HTML 报告不能与 --json 或 --show-paths 同用')
    if (values.json && (values['show-preview'] || values['show-paths'])) throw new Error('JSON 报告不支持显示正文或路径')
  }
  let platform: Platform | undefined
  if (values.platform !== undefined) {
    if (['cc', 'claude', 'claude-code'].includes(values.platform)) platform = 'claude-code'
    else if (values.platform === 'dsh') platform = 'dsh'
    else throw new Error('--platform 只能是 cc 或 dsh')
  }
  const scope = values.scope ?? 'turn'
  if (scope !== 'turn' && scope !== 'span') throw new Error('--scope 只能是 turn 或 span')
  const stores = values.stores ?? 'related'
  if (stores !== 'session' && stores !== 'related' && stores !== 'all') throw new Error('--stores 只能是 session、related 或 all')
  if (values.since !== undefined && (!/^\d{4}-\d\d-\d\d$/.test(values.since) ||
      !Number.isFinite(Date.parse(values.since)) || new Date(values.since).toISOString().slice(0, 10) !== values.since)) {
    throw new Error('--since 需要有效的 UTC 日期 YYYY-MM-DD')
  }
  if (values.limit !== undefined && (!/^[1-9]\d*$/.test(values.limit) || Number(values.limit) > 10000)) {
    throw new Error('--limit 需要 1 至 10000 之间的整数')
  }
  for (const key of ['max-files', 'max-ops'] as const) {
    const raw = values[key]
    if (raw !== undefined && (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
      throw new Error('--' + key + ' 需要非负整数')
    }
  }
  const options: PlanOptions = { scope, stores, semantic: values.semantic }
  return { command, query, values, options, selection: { platform, cwd: values.cwd } }
}

export async function readTarget(values: ReturnType<typeof parseCommand>['values'], verify = false): Promise<Target> {
  const text = [...((verify ? values.canary : values.text) ?? [])]
  if (values.stdin && values['stdin-json']) throw new Error('请选择一种标准输入格式')
  if (values.stdin || values['stdin-json']) {
    if (process.stdin.isTTY) throw new Error('请通过管道或重定向向 --stdin 提供目标')
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > 64 * 1024) throw new Error('标准输入不能超过 64 KiB')
      chunks.push(chunk)
    }
    const raw = decodeUtf8(Buffer.concat(chunks))
    if (values['stdin-json']) {
      let list: unknown
      try { list = JSON.parse(raw) } catch { throw new Error('标准输入需要 JSON 字符串数组') }
      if (!Array.isArray(list) || !list.length || list.length > 100 || list.some(v => typeof v !== 'string' || /[\uD800-\uDFFF]/u.test(v))) {
        throw new Error('请提供 1 到 100 个有效字符串')
      }
      text.push(...list)
    } else text.push(raw.replace(/\r?\n$/, ''))
  }
  if (text.some(t => !t.trim()) || values.message?.some(m => !m.trim())) throw new Error('目标文本和消息 id 不能为空')
  if (values.about !== undefined && (!values.semantic || !values.about.trim())) throw new Error('--about 需要非空描述与 --semantic')
  if (!text.length && !values.message?.length && !values.about) throw new Error(verify ? '需要 --canary 或 --stdin' : '需要 --stdin、--text、--message 或 --about')
  return { text: [...new Set(text)], messageIds: values.message, about: values.about }
}
