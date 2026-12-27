import { expect, it } from 'vitest'
import { parseCommand, readTarget } from '../src/arguments.js'
import { childEnvironment } from '../src/runner.js'

it('preserves literal whitespace and deduplicates repeated variants', async () => {
  const input = parseCommand(['plan', 'last', '--text', ' a ', '--text', ' a ', '--message', 'm2'])
  expect(await readTarget(input.values)).toEqual({ text: [' a '], messageIds: ['m2'] })
  expect(input.options).toMatchObject({ stores: 'related', scope: 'turn' })
})
it('parses the narrowest explicit scope and a platform filter', () => {
  const input = parseCommand(['plan', 'last', '--stores', 'session', '--scope', 'span', '--platform', 'cc', '--cwd', '/sample'])
  expect(input.selection).toEqual({ platform: 'claude-code', cwd: '/sample' })
  expect(input.options).toMatchObject({ stores: 'session', scope: 'span' })
})
it('keeps target credentials outside agent child processes', () => {
  const env = childEnvironment({ UNREMEMBER_ENCRYPTION_KEY_FILE: 'fake', UNREMEMBER_SEMANTIC_API_KEY: 'fake', CLAUDE_CONFIG_DIR: 'local' })
  expect(env.CLAUDE_CONFIG_DIR).toBe('local')
  expect(Object.keys(env).some(s => /^UNREMEMBER_(ENCRYPTION|SEMANTIC)_/.test(s))).toBe(false)
})
it.each([
  ['legacy'], ['verify', 'last', '--platform', 'bad'], ['rollback', 'id', '--all'],
  ['purge-backups', '--yes'], ['apply'], ['sessions', '--show-paths', '--json'],
  ['pending', 'last', '--scope', 'message'], ['verify', 'last', '--stores', 'global'],
])('rejects an ambiguous or unsupported argument list %j', (...args) => {
  expect(() => parseCommand(args)).toThrow()
})
it.each([
  ['--about', 'something'], ['--about', ' ', '--semantic'], ['--text', ' '], ['--message', ''],
])('rejects an incomplete target %j', async (...args) => {
  await expect(readTarget(parseCommand(['plan', 'last', ...args]).values)).rejects.toThrow()
})
it('cannot use a message id to sidestep a missing verification marker', async () => {
  await expect(readTarget(parseCommand(['verify', 'last']).values, true)).rejects.toThrow(/canary/)
})

it.each([
  ['plan', 'last', '--scope', 'span', '--scope=turn'],
  ['plan', 'last', '--stores=session', '--stores', 'all'],
  ['apply', 'id', '--yes', '--yes'],
  ['sessions', '--cwd= '],
])('rejects ambiguous command inputs %j', (...args) => {
  expect(() => parseCommand(args)).toThrow()
})
