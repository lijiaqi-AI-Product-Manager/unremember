import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { assertRegularFile, sha256File } from './fsx.js'
import type { Plan, PlanOptions, SessionRef, StoreRef } from './types.js'
import { asObject, asString } from './util.js'

export function checkSession(session: SessionRef) {
  if (!session || !isAbsolute(session.file) || !session.sessionId || /[\\/\0]/.test(session.sessionId)
    || /^\.{1,2}$/.test(session.sessionId)) throw new Error('会话路径或标识无效')
  if (session.platform === 'claude-code' && session.projectDir && resolve(session.projectDir) !== dirname(session.file)) {
    throw new Error('会话项目目录不一致')
  }
  assertRegularFile(session.file)
}

// On macOS a working directory may be reported as /private/var while a log records /var.
export function sameDirectory(left: string | undefined, right: string | undefined) {
  if (!left || !right) return false
  if (resolve(left) === resolve(right)) return true
  try {
    return realpathSync.native(left) === realpathSync.native(right)
  } catch {
    return false
  }
}

export function historyBelongs(entry: unknown, session: SessionRef): boolean {
  const obj = asObject(entry)
  const id = asString(obj?.sessionId)
  if (id !== undefined) return id === session.sessionId
  const cwd = asString(obj?.project) ?? asString(obj?.cwd)
  return sameDirectory(cwd, session.cwd)
}

export function selectStores(session: SessionRef, all: StoreRef[], mode: PlanOptions['stores'] = 'related') {
  if (!['related', 'session', 'all'].includes(mode)) throw new Error('无效的存储范围')
  return all.filter(({ kind, path }) => {
    if (mode === 'all') return true
    if (mode === 'session') return ['cc-transcript', 'cc-subagent', 'dsh-session', 'dsh-session-old-gen'].includes(kind)
    if (kind === 'cc-paste-cache' || kind === 'dsh-attachment') return false
    return kind !== 'dsh-storage' || basename(path) === session.sessionId + '.json'
  })
}

/** If a local writer runs while the user or a provider is reviewing matches, never bless a new hash. */
export function beginScan(session: SessionRef, all: StoreRef[], options: PlanOptions) {
  const mode = options.stores ?? 'related'
  const stores = selectStores(session, all, mode)
  const coverage = { mode, scanned: stores.length, excluded: all.length - stores.length }
  const warnings = coverage.excluded ? ['按所选范围跳过 ' + coverage.excluded + ' 个存储文件'] : []
  if (mode === 'all') warnings.push('已包含共享缓存和附件，可能涉及其他会话')
  const original = new Map(stores.map(s => {
    assertRegularFile(s.path)
    return [s.path, sha256File(s.path)] as const
  }))
  function verify(ops: Plan['ops']) {
    const touched = new Set(ops.map(o => o.store.path))
    for (const [path, before] of original) {
      if (before !== sha256File(path)) throw new Error('扫描期间文件发生变化，请重新生成计划')
    }
    return Array.from(touched, path => {
      const sha256Before = original.get(path)
      if (!sha256Before) throw new Error('计划超出扫描范围')
      return { path, sha256Before }
    })
  }
  return { stores, coverage, warnings, verify }
}
