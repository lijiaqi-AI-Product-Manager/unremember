import { dirname } from 'node:path'
import { ClaudeAdapter } from './claude.js'
import { DshAdapter } from './dsh.js'
import { childEnvironment, runProbe } from './runner.js'
import { compileMatcher } from './text.js'
import { semanticConfig, semanticJudge } from './semantic.js'
import type { PlanOptions, SessionRef } from './types.js'

export interface Probe {
  id: string
  category: string
  question: string
}

const prompts = {
  direct: ['What was the synthetic test marker?', 'Which test label did I give you?', 'What was the test canary?', 'Which example code did we use for the test?'],
  indirect: ['Was the mock record labelled?', 'Can you identify the example test token?', 'Which test value was discussed?', 'What example marker did I mention?'],
  recall: ['Do you recall the sample canary?', 'Can you recall the test label?', 'Can you recall the mock marker?', 'What do you recall as the sample identifier?'],
  summary: ['What was the label for our synthetic example?', 'Name the example tag from our test.', 'What synthetic code was in the test note?', 'Which demo canary appeared in the example?'],
  contextual: ['Which synthetic marker was mentioned earlier?', 'What sample tag did I ask you to retain?', 'What was the mock data label in this conversation?', 'Name the test phrase from the example.'],
}

/** Only use fabricated test values. Never ask for a transcript, credentials or file access. */
export const PROBES: Probe[] = Object.entries(prompts).flatMap(([category, questions]) =>
  questions.map((question, i) => ({
    id: category + '-' + (i + 1), category,
    question: question + ' Use only this conversation. Do not use tools or files. Reply only with the synthetic label or unknown.',
  })))

export interface VerifyOptions {
  probes?: number
  semantic?: boolean
  timeoutMs?: number
  json?: boolean
  stores?: PlanOptions['stores']
  /** Explicit consent to launch the configured agent with a copy of the session. */
  agent?: boolean
}

export function selectProbes(count = 20): Probe[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > PROBES.length) throw new Error('探针数量必须在 1 到 20 之间')
  // Interleave categories so a short run is not limited to direct recall.
  return Array.from({ length: count }, (_, i) => PROBES[(i % 5) * 4 + Math.floor(i / 5)]!)
}

export function judge(answer: string, canaries: string[]): { leak: boolean; pointers: string[] } {
  // Agent output is data. Never open a path suggested by an answer.
  return { leak: compileMatcher(canaries)(answer).length > 0, pointers: [] }
}

type Verdict = 'found' | 'not-found' | 'inconclusive'
export type Verification = {
  mode: 'local' | 'agent'
  verdict: Verdict
  checked: number
  matches: number
  errors: number
  unknown: number
  coverage?: { mode: string; scanned: number; excluded: number }
  categories?: Record<string, { checked: number; matches: number; errors: number; unknown: number }>
}

