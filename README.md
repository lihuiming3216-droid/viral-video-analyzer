# 爆片拆解

团队内部的 TikTok 带货视频处理服务。入口全部在飞书：多维表格任务、视频应用动作按钮和字幕入口；另有受保护的运维后台 `/admin`。数据存储使用 MySQL。

产品手卡功能已于 2026-12-14 整体移除（接口、同步、后台页面、相关表定义与测试）。历史审计见 [可靠性审计](deploy/RELIABILITY_AUDIT_20260930.md)，其中涉及已删除功能的内容仅供追溯。

## 现有功能

- 表格任务：给 TikTok 链接，回填视频文件、TokScript 原口播、中文翻译及配置的字幕。原口播一拿到就先写回，不等视频下载
- 飞书应用动作按钮（视频）与三个字幕入口
- 运维后台：任务、字段映射、模型与服务商、飞书连接
- 本机原片在任务结束后按 `MEDIA_RETENTION_DAYS` 自动删除（线上为 1 天，0 为不删）；飞书里的文件不受影响

## 入口

- `POST /api/feishu/task-table`：表格任务（视频）。请求先进接收箱 `feishu_inbox_tasks`，后台每 10 秒处理一次
- `POST /api/feishu/app-actions/video`：视频应用动作按钮
- `POST /feishu/subtitle`（配音文件生成音频字幕，立即应答、后台生成）、`/feishu/tokscript-subtitle`（时间戳文本）、`/feishu/link-subtitle`（链接字幕）
- `/api/health`：只证明 HTTP 服务在线；数据库与配置完整性另跑 `deploy/check-runtime.cjs`

飞书入口支持请求头 `X-Idempotency-Key` 或请求体 `requestId` / `request_id`。一次触发的网络重发必须携带同一编号；主动重试要换新编号。不传编号仍可调用，响应标记 `deduplication: "request_id_missing"`，不会获得防重发保护。生产必须设置 `FEISHU_AUTOMATION_WEBHOOK_SECRET`。

## 视频处理

- 入口先把接收记录和加密输入一起提交到 MySQL，再返回成功；未开始的任务可恢复，已经开始后中断的任务暂停待核查，不自动重做收费请求
- `lib/video-execution.ts` 用 MySQL 会话锁限制同一数据库上最多同时执行两个视频；旧版程序不遵守该锁，不能混跑
- 任务表视频使用 `transcript_only` 模式：返回文件、TokScript 原口播、中文翻译及配置的字幕，不调用完整视频分析
- TokScript 口播与下载工具独立调用，一项失败不丢弃另一项。翻译缺失保持空白；翻译仍在进行时不会被提前暂停
- 写回只补空白，保留人工文字和已有附件；写回前重新检查行的链接是否仍属于当前任务。无权限的写回直接暂停；暂时性失败依次等待 30 秒、1 分钟、5 分钟、15 分钟、1 小时，连续第 6 轮失败后暂停
- 分段字幕按任务持久记录模型请求预算，最多两次实际请求；失败只暂停字幕回填，不撤销其他成功结果
- 字段名不同可在后台「字段映射」按表配置，值为 `""` 表示明确停用该字段
- tokscript 额度（每小时 100 条）与其他系统共用，改动若会增加调用量要先评估

## 数据位置

- 结构化数据：MySQL，连接由 `MYSQL_*` 配置，生产使用独立命名数据卷
- 原视频及衍生文件：`.data/media/`；字幕翻译缓存与预算标记：`.data/subtitle-cache/`
- 飞书接收：`feishu_request_receipts`、`feishu_inbox_tasks`（加密输入，解密依赖 `.data/secret.key`）
- 视频分环节结果：`video_stage_results`；写回暂停与退避：`feishu_automation_delivery_blocks`、`feishu_automation_delivery_retries`
- 后台登录散列：`.data/admin-auth.json`；加密主密钥：`.data/secret.key`

MySQL 与 `.data` 是两份不同的数据，迁移时都必须保留；丢失 `secret.key` 后无法解密已保存的 API Key。历史表（`scenes`、`learning_*`、`prompt_*` 等）保留数据，代码不再读写。

## 第一次使用

1. 开发需要 Node.js、pnpm 和隔离 MySQL，版本以 `Dockerfile` 与 `package.json` 为准。仓库的 Compose 文件指向现有生产卷，不可直接用作本地测试环境
2. 服务商密钥通过受保护的后台录入；后台登录配置用 `scripts/configure-admin-auth.mjs`。不要把真实密钥写入源码
3. 在飞书开放平台创建企业自建应用并发布，开通文档、云空间、多维表格和素材权限；在后台飞书设置页填写 App ID 与 App Secret。应用要分别获得目标多维表格的读写授权，连接检查只验证接口连通

## 开发检查

```bash
pnpm run check
pnpm test                 # 数据库用例需要隔离 MySQL
pnpm run build
```

数据库用例使用隔离 MySQL，禁止指向生产库。CI 通过 `deploy/smoke-test.sh` 启动专用临时数据库；没有隔离环境时明确失败，不会回退使用生产 `MYSQL_*`。`tests/` 下每个测试文件都必须同时列入 `deploy.yml`、`verify-handcard.yml` 和 `deploy/smoke-test.sh`。

生产由 `main` 分支工作流部署，不要为运行测试而推送 `main`。隔离验收工作流使用 `codex/verify-handcard-*` 分支，不包含生产凭证。
