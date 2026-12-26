import { beginScan, sameDirectory, checkSession } from './scope.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { JsonlFile, encodeDshLog, readDshLog } from './fsx.js'
import { documentFor, editable, residual, structured } from './content.js'
import { applyPlanWithLive } from './apply-core.js'
import { Store } from './store.js'
import { dshHome } from './paths.js'
import { compileMatcher, excerpt, findSpans, stringLeaves } from './text.js'
import { mergeHits, semanticConfig, semanticLocate, toHits } from './semantic.js'
import type {
  Adapter,
  FormatFingerprint,
  Hit,
  LiveState,
  Op,
  Plan,
  PlanDraft,
  PlanOptions,
  SessionInfo,
  SessionRef,
  StoreRef,
  Target,
} from './types.js'
import { asArray, asObject, asString, blocksOf, fingerprintTypes, isTextFile, listFiles, preview, safeReadText, timestampOf } from './util.js'

const KNOWN_DSH_TYPES = new Set([
  'session',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'agent/inbox/spliced',
  'turn/start',
  'step/start',
  'system/message',
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'request/header',
  'request/context',
  'session/title',
  'session/title-llm-request',
  'session-log-deepseek/delivery-accepted',
  'step/end',
  'turn/end',
  'session/end-seed',
  'command/run',
  'command/done',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'compaction/prune',
  'cost-state',
])

interface DshFile {
  file: string
  text: string
  lines: JsonlFile
  header: Record<string, unknown>
  generation: number
}

export class DshAdapter implements Adapter {
  readonly platform = 'dsh' as const
  readonly root: string

  constructor(root = dshHome()) {
    this.root = resolve(root)
  }

  private sessionsDir() {
    return join(this.root, 'sessions')
  }

  private sessionDir(session: SessionRef) {
    return dirname(session.file)
  }

