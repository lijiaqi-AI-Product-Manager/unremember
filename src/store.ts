// unremember's own state under ~/.unremember: plans, backups, pending requests and a journal.
// Local metadata may contain sensitive paths. Keep the whole state directory private.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { sha256, writeAtomic } from './fsx.js'
import { dataHome } from './paths.js'
import type { Plan, PlanOptions, Platform, SessionRef, Target } from './types.js'

import { createBackup, prepareRestore, readBackup, type BackupManifest } from './backups.js'
export type { BackupManifest }

export interface JournalEntry {
  t: number
  action: 'apply' | 'rollback' | 'purge'
  planId: string
  files: number
  ops?: number
}

export interface PendingRequest {
  v: 1
  platform: Platform
  sessionId: string
  createdAt: number
  /** Literal target variants; stored 0600 under pending/, never in a plan. */
  target: Target
  options?: PlanOptions
  fileHash?: string
}

export class Store {
  readonly dir: string
  constructor(dir = dataHome()) {
    this.dir = resolve(dir)
  }

  lockPlan(id: string): () => void {
    if (!safeSegment(id)) throw new Error(`invalid plan id: ${id}`)
    const dir = join(this.dir, 'locks')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${id}.lock`)
    let fd: number
    try {
      fd = openSync(file, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error(`计划正在执行：${id}`)
      throw error
    }
    try {
      try { writeFileSync(fd, String(process.pid)) } finally { closeSync(fd) }
    } catch (error) {
      rmSync(file, { force: true })
      throw error
    }
    return () => rmSync(file, { force: true })
  }

  /** Multiple plans can edit the same shared history and project memory. */
  lockWriter(id: string): () => void {
    const release = this.lockPlan('workspace-writer')
    try {
      const unlock = this.lockPlan(id)
      return () => {
        try { unlock() } finally { release() }
      }
    } catch (error) {
      release()
      throw error
    }
  }

  newPlanId(now = Date.now()): string {
    const d = new Date(now)
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    return `${stamp}-${randomBytes(6).toString('hex')}`
  }

  private planFile(id: string) {
    if (!safeSegment(id)) throw new Error(`invalid plan id: ${id}`)
    return join(this.dir, 'plans', `${id}.json`)
  }

  private backupDir(id: string) {
    if (!safeSegment(id)) throw new Error(`invalid plan id: ${id}`)
    return join(this.dir, 'backups', id)
  }

  private pendingFile(sessionId: string) {
    return join(this.dir, 'pending', `${safeSessionSegment(sessionId)}.json`)
  }

  savePlan(plan: Plan) {
    const unlock = this.lockPlan(plan.id)
    try {
      if (existsSync(this.planFile(plan.id))) throw new Error('已有同名计划，请重新生成计划')
      writeAtomic(this.planFile(plan.id), JSON.stringify(plan, null, 1))
    } finally {
      unlock()
    }
  }

  loadPlan(id: string): Plan | undefined {
    try {
      const plan = JSON.parse(readFileSync(this.planFile(id), 'utf8')) as Plan
      if (plan.id !== id || plan.v !== 1) throw new Error('计划文件和标识不一致')
      return plan
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  listPlans(): string[] {
    const root = join(this.dir, 'plans')
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith('.json'))
      .map(f => f.name.slice(0, -5)).filter(safeSegment).sort()
  }

  purgePlan(id: string) {
    const release = this.lockWriter(id)
    try { rmSync(this.planFile(id), { force: true }) } finally { release() }
  }

  backup(planId: string, paths: string[], now = Date.now(), after?: ReadonlyMap<string, string | null>, session?: SessionRef): BackupManifest {
    return createBackup(this.backupDir(planId), planId, paths, now, encryptionPassphrase(), after, session)
  }

  readManifest(planId: string): BackupManifest | undefined {
    return readBackup(this.backupDir(planId), planId)
  }

  private stageRestore(planId: string, touched?: ReadonlyMap<string, string | null>) {
    const manifest = this.readManifest(planId)
    if (!manifest) throw new Error('no backup for ' + planId)
    const key = manifest.encrypted ? encryptionPassphrase() : undefined
    return prepareRestore(this.backupDir(planId), manifest, key, touched)
  }

  inspectBackup(planId: string) {
    return this.stageRestore(planId).summary
  }

  restore(planId: string, touched?: ReadonlyMap<string, string | null>): { restored: string[]; mismatched: string[] } {
    // An interrupted apply still holds this lock during recovery.
    const release = touched ? undefined : this.lockWriter(planId)
    try {
      return this.stageRestore(planId, touched).commit()
    } finally {
      release?.()
    }
  }

  listBackups(): BackupManifest[] {
    const root = join(this.dir, 'backups')
    if (!existsSync(root)) return []
    return readdirSync(root)
      .map((id) => this.readManifest(id))
      .filter((m): m is BackupManifest => m !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  backupSummary() {
    const all = this.listBackups()
    return {
      total: all.length,
      files: all.reduce((sum, b) => sum + b.files.length, 0),
      plaintext: all.filter(b => !b.encrypted).length,
      legacy: all.filter(b => b.files.some(f => f.sha256After === undefined)).length,
    }
  }

  purgeBackup(planId: string) {
    const release = this.lockWriter(planId)
    try {
      rmSync(this.backupDir(planId), { recursive: true, force: true })
    } finally {
      release()
    }
  }

  journal(entry: JournalEntry) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = join(this.dir, 'journal.jsonl')
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 })
    try { chmodSync(file, 0o600) } catch {}
  }

  /** A skill writes this while the session is still live; resume consumes it. */
  lockPending(sessionId: string) {
    return this.lockPlan('request-' + sha256(sessionId))
  }

  savePending(request: PendingRequest, replace = false) {
    const release = this.lockPending(request.sessionId)
    try { this.writePending(request, replace) } finally { release() }
  }

  private writePending(request: PendingRequest, replace: boolean) {
    const file = this.pendingFile(request.sessionId)
    if (existsSync(file)) {
      const previous = this.loadPending(request.sessionId)
      if (previous?.platform !== request.platform) throw new Error('同名待办属于其他平台')
      if (!replace) throw new Error('已有待办，如需替换请加 --yes')
    }
    mkdirSync(join(this.dir, 'pending'), { recursive: true, mode: 0o700 })
    const plain = Buffer.from(JSON.stringify(request, null, 1), 'utf8')
    const passphrase = encryptionPassphrase()
    if (passphrase) {
      const salt = randomBytes(16)
      const key = scryptSync(passphrase, salt, 32)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
      const wrapper = {
        v: 2,
        encrypted: true,
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        payload: encrypted.toString('base64'),
      }
      writeAtomic(file, JSON.stringify(wrapper, null, 1))
    } else {
      writeAtomic(file, JSON.stringify(request, null, 1))
    }
    try {
      chmodSync(file, 0o600)
    } catch {}
  }

  loadPending(sessionId: string): PendingRequest | undefined {
    const p = readPendingFile(this.pendingFile(sessionId))
    if (p && (p.sessionId !== sessionId || p.v !== 1 || !p.target)) throw new Error('待办标识或版本不匹配')
    return p
  }

  checkPending(request: PendingRequest) {
    if (JSON.stringify(this.loadPending(request.sessionId)) !== JSON.stringify(request)) throw new Error('待办已变更，请重新核对')
  }

  completePending(request: PendingRequest, apply: () => void) {
    const release = this.lockPending(request.sessionId)
    try {
      this.checkPending(request)
      apply()
      this.checkPending(request)
      rmSync(this.pendingFile(request.sessionId), { force: true })
    } finally { release() }
  }

  removePending(sessionId: string) {
    const release = this.lockPending(sessionId)
    try { rmSync(this.pendingFile(sessionId), { force: true }) } finally { release() }
  }

  pendingSummary() {
    const dir = join(this.dir, 'pending')
    const summary = { total: 0, encrypted: 0, plaintext: 0, unknown: 0 }
    if (!existsSync(dir)) return summary
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (!item.isFile() || !item.name.endsWith('.json')) continue
      summary.total++
      try {
        const doc = JSON.parse(readFileSync(join(dir, item.name), 'utf8'))
        if (doc?.v === 2 && doc.encrypted === true && typeof doc.payload === 'string') summary.encrypted++
        else if (doc?.v === 1 && doc.target) summary.plaintext++
        else summary.unknown++
      } catch { summary.unknown++ }
    }
    return summary
  }

  listPending(): PendingRequest[] {
    const dir = join(this.dir, 'pending')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readPendingFile(join(dir, f)))
      .filter((p): p is PendingRequest => p !== undefined)
  }
}

function safeSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(value)
}

function safeSessionSegment(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100)
  return safe === value ? safe : `${safe}-${sha256(value).slice(0, 8)}`
}

function encryptionPassphrase(): string | undefined {
  const direct = process.env.UNREMEMBER_ENCRYPTION_KEY?.trim()
  if (direct) return direct
  const file = process.env.UNREMEMBER_ENCRYPTION_KEY_FILE?.trim()
  if (!file) return undefined
  try {
    const key = readFileSync(file, 'utf8').trim()
    if (!key) throw new Error('empty key')
    return key
  } catch {
    throw new Error('UNREMEMBER_ENCRYPTION_KEY_FILE 为空或不可读')
  }
}

function readPendingFile(file: string): PendingRequest | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, any>
    if (parsed?.encrypted === true && typeof parsed.payload === 'string') {
      const passphrase = encryptionPassphrase()
      if (!passphrase) throw new Error('pending 请求已加密，请设置 UNREMEMBER_ENCRYPTION_KEY 或 _FILE')
      const key = scryptSync(passphrase, Buffer.from(String(parsed.salt), 'base64'), 32)
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(parsed.iv), 'base64'))
      decipher.setAuthTag(Buffer.from(String(parsed.tag), 'base64'))
      const plain = Buffer.concat([decipher.update(Buffer.from(parsed.payload, 'base64')), decipher.final()]).toString('utf8')
      return JSON.parse(plain) as PendingRequest
    }
    return parsed as PendingRequest
  } catch (error) {
    if (error instanceof Error && error.message.includes('pending 请求已加密')) throw error
    throw new Error('pending 请求无法解析或解密')
  }
}
