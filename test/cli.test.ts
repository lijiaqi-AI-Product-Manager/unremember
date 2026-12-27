import { existsSync, utimesSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'

const roots: string[] = []
const marker = 'synthetic-marker-0721'
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'unremember-cli-'))
  roots.push(root)
  const state = join(root, 'state')
  const cc = join(root, 'claude')
  const project = join(cc, 'projects', 'test')
  mkdirSync(project, { recursive: true })
  const file = join(project, 'sample.jsonl')
  const original = JSON.stringify({
    type: 'user', uuid: 'example', sessionId: 'sample', cwd: root, message: { role: 'user', content: 'left-sentinel-X42 ' + marker + ' right-sentinel-Y61' },
  }) + '\r\n'
  writeFileSync(file, original)
  function cli(args: string[], status = 0, input = marker + '\r\n') {
    const r = spawnSync(process.execPath, [resolve('dist/guard.js'), ...args, '--json'], {
      cwd: root, input, timeout: 15_000, encoding: 'utf8',
      env: {
        ...process.env, UNREMEMBER_USER_HOME: root, UNREMEMBER_HOME: state, CLAUDE_CONFIG_DIR: cc, DSH_HOME: join(root, 'dsh'),
        UNREMEMBER_CLAUDE_LIVE_PROBE: 'off', CLAUDE_BIN: join(root, 'never.exe'),
        UNREMEMBER_ENCRYPTION_KEY: '', UNREMEMBER_ENCRYPTION_KEY_FILE: '', UNREMEMBER_SEMANTIC_BASE_URL: '',
      },
    })
    expect(r.status, args[0] + ': ' + r.stderr + r.stdout).toBe(status)
    expect(r.stderr).toBe('')
    expect(r.stdout).not.toContain(marker)
    expect(r.stdout).not.toContain('sample.jsonl')
    expect(r.stdout).not.toContain('left')
    return JSON.parse(r.stdout)
  }
  return { cli, state, file, original }
}

describe('packaged command entry point', () => {
  it('runs the complete private stdin preview, apply, verify and rollback path', () => {
    const { cli, state, file, original } = fixture()
    expect(cli(['sessions'])).toEqual([expect.objectContaining({ sessionId: 'sample' })])
    expect(cli(['doctor']).version).toMatch(/^\d+\./)
    const args = ['plan', 'last', '--stdin', '--scope', 'span']
    expect(cli([...args, '--no-save'])).toMatchObject({ saved: false, hits: 1 })
    expect(existsSync(state)).toBe(false)
    const { id } = cli(args)
    expect(cli(['plans'])).toEqual([id])
    expect(cli(['inspect', id]).status).toBe('ready')
    expect(cli(['apply', id], 1).status).toBe('ready')
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(cli(['apply', id, '--yes']).status).toBe('applied')
    expect(readFileSync(file, 'utf8')).not.toContain(marker)
    expect(cli(['verify', 'sample', '--stdin'])).toMatchObject({ verdict: 'not-found', mode: 'local' })
    expect(cli(['backups'])).toEqual([expect.objectContaining({ id, files: 1 })])
    expect(cli(['rollback', id], 1).applied).toBe(false)
    expect(readFileSync(file, 'utf8')).not.toContain(marker)
    expect(cli(['rollback', id, '--yes']).applied).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(cli(['verify', 'sample', '--stdin'], 1)).toMatchObject({ verdict: 'found', matches: 1 })
    expect(cli(['purge-backups', '--yes'], 1).status).toBe('error')
    expect(cli(['purge-backups', id, '--yes']).purged).toBe(1)
    expect(cli(['purge-plans', '--all', '--yes']).purged).toBe(1)
    expect(cli(['plans'])).toEqual([])
  }, 90_000)

  it('shows and cancels a pending request without exposing its target', () => {
    const { cli, file, original } = fixture()
    expect(cli(['pending', 'sample', '--stdin', '--scope', 'span']).pending).toBe(true)
    expect(cli(['requests'])).toHaveLength(1)
    expect(cli(['resume', 'sample'], 1).applied).toBe(false)
    expect(cli(['cancel', 'sample', '--yes']).canceled).toBe(true)
    expect(cli(['requests'])).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(original)
  }, 45_000)

  it('rejects flags on unrelated commands, malformed targets and implicit network use', () => {
    const { cli, state, file, original } = fixture()
    for (const args of [
      ['sessions', '--show-preview'], ['inspect', 'id', '--yes'], ['plan', 'sample', '--scope', 'bad'],
      ['plan', 'sample', '--stores', 'bad'], ['plan', 'sample', '--about', marker, '--semantic'],
      ['verify', 'sample', '--agent', '--stdin'], ['verify', 'sample', '--stdin', '--probes', '1'],
      ['apply', 'id', 'unexpected'], ['purge-plans', '--all', 'id', '--yes'], ['purge-backups', '--yes'],
    ]) expect(cli(args, 1).status).toBe('error')
    for (const input of ['', '   ', 'z'.repeat(65537)]) expect(cli(['plan', 'sample', '--stdin'], 1, input).status).toBe('error')
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(existsSync(state)).toBe(false)
  }, 75_000)
})

it('accepts multiple private variants without passing them on argv', () => {
  const { cli } = fixture()
  const data = JSON.stringify(['elsewhere', marker])
  expect(cli(['plan', 'sample', '--no-save', '--stdin-json'], 0, data).hits).toBe(1)
  expect(cli(['verify', 'sample', '--stdin-json'], 1, data).verdict).toBe('found')
  for (const input of ['{}', '[]', '[1]', '[""]', marker]) {
    expect(cli(['pending', 'sample', '--stdin-json'], 1, input).status).toBe('error')
  }
}, 30_000)

