- 状态:已归档（2026-12-18 封存）
- 创建日期:2026-12-12
- 最后更新:2026-12-25（T2 失败原因已归因，STATUS 口径精确化，零代码）
- 一句话说明:可验证文生图的语义层——LLM 只填几何参数表，把语言描述翻译成 genart 可直接消费的 skeleton/1 骨架 JSON。
- 归档原因:repro-opt 专项收尾，v1.0.0（封存点 `5fefb07`）；schema 一致性测试、T3 状态校正、引用改向已交付；T2 真实端点 7/9（失败原因已归因，见 `docs/real-endpoint-verification.md`）需 API key，作为解封条件保留。

## 状态

- **版本**:1.0.0（package.json）
- **当前里程碑**:T1 联调、T2 语义 MVP 完成；T3 接入评估环已具备（接入 eval-loop E3 闭环，跨仓一条命令 e2e 见 `repro-opt/e2e/run.mjs`）
- **测试命令与数量**:`npm test`（`node --test`），**109 项**全绿
- **最近验证**:2026-12-12

## 已知缺口

- P0-3 骨架 schema 漂移防护：已加 `test/schema-consistency.test.mjs` 跨仓一致性用例（见 `repro-opt/backlog.md` P0-3）
- P1-3 真实端点复验口径：`evidence/real-endpoint.md` 已汇总，文档内 9 vs 10 条须补跑（见 `repro-opt/backlog.md` P1-3）
- P2-1 README T3 状态已更新为 ✅（见 `repro-opt/backlog.md` P2-1）

## 仓库边界

- 只负责自然语言→骨架 JSON 的语义翻译与校验重试；渲染/指纹在 genart-runtime、评分迭代在 eval-loop，本仓不画像素、不做审美决策。

## 封存遗留项（2026-12-18 复核）

> 本节为封存时的真实遗留记录，供日后单独重启使用；封存仓不因这些项继续维护，也不设自动排期。

- **A 外部条件解封**：T2 真实端点 9 vs 10 条须补跑，需 API key。~~2 条失败原因未补~~ → **已归因（2026-12-25）**：见 `docs/real-endpoint-verification.md`，茶杯=椭圆外接圆出界、橘猫=polygon/circle 字段混写，属小模型几何精度边界；prompt-v2 已消除字段混淆类失败（橘猫 v2 1 轮通过），出界类靠 ≤3 轮温度收紧重试兜底、不产出非法作品。剩余仅需真实 key 重跑「9 vs 10 条」口径。
- **B 低优先小缺口**：schema 一致性测试与 T3 状态已落地，无其他未办。
