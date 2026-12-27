import type { Plan } from './types.js'

export interface PreflightSizes { bytesBefore: number; bytesAfter: number; deletedFiles: number }

/** A portable count-only report. No paths, targets, hashes, session IDs, excerpts or replacement values. */
export function planReport(plan: Plan, sizes?: PreflightSizes) {
  const groups = new Map<string, { paths: Set<string>; operations: Record<string, number> }>()
  for (const op of plan.ops) {
    const key = op.store.kind
    const group = groups.get(key) ?? { paths: new Set<string>(), operations: Object.create(null) }
    group.paths.add(op.store.path)
    group.operations[op.op] = (group.operations[op.op] ?? 0) + 1
    groups.set(key, group)
  }
  const impact = {
    wholeFiles: plan.ops.filter(op => op.op === 'delete-file').length,
    wholeEntries: plan.ops.filter(op => op.op === 'delete-entry' || op.op === 'delete-line').length,
    sharedScope: plan.coverage?.mode === 'all',
    outsideSession: new Set(plan.ops.filter(op => !['cc-transcript', 'cc-subagent', 'dsh-session', 'dsh-session-old-gen']
      .includes(op.store.kind)).map(op => op.store.path)).size,
  }
  const blocked = plan.blockers.length > 0 || plan.residualHits !== 0
  const status = blocked ? 'blocked' : !plan.ops.length ? 'empty' : sizes ? 'ready' : 'planned'
  return {
    schema: 'unremember.plan.v2',
    id: plan.id,
    platform: plan.session.platform,
    status,
    coverage: plan.coverage ?? null,
    total: { files: plan.files.length, operations: plan.ops.length, warnings: plan.warnings.length, blockers: plan.blockers.length },
    impact,
    residual: plan.residualHits,
    stores: Array.from(groups, ([kind, g]) => ({ kind, files: g.paths.size, operations: g.operations })).sort((a, b) => a.kind.localeCompare(b.kind)),
    sizes,
  }
}

export function formatReport(r: ReturnType<typeof planReport>): string {
  const lines = [
    '计划 ' + r.id + '  ' + r.platform + '  ' + r.status,
    '涉及 ' + r.total.files + ' 个文件，' + r.total.operations + ' 个操作，正文残留 ' + (r.residual ?? '未完成检查'),
  ]
  if (r.impact.wholeFiles || r.impact.wholeEntries) lines.push('请特别核对，删除整文件 ' + r.impact.wholeFiles + '，整条记录或整行 ' + r.impact.wholeEntries)
  if (r.impact.sharedScope || r.impact.outsideSession) lines.push('会话日志以外的改动涉及 ' + r.impact.outsideSession + ' 个文件，请检查关联范围。')
  if (r.coverage) lines.push('范围 ' + r.coverage.mode + '，已扫描 ' + r.coverage.scanned + '，未纳入 ' + r.coverage.excluded)
  if (r.sizes) lines.push('预计字节数 ' + r.sizes.bytesBefore + ' → ' + r.sizes.bytesAfter + '，整文件删除 ' + r.sizes.deletedFiles)
  for (const g of r.stores) lines.push('  ' + g.kind + '  ' + g.files + ' 个文件  ' + Object.entries(g.operations).map(([k, v]) => k + ' × ' + v).join('，'))
  if (r.total.blockers || r.total.warnings) lines.push('阻断 ' + r.total.blockers + '，提醒 ' + r.total.warnings)
  return lines.join('\n')
}