it('filters by UTC update date and bounds recent sessions', () => {
  const { cli } = fixture()
  expect(cli(['sessions', '--since', '2000-01-01', '--limit', '1'])).toHaveLength(1)
  expect(cli(['sessions', '--since', '2999-01-01'])).toEqual([])
  expect(cli(['sessions', '--since', '2025-02-29'], 1).status).toBe('error')
  expect(cli(['sessions', '--limit=0'], 1).status).toBe('error')
}, 20_000)

it('does not guess which of two equally recent sessions the user intended', () => {
  const { cli, file, original } = fixture()
  const peer = file.replace('sample.jsonl', 'another.jsonl')
  writeFileSync(peer, original.replace('sample', 'another'))
  for (const path of [peer, file]) utimesSync(path, 1760000000, 1760000000)
  expect(cli(['sessions']).map((s: any) => s.sessionId)).toEqual(['another', 'sample'])
  expect(cli(['plan', 'last', '--stdin'], 1).status).toBe('error')
  expect(cli(['plan', 'another', '--stdin', '--no-save']).hits).toBeGreaterThan(0)
}, 20_000)

it('names the scope of a local verification and counts excluded stores', () => {
  const { cli } = fixture()
  const result = cli(['verify', 'sample', '--stdin', '--stores=session'], 0, 'absent')
  expect(result.coverage).toMatchObject({ mode: 'session', scanned: result.checked, excluded: expect.any(Number) })
  expect(result.checked).toBeGreaterThan(0)
}, 12_000)

it('respects budgets before creating a backup', () => {
  const { cli, file, original } = fixture()
  const { id } = cli(['plan', 'sample', '--stdin', '--scope=span'])
  expect(cli(['inspect', id, '--max-files=1', '--max-ops=1']).status).toBe('ready')
  for (const option of ['--max-files=0', '--max-ops=0', '--max-ops=-1']) {
    expect(cli(['apply', id, option, '--yes'], 1).status).toBe('error')
  }
  expect(cli(['backups'])).toEqual([])
  expect(readFileSync(file, 'utf8')).toBe(original)
}, 25_000)

it('binds approval to the complete reviewed plan', () => {
  const { cli, file, original } = fixture()
  const { id } = cli(['plan', 'sample', '--stdin', '--scope=span'])
  const { review } = cli(['inspect', id])
  expect(review).toMatch(/^[0-9a-f]{64}$/)
  expect(cli(['apply', id, '--expect-review=wrong', '--yes'], 1).status).toBe('error')
  expect(readFileSync(file, 'utf8')).toBe(original)
  expect(cli(['apply', id, '--expect-review', review, '--yes']).status).toBe('applied')
}, 25_000)

it('returns actionable machine errors without raw exceptions', () => {
  const { cli } = fixture()
  expect(cli(['inspect', 'missing'], 1)).toMatchObject({ reason: 'plan_missing', next: 'plans' })
  expect(cli(['verify', 'missing', '--stdin'], 1)).toMatchObject({ reason: 'session_selection', next: 'sessions' })
  expect(cli(['plan', 'sample', '--stdin-json'], 1)).toMatchObject({ reason: 'invalid_input' })
}, 20_000)

it('previews permanent deletion without mutating plans or backups', () => {
  const { cli } = fixture()
  const { id } = cli(['plan', 'sample', '--stdin', '--scope=span'])
  cli(['apply', id, '--yes'])
  for (const type of ['plans', 'backups']) {
    expect(cli(['purge-' + type, '--all', '--dry-run'])).toMatchObject({ purged: 0, records: 1, files: 1 })
    expect(cli(['purge-' + type, id, '--dry-run', '--yes'], 1).status).toBe('error')
    expect(cli([type])).toHaveLength(1)
  }
}, 30_000)

it('returns focused machine help without opening state', () => {
  const { cli, state } = fixture()
  const result = cli(['inspect', '--help'])
  expect(result.usage).toContain('inspect')
  expect(result.usage).not.toContain('purge-backups')
  expect(existsSync(state)).toBe(false)
}, 12_000)

it('does not echo an unknown option containing pasted text', () => {
  const r = spawnSync(process.execPath, [resolve('dist/guard.js'), 'plan', '--' + marker], { encoding: 'utf8' })
  expect(r.status).toBe(1)
  expect(r.stderr).not.toContain(marker)
  expect(r.stderr).toContain('--help')
}, 12_000)

it('exports private HTML without saving or combining unsafe display modes', () => {
  const { cli, state, file, original } = fixture()
  const args = ['plan', 'sample', '--stdin', '--html', '--no-save', '--scope=span']
  expect(cli(args, 1).status).toBe('error')
  const r = spawnSync(process.execPath, [resolve('dist/guard.js'), ...args], {
    input: marker, encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: resolve(file, '../../..'), UNREMEMBER_HOME: state,
      UNREMEMBER_USER_HOME: resolve(state, '..'), DSH_HOME: join(state, 'missing') },
  })
  expect(r.status).toBe(0)
  expect(r.stdout).toContain('<!doctype html>')
  for (const value of [marker, 'sample.jsonl', 'left-sentinel-X42', 'right-sentinel-Y61', file, state]) expect(r.stdout).not.toContain(value)
  expect(existsSync(state)).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(original)
}, 20_000)
