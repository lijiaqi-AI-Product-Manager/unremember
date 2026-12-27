import type { StoreKind, Op } from './types.js'
import { icons, credit } from './icons.js'
import type { planReport } from './report.js'

type Summary = ReturnType<typeof planReport>
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0 ? String(n) : '—'

const kinds: Record<StoreKind, string> = {
  'cc-transcript': '会话日志', 'cc-subagent': '子代理日志', 'cc-history': '历史记录', 'cc-memory': '项目记忆',
  'cc-memory-index': '记忆索引', 'cc-file-history': '历史文件', 'cc-paste-cache': '粘贴缓存', 'cc-tool-result': '工具输出',
  'dsh-session': '当前会话', 'dsh-session-old-gen': '早期会话版本', 'dsh-storage': '本地存储', 'dsh-attachment': '附件',
}
const actions: Record<Op['op'], string> = {
  'delete-entry': '删除整条', 'delete-line': '删除整行', 'delete-file': '删除整个文件', 'redact-span': '遮盖选段',
  'blank-field': '清空字段', 'set-field': '更新字段', 'remove-element': '移除元素', relink: '更新关联',
}
function known(labels: Record<string, string>, key: string) {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : '其他'
}

const style = `
*{box-sizing:border-box}
body{margin:0;color:#112e37;background:#f5f9f9;font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:960px;margin:auto;padding:clamp(16px,5vw,54px)}
header,footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{font-size:21px;font-weight:700;letter-spacing:-.6px}
header span{margin-left:auto;font-size:14px;color:#49656b;font-weight:500}
h1{font-size:clamp(30px,5vw,48px);line-height:1.25;letter-spacing:-.04em;margin:48px 0 12px}
p{margin:0;color:#49656b}
section{padding:clamp(16px,4vw,36px);border-radius:20px;background:white;margin-top:32px;border:1px solid #dae7e7}
h2{font-size:20px;margin:0 0 18px}
dl{margin:0;display:grid;grid-template-columns:repeat(4,1fr);gap:18px}
dt{color:#49656b;font-size:15px}
dd{font-size:32px;line-height:1.4;margin:0;font-weight:650;font-variant-numeric:tabular-nums}
header svg{width:34px;height:34px;color:#007766}
footer svg{flex:none}footer{flex-wrap:nowrap}
.band{margin-top:24px;border-top:1px solid #dae7e7;padding-top:24px}
h3{display:flex;gap:10px;align-items:center;font-size:17px;margin:0 0 10px}
.bar{height:12px;margin:14px 0;background:#e3ebec;border-radius:12px;overflow:hidden}
.bar div{height:100%;background:#00836e}
details{margin-top:20px;border-top:1px solid #dae7e7;break-inside:avoid}
summary{cursor:pointer;padding:12px 0;font-weight:650;color:#006553;line-height:1.5}
summary:focus-visible{outline:3px solid #007766;outline-offset:3px}
summary span{float:right;font-weight:500;color:#49656b}
ul{padding-left:20px;margin:0 0 12px}
li{padding:4px 0}
aside{background:#e3f3ee;color:#075647;padding:20px clamp(16px,3vw,30px);border-radius:16px;margin-top:20px}
aside.risk{background:#fff1dd;color:#783b08}
aside h3{margin-bottom:6px}
aside svg{flex:none}
footer{margin-top:32px;font-size:14px;color:#49656b}
@media print{body,section,aside,aside.risk{background:white;color:black}main{padding:0}
h1{margin-top:20px}section{padding:0;border:0}aside{border:1px solid}
details::details-content{display:block;content-visibility:visible}details>*{display:block}aside,.band,dl{break-inside:avoid}}
@media(forced-colors:active){.bar{border:1px solid}.bar div{background:Highlight;forced-color-adjust:none}}
@media(max-width:600px){dl{grid-template-columns:1fr 1fr}h1{margin-top:32px}}
`

