import { describe, expect, it } from 'vitest'
import { zstdDecompressSync } from 'node:zlib'
import { JsonlFile, decodeDshLog, encodeDshLog } from '../src/fsx.js'

describe('JsonlFile', () => {
  it('writes untouched lines back byte for byte', () => {
    const text = '{"a": 1,  "b":2}\r\n{"type":"user","x":"secret"}\r\n{"c":3}\r\n'
    const f = new JsonlFile(text)
    expect(f.toString()).toBe(text)
    const e = f.get(1)
    e.x = ''
    f.set(1, e)
    f.remove(2)
    expect(f.toString()).toBe('{"a": 1,  "b":2}\r\n{"type":"user","x":""}\r\n')
  })

  it('tolerates a torn last line', () => {
    const f = new JsonlFile('{"a":1}\n{"b":')
    expect(f.get(0)).toEqual({ a: 1 })
    expect(f.get(1)).toBeUndefined()
  })
})

describe('encodeDshLog', () => {
  const text = '{"type":"session","version":4,"id":"s1"}\n{"type":"user/message","seq":0}\n{"type":"turn/end","seq":1}\n'

  it('puts the header alone in the first zstd frame', () => {
    const buf = encodeDshLog(text, true)
    expect(decodeDshLog(buf)).toBe(text)
    // Frame 1 is a complete zstd frame holding only the header line.
    const second = buf.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 4)
    expect(second).toBeGreaterThan(0)
    expect(zstdDecompressSync(buf.subarray(0, second)).toString('utf8')).toBe('{"type":"session","version":4,"id":"s1"}\n')
  })


  it('rejects corrupt or truncated zstd frames without hanging', () => {
    for (const buf of [Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from([1, 2, 3, 4]), Buffer.alloc(64, 0xff)]) {
      expect(() => decodeDshLog(buf)).toThrow()
    }
  })

  it('leaves plain logs alone', () => {
    expect(encodeDshLog(text, false).toString('utf8')).toBe(text)
  })
})

describe('lossless input formats', () => {
  it('keeps BOM, mixed line breaks, blank lines and no final newline', () => {
    const input = '\uFEFF{"x":"old"}\n  \r\n{"k":true}\r\n{"a":1}'
    const f = new JsonlFile(input)
    expect(f.toString()).toBe(input)
    f.set(0, { x: 'new' })
    f.remove(2)
    expect(f.toString()).toBe('\uFEFF{"x":"new"}\n  \r\n{"a":1}')
  })

  it('keeps the separator on the preceding line when dropping the last record', () => {
    const f = new JsonlFile('{}\r\n{}')
    f.remove(1)
    expect(f.toString()).toBe('{}\r\n')
  })

  it.each([-1, 1, 1.5])('rejects writes to nonexistent line %i', line => {
    const f = new JsonlFile('{}\n')
    expect(() => f.remove(line)).toThrow()
    expect(() => f.set(line, {})).toThrow()
    expect(f.toString()).toBe('{}\n')
  })

  it.each(['{}\r\n{}\n\n{}', '{}\n', '{}', '{}\r\n \n', '{"x":"测试"}\n{}\r\n'])('round-trips compressed boundaries in %j', input => {
    expect(decodeDshLog(encodeDshLog(input, true))).toBe(input)
  })

  it('enforces a combined limit over concatenated frames', () => {
    const encoded = encodeDshLog('{}\n{}\n', true)
    expect(decodeDshLog(encoded, 6)).toBe('{}\n{}\n')
    expect(() => decodeDshLog(encoded, 5)).toThrow()
  })

  it('rejects a truncated skip frame following a valid payload', () => {
    const log = encodeDshLog('{}\n', true)
    const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0x02, 0, 0, 0, 1])
    expect(() => decodeDshLog(Buffer.concat([log, skip]))).toThrow(/truncated/)
    expect(decodeDshLog(Buffer.concat([log, skip, Buffer.from([0])]))).toBe('{}\n')
  })
})
