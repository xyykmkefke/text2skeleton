# text2skeleton · 可验证文生图的语义层

> **已封存（2026-12-18）**：本仓库不再维护、不接受功能改动；内容保留供查阅与复用。封存原因与复用提示见 [STATUS.md](STATUS.md)；解封须先在工作区 `TODO.md` 封存登记表登记原因。

> 一句话：**LLM 只填几何参数表，不画像素——把语言描述翻译成 genart 可直接消费的骨架 JSON**。
> 上游：[genart-runtime](https://github.com/xyykmkefke/genart-runtime)（渲染与身份层）。
> 本项目是「可验证文生图」方向三个子项中的②，路线图见方向方案 `../genart-runtime/docs/立项方案.md`。

## 它做什么

```
"画一只坐着的橘猫"（自然语言）
   │  prompt-v2 模板（schema 规则 + role 槽位表 + 三条几何守则 + few-shot）
   │  LLM 调用（JSON mode）
   │  校验双保险：ajv(schema.json, draft-07) → genart validateSkeleton（单一真源）
   │  失败 → 结构化错误回喂 LLM 重试（≤3 轮，温度 0.7→0.4→0.2 收紧）
   ▼
skeleton/1 骨架 JSON（合法 params，1..200 有序部件 × 12 风格槽位）
   └─→ genart buildPackage({ algorithm:"skeleton-flat", params:{ skeleton, ... } })
        = 作品包 .art.json + SHA-256 指纹 + SVG/PNG
```

**骨架进 params → 参与指纹**：换一只猫 = 换一个指纹 = 新的身份唯一作品。
风格（配色/抖动）由下游 seed 决定，LLM 不做审美决策——同骨架异 seed 换外衣。

## 用法

```bash
npm install

# mock provider（无密钥演示：关键词→内置骨架，全链路可跑）
node cli.mjs "画一只坐着的橘猫" --seed 42 --palette dorian

# 真实语义层：任意 OpenAI 兼容端点（Chat Completions, JSON mode）
T2S_PROVIDER=openai T2S_BASE_URL=... T2S_API_KEY=... T2S_MODEL=... \
  node cli.mjs "一只戴圣诞帽的雪人" --seed 2026 --palette aubade

# 选项: --seed / --palette(dorian|nocturne|aubade|rhapsody|reverie) / --out / --max-rounds / --no-png
npm test          # 84 项测试
npm run t1        # T1 联调: 5 骨架 × 2 组合全过 genart 门禁
node tools/e2e-acceptance.mjs   # T2 验收: 9 条描述 ≥8 通过（模拟口径 9/9；真实端点 7/9）
```

CLI 产物（`<out>/<slug>/`）：`skeleton.json`（骨架）、`art.json`（作品包·含指纹）、
`render.svg` / `render.png`、`report.json`（轮数与重试过程）。

## 骨架 schema（skeleton/1，宁窄勿宽）

- 单主体构图，`canvas`（100..4096）+ `parts`（1..200 个，**有序** = 层叠顺序）
- fill 部件（`shape`）：`ellipse` / `polygon`(≥3 点) / `path`(M/L/Q ≥2 段，闭合隐含)
- stroke 部件（`segments` + `width` 1..80）：开放线
- role 是**风格槽位不是解剖学名称**——fill: body/soft/accent/eye/pupil/highlight/blush；
  stroke: body/stripe/soft/line/whisker（雪人的扣子可以用 pupil 槽）
- 未知字段一律拒绝；坐标必须在画布内（含椭圆外接圆）

结构层约束在 `src/schema.json`（draft-07，供 function calling / ajv 预验）；
数值层校验直接复用 genart-runtime 的 `validateSkeleton`（**单一真源，不复制实现**）。

## 里程碑与验收

| 里程碑 | 结果 |
|---|---|
| T1 联调（schema 冻结 + 样例 ≥5 过 genart） | ✅ 5 骨架 × 2 (seed,palette) 组合全过，渲染→看图核验 |
| T2 语义 MVP（prompt + 校验重试 + CLI） | ✅ 84 测试（含 combo 多主体 21 项）；10 条描述验收 **模拟口径 9/9；真实端点 7/9（见 docs/real-endpoint-verification.md）** |
| T3 接入评估环 | ✅ 已接入 eval-loop E3（评分→回调→重渲染闭环）；跨仓一条命令 e2e 见 `repro-opt/e2e/run.mjs` |

验收口径（如实记录）：T2 的 10 条描述中，语义层 LLM 由强模型按 prompt-v2 人工模拟
（`examples/e2e/`），管线全程跑真实校验与指纹计算；真实 OpenAI 兼容端点复验见
`docs/real-endpoint-verification.md`（9 条中 7/9 通过）。

## 目录

```
src/prompt.js      prompt-v2 模板（核心资产：规则 + 槽位表 + 几何守则 + few-shot）
src/schema.json    skeleton/1 的 draft-07 JSON Schema
src/llm.js         provider 抽象（scripted 测试 / mock 演示 / openai 兼容端点）
src/pipeline.js    校验重试循环（ajv → genart 深校验 → buildPackage → 指纹）
src/genart.js      genart-runtime 桥接（../genart-runtime 本地路径依赖）
cli.mjs            命令行入口
fixtures/          手写骨架样例（雪人/火箭/蘑菇）
examples/e2e/      T2 验收样例（企鹅/兔子/圣诞树/茶杯）
tools/             t1-check / e2e-acceptance 验收脚本
```

## 已知边界

- 只承诺**单主体扁平插画**；写实照片不是目标（与扩散模型路线的分工见方向方案 §0）
- 骨架表达力升级走 parts/shape 类型扩展，不动 schema 骨架（宁窄勿宽 v1）
- `src/genart.js` 依赖同级目录的 `genart-runtime` 仓库克隆（MVP 口径；后续可改 npm 包）
- prompt-v1 为历史版本；现行模板为 prompt-v2（坐标守则 + shape 防混淆 + 字段白名单），复验见
  `docs/real-endpoint-verification.md`
