# HANDOFF · 爆片拆解（viral-video-analyzer）

> 更新：2026-12-14。仓库是公开的，这里不写服务器地址、账号或密钥。

## 部署

- 推送 `main` = 自动部署（`.github/workflows/deploy.yml`：构建 → 离线测试 → 隔离 MySQL 冒烟 → 上传 → 服务器 `deploy/update-server.sh --check/--apply`，失败自动回滚到上一版镜像，不碰 MySQL 和数据卷）。约 11 分钟。
- `codex/verify-handcard-*` 分支只跑隔离验收；其他分支不触发任何流程。
- 服务器目录 `/opt/viral-video-analyzer`；数据在 docker 卷 `viral-video-analyzer_mysql_data`、`viral-video-analyzer_viral_data`（含 `.data/secret.key`、`.data/admin-auth.json`、`.data/media`）。同机还有发布工作台等其他系统，不要动。
- 推 main 和重启避开发布时段：北京时间 9:00、11:30、14:00、16:30、19:00 前后 15 分钟，以及 21:30–23:30。

## 范围

保留：表格视频任务、视频应用动作按钮、字幕入口、运维后台。
已删除：产品手卡全部功能（2026-12-14）；此前已删除网页完整拆解/评分、视频对比、学习中心、网页上传、飞书机器人对话、Prompt 调试台、退役的商品链接解析。
`products` 表保留，视频任务仍挂在它上面（`videos.product_id` 必填）。历史表和字段原样保留，代码不再读写。

## 其他决定

- 原口播/翻译优先：TokScript 一返回就写回飞书，不等视频下载。TokScript 不加自动重试。
- 本机原片任务结束后按 `MEDIA_RETENTION_DAYS` 自动删除（线上 1 天），只删 TikTok 下载缓存；有待回填任务、仍在处理的任务和历史上传文件不删。

## 测试

```bash
pnpm run check && pnpm run lint && pnpm test   # 数据库用例需隔离 MySQL（smoke-test.sh）
pnpm run build
```

新增测试文件必须同时列入 `deploy.yml`、`verify-handcard.yml` 和 `deploy/smoke-test.sh`（`tests/test-suite-boundary.test.mjs` 会检查）。
