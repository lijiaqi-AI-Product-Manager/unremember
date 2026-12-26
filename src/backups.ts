import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { assertHash, assertRegularFile, sha256, sha256File, writeAtomic } from './fsx.js'

import type { SessionRef } from './types.js'

export interface BackupManifest {
  session?: SessionRef
  v: 1
  planId: string
  createdAt: number
  encrypted?: boolean
  salt?: string
  files: Array<{
    path: string
    sha256: string | null
    sha256After?: string | null
    parent?: string
    mode?: number
    copy?: string
    iv?: string
    tag?: string
  }>
}

type Entry = BackupManifest['files'][number]
type Hashes = ReadonlyMap<string, string | null>

function requireDirectory(dir: string) {
  if (!lstatSync(dir).isDirectory()) throw new Error('备份目录无效')
}

export function readBackup(dir: string, id: string): BackupManifest | undefined {
  const manifest = join(dir, 'manifest.json')
  if (!lstatSync(manifest, { throwIfNoEntry: false })) return
  requireDirectory(dir)
  assertRegularFile(manifest)
  const m: BackupManifest = JSON.parse(readFileSync(manifest, 'utf8'))
  if (m?.v !== 1 || m.planId !== id || !Array.isArray(m.files) || !Number.isFinite(m.createdAt)) {
    throw new Error('备份清单与计划不一致')
  }
  const seen = new Set<string>()
  const valid = (hash: unknown) => hash === null || (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
  for (const [index, f] of m.files.entries()) {
    if (!isAbsolute(f.path) || resolve(f.path) !== f.path || seen.has(f.path) || !valid(f.sha256)
      || (f.sha256After !== undefined && !valid(f.sha256After))
      || (f.mode !== undefined && (!Number.isInteger(f.mode) || f.mode < 0 || f.mode > 0o777))
      || (f.sha256 === null ? f.copy !== undefined : f.copy !== join('files', String(index)))) {
      throw new Error('备份文件记录无效')
    }
    seen.add(f.path)
  }
  return m
}

/** Reserve the ID exclusively. Readers discover backups only after the final manifest rename. */
export function createBackup(dir: string, id: string, paths: string[], now: number, passphrase?: string, after?: Hashes, session?: SessionRef): BackupManifest {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
  requireDirectory(dirname(dir))
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('backup for ' + id + ' already exists')
    throw error
  }
  try {
    mkdirSync(join(dir, 'files'), { mode: 0o700 })
    const salt = passphrase ? randomBytes(16) : undefined
    const key = passphrase && salt ? scryptSync(passphrase, salt, 32) : undefined
    const files: Entry[] = []
    for (const path of new Set(paths.map(p => resolve(p)))) {
      assertRegularFile(path, true)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      const record: Entry = { path, sha256: null }
      if (after) {
        if (!after.has(path)) throw new Error('缺少预演结果')
        record.sha256After = after.get(path)!
      }
      if (stat) {
        const plain = readFileSync(path)
        record.sha256 = sha256(plain)
        record.mode = stat.mode & 0o777
        record.parent = realpathSync(dirname(path))
        record.copy = join('files', String(files.length))
        let bytes = plain
        if (key) {
          const iv = randomBytes(12)
          const cipher = createCipheriv('aes-256-gcm', key, iv)
          bytes = Buffer.concat([cipher.update(plain), cipher.final()])
          record.iv = iv.toString('base64')
          record.tag = cipher.getAuthTag().toString('base64')
        }
        const target = join(dir, record.copy)
        writeFileSync(target, bytes, { flag: 'wx', mode: 0o600, flush: true })
        if (!readFileSync(target).equals(bytes)) throw new Error('备份写入校验未通过')
      }
      files.push(record)
    }
    const result: BackupManifest = { v: 1, planId: id, createdAt: now, files }
    if (session) result.session = { platform: session.platform, sessionId: session.sessionId, file: session.file }
    if (salt) Object.assign(result, { encrypted: true, salt: salt.toString('base64') })
    writeAtomic(join(dir, 'manifest.json'), JSON.stringify(result, null, 1))
    return result
  } catch (error) {
    // This directory was created exclusively by this call and has no published manifest.
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function readCopy(dir: string, f: Entry, key?: Buffer) {
  if (f.sha256 === null) return null
  requireDirectory(join(dir, 'files'))
  const path = join(dir, f.copy!)
  assertRegularFile(path)
  let bytes = readFileSync(path)
  if (key) {
    if (!f.iv || !f.tag) throw new Error('备份加密元数据不完整')
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(f.tag, 'base64'))
      bytes = Buffer.concat([decipher.update(bytes), decipher.final()])
    } catch {
      throw new Error('备份解密失败：密钥错误或备份已损坏')
    }
  }
  if (sha256(bytes) !== f.sha256) throw new Error('备份内容校验失败')
  return bytes
}

export function prepareRestore(dir: string, m: BackupManifest, passphrase?: string, touched?: Hashes) {
  if (m.encrypted && (!passphrase || !m.salt)) throw new Error('备份已加密：请设置 UNREMEMBER_ENCRYPTION_KEY 并核对清单')
  const key = m.encrypted ? scryptSync(passphrase!, Buffer.from(m.salt!, 'base64'), 32) : undefined
  const selection = m.files.filter(f => !touched || touched.has(f.path))
  if (touched && selection.length !== touched.size) throw new Error('备份缺少已操作的文件')
  const checkParent = (f: Entry) => {
    if (f.parent && realpathSync(dirname(f.path)) !== f.parent) throw new Error('原始目录已更改，拒绝还原')
  }
  // Check every copy and every destination before making even the first change.
  const work = selection.map(f => {
    readCopy(dir, f, key)
    checkParent(f)
    assertRegularFile(f.path, true)
    const current = sha256File(f.path)
    const expected = touched ? touched.get(f.path) : f.sha256After
    if (expected !== undefined && current !== expected && current !== f.sha256) {
      throw new Error('执行后文件又被修改，已保留新内容和备份')
    }
    return { f, current }
  })
  const changes = work.filter(({ f, current }) => current !== f.sha256)
  return {
    summary: {
      files: work.length, changes: changes.length, encrypted: !!m.encrypted,
      untracked: work.filter(({ f }) => f.sha256After === undefined).length,
    },
    commit() {
      const restored: string[] = []
      const mismatched: string[] = []
      for (const { f, current } of work) {
        const check = () => { checkParent(f); assertHash(f.path, current) }
        check()
        if (current !== f.sha256) {
          const plain = readCopy(dir, f, key)
          if (plain === null) rmSync(f.path, { force: true })
          else writeAtomic(f.path, plain, check, f.mode)
        }
        if (sha256File(f.path) !== f.sha256) mismatched.push(f.path)
        restored.push(f.path)
      }
      return { restored, mismatched }
    },
  }
}
