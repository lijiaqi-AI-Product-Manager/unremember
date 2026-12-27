import { ClaudeAdapter } from './claude.js'
import { DshAdapter } from './dsh.js'
import type { Adapter, Platform, SessionInfo, SessionRef } from './types.js'

export function adapters(platform?: Platform): Adapter[] {
  if (platform === 'claude-code') return [new ClaudeAdapter()]
  if (platform === 'dsh') return [new DshAdapter()]
  return [new ClaudeAdapter(), new DshAdapter()]
}

export function listSessions(options: { platform?: Platform; cwd?: string } = {}): SessionInfo[] {
  const out: SessionInfo[] = []
  for (const adapter of adapters(options.platform)) out.push(...adapter.listSessions({ cwd: options.cwd }))
  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    || a.platform.localeCompare(b.platform) || a.sessionId.localeCompare(b.sessionId))
  return out
}

export function findSession(
  query: string,
  options: { platform?: Platform; cwd?: string } = {},
): { session: SessionRef; adapter: Adapter } {
  if (!query.trim()) throw new Error('会话查询不能为空')
  if (query === 'last') {
    const [latest, second] = listSessions({ ...options, cwd: options.cwd ?? process.cwd() })
    if (!latest) throw new Error('当前目录没有会话，请指定 id 或 --cwd')
    if (second && (!latest.updatedAt || latest.updatedAt === second.updatedAt)) {
      throw new Error('多个会话可能是最近一次，请用 sessions 查看后指定 id 和 --platform')
    }
    return { session: latest, adapter: adapters(latest.platform)[0]! }
  }
  const matches: Array<{ session: SessionRef; adapter: Adapter }> = []
  const errors: string[] = []
  for (const adapter of adapters(options.platform)) {
    try {
      const session = adapter.resolveSession(query, { cwd: options.cwd })
      if (session) matches.push({ session, adapter })
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  const exact = matches.filter(m => m.session.sessionId === query)
  if (exact.length === 1 && !errors.length) return exact[0]!
  if (errors.length) throw new Error(errors.join('\n'))
  if (matches.length > 1) throw new Error('多个平台找到会话，请指定 --platform')
  if (matches.length === 1) return matches[0]!
  throw new Error('找不到指定会话')
}
