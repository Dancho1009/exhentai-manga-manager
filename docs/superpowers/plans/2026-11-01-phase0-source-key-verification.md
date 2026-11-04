# 两表数据库重构阶段 0 独立核验记录

日期：2026-11-01（Asia/Shanghai）  
工作树：`D:\APP\exhentai-manga-manager-source\exhentai-manga-manager`  
分支：`develop`  
基线提交：`f46dd0e4aadc767a47710c3405fba5c30b57bf94`  
核验角色：GPT-6-Astra xhigh  
核验结论：阶段 0 代码和测试 **Ready**；不进入阶段 1。

## 核验范围

只检查以下阶段 0 文件：

- `modules/audit/utils.js`
- `test/source-key.test.js`
- `test/metadata-ownership-contract.test.js`

核验标准来自用户固定设计和详细方案：

- sourceKey 必须保留站点；
- ExHentai、E-Hentai、nHentai 分开；
- 不修改旧来源 helper；
- 不引入 hash 关联、第二种内容 hash 或映射层；
- 评分 `0` 合法；
- 本地评分非 `NULL` 时优先，否则使用 Metadata.rating；
- 评分 patch 只在字段明确出现时生效；
- 阶段 0 不改变生产运行时和数据库。

## 实际验证命令和输出

### TDD 红阶段

```text
node --test test/source-key.test.js test/metadata-ownership-contract.test.js
```

首次结果：11 个测试中 7 个通过、4 个失败。4 个失败均为 `extractMetadataSourceKey is not a function`，证明 sourceKey 测试确实先于实现失败。

### 阶段 0 聚焦测试

```text
node --test test/source-key.test.js test/metadata-ownership-contract.test.js
```

结果：

```text
tests 11
pass 11
fail 0
exit_code 0
```

### 完整测试套件

```text
npm run test:audit
```

结果：

```text
tests 521
pass 521
fail 0
cancelled 0
skipped 0
todo 0
exit_code 0
```

输出中有项目既有的 Node `[DEP0169] url.parse()` 弃用警告和 AI 测试日志，没有失败测试。

### 静态 diff 检查

```text
git diff --check
```

结果：无输出，退出码为 0。

## 独立核验结果

GPT-6-Astra 对实现和测试做了只读复核，确认：

- 新函数只负责纯 URL 到 sourceKey 的解析，并正确导出；
- 旧来源 helper、生产读写入口和数据库模型未修改；
- ExHentai/E-Hentai/nHentai、非法域名、非法路径、大小写和 URL 装饰差异均有覆盖；
- 同 hash 异来源、同来源跨 hash、缺少 metadataKey、评分 0、NULL fallback、Metadata 缺失、清除评分和无 rating patch 均有覆盖；
- 阶段 0 代码和测试结论为 Ready。

审查提出的 metadata rating 为 `0`、nHentai 变体和更多异常 authority 边界属于非阻塞补充建议。本阶段没有扩大范围添加推测性防御。

另一个已记录的非阻断边界是 WHATWG `URL` 会把少数原始写法（例如 `http:exhentai.org/...` 或 `https:////exhentai.org/...`）规范化为可解析 URL。当前契约只要求对解析后的协议、主机和 gallery 路径做校验，没有证据表明需要增加原始字符串语法校验；因此不在阶段 0 增加这层防御。

## 数据库和工作树核验

真实数据库文件在验证前后保持原有状态：

- `C:\Users\Dancho\AppData\Roaming\exhentai-manga-manager\database.sqlite`
  - 大小：14745600
  - 最后写入：2026-10-30 10:53:31 UTC
- `\\Dancho_NAS\home\备份\EhViewer\Metadata\metadata.sqlite`
  - 大小：6365184
  - 最后写入：2026-10-26 16:53:53 UTC

当前代码状态包含：

- 已修改：`modules/audit/utils.js`；
- 阶段 0 测试文件为未跟踪文件；
- `.vite-dev.err` 和已有 `docs/superpowers/*` 是工作树中的其他未跟踪工件，未被阶段 0 代码修改；
- 本次新增的两份阶段文档是按用户要求生成的文档产物，不属于生产代码。

## 未解决风险和阶段边界

- 当前仍是旧数据库 schema，`Mangas.metadataKey` 和 `Metadata.sourceKey` 尚未落库。
- 当前生产读写仍按旧 hash 关联运行，阶段 0 没有改变它。
- 阶段 1 的原始 SQLite dry-run、冲突报告和迁移脚本尚未开始。
- 在阶段 1 fixture、dry-run 和独立核验完成前，不得进入停机迁移或阶段 2。

阶段 0 核验完成后停止，等待下一步指令。