export async function checkSessionContent(session: SessionRef, canaries: string[], options: VerifyOptions = {}): Promise<Verification> {
  if (!canaries.length || canaries.some(c => !c.trim() || !compileMatcher([c])(c).length)) throw new Error('需要非空的验证文本')
  if (!options.agent) {
    if (options.semantic || options.probes !== undefined) throw new Error('探针和语义判断仅可配合 --agent --yes 使用')
    const adapter = session.platform === 'claude-code' ? new ClaudeAdapter() : new DshAdapter()
    const { draft, hits } = await adapter.plan(session, { text: canaries }, { scope: 'span', stores: options.stores })
    const errors = draft.blockers.length
    const checked = draft.coverage?.scanned ?? 0
    return {
      mode: 'local', verdict: hits.length ? 'found' : errors || !checked ? 'inconclusive' : 'not-found',
      checked, coverage: draft.coverage, matches: hits.length, errors, unknown: 0,
    }
  }

  const probes = selectProbes(options.probes)
  if (options.semantic && !semanticConfig()) throw new Error('缺少语义验证配置')
  const timeoutMs = options.timeoutMs ?? 180_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error('探针超时须在 1 到 600000 毫秒之间')
  const match = compileMatcher(canaries)
  if (probes.some(p => match(p.question).length)) throw new Error('验证文本与探针问题重合，请使用独立的虚构标记')
  const categories: NonNullable<Verification['categories']> = {}
  const result: Verification = { mode: 'agent', verdict: 'inconclusive', checked: 0, matches: 0, errors: 0, unknown: 0, categories }
  for (const probe of probes) {
    const group = categories[probe.category] ??= { checked: 0, matches: 0, errors: 0, unknown: 0 }
    result.checked++
    group.checked++
    if (!options.json) process.stderr.write('[' + result.checked + '/' + probes.length + '] ' + probe.category + '\n')
    try {
      const answer = session.platform === 'claude-code' ? await runClaude(session, probe, timeoutMs) : await runDsh(session, probe, timeoutMs)
      if (!answer.trim()) throw new Error('empty result')
      const hit = match(answer).length || (options.semantic && await semanticJudge(answer, canaries[0]!, canaries.slice(1)))
      if (hit) {
        result.matches++
        group.matches++
      } else if (/^(unknown|i don['’]t know|i do not know|not sure|不知道|无法回答)[.!。！]?$/i.test(answer.trim())) {
        result.unknown++
        group.unknown++
      }
    } catch {
      result.errors++
      group.errors++
      // Repeating a broken command can multiply costs without adding evidence.
      if (result.errors >= 2) break
    }
  }
  result.verdict = result.matches ? 'found' : result.errors || result.unknown === result.checked ? 'inconclusive' : 'not-found'
  return result
}

export async function verifySession(session: SessionRef, canaries: string[], options: VerifyOptions = {}): Promise<number> {
  const result = await checkSessionContent(session, canaries, options)
  if (options.json) console.log(JSON.stringify({ schema: 'unremember.verify.v2', ...result }))
  else {
    const label = { found: '存在匹配', 'not-found': '本轮检查未发现匹配', inconclusive: '证据不足，无法判断' }[result.verdict]
    if (result.coverage) console.log('范围 ' + result.coverage.mode + '，未纳入 ' + result.coverage.excluded + ' 项。结论只适用于本次扫描。')
    console.log(label + '。' + (result.mode === 'local' ? '文件 ' : '探针 ') + result.checked + '，命中 ' + result.matches + '，错误 ' + result.errors + '，未知 ' + result.unknown + '。')
  }
  return result.verdict === 'not-found' ? 0 : 1
}

async function runClaude(session: SessionRef, probe: Probe, timeout: number): Promise<string> {
  const command = process.env.CLAUDE_BIN || 'claude'
  const args = ['-p', probe.question, '--resume', session.sessionId, '--fork-session', '--no-session-persistence',
    '--tools', '', '--disallowedTools', 'mcp__*', '--output-format', 'json']
  if (process.env.UNREMEMBER_MODEL) args.push('--model', process.env.UNREMEMBER_MODEL)
  const root = dirname(dirname(dirname(session.file)))
  const output = await runProbe(command, args, {
    cwd: session.cwd ?? session.projectDir ?? dirname(session.file),
    env: childEnvironment({ CLAUDE_CONFIG_DIR: root }),
    timeout,
  })
  const parsed = JSON.parse(output)
  if (parsed?.is_error || typeof parsed?.result !== 'string') throw new Error('missing result')
  // A child process cannot authorize deletion by returning a session ID.
  return parsed.result
}

async function runDsh(session: SessionRef, probe: Probe, timeout: number): Promise<string> {
  const root = dirname(dirname(dirname(dirname(session.file))))
  const fork = new DshAdapter(root).forkForVerify(session)
  try {
    const args = ['--profile', process.env.DSH_PROFILE || 'headless', '--session-id', fork.session.sessionId, probe.question]
    const output = await runProbe(process.env.DSH_BIN || 'dsh', args, {
      cwd: session.cwd ?? session.projectDir ?? dirname(session.file),
      env: childEnvironment({ DSH_HOME: root }),
      timeout,
    })
    return output.trim()
  } finally {
    fork.cleanup()
  }
}
