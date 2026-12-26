import { readFileSync } from 'node:fs'
import { isJsonlKind } from './contract.js'
import { JsonlFile, decodeUtf8, readDshLog } from './fsx.js'
import { applyToJsonl, applyToText } from './ops.js'
import { historyBelongs } from './scope.js'
import { compileMatcher, stringLeaves } from './text.js'
import type { Op, SessionRef, StoreRef } from './types.js'

export function structured(store: StoreRef) {
  return isJsonlKind(store.kind) || store.kind === 'dsh-storage'
}

export function documentFor(store: StoreRef, text: string) {
  if (store.kind !== 'dsh-storage') return new JsonlFile(text)
  const data = JSON.parse(text.replace(/^\uFEFF/, ''))
  if (!data || typeof data !== 'object') throw new Error('dsh 缓存格式无法识别')
  return new JsonlFile(JSON.stringify(data))
}

/** Never redact event identity, linkage, tool identity, roles or model metadata as prose. */
export function editable(pointer: string) {
  return pointer.startsWith('/') &&
    !/\/(?:type|subtype|role|id|sessionId|uuid|parentUuid|logicalParentUuid|leafUuid|tool_use_id|cwd|project|version|timestamp|hash|model|provider|seq|createdAt|updatedAt)$/.test(pointer) &&
    !pointer.startsWith('/compactMetadata/preservedMessages/uuids/')
}

export function renderDocument(store: StoreRef, raw: string, ops: Op[]) {
  if (!structured(store)) return applyToText(raw, ops)
  const doc = documentFor(store, raw)
  for (let i = 0; i < doc.length; i++) doc.get(i)
  if (doc.torn.size) throw new Error('JSONL 含有无法解析的行')
  applyToJsonl(doc, ops)
  if (store.kind !== 'dsh-storage') return doc.toString()
  const indent = /\r?\n([ \t]+)/.exec(raw)?.[1]
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const output = JSON.stringify(doc.get(0), null, indent).replaceAll('\n', eol)
  return (raw.startsWith('\uFEFF') ? '\uFEFF' : '') + output + (raw.endsWith('\n') ? eol : '')
}

/** Count editable string values, including escaped JSON text. Never count field names. */
export function residual(session: SessionRef, stores: StoreRef[], ops: Op[], literals: string[]) {
  if (!literals.length) return 0
  const match = compileMatcher(literals)
  const grouped = new Map<string, Op[]>()
  for (const op of ops) {
    const group = grouped.get(op.store.path) ?? []
    group.push(op)
    grouped.set(op.store.path, group)
  }
  let count = 0
  for (const store of stores) {
    const edits = grouped.get(store.path)
    const input = store.kind.startsWith('dsh-session') ? readDshLog(store.path) : decodeUtf8(readFileSync(store.path))
    const text = edits ? renderDocument(store, input, edits) : input
    if (!text) continue
    if (!structured(store)) {
      count += match(text).length
      continue
    }
    const file = documentFor(store, text)
    for (let i = 0; i < file.length; i++) {
      const entry = file.get(i)
      if (store.kind === 'cc-history' && !historyBelongs(entry, session)) continue
      for (const leaf of stringLeaves(entry)) if (editable(leaf.pointer)) count += match(leaf.value).length
    }
  }
  return count
}