  listSessions(options: { cwd?: string } = {}): SessionInfo[] {
    const out: SessionInfo[] = []
    for (const file of this.files()) {
      const info = this.info(file)
      if (!info) continue
      if (options.cwd && !sameDirectory(options.cwd, info.cwd ?? info.projectDir)) continue
      out.push(info)
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return out
  }

  resolveSession(query: string, options: { cwd?: string } = {}): SessionRef | undefined {
    const sessions = this.listSessions(options)
    if (query === 'last') {
      const cwd = options.cwd ? resolve(options.cwd) : resolve(process.cwd())
      return sessions.find((s) => sameDirectory(s.cwd ?? s.projectDir, cwd))
    }
    const absolute = resolve(query)
    try {
      if (statSync(absolute).isFile()) {
        const info = this.info(absolute)
        if (info) return info
      }
    } catch {}
    const exact = sessions.filter(s => s.sessionId === query)
    if (exact.length > 1) throw new Error('会话 id 不唯一，请指定路径')
    if (exact.length === 1) return exact[0]
    const prefixed = sessions.filter((s) => s.sessionId.startsWith(query))
    if (prefixed.length === 1) return prefixed[0]
    if (prefixed.length > 1) throw new Error(`会话 id 前缀 "${query}" 不唯一`)
    return undefined
  }

  liveState(session: SessionRef): LiveState {
    if (process.env.UNREMEMBER_DSH_LOCK_PROBE === 'off') return 'idle'
    const lock = join(this.sessionDir(session), 'session.lock')
    if (process.platform === 'win32') return this.win32LockState(lock)
    try {
      statSync(lock)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'idle' : 'unknown'
    }
    for (const command of ['lsof', 'fuser']) {
      try {
        const r =
          command === 'lsof'
            ? spawnSync('lsof', ['-t', lock], { encoding: 'utf8', timeout: 5000 })
            : spawnSync('fuser', [lock], { encoding: 'utf8', timeout: 5000 })
        if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') continue
        if (r.error) return 'unknown'
        if (r.status === 0 && (r.stdout || r.stderr).trim()) return 'live'
        if (r.status === 1 && !(r.stdout || r.stderr).trim()) return 'idle'
      } catch {
        return 'unknown'
      }
    }
    return 'unknown'
  }

  stores(session: SessionRef): StoreRef[] {
    checkSession(session)
    const out: StoreRef[] = [{ kind: 'dsh-session', path: session.file }]
    for (const file of this.filesInDir(this.sessionDir(session))) {
      if (file !== session.file) out.push({ kind: 'dsh-session-old-gen', path: file })
    }
    const cache = join(this.root, 'storages', 'session_projcache', 'sessions', `${session.sessionId}.json`)
    if (safeReadText(cache) !== undefined) out.push({ kind: 'dsh-storage', path: cache })
    const storageRoot = join(this.root, 'storages')
    for (const file of listFiles(storageRoot, (f) => f.endsWith('.json') && isTextFile(f))) {
      if (file === cache) continue
      const text = safeReadText(file) ?? ''
      if (text.includes(session.sessionId)) out.push({ kind: 'dsh-storage', path: file })
    }
    for (const file of listFiles(join(this.root, 'attachments'), (f) => isTextFile(f))) {
      out.push({ kind: 'dsh-attachment', path: file })
    }
    return out
  }

  async plan(session: SessionRef, target: Target, options: PlanOptions = {}): Promise<{ draft: PlanDraft; hits: Hit[] }> {
    if (target.about && !target.text?.length && !target.messageIds?.length && !options.semantic) {
      throw new Error('--about 需要同时传 --semantic')
    }
    const targetTexts = [...new Set(target.text ?? [])]
    if (targetTexts.some(t => !t.trim() || !findSpans(t, [t]).length)) throw new Error('目标文本不能为空或只含不可见字符')
    const match = compileMatcher(targetTexts)
    const seqs = new Set((target.messageIds ?? []).map(s => {
      if (!/^(0|[1-9]\d*)$/.test(s) || !Number.isSafeInteger(Number(s))) throw new Error('seq 必须是非负安全整数')
      return Number(s)
    }))
    const missing = new Set(seqs)
    if (!targetTexts.length && !seqs.size && !(options.semantic && target.about)) throw new Error('没有目标文本、seq 或 --about --semantic')
    const { stores, coverage, warnings, verify } = beginScan(session, this.stores(session), options)
    const generationFiles = this.filesInDir(this.sessionDir(session))
    const hasPlain = generationFiles.some((f) => f.endsWith('.jsonl'))
    const hasZstd = generationFiles.some((f) => f.endsWith('.zstd'))
    const hits: Hit[] = []
    const parseBlockers: string[] = []
    let metadata = 0
    for (const store of stores) {
      if (structured(store)) {
        const raw = readDshLog(store.path)
        const file = documentFor(store, raw)
        if (store.kind !== 'dsh-storage') {
          const header = asObject(file.get(0))
          if (header?.type !== 'session' || header.id !== session.sessionId || header.version !== 4) {
            parseBlockers.push('dsh 会话文件的版本或会话标识不匹配')
          }
        }
        for (let line = 0; line < file.length; line++) {
          const event = file.get(line)
          if (!event) continue
          const seq = asObject(event)?.seq
          if (store.kind !== 'dsh-storage' && typeof seq === 'number' && seqs.has(seq)) {
            missing.delete(seq)
            hits.push({ store, locator: { line }, how: 'dependency', confidence: 1, excerpt: `[seq ${seq}]`, reason: 'explicit seq' })
          }
          if (!targetTexts.length) continue
          for (const leaf of stringLeaves(event)) {
            for (const span of match(leaf.value)) {
              if (!editable(leaf.pointer)) { metadata++; continue }
              hits.push({
                store,
                locator: { line, pointer: leaf.pointer, start: span.start, end: span.end },
                how: 'exact',
                confidence: 1,
                excerpt: excerpt(leaf.value, span),
              })
            }
          }
        }
        if (file.torn.size) parseBlockers.push(`${file.torn.size} 行 JSONL 无法解析（可能被截断）；拒绝执行`)
      } else {
        const text = safeReadText(store.path)
        if (text === undefined) continue
        for (const span of match(text)) {
          hits.push({ store, locator: { start: span.start, end: span.end }, how: 'exact', confidence: 1, excerpt: excerpt(text, span) })
        }
      }
    }

    if (options.semantic) {
      if (!semanticConfig()) throw new Error('--semantic 需要 UNREMEMBER_SEMANTIC_BASE_URL / UNREMEMBER_SEMANTIC_MODEL')
      const description = target.about ?? targetTexts.join(' / ')
      if (!description.trim()) throw new Error('--semantic 需要一个目标描述')
      const semantic = await semanticLocate(session, stores, description, targetTexts)
      const merged = mergeHits(hits, toHits(semantic))
      warnings.push('语义定位是候选建议，请逐项检查，无法证明已覆盖所有转述')
      hits.length = 0
      hits.push(...merged)
    }

    const first = this.readFile(session.file)
    if (missing.size) throw new Error('在会话里找不到指定的 seq')
    const fingerprint = this.fingerprint(first, hits)
    const blockers: string[] = [...parseBlockers]
    if (hasPlain && hasZstd) blockers.push('同一 dsh session 同时存在 .jsonl 与 .jsonl.zstd（混合编码），拒绝执行')
    if (first.header.version !== 4) blockers.push(`dsh session header version=${String(first.header.version)}，只支持 v4`)
    const ops: Op[] = []
    const byPath = new Map<string, Hit[]>()
    for (const hit of hits) byPath.set(hit.store.path, [...(byPath.get(hit.store.path) ?? []), hit])
    for (const store of stores) {
      const storeHits = byPath.get(store.path)
      if (!storeHits?.length) continue
      if (store.kind === 'dsh-session' || store.kind === 'dsh-session-old-gen') {
        const source = this.readFile(store.path)
        if (storeHits.some(h => !KNOWN_DSH_TYPES.has(asString(asObject(source.lines.get(h.locator.line ?? -1))?.type) ?? ''))) {
          blockers.push('命中落在未知 dsh 事件类型上，拒绝执行')
          continue
        }
        ops.push(...this.sessionOps(store, storeHits, seqs, options.scope ?? 'turn'))
      } else if (store.kind === 'dsh-storage') {
        for (const hit of storeHits) ops.push(redact(store, 0, hit))
      } else {
        ops.push(...this.textOps(store, storeHits))
      }
    }
    if (metadata) warnings.push('结构标识或元数据中有 ' + metadata + ' 处匹配，保留原值，不计入正文残留')
    const residualHits = parseBlockers.length ? null : residual(session, stores, ops, targetTexts)
    const files = verify(ops)
    if (parseBlockers.length) warnings.push('解析失败，未完成残留检验')
    if (residualHits !== null && residualHits > 0) blockers.push(`模拟执行后仍残留 ${residualHits} 处精确命中`)
    return {
      draft: { session, fingerprint, ops, files, coverage, warnings, blockers: [...new Set(blockers)], residualHits },
      hits,
    }
  }

  apply(plan: Plan): void {
    applyPlanWithLive(plan, new Store(), (session) => this.liveState(session), this.stores(plan.session))
  }

  /** Copy one session into a new id under the same root. The parent stays byte-identical. */
  forkForVerify(session: SessionRef): { session: SessionRef; cleanup: () => void } {
    const source = this.readFile(session.file)
    const newId = `session-${randomUUID()}`
    const dir = join(this.sessionDir(session), '..', newId)
    const target = join(dir, basename(session.file))
    if (source.header.id !== session.sessionId) throw new Error('dsh 会话标识不匹配')
    source.lines.set(0, { ...source.header, id: newId })
    for (let i = 1; i < source.lines.length; i++) {
      const event = asObject(source.lines.get(i))
      if (event?.sessionId === session.sessionId) source.lines.set(i, { ...event, sessionId: newId })
    }
    if (source.lines.torn.size) throw new Error('dsh 会话不完整')
    const out = encodeDshLog(source.lines.toString(), session.file.endsWith('.zstd'))
    mkdirSync(dir, { mode: 0o700 })
    try {
      writeFileSync(target, out, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
      throw error
    }
    return {
      session: { platform: 'dsh', sessionId: newId, file: target, projectDir: dirname(target) },
      cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }),
    }
  }

