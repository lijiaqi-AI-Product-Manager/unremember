import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'unremember-package-'))
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version
const tarball = resolve(process.argv[2] || 'release', 'unremember-' + version + '.tgz')
const env = {
  ...process.env, UNREMEMBER_USER_HOME: root, UNREMEMBER_HOME: join(root, 'state'),
  CLAUDE_CONFIG_DIR: join(root, 'cc'), DSH_HOME: join(root, 'dsh'),
  UNREMEMBER_DSH_LOCK_PROBE: 'off', UNREMEMBER_CLAUDE_LIVE_PROBE: 'off',
  UNREMEMBER_ENCRYPTION_KEY: '', UNREMEMBER_ENCRYPTION_KEY_FILE: '',
}
function run(args, status = 0, input = '') {
  const r = spawnSync(process.execPath, args, { env, cwd: root, timeout: 45_000, encoding: 'utf8', input })
  assert.equal(r.status, status, r.stderr || r.stdout || r.error?.message)
  return r.stdout
}

try {
  assert.ok(process.env.npm_execpath, 'Run through npm run smoke -- <directory>')
  writeFileSync(join(root, 'package.json'), '{"private":true}')
  run([process.env.npm_execpath, 'install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', tarball])
  const installed = join(root, 'node_modules', 'unremember')
  const pkg = JSON.parse(readFileSync(join(installed, 'package.json')))
  assert.equal(pkg.version, version)
  const bin = join(installed, pkg.bin.unremember)
  assert.equal(basename(bin), 'guard.js')
  assert.equal(run([bin, '--version']).trim(), 'unremember ' + version)
  const api = await import(pathToFileURL(join(installed, pkg.main)))
  for (const hook of ['planReport', 'inspectPlan', 'applyPlan', 'rollbackPlan', 'checkSessionContent']) assert.equal(typeof api[hook], 'function')
  const dir = join(env.DSH_HOME, 'sessions', 'fixture', 'session-packed')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  const marker = 'packed-marker-123'
  const log = [
    { type: 'session', id: 'session-packed', version: 4, cwd: root, createdAt: 1 },
    { type: 'user/message', seq: 0, data: { text: 'first ' + marker + ' last ' + marker } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  const original = api.encodeDshLog(log, true)
  writeFileSync(file, original)
  const cli = (args, code) => {
    const result = run([bin, ...args, '--json'], code, marker + '\n')
    assert.ok(!result.includes(marker) && !result.includes('session.v4.jsonl.zstd'))
    return JSON.parse(result)
  }
  const plan = cli(['plan', 'session-packed', '--stdin', '--scope', 'span'])
  assert.equal(plan.hits, 2)
  const review = cli(['inspect', plan.id])
  assert.equal(review.status, 'ready')
  const html = run([bin, 'inspect', plan.id, '--html'])
  for (const value of [marker, plan.id, review.review, 'session-packed', root, '<script>']) assert.ok(!html.includes(value))
  assert.equal(cli(['apply', plan.id, '--max-files=0', '--yes'], 1).reason, 'approval_mismatch')
  assert.equal(cli(['apply', plan.id, '--expect-review', review.review, '--max-files=1', '--yes']).status, 'applied')
  assert.equal(cli(['purge-backups', plan.id, '--dry-run']).purged, 0)
  assert.equal(cli(['verify', 'session-packed', '--stdin']).verdict, 'not-found')
  assert.equal(cli(['rollback', plan.id], 1).applied, false)
  assert.equal(cli(['rollback', plan.id, '--yes']).applied, true)
  assert.deepEqual(readFileSync(file), original)
  console.log('Installed ' + version + ' from the tarball and recovered the original compressed session byte for byte.')
} finally {
  rmSync(root, { recursive: true, force: true })
}
