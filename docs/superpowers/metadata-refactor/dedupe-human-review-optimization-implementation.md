# 查重候选人工审核优化实施记录

日期：2026-11-02  
分支：`develop`  
范围：本地语义候选、AI 查重候选传递、查重审核台展示

## 目标

包含关系、同作不同版本和 AI 给出的同作候选全部进入人工查重审核。系统只负责召回、标注和展示关系，不自动删除、合并或替人工决定保留项。

## 实际修改

- `modules/audit/dedupe_title.js`
  - 为没有明确 `chapter`/`volume` 标记、但标题含独立卷号或范围的作品解析 `familyTitle` 与中性 `partCoverage`。
  - 支持单卷、整数范围和 `1-6 + 5.5` 形式的集合覆盖。
  - 数字文件名、杂志期号和日期不作为作品部分；数字文件名不再污染语义聚合。
- `modules/audit/part_coverage.js`
  - 将 `partCoverage` 纳入现有覆盖关系计算，沿用 `equal`、`contains`、`overlap`、`disjoint`、`unknown`。
- `modules/audit/semantic_candidates.js`
  - 用 `familyTitle` 召回同作标题变体。
  - 用中性覆盖过滤明确不相交的裸卷号，召回合集与单卷的包含候选。
  - AI 返回中性覆盖为 `null` 时仍保留标题解析出的本地覆盖，避免模型未填数字字段重新放行明确不相交的卷号。
- `modules/audit/ai_relation_contract.js`
  - 将 `familyTitle`、`partCoverage` 放入 AI 请求白名单和可选语义结果字段。
  - 保留本地覆盖对 AI 关系的校正；同作不同版本只有一侧带版本标记时，追加人工复核提示。
  - 不把中性部分覆盖写入 `chapter` 或 `volume`。
- `modules/audit/ai_review_service.js`、`modules/app_service.js`
  - `same_work_same_part` 与 `same_work_different_edition` 候选在传给查重 worker 时保留 `relation`。
- `modules/audit/dedupe_candidates.js`
  - 将 AI 关系写入当前查重报告的临时关系对象；包含/交叠仍进入 coverage review，同作不同版本仍进入 duplicate/candidate review。
  - 单侧版本标记显示为“版本依据不完整，交由人工判断”。没有新增持久化 provenance、映射表或 hash。
- `src/audit/DedupePanel.vue`、`src/locales/*.json`
  - 审核台展示 AI 关系和版本证据不完整提示；原有“重复”“不同版本”“非重复”“暂缓”人工操作保持不变。
- 测试
  - 增加合集 `1-6 + 5.5` 与单卷 `5` 的包含召回。
  - 增加裸卷 `11` 与 `5` 的不相交过滤。
  - 增加同作不同版本关系保留和单侧版本标记提示。

## 四个已知案例的结果

1. nHentai 513967 合集与第 5 篇：本地解析出同一 `familyTitle`，合集覆盖包含单卷 `5`，进入 coverage 人工审核。
2. 《フェラチオの天使》＋4P 附录与 DL 版：AI 返回同作不同版本时关系被保留，进入人工审核；不会因 AI 把关系从包含改成版本而消失。
3. あきのそら特装版／无修正版：单侧版本标记只产生“版本依据不完整，交由人工判断”提示，不自动改成非重复。
4. 《我的理想异世界生活》11 与 5：本地解析为同一作品的中性部分 `11`、`5`，明确不相交，不进入 AI 查重请求。

## 验证命令与实际结果

```text
node --test test/dedupe-title.test.js test/semantic-candidates.test.js test/ai-relations.test.js test/ai-review-service.test.js
```

结果：`127` 个测试通过，`0` 失败。

```text
node --test test/ai-dedupe-integration.test.js test/dedupe-review.test.js test/dedupe-title.test.js test/semantic-candidates.test.js test/ai-relations.test.js test/ai-review-service.test.js
```

结果：`168` 个测试通过，`0` 失败。

```text
npm run test:audit
```

结果：`555` 个测试通过，`0` 失败。

```text
npm run build
```

结果：Vite 生产构建成功，`1573` 个模块转换完成。

```text
git diff --check
```

结果：无空白错误。

## 边界和剩余人工动作

- 未执行真实数据库读写、AI 全库运行、缓存清理或运行时重启。
- 未修改生产模型、书库、封面、配置、LAN、异常检查入口或查重执行入口。
- 审核台仍需人工选择保留项；本次改动不改变自动执行条件，也不把包含关系或不同版本升级为自动重复。
- 未覆盖无法从标题或已验证 AI 语义确定的非数字部分（例如前编/后编）；这类记录继续作为 `unknown` 或现有候选处理。