  private files(): string[] {
    const out: string[] = []
    let projects: string[] = []
    try {
      projects = readdirSync(this.sessionsDir()) as string[]
    } catch {
      return out
    }
    for (const project of projects) {
      const projectDir = join(this.sessionsDir(), project)
      let sessions: string[] = []
      try {
        sessions = readdirSync(projectDir) as string[]
      } catch {
        continue
      }
      for (const id of sessions) {
        const dir = join(projectDir, id)
        const files = this.filesInDir(dir)
        const current = files.sort((a, b) => generation(b) - generation(a))[0]
        if (current) out.push(current)
      }
    }
    return out
  }

  private filesInDir(dir: string): string[] {
    let names: string[] = []
    try {
      names = readdirSync(dir) as string[]
    } catch {
      return []
    }
    return names
      .filter((name) => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(name))
      .map((name) => join(dir, name))
  }

  private readFile(file: string): DshFile {
    const text = readDshLog(file)
    const lines = new JsonlFile(text)
    const header = asObject(lines.get(0))
    if (!header || header.type !== 'session') throw new Error(`${file} 不是 dsh session 文件`)
    return { file, text, lines, header, generation: generation(file) }
  }

  private info(file: string): SessionInfo | undefined {
    try {
      const d = this.readFile(file)
      const id = asString(d.header.id)
      if (!id) return undefined
      const firstUser = Array.from({ length: d.lines.length }, (_, i) => d.lines.get(i)).find((e) => asObject(e)?.type === 'user/message')
      const text = firstUser ? eventText(firstUser) : ''
      let updatedAt = 0
      try {
        updatedAt = statSync(file).mtimeMs
      } catch {}
      const cwd = asString(d.header.cwd) ? resolve(asString(d.header.cwd)!) : undefined
      return {
        platform: 'dsh',
        sessionId: id,
        file,
        projectDir: cwd ?? dirname(file),
        cwd,
        startedAt: typeof d.header.createdAt === 'number' ? d.header.createdAt : timestampOf(firstUser),
        updatedAt,
        preview: text ? preview(text, 60) : undefined,
      }
    } catch {
      return undefined
    }
  }

