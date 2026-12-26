import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/store.js'

const dirs: string[] = []
const oldKey = process.env.UNREMEMBER_ENCRYPTION_KEY
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'unremember-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  if (oldKey === undefined) delete process.env.UNREMEMBER_ENCRYPTION_KEY
  else process.env.UNREMEMBER_ENCRYPTION_KEY = oldKey
})

describe('Store backups', () => {
  it('restores edited and deleted files, and removes files that did not exist', () => {
    const work = tmp()
    const store = new Store(tmp())
    const a = join(work, 'a.jsonl')
    const b = join(work, 'b.md')
    const c = join(work, 'new.txt')
    writeFileSync(a, 'original a\n')
    writeFileSync(b, 'original b\n')
    const id = store.newPlanId()
    store.backup(id, [a, b, c])

    writeFileSync(a, 'edited\n')
    rmSync(b)
    writeFileSync(c, 'created by apply\n')

    const { restored, mismatched } = store.restore(id)
    expect(restored).toHaveLength(3)
    expect(mismatched).toEqual([])
    expect(readFileSync(a, 'utf8')).toBe('original a\n')
    expect(readFileSync(b, 'utf8')).toBe('original b\n')
    expect(existsSync(c)).toBe(false)
  })


  it('encrypts backups and pending requests when a key is configured', () => {
    process.env.UNREMEMBER_ENCRYPTION_KEY = 'test-passphrase'
    const work = tmp()
    const store = new Store(tmp())
    const file = join(work, 'secret.md')
    writeFileSync(file, 'the secret 青柠绿-7429\n')
    const id = store.newPlanId()
    store.backup(id, [file])
    const copy = join(store.dir, 'backups', id, 'files', '0')
    expect(readFileSync(copy, 'utf8')).not.toContain('青柠绿-7429')
    writeFileSync(file, 'gone\n')
    const { mismatched } = store.restore(id)
    expect(mismatched).toEqual([])
    expect(readFileSync(file, 'utf8')).toContain('青柠绿-7429')

    store.savePending({ v: 1, platform: 'claude-code', sessionId: 's1', createdAt: 1, target: { text: ['青柠绿-7429'] } })
    const pending = join(store.dir, 'pending', 's1.json')
    expect(readFileSync(pending, 'utf8')).not.toContain('青柠绿-7429')
    expect(store.loadPending('s1')?.target.text).toEqual(['青柠绿-7429'])
  })

  it('refuses to restore an encrypted backup with the wrong key', () => {
    process.env.UNREMEMBER_ENCRYPTION_KEY = 'right-key'
    const work = tmp()
    const store = new Store(tmp())
    const file = join(work, 'a.txt')
    writeFileSync(file, 'original\n')
    const id = store.newPlanId()
    store.backup(id, [file])
    process.env.UNREMEMBER_ENCRYPTION_KEY = 'wrong-key'
    expect(() => store.restore(id)).toThrow(/解密/)
  })


  it('fails loudly when encrypted pending is loaded without a key', () => {
    process.env.UNREMEMBER_ENCRYPTION_KEY = 'pending-key'
    const store = new Store(tmp())
    store.savePending({ v: 1, platform: 'claude-code', sessionId: 's-pending', createdAt: 1, target: { text: ['青柠绿-7429'] } })
    delete process.env.UNREMEMBER_ENCRYPTION_KEY
    expect(() => store.loadPending('s-pending')).toThrow(/UNREMEMBER_ENCRYPTION_KEY/)
  })

  it.skipIf(process.platform === 'win32')('creates backup files with owner-only permissions', () => {
    const work = tmp()
    const store = new Store(tmp())
    const file = join(work, 'secret.txt')
    writeFileSync(file, 'secret\n')
    const id = store.newPlanId()
    store.backup(id, [file])
    expect(statSync(join(store.dir, 'backups', id, 'files', '0')).mode & 0o077).toBe(0)
  })

  it('refuses to overwrite an existing backup', () => {
    const store = new Store(tmp())
    const id = store.newPlanId()
    store.backup(id, [])
    expect(() => store.backup(id, [])).toThrow()
  })

  it('lists and purges', () => {
    const store = new Store(tmp())
    const id = store.newPlanId()
    store.backup(id, [])
    expect(store.listBackups().map((m) => m.planId)).toEqual([id])
    store.purgeBackup(id)
    expect(store.listBackups()).toEqual([])
  })
})

describe('recovery validation', () => {
  function fixture() {
    const work = tmp()
    const store = new Store(tmp())
    const a = join(work, 'first.md')
    const b = join(work, 'last.md')
    const id = store.newPlanId()
    writeFileSync(a, 'first')
    writeFileSync(b, 'last')
    store.backup(id, [a, b])
    writeFileSync(a, 'changed')
    writeFileSync(b, 'new')
    return { store, a, b, id, backup: join(store.dir, 'backups', id) }
  }

  it('checks the last copy before replacing the first file', () => {
    const { store, id, a, b, backup } = fixture()
    writeFileSync(join(backup, 'files', '1'), 'broken')
    expect(() => store.restore(id)).toThrow(/校验失败/)
    expect(readFileSync(a, 'utf8')).toBe('changed')
    expect(readFileSync(b, 'utf8')).toBe('new')
  })

  it('inspects an old backup without rewriting files', () => {
    const { store, id, a } = fixture()
    expect(store.inspectBackup(id)).toEqual({ files: 2, changes: 2, encrypted: false, untracked: 2 })
    expect(readFileSync(a, 'utf8')).toBe('changed')
  })

  it('refuses an inconsistent manifest identity or copy index', () => {
    const { store, id, a, backup } = fixture()
    const manifest = store.readManifest(id)!
    writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ ...manifest, planId: 'different' }))
    expect(() => store.restore(id)).toThrow(/清单/)
    manifest.files[1]!.copy = manifest.files[0]!.copy
    writeFileSync(join(backup, 'manifest.json'), JSON.stringify(manifest))
    expect(() => store.inspectBackup(id)).toThrow(/记录无效/)
    expect(readFileSync(a, 'utf8')).toBe('changed')
  })

  it('keeps a failed backup invisible and permits retry with the same ID', () => {
    const store = new Store(tmp())
    const id = store.newPlanId()
    expect(() => store.backup(id, [tmp()])).toThrow()
    expect(store.listBackups()).toEqual([])
    expect(store.backup(id, []).files).toEqual([])
  })
})
