import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256 } from '../src/fsx.js'
import { resumeSession } from '../src/resume.js'
import { Store, type PendingRequest } from '../src/store.js'
import type { SessionRef } from '../src/types.js'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'unremember-pending-'))
  roots.push(root)
  vi.stubEnv('CLAUDE_CONFIG_DIR', root)
  vi.stubEnv('UNREMEMBER_CLAUDE_LIVE_PROBE', 'off')
  vi.stubEnv('CLAUDE_BIN', join(root, 'unavailable.exe'))
  const projectDir = join(root, 'projects', 'demo')
  mkdirSync(projectDir, { recursive: true })
  const store = new Store(join(root, 'data'))
  const file = join(projectDir, 'example.jsonl')
  const session: SessionRef = { platform: 'claude-code', file, projectDir, sessionId: 'example' }
  const request: PendingRequest = {
    v: 1, createdAt: 1234, sessionId: session.sessionId, platform: session.platform, fileHash: sha256(file),
    target: { text: ['marker'] }, options: { scope: 'span', stores: 'session' },
  }
  writeFileSync(file, JSON.stringify({ sessionId: 'example', type: 'user', uuid: 'u', message: { content: 'left marker right' } }) + '\n')
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  return { root, session, file, store, request, log }
}

it('uses the stored scope and does not launch a program by default', async () => {
  const { session, file, store, request, log } = fixture()
  store.savePending(request)
  expect(await resumeSession(session, { yes: true, store, json: true })).toBe(0)
  const text = readFileSync(file, 'utf8')
  expect(text).toContain('left')
  expect(text).toContain('right')
  expect(text).not.toContain('marker')
  expect(store.loadPending(session.sessionId)).toBeUndefined()
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ applied: true, saved: true })
})

it('preserves the request and local files on preview', async () => {
  const { session, file, store, request } = fixture()
  store.savePending(request)
  expect(await resumeSession(session, { store })).toBe(1)
  expect(store.listPlans()).toEqual([])
  expect(store.loadPending(session.sessionId)).toEqual(request)
  expect(readFileSync(file, 'utf8')).toContain('marker')
})

it('cannot implicitly send an about request to a provider', async () => {
  const { session, store, request } = fixture()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  store.savePending({ ...request, target: { about: 'sample' } })
  await expect(resumeSession(session, { store, yes: true })).rejects.toThrow(/semantic/)
  expect(fetch).not.toHaveBeenCalled()
})

it('refuses to replace, apply or remove a pending request for a different platform or file', async () => {
  const { session, store, request } = fixture()
  store.savePending(request)
  expect(() => store.savePending(request)).toThrow(/已有待办/)
  expect(() => store.savePending({ ...request, platform: 'dsh' }, true)).toThrow(/平台/)
  await expect(resumeSession({ ...session, file: 'other' }, { store, yes: true })).rejects.toThrow(/不属于/)
  expect(store.loadPending(session.sessionId)).toEqual(request)
})

it('detects a replaced request before committing a result', () => {
  const { store, request } = fixture()
  store.savePending(request)
  store.savePending({ ...request, createdAt: 1235 }, true)
  expect(() => store.checkPending(request)).toThrow(/已变更/)
})

it('does not write unencrypted data when a configured key file is empty', () => {
  const { root, store, request } = fixture()
  const file = join(root, 'passphrase')
  writeFileSync(file, '  \n')
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY_FILE', file)
  vi.stubEnv('UNREMEMBER_ENCRYPTION_KEY', '')
  expect(() => store.savePending(request)).toThrow(/为空/)
  expect(store.listPending()).toEqual([])
})

it('preview prevents writes and launch even with explicit yes', async () => {
  const { session, file, store, request } = fixture()
  store.savePending(request)
  await expect(resumeSession(session, { store, preview: true, launch: true, yes: true })).rejects.toThrow(/预览/)
  expect(await resumeSession(session, { store, preview: true, yes: true })).toBe(0)
  expect(store.listPlans()).toEqual([])
  expect(store.listBackups()).toEqual([])
  expect(store.loadPending(session.sessionId)).toEqual(request)
  expect(readFileSync(file, 'utf8')).toContain('marker')
})

it('serializes pending validation, apply and completion with cancel and replace', () => {
  const { store, request } = fixture()
  store.savePending(request)
  store.completePending(request, () => {
    expect(() => store.removePending(request.sessionId)).toThrow()
    expect(() => store.savePending(request, true)).toThrow()
  })
  expect(store.loadPending(request.sessionId)).toBeUndefined()
  store.savePending(request)
  expect(() => store.completePending(request, () => { throw new Error('stop') })).toThrow(/stop/)
  expect(store.loadPending(request.sessionId)).toEqual(request)
})