  private fingerprint(file: DshFile, hits: Hit[]): FormatFingerprint {
    const entries = Array.from({ length: file.lines.length }, (_, i) => file.lines.get(i))
    const entryTypes = fingerprintTypes(entries)
    const unknownTypes = Object.keys(entryTypes).filter((t) => !KNOWN_DSH_TYPES.has(t))
    return { platform: 'dsh', versions: [String(file.header.version)], entryTypes, unknownTypes }
  }

  private sessionOps(store: StoreRef, hits: Hit[], seqs: Set<number>, scope: 'turn' | 'span'): Op[] {
    const raw = readDshLog(store.path)
    const file = new JsonlFile(raw)
    const out: Op[] = []
    const byLine = new Map<number, Hit[]>()
    for (const hit of hits) {
      if (hit.locator.line === undefined) continue
      byLine.set(hit.locator.line, [...(byLine.get(hit.locator.line) ?? []), hit])
    }
    for (const [line, lineHits] of byLine) {
      const event = asObject(file.get(line))
      if (!event) continue
      const type = asString(event.type) ?? ''
      for (const hit of lineHits) {
        const pointer = hit.locator.pointer ?? ''
        if (!pointer) continue
        if (type === 'agent/inbox/spliced' || type === 'user/message') {
          if (scope === 'span') out.push(redact(store, line, hit))
          else if (/\/text$/.test(pointer)) out.push(blank(store, line, pointer, 'dsh 消息正文'))
          else out.push(redact(store, line, hit))
        } else if (type === 'assistant/message') {
          if (pointer.startsWith('/data/stream') || pointer.startsWith('/data/message/source/replayState')) {
            // The whole stream/replay state is cleared below; redacting a nested
            // field after that would point at a value that no longer exists.
            continue
          }
          if (scope === 'span') out.push(redact(store, line, hit))
          else if (/\/(text|thinking)$/.test(pointer)) out.push(blank(store, line, pointer, 'dsh assistant 正文'))
          else out.push(redact(store, line, hit))
        } else if (type === 'compaction/summary') {
          out.push(redact(store, line, hit))
        } else if (type.startsWith('session/title')) {
          out.push(redact(store, line, hit))
        } else if (type === 'request/header' || type === 'request/context') {
          out.push(redact(store, line, hit))
        } else if (type === 'session-log-deepseek/delivery-accepted') {
          out.push(redact(store, line, hit))
        } else if (!KNOWN_DSH_TYPES.has(type)) {
          // Blocked by the caller's fingerprint check.
        } else {
          out.push(redact(store, line, hit))
        }
      }
      if (seqs.has(Number(event.seq))) {
        // Explicit seq without a text pointer: blank only textual message leaves, never type/seq.
        for (const leaf of stringLeaves(event)) {
          if (/(?:^|\/)(?:text|thinking)$/.test(leaf.pointer) || /^\/data\/(?:content|message\/content)$/.test(leaf.pointer)) {
            out.push(blank(store, line, leaf.pointer, '显式 seq'))
          }
        }
      }
      if (type === 'assistant/message' && lineHits.length) {
        if (asObject(event.data)?.stream !== undefined) out.push({ op: 'set-field', store, line, pointer: '/data/stream', value: [], reason: '清空 assistant 流' })
        const source = asObject(asObject(event.data)?.message)?.source
        if (asObject(source)?.replayState !== undefined) {
          out.push({ op: 'set-field', store, line, pointer: '/data/message/source/replayState', value: {}, reason: '清空 replayState' })
        }
      }
    }
    const blanked = new Set(out.flatMap(o => o.op === 'blank-field' ? [o.line + ':' + o.pointer] : []))
    // A single field can contain multiple independent redaction ranges.
    const seen = new Set<string>()
    return out.filter((op) => {
      const key = `${op.store.path}:${'line' in op ? op.line : ''}:${op.op}:${'pointer' in op ? op.pointer : ''}`
      const edit = op.op === 'redact-span' ? key + ':' + op.start + ':' + op.end : key
      if (op.op === 'redact-span' && blanked.has(op.line + ':' + op.pointer)) return false
      if (seen.has(edit)) return false
      seen.add(edit)
      return true
    })
  }

