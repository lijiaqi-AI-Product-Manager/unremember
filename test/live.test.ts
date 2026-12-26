import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../src/claude.js'
import type { SessionRef } from '../src/types.js'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function root() {
  const path = mkdtempSync(join(tmpdir(), 'unremember-live-'))
  dirs.push(path)
  return path
}

it('checks nested Claude markers and distinguishes missing, idle, malformed and running state', () => {
  vi.stubEnv('UNREMEMBER_CLAUDE_LIVE_PROBE', 'on')
  const base = root()
  const session: SessionRef = { file: join(base, 'sample.jsonl'), sessionId: 'sample', platform: 'claude-code' }
  const adapter = new ClaudeAdapter(base)
  expect(adapter.liveState(session)).toBe('unknown')
  const folder = join(base, 'sessions', 'child')
  mkdirSync(folder, { recursive: true })
  expect(adapter.liveState(session)).toBe('idle')
  const file = join(folder, 'marker.json')
  writeFileSync(file, JSON.stringify({ sessionId: session.sessionId, pid: process.pid }))
  expect(adapter.liveState(session)).toBe('live')
  writeFileSync(file, JSON.stringify({ sessionId: session.sessionId, pid: -1 }))
  expect(adapter.liveState(session)).toBe('unknown')
  writeFileSync(file, '{')
  expect(adapter.liveState(session)).toBe('unknown')
})

it.skipIf(process.platform !== 'win32')('returns a Windows semaphore permit immediately and never releases a held lock', () => {
  const dir = root()
  const lock = resolve(dir, 'session.lock').toLowerCase()
  const name = 'Local\\dsh-session-lock-' + createHash('sha256').update(lock).digest('hex')
  const script = join(dir, 'observe.cjs')
  writeFileSync(script, [
    'const { pathToFileURL } = require("node:url")',
    'import(pathToFileURL(process.env.ADAPTER)).then(({DshAdapter})=>{',
    'const adapter = new DshAdapter(process.env.FIXTURE)',
    'console.log(adapter.liveState({ file: process.env.FAKE_SESSION }))',
    '})',
  ].join('\n'))
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '$sem = [System.Threading.Semaphore]::new(1, 1, $env:TEST_LOCK)',
    'try {',
    '  & $env:NODE_EXE $env:CHECK_SCRIPT',
    '  & $env:NODE_EXE $env:CHECK_SCRIPT',
    '  if (-not $sem.WaitOne(0)) { throw "missing permit" }',
    '  & $env:NODE_EXE $env:CHECK_SCRIPT',
    '  if ($sem.WaitOne(0)) { throw "released a held lock" }',
    '  [void]$sem.Release()',
    '} finally { $sem.Dispose() }',
  ].join('\n')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 50_000,
    env: { ...process.env, UNREMEMBER_DSH_LOCK_PROBE: 'on', TEST_LOCK: name, CHECK_SCRIPT: script,
      NODE_EXE: process.execPath, FIXTURE: dir, ADAPTER: resolve('dist/dsh.js'), FAKE_SESSION: join(dir, 'session.v4.jsonl') },
  })
  expect(r.status, r.stderr).toBe(0)
  expect(r.stdout.trim().split(/\s+/)).toEqual(['idle', 'idle', 'live'])
}, 60_000)
