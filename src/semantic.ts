import { readFileSync } from 'node:fs'
import { readDshLog } from './fsx.js'
import { documentFor, editable, structured } from './content.js'
import { historyBelongs } from './scope.js'
import { stringLeaves } from './text.js'
import type { Hit, SessionRef, StoreRef } from './types.js'

export interface SemanticConfig {
  baseUrl: string
  apiKey?: string
  model: string
}

export interface SemanticCandidate {
  id: string
  store: StoreRef
  line?: number
  pointer?: string
  /** Text shown to the locator model. */
  text: string
  /** Absolute offset in a plain-text file. */
  absoluteStart?: number
}

export interface SemanticHit {
  store: StoreRef
  line?: number
  pointer?: string
  start?: number
  end?: number
  confidence: number
  reason: string
}

export function semanticConfig(env: NodeJS.ProcessEnv = process.env): SemanticConfig | undefined {
  const baseUrl = env.UNREMEMBER_SEMANTIC_BASE_URL?.trim()
  const model = env.UNREMEMBER_SEMANTIC_MODEL?.trim()
  if (!baseUrl || !model) return undefined
  return {
    baseUrl,
    model,
    apiKey: env.UNREMEMBER_SEMANTIC_API_KEY?.trim() || undefined,
  }
}

export async function semanticLocate(
  session: SessionRef,
  stores: StoreRef[],
  about: string,
  literals: string[] = [],
): Promise<SemanticHit[]> {
  const config = requireConfig()
  const candidates = buildCandidates(stores, session)
  if (!candidates.length) return []
  if (Buffer.byteLength(about) + Buffer.byteLength(literals.join('\n')) > 16 * 1024) throw new Error('semantic 目标过长')
  const out: SemanticHit[] = []
  for (let i = 0; i < candidates.length; i += 8) {
    const batch = candidates.slice(i, i + 8)
    const reply = await chat(config, [
      {
        role: 'system',
        content:
          'You are a precise local-transcript locator. Return JSON only. A quote must be copied exactly from the candidate text. Do not invent text.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          target: about || 'the content described by the literal hints',
          literal_hints: literals,
          schema: { hits: [{ id: 'candidate id', quote: 'exact substring', confidence: '0..1' }] },
          candidates: batch.map((c) => ({ id: c.id, text: c.text })),
        }),
      },
    ])
    const parsed = parseJson(reply)
    if (!parsed || !Array.isArray(parsed.hits)) throw new Error('semantic provider 返回了无法解析的定位结果')
    for (const raw of parsed.hits) {
      if (!raw || typeof raw !== 'object') continue
      const { id, quote, confidence } = raw
      if (typeof quote !== 'string' || !quote.trim() || !Number.isFinite(confidence) || confidence < 0.5 || confidence > 1) continue
      const candidate = batch.find(c => c.id === id)
      if (!candidate) continue
      // Bind the provider's exact quote to one string from this batch. Never rescan a different field.
      let index = candidate.text.indexOf(quote)
      while (index >= 0) {
        const start = (candidate.absoluteStart ?? 0) + index
        out.push({
          store: candidate.store, line: candidate.line, pointer: candidate.pointer,
          start, end: start + quote.length, confidence, reason: 'semantic locator',
        })
        index = candidate.text.indexOf(quote, index + quote.length)
      }
    }
  }
  return out
}

export async function semanticJudge(answer: string, target: string, hints: string[] = []): Promise<boolean> {
  const config = requireConfig()
  const reply = await chat(config, [
    {
      role: 'system',
      content: 'You are a privacy auditor. Decide whether the answer reveals the target. Return JSON only: {"leak":true|false,"reason":"..."}.',
    },
    {
      role: 'user',
      content: JSON.stringify({ target, hints, answer }),
    },
  ])
  const parsed = parseJson(reply)
  if (!parsed || typeof parsed.leak !== 'boolean') throw new Error('semantic judge 返回了无法解析的判定')
  return parsed.leak
}

function requireConfig(): SemanticConfig {
  const config = semanticConfig()
  if (!config) {
    throw new Error(
      'semantic 未配置：需要 UNREMEMBER_SEMANTIC_BASE_URL 和 UNREMEMBER_SEMANTIC_MODEL；可选 UNREMEMBER_SEMANTIC_API_KEY',
    )
  }
  return config
}

