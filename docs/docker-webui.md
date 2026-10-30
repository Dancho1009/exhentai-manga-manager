# Docker WebUI

Docker 版只运行 Node/Express Web 服务，与桌面版共用 `modules/`、`fileLoader/` 和 Vue 页面。先复制 `.env.example` 为 `.env`，设置一个真实的 `WEB_AUTH_TOKEN`，再启动：

```sh
docker compose up --build -d
curl http://127.0.0.1:8080/api/v1/healthz
```

Compose 使用四个目录：

- `DATA_DIR_HOST` → `/data`：运行数据库、审核记录、缓存、日志和加密凭据。
- `LIBRARY_DIR_HOST` → `/library`：漫画文件。
- `METADATA_DIR_HOST` → `/metadata`：`metadata.sqlite`。该目录保持可写，因为保存书籍标签时需要更新元数据数据库。
- `QUARANTINE_DIR_HOST` → `/quarantine`：审核执行时的隔离目录。

设置 `READ_ONLY=true` 后，WebUI 仍可读取书库、查看审核报告和运行只读检查，但扫描写回、标签保存、修复、移动、删除、隔离和其他书库变更会返回 `LIBRARY_READ_ONLY`。该开关不阻止访问密码、普通设置和审核状态的持久化。

从桌面数据迁移时，迁移工具默认生成与 Compose 对应的目录布局：

```sh
node scripts/migrate-data.cjs --from <desktop-data> --to <export-data> --apply
```

默认会生成 `<export-data>/metadata/metadata.sqlite`。如果元数据要放在另一台主机目录，可使用 `--metadata-output <host-metadata-dir>`；容器内逻辑路径仍可用 `--metadata-to /metadata` 指定。

镜像启动后可运行同一份健康、认证、HTTP 和 SSE 验收脚本：

```sh
SMOKE_BASE_URL=http://127.0.0.1:8080 \
WEB_AUTH_TOKEN="$WEB_AUTH_TOKEN" \
node scripts/docker-smoke.cjs
```

脚本会等待 `/api/v1/healthz`，检查未认证请求被拒绝、认证后的 runtime/audit API 可访问，并确认 SSE 首次连接收到 `audit:state` 和 `ai:state`。它不输出访问密码。

浏览器 fixture 使用 Playwright，开发模式下运行（fixture 会检查 Vue 开发实例）：

```sh
npm run build:web
npx playwright install chromium
npm run dev -- --host 127.0.0.1 --port 4173
npm run test:browser -- --base-url http://127.0.0.1:4173
```

不传 `--script` 时会依次运行 `test/browser/` 下的全部场景；截图默认写入 `artifacts/browser/`。
