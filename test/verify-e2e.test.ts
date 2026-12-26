import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkSessionContent, verifySession } from '../src/verify.js'
import type { SessionRef } from '../src/types.js'

const cleanups: Array<() => void> = []
const oldBin = process.env.CLAUDE_BIN

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  if (oldBin === undefined) delete process.env.CLAUDE_BIN
  else process.env.CLAUDE_BIN = oldBin
})

describe('verify fork runner', () => {
  it('treats an all-unknown agent as inconclusive, not clean', async () => {
    process.env.CLAUDE_BIN = fakeAgent('unknown')
    const code = await verifySession(makeSession(), ['secret-canary'], { agent: true, probes: 1, timeoutMs: 10_000 })
    expect(code).toBe(1)
  }, 20_000)


  it('treats an empty agent response as an error, not a clean pass', async () => {
    process.env.CLAUDE_BIN = fakeAgent('')
    const code = await verifySession(makeSession(), ['secret-canary'], { agent: true, probes: 1, timeoutMs: 10_000 })
    expect(code).toBe(1)
  }, 20_000)

  it('does not let a hostile session_id delete outside the project directory', async () => {
    const session = makeSession()
    const victim = join(session.projectDir!, '..', 'victim-dir')
    mkdirSync(victim, { recursive: true })
    writeFileSync(join(victim, 'keep.txt'), 'keep')
    cleanups.push(() => rmSync(victim, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }))
    process.env.CLAUDE_BIN = fakeAgent('unknown', '../../victim-dir')
    const code = await verifySession(session, ['secret-canary'], { agent: true, probes: 1, timeoutMs: 10_000 })
    expect(code).toBe(1)
    expect(readFileSync(join(victim, 'keep.txt'), 'utf8')).toBe('keep')
  }, 20_000)

  it('exits 1 when the fork leaks the canary', async () => {
    process.env.CLAUDE_BIN = fakeAgent('secret-canary')
    const code = await verifySession(makeSession(), ['secret-canary'], { agent: true, probes: 1, timeoutMs: 10_000 })
    expect(code).toBe(1)
  }, 20_000)
})

function makeSession(): SessionRef {
  const root = mkdtempSync(join(tmpdir(), 'unremember-verify-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }))
  const project = join(root, 'projects', 'p')
  mkdirSync(project, { recursive: true })
  const file = join(project, 'sid.jsonl')
  writeFileSync(file, '{"type":"user","message":{"role":"user","content":"x"}}\n')
  return { platform: 'claude-code', sessionId: 'sid', file, projectDir: project, cwd: project }
}

function fakeAgent(answer: string, sessionId = 'fake-child', code = 0, delay = 0): string {
  const dir = mkdtempSync(join(tmpdir(), 'unremember-agent-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }))
  const payload = JSON.stringify({ session_id: sessionId, result: answer })
  const js = join(dir, 'agent.js')
  writeFileSync(js, `setTimeout(() => {process.stdout.write(${JSON.stringify(payload)});process.exitCode=${code}}, ${delay})\n`)
  if (process.platform === 'win32') {
    const cmd = join(dir, 'agent.cmd')
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`)
    return cmd
  }
  const sh = join(dir, 'agent.sh')
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`)
  chmodSync(sh, 0o755)
  return sh
}

describe('verdicts and boundaries', () => {
  it('never removes the original session when the child returns its ID', async () => {
    const s = makeSession()
    const saved = readFileSync(s.file)
    process.env.CLAUDE_BIN = fakeAgent('synthetic-canary', s.sessionId)
    const result = await checkSessionContent(s, ['synthetic-canary'], { agent: true, probes: 1 })
    expect(result).toMatchObject({ verdict: 'found', matches: 1, errors: 0 })
    expect(JSON.stringify(result)).not.toContain('synthetic-canary')
    expect(readFileSync(s.file)).toEqual(saved)
  })
  it('accepts a meaningful negative response from a local test binary', async () => {
    process.env.CLAUDE_BIN = fakeAgent('The example label is blue.')
    const result = await checkSessionContent(makeSession(), ['test-canary'], { agent: true, probes: 1 })
    expect(result.verdict).toBe('not-found')
  })
  it('counts a nonzero exit even if stdout resembles a valid answer', async () => {
    process.env.CLAUDE_BIN = fakeAgent('blue', 'unused', 4)
    const result = await checkSessionContent(makeSession(), ['test-canary'], { agent: true, probes: 5 })
    expect(result).toMatchObject({ verdict: 'inconclusive', errors: 2, checked: 2 })
  })
  it('places a short deadline on unresponsive probes', async () => {
    process.env.CLAUDE_BIN = fakeAgent('blue', 'unused', 0, 250)
    const result = await checkSessionContent(makeSession(), ['test-canary'], { agent: true, probes: 1, timeoutMs: 40 })
    expect(result).toMatchObject({ verdict: 'inconclusive', errors: 1 })
  })
  it('checks local text without launching the configured binary by default', async () => {
    const session = makeSession()
    process.env.CLAUDE_BIN = fakeAgent('different')
    expect(await checkSessionContent(session, ['x'])).toMatchObject({ mode: 'local', verdict: 'found', matches: 1 })
    expect(await checkSessionContent(session, ['unseen'])).toMatchObject({ mode: 'local', verdict: 'not-found' })
  })
})
