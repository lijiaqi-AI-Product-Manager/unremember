## unremember 2.1.0

Try `unremember sessions --limit 10`. Pipe a fictional marker to `unremember plan last --stdin --scope span --stores session --no-save --html > review.html` in a UTF-8 shell. The offline report shows counts and next steps. It does not change the session.

- Inspect file and operation counts, pass optional approval limits and a review fingerprint, and verify the selected coverage.
- Use `--stdin-json` for multiple variants, `resume --preview` for a pending handoff and `--dry-run` before purging backups or plans.
- Old plans remain readable. Repeated scalar flags and tied session timestamps now require an explicit selection. Semantic features and agent probes remain opt-in.
- Requires Node 22.19+ on the 22.x line or Node 24+. Verify the attached archive against SHA256SUMS.

### 中文

新增多目标输入、离线预览、审批指纹、操作上限、留存检查和清理预演。请在本机核对范围。验证结论仅适用于本次扫描，不覆盖独立副本或远端记录。[使用指南](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/v2.1.0/README.zh-CN.md)
