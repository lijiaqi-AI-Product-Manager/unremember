# unremember 中文指南

[English](https://github.com/lijiaqi-AI-Product-Manager/unremember/blob/main/README.md) · [2.1.0 发布记录](https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/tag/v2.1.0)

在本机查找 Claude Code 或 dsh v4 会话里的指定文字，预览会影响的文件，备份后修改，并重新检查当前内容。默认离线，不需要模型账号。已经传到服务端的记录、其他设备与独立备份不在处理范围内。

## 先用虚构目标预演

需要 Node.js 22.19 及以上的 22.x 版本，或 24 及以上版本。以下示例使用虚构标记。真实凭据若曾经泄露，请另行轮换。

下面的命令直接安装 GitHub 正式版。安装后确认 `unremember --version` 显示 `2.1.0`。如需校验安装包，可对照同一版本的 [SHA256SUMS](https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/download/v2.1.0/SHA256SUMS)。

```sh
npm install --global --ignore-scripts https://github.com/lijiaqi-AI-Product-Manager/unremember/releases/download/v2.1.0/unremember-2.1.0.tgz
unremember --version
unremember doctor
unremember sessions
unremember plan last --text "demo-marker-7429" --scope span --stores session --no-save
```

`last` 只选当前目录最近的会话。可以改用完整 ID、唯一前缀或日志路径。跨平台同名时加 `--platform cc` 或 `--platform dsh`。`--cwd` 可指定工作目录。会话列表默认隐藏正文与路径。

## 2.1 多目标预演

在 PowerShell 7 中演练下面的虚构样本。真实目标请从受保护的来源通过管道传入，避免留在命令历史。

```powershell
unremember sessions --limit 10 --since 2026-01-01
'["demo-marker-7429","demo-marker-8142"]' | unremember plan last --stdin-json --stores session --scope span --no-save --html > review.html
```

直接打开报告查看范围和影响。报告隐藏正文、路径及标识，具体提醒仍需回到本机终端核查。按 UTC 日期筛选会话，时间相同时请指定平台与 ID。plan、pending 和 verify 可用 --stdin-json 输入 1 至 100 个字符串，合计最多 64 KiB。

1. inspect 输出审批指纹。自动化可用 `apply <计划> --expect-review <指纹> --max-files 1 --max-ops 10 --yes` 限制文件数和操作数。指纹用于核对内容变化，不能证明来源可信。
2. `resume <会话> --preview` 保留待办且不执行。语义预览还须明确提供 `--semantic --yes`，会向配置的服务发送内容。要执行需另行确认并去掉 --preview。
3. 用 doctor 查看明文留存情况，用 `purge-backups <计划> --dry-run` 或 `purge-plans <计划> --dry-run` 预览影响。状态变化后重新核对，永久清理会失去相应恢复能力。

## 看清楚会改动什么

- `--scope span` 尽量只改命中文字。`--scope turn` 是默认值，Claude 按回合删除，dsh 清空命中的消息字段。
- `--stores session` 仅检查主会话、Claude 子会话或 dsh 历代日志。
- 默认的 `--stores related` 还会查相关历史、项目记忆、文件历史和工具结果，或对应的 dsh 会话缓存。
- `--stores all` 额外纳入全局粘贴缓存、相关共享存储和文本附件。可能影响其他会话，请逐项核对。

独立记录目标的记忆文件、历史记录行、思考块、配对工具调用和流式缓存可能需要整块处理。`--message` 指定的是消息标识或序号，也可能影响整条消息。执行前在本机用 `inspect` 关注整文件删除数量和操作类型。`--show-paths` 会显示本机路径。

## 保存计划、执行与恢复

先退出目标会话。以下 PowerShell 示例使用受保护的 UTF-8 文本文件传入一个目标，避免在命令参数中输入原文。请自行妥善保管输入文件。标准输入上限 64 KiB，末尾的一次换行会被移除。

```powershell
$target = Get-Content -Raw -Encoding utf8 .\target.txt
$plan = $target | unremember plan last --stdin --scope span --json | ConvertFrom-Json
unremember inspect $plan.id
```

确认范围、提醒和预计修改量后再执行。建议多会话场景将 `last` 替换为同一个明确的会话 ID。

```powershell
unremember apply $plan.id --yes
$target | unremember verify last --stdin
unremember rollback $plan.id
```

最后一条只检查备份并预览恢复。需要还原时执行 `unremember rollback $plan.id --yes`。若文件在执行后又有更新，会保留当前内容和备份。旧备份缺少变更后记录，核对后还要明确加 `--allow-legacy`。

## 怎样理解检查结果

| 状态 | 含义 |
| --- | --- |
| `planned` | 已生成计划，尚未检查实际写入条件 |
| `ready` | 只读预演通过，执行前仍会重新检查 |
| `empty` | 没有要执行的操作 |
| `blocked` | 存在未解决的阻断项，禁止写入 |
| `found` | 当前所查正文中仍有匹配 |
| `not-found` | 本轮所查范围没有发现匹配 |
| `inconclusive` | 检查存在错误或没有足够证据 |

`residual` 表示计划模拟后的字面残留。`null` 表示未完成检查。结构标识、键名不算正文，改写后的含义也无法仅靠字面检查确认。成功退出码为 0。拒绝执行、证据不足、发现残留以及未带 `--yes` 的写入预演返回 1。`plan --json` 输出统计摘要，默认不显示路径、原文、原始操作和目标哈希。

## 待办与数据保管

运行中的会话可以通过 `pending <会话> --stdin --scope span` 暂存请求。退出后用 `resume <会话>` 预览，再加 `--yes` 执行。程序会保留原来的范围。需要重新启动客户端时另加 `--launch`。`requests` 查看待办，`cancel <会话ID> --yes` 取消。

状态目录默认是 `~/.unremember`，可以设置 `UNREMEMBER_HOME`。计划有路径和元数据，备份和待办包含原文。配置 `UNREMEMBER_ENCRYPTION_KEY_FILE` 或 `UNREMEMBER_ENCRYPTION_KEY` 可加密新建的备份副本和待办内容。密钥丢失会导致无法还原。重要数据请另外备份。`plans`、`backups` 查看记录。`purge-plans <计划ID> --yes` 清理计划，`purge-backups <计划ID> --yes` 永久移除相应备份。清空某类记录需明确使用 `--all --yes`。

## 外部服务与 1.x 迁移

- 默认 `verify` 只读取本机。`verify <会话> --canary demo-marker-7429 --agent --yes --probes 5` 会启动代理并可能产生费用。仅用于虚构标记和可丢弃的测试会话。
- `--semantic --yes` 会向配置的模型服务发送目标与候选片段。配合代理验证时还会发送回答。需配置 `UNREMEMBER_SEMANTIC_BASE_URL`、`UNREMEMBER_SEMANTIC_MODEL` 以及可选的 `UNREMEMBER_SEMANTIC_API_KEY`。请核对端点、数据范围与使用权限。
- 1.x 的旧计划建议重新生成。批量清理、恢复、外部探针和自动重启都改为显式选择。`--json` 使用新的摘要结构。原先的 dsh shell 模板已替换为 `DSH_BIN` 和 `DSH_PROFILE`，Claude 使用 `CLAUDE_BIN`。
- 单文件写入采用原子替换。跨文件操作中途断电时，仍可能需要根据备份逐项核对。请先保留当前目录和备份，关闭会话并处理文件冲突。不要直接移除仍在使用的锁。