/** Construct from an allowlist. Even a malformed saved plan must not interpolate free text. */
export function reviewHtml(r: Summary, saved = false) {
  const title = r.status === 'blocked' ? '暂时不能执行' : r.status === 'empty' ? '没有需要修改的内容'
    : r.status === 'ready' ? '预检通过，尚未执行' : '先核对改动范围'
  const label = r.platform === 'claude-code' ? 'Claude Code' : r.platform === 'dsh' ? 'dsh' : '本地'
  const c = r.coverage
  const range = c?.mode === 'session' ? '仅会话' : c?.mode === 'all' ? '含共享缓存与附件' : c?.mode === 'related' ? '会话及相关存储' : '范围未记录'
  const percent = c && count(c.scanned) !== '—' && count(c.excluded) !== '—' ? 100 * c.scanned / (c.scanned + c.excluded || 1) : 0
  const coverage = `<div class="band"><h3>${icons.list}${range}</h3>${c ? `<div class="bar" aria-hidden="true"><div style="width:${percent}%"></div></div>
    <p>已扫描 ${count(c.scanned)} 个文件，未纳入 ${count(c.excluded)} 个文件。${c.excluded ? '未纳入的文件仍可能保留目标。' : '范围仅限已识别的本地存储。'}</p>` : '无法判断旧计划的覆盖范围。'}</div>`
  const stores = r.stores.map(g => `<details><summary>${known(kinds, g.kind)}<span>${count(g.files)} 个文件</span></summary>
    <ul>${Object.entries(g.operations).map(([k, n]) => `<li>${known(actions, k)} × ${count(n)}</li>`).join('')}</ul></details>`).join('')
  const { wholeFiles, wholeEntries, outsideSession } = r.impact
  const risk = r.status === 'blocked' || wholeFiles || wholeEntries || outsideSession || r.impact.sharedScope
  const guidance = r.status === 'blocked' ? '回到终端查看阻断原因，缩小目标或范围，重新预演。'
    : r.status === 'empty' ? '请核对会话、目标和范围。没有动作不代表所有副本都已清理。'
    : !saved ? '确认范围后，去掉 --no-save 生成本机计划。'
    : r.status === 'ready' ? '请在终端核对计划与审批指纹。执行后用 verify 复查，保留备份直到确认结果。'
    : '关闭会话后，使用 inspect 在本机检查文件状态和预计改动。'
  const next = `<aside class="${risk ? 'risk' : ''}"><h3>${risk ? icons.care : icons.ok}${risk ? '需要特别核对' : '下一步'}</h3>
    ${risk ? `整文件删除 ${count(wholeFiles)}，整条或整行删除 ${count(wholeEntries)}，日志外文件 ${count(outsideSession)}。<br>` : ''}
    ${guidance}</aside>`
  const sizes = r.sizes ? `<p>预计文件大小从 ${count(r.sizes.bytesBefore)} 字节变为 ${count(r.sizes.bytesAfter)} 字节，不含备份。</p>` : ''
  const metrics = [['涉及文件', r.total.files], ['计划操作', r.total.operations], ['提醒', r.total.warnings], ['阻断项', r.total.blockers]] as const
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · unremember</title>
<style>${style}</style></head><body><main>
<header>${icons.lock}unremember <span>${label} · 本地预览</span></header>
<h1>${title}</h1><p>${saved ? '计划已保存在本机' : '本次未保存计划'}。本报告只显示统计，生成时没有改写会话。</p>
<section><h2>改动摘要</h2><dl>${metrics.map(([k, n]) => `<div><dt>${k}</dt><dd>${count(n)}</dd></div>`).join('')}</dl>${coverage}<p>模拟后正文残留 ${r.residual === null ? '未完成检查' : count(r.residual)}。</p>${sizes}${stores}</section>
${next}<footer>${icons.view}不含原文、路径或标识。只适用于本次检查的本地副本。</footer>
</main>${credit}</body></html>`
}