  private textOps(store: StoreRef, hits: Hit[]): Op[] {
    return hits
      .filter((h) => h.locator.start !== undefined && h.locator.end !== undefined)
      .map((h) => ({
        op: 'redact-span' as const,
        store,
        start: h.locator.start!,
        end: h.locator.end!,
        replacement: '（已删除）',
        reason: 'dsh 会话外副本命中',
      }))
  }

  private win32LockState(lock: string): LiveState {
    const name = `Local\\dsh-session-lock-${createHash('sha256').update(resolve(lock).toLowerCase()).digest('hex')}`
    const script = [
      '$ErrorActionPreference="Stop"',
      'Add-Type -TypeDefinition @"',
      'using System; using System.Runtime.InteropServices;',
      'public static class DshLock {',
      ' [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenSemaphore(uint access, bool inherit, string name);',
      ' [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);',
      ' [DllImport("kernel32.dll")] static extern bool ReleaseSemaphore(IntPtr handle, int count, IntPtr previous);',
      ' [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);',
      ' public static int Observe(string name) {',
      '   IntPtr handle = OpenSemaphore(0x00100002, false, name);',
      '   if (handle == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? 2 : 4;',
      '   try {',
      '     uint result = WaitForSingleObject(handle, 0);',
      '     if (result == 258) return 0;',
      '     if (result != 0) return 4;',
      '     return ReleaseSemaphore(handle, 1, IntPtr.Zero) ? 3 : 4;',
      '   } finally { CloseHandle(handle); }',
      ' }',
      '}',
      '"@',
      `exit [DshLock]::Observe('${name}')`,
    ].join('\n')
    try {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000, windowsHide: true })
      if (r.error) return 'unknown'
      if (r.status === 0) return 'live'
      if (r.status === 2 || r.status === 3) return 'idle'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }
}

function generation(file: string): number {
  const m = /^session(?:\.v(\d+))?\.jsonl/.exec(basename(file))
  return m?.[1] ? Number(m[1]) : 0
}

function eventText(event: unknown): string {
  const obj = asObject(event)
  const data = asObject(obj?.data)
  if (data) {
    const content = data.content
    if (Array.isArray(content)) {
      return content.map((b) => asString(asObject(b)?.text) ?? '').join('\n')
    }
    const message = asObject(data.message)
    if (Array.isArray(message?.content)) {
      return message.content.map((b) => asString(asObject(b)?.text) ?? '').join('\n')
    }
  }
  return ''
}

function blank(store: StoreRef, line: number, pointer: string, reason: string): Op {
  return { op: 'blank-field', store, line, pointer, value: '', reason }
}

function redact(store: StoreRef, line: number, hit: Hit): Op {
  return {
    op: 'redact-span',
    store,
    line,
    pointer: hit.locator.pointer ?? '',
    start: hit.locator.start ?? 0,
    end: hit.locator.end ?? 0,
    replacement: '（已删除）',
    reason: 'dsh 命中文本',
  }
}
