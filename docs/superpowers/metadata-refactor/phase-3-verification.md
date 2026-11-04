# Phase 3 最终只读核验

- 核验日期：2026-11-01（Asia/Shanghai）
- 核验角色：GPT-6-Astra xhigh，只读复核
- 工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`
- 分支：`develop`
- 核验范围：Phase 3 实施记录、Phase 3 计划、Batch 1–3/4/5 核验记录、当前工作树差异范围，以及已提供的测试、构建、静态检索和真实数据库只读证据。
- 本次只生成本文件；没有修改生产代码、测试、schema、迁移脚本、真实数据库、书库、封面、配置或 Git 历史，也没有执行 `--apply`、Sequelize `sync` 或运行时启动/停止。

## 核验依据

实施记录为 `docs/superpowers/metadata-refactor/phase-3-implementation.md`。其中记录的实施边界是：来源关系只沿 `Mangas.metadataKey -> Metadata.sourceKey`，本地实例操作按 `Manga.id`，`Mangas.hash` 只保留内容证据、集合历史和 LAN 外部兼容用途；不新增映射表、覆盖表、同步表、provenance 字段、跨库 2PC 或自动补偿层。

Batch 1–3、Batch 4 和 Batch 5 的分批核验记录均已完成，且分别覆盖审计/查重来源传播、桌面保存与 SQLite 导入、集合与 LAN 兼容。批次记录中的实现文件、临时 fixture、入口契约和回滚边界与 Phase 3 计划的允许范围相符。

## Verified

### 1. 计划范围与当前差异范围一致

- 当前 Phase 3 生产改动集中在计划允许的入口：审计快照、异常/查重验证与执行、桌面启动加载和保存、SQLite 导入、集合解析、LAN 路由及其共享应用层边界。
- 当前测试和 fixture 改动只为覆盖 `metadataKey/sourceKey` 来源传播、`Manga.id` 实例边界、旧审批过期、同 hash 多来源、同 sourceKey 跨 hash、导入契约和集合/LAN 歧义路径；没有通过修改断言来掩盖来源关系错误。
- 当前阶段文档和核验文档属于计划明确允许的审计产物。工作树中保留的历史阶段文件、临时日志或构建产生的本地工件不改变生产代码范围，也不构成 Phase 3 行为阻断。
- 计划禁止的 `modules/database.js`、迁移脚本、schema、真实数据库、书库、封面、配置和 Git 历史没有被作为 Phase 3 实施目标；实施记录也明确没有真实写入或再次执行迁移。

### 2. 来源身份和本地实例边界通过

- 审计、AI 快照、异常处理、来源修复、查重验证和执行路径均按 `Manga.metadataKey` 查找 `Metadata.sourceKey`；没有把 `Mangas.hash` 当作 Metadata 来源主键。
- 本地状态、删除、导入保存、封面 patch 和多匹配选择均按已有 `Manga.id`；同 hash 的不同实例不会因为内容证据而互相覆盖。
- `Mangas.hash` 仍用于内容证据、集合历史引用和 LAN 外部路由。集合和 LAN 的 hash 多匹配要求已有 Manga.id，唯一匹配继续保留旧客户端行为。
- 旧审批只含 `metadataHash` 时按过期/拒绝处理，不回退到 hash 查找；孤立 Metadata 只在没有 Manga.metadataKey 引用时进入清理边界。
- 生产静态 grep 未发现以 `Metadata.hash` 作为来源关联的查找；保留的 raw hash 分组属于查重内容证据或集合/LAN 兼容语义。

### 3. 已核验的测试与构建证据

以下结果来自 Phase 3 实施记录及批次核验记录，最终复核没有重复运行命令：

- Phase 3 定向测试：`123/123` 通过，失败数为 `0`。
- 阶段 0–2 测试：`38/38` 通过，失败数为 `0`。
- `npm run test:audit`：`540/540` 通过，失败数为 `0`。
- `npm run build`：exit `0`。
- 生产静态检索没有发现 `Metadata.hash` 来源查找。
- Batch 1–3、Batch 4、Batch 5 的临时 fixture、入口契约和回滚路径均已在各自核验记录中给出通过证据；Batch 5 的集合歧义 smoke 使用系统 Chrome 对同一构建产物完成，结果为 `ok=true`。

### 4. 真实两库只读完整性通过

真实数据库仅使用 `sqlite3.OPEN_READONLY` 检查，未执行写入、`--apply` 或 `sync`：

- `Mangas=7747`，主键为 `id`，`Mangas_metadataKey_idx` 存在。
- `Metadata=7658`，主键为 `sourceKey`，`Metadata_hash_idx` 存在且 `unique=0`。
- `Metadata.sourceKey` 非空且唯一；distinct 数量为 `7658`，重复数为 `0`。
- `Mangas.metadataKey` 的非空引用覆盖 `7747` 行，缺失引用为 `0`；另有 `1` 条未被 Manga 引用的合法 Metadata，仅作报告，不自动删除。
- 两库 `PRAGMA quick_check` 均为 `ok`。
- `Mangas.hash` 存在重复值，符合内容代表图指纹和集合/LAN 兼容用途，不影响 Metadata 来源唯一性。

## Non-blocking

- 历史 apply 报告 `20261101-rebuild-apply-report.json` 中的 `apply.verification.legacyHashCompat.unique=true` 与该报告对应 SQLite 的 `Metadata_hash_idx unique=0` 语义相反。这是历史报告字段计算问题，不是当前数据库结构错误；`scripts/migrate-metadata-two-tables.cjs` 已修正未来报告计算，临时 fixture 也断言 `unique: false`。原始历史报告未被改写。
- 内置 Chromium 在当前 Windows 环境启动时返回 `spawn UNKNOWN`。系统 Chrome 已对同一构建产物和临时 fixture 完成集合歧义 smoke，故这是测试环境限制，不阻断本阶段已核验的行为；完整浏览器脚本可在具备该运行环境时补跑。

## Blocking

无。计划范围、批次实现、测试与构建结果、静态来源边界以及真实两库只读完整性均相互一致。

## 唯一结论

**Ready**