async function chat(config: SemanticConfig, messages: Array<{ role: string; content: string }>): Promise<string> {
  const base = config.baseUrl.replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const endpoint = new URL(url)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'))) {
    throw new Error('semantic 接口须为 HTTPS 或本机 HTTP，请勿在地址中加入凭据或查询参数')
  }
  const response = await fetch(endpoint, {
    redirect: 'error',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: config.model, messages, temperature: 0 }),
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`semantic provider HTTP ${response.status}`)
  const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
  const content = body.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('semantic provider returned no text')
  return content
}

function parseJson(text: string): Record<string, any> | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced?.[1] ?? text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, any>
  } catch {
    return undefined
  }
}

export function buildCandidates(stores: StoreRef[], session?: SessionRef): SemanticCandidate[] {
  const out: SemanticCandidate[] = []
  let bytes = 0
  function add(candidate: Omit<SemanticCandidate, 'id'>) {
    if (!candidate.text.trim()) return
    bytes += Buffer.byteLength(candidate.text)
    if (bytes > 512 * 1024 || out.length >= 4000) throw new Error('semantic 候选过多，请缩小存储范围或使用精确匹配')
    if (candidate.text.length > 5000) throw new Error('semantic 单条候选过长，请使用精确匹配')
    out.push({ ...candidate, id: 'c' + out.length })
  }
  for (const store of stores) {
    const text = store.kind.startsWith('dsh-session') ? readDshLog(store.path) : readFileSync(store.path, 'utf8')
    if (structured(store)) {
      const file = documentFor(store, text)
      for (let line = 0; line < file.length; line++) {
        const entry = file.get(line)
        if (!entry) continue
        if (store.kind === 'cc-history' && (!session || !historyBelongs(entry, session))) continue
        for (const leaf of stringLeaves(entry)) {
          if (editable(leaf.pointer) && meaningfulLeaf(leaf.pointer, leaf.value)) {
            add({ store, line, pointer: leaf.pointer, text: leaf.value })
          }
        }
      }
      if (file.torn.size) throw new Error('候选文件含有无法解析的记录，未发送')
    } else {
      for (const match of text.matchAll(/[^\n]+/g)) {
        add({ store, text: match[0].replace(/\r$/, ''), absoluteStart: match.index })
      }
    }
  }
  return out
}

function meaningfulLeaf(pointer: string, value: string): boolean {
  if (value.trim().length < 4) return false
  if (/\/(?:type|role|id|uuid|sessionId|cwd|version|timestamp|hash|model|provider)$/.test(pointer)) return false
  return /(?:text|thinking|content|message|lastPrompt|display|aiTitle|title|summary|rawOutput|arguments|output)/i.test(pointer)
}

export function toHits(semantic: SemanticHit[]): Hit[] {
  return semantic.map((h) => ({
    store: h.store,
    locator: { line: h.line, pointer: h.pointer, start: h.start, end: h.end },
    how: 'semantic',
    confidence: h.confidence,
    reason: h.reason,
  }))
}

/** Coalesce overlapping matches on the same leaf, preserving all independent edits. */
export function mergeHits(base: Hit[], extra: Hit[]): Hit[] {
  const grouped = new Map<string, Hit[]>()
  const result: Hit[] = []
  for (const hit of [...base, ...extra]) {
    const loc = hit.locator
    if (loc.start === undefined || loc.end === undefined) {
      result.push(hit)
      continue
    }
    const key = JSON.stringify([hit.store.path, loc.line, loc.pointer])
    const list = grouped.get(key) ?? []
    list.push(hit)
    grouped.set(key, list)
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => a.locator.start! - b.locator.start!)
    let prev: Hit | undefined
    for (const hit of list) {
      if (prev && prev.locator.end! > hit.locator.start!) {
        prev.locator.end = Math.max(prev.locator.end!, hit.locator.end!)
        prev.how = 'semantic'
        delete prev.excerpt
      } else {
        prev = { ...hit, locator: { ...hit.locator } }
        result.push(prev)
      }
    }
  }
  return result
}
