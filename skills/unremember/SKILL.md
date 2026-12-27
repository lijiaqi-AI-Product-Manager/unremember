---
name: unremember
description: Queue a scoped local cleanup request for a Claude Code or dsh session and review it after the client closes.
---

# unremember

在用户明确要求清理自己本地会话中的指定内容时使用。先确定目标会话、具体原文或消息标识和允许处理的范围。不要在回复中复述敏感目标。

1. 通过 `unremember sessions` 核对会话 ID。默认只处理目标会话时，明确指定 `--stores session` 和 `--scope span`。
2. 当前会话运行时仅创建待办。通过受保护的标准输入把原文传给 `unremember pending <会话ID> --stdin --stores session --scope span`。不要把原文放进命令行历史、日志或示例。待办会保存目标原文，请先说明加密选项与状态目录。
3. 退出当前会话后，用 `unremember resume <会话ID> --preview` 预览。确认范围后再使用 `unremember resume <会话ID> --yes`。默认不启动外部程序。另加 `--launch` 才重新启动。
4. 用 `unremember verify <会话ID> --stdin --stores session` 检查所选正文。若需要还原，用 `unremember rollback <计划ID>` 检查后再加 `--yes`。
5. `unremember requests` 只列待办信息。`unremember cancel <会话ID> --yes` 可以取消待办。

需要多种写法时可从私密管道传入 --stdin-json 字符串数组。--html 仅用于 plan 或 inspect 的离线统计，不可替代终端核对。清理计划和备份先用 --dry-run 预演。不要直接改动会话、记忆或备份文件。外部模型定位和代理验证都需用户另行明确选择。只汇报检查覆盖的本机范围和证据，避免对其他副本或服务端保留情况作保证。
