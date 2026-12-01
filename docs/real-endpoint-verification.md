# 真实端点验证报告（2026-12-01）

> 目的：证明仓库的 `openai` provider（text2skeleton 语义层 + eval-loop VLM critic）在**真实 OpenAI 兼容端点**上真实可用——不再是 mock/scripted 代验。
> 验证通道：一次性 WorkBuddy cloud-service 免密钥 LLM（本环境私有通道，**配置不进仓库**）；仓库代码路径完全通用，任何 OpenAI 兼容端点 + 密钥可复现（见下文「如何复跑」）。

## 验证环境

- 端点：OpenAI 兼容 `/chat/completions`（仅支持流式 SSE）
- 模型：`glm-5.3-flash`（原生多模态，LLM 与 VLM 同模型）

## 结果

### 1. 语义层：真实 LLM 生成骨架 — **7/9 通过（口径 ≥6/9 ✓）**

与 T2 验收完全相同的 9 条描述（同文本/seed/palette），全部走真实管线（真实生成 + ajv/genart 双保险校验 + ≤3 轮温度收紧重试）：

| 描述 | 结果 | 轮次 | 部件数 |
|---|---|---|---|
| 圣诞树 | PASS | 1 | 21 |
| 企鹅 | PASS | 1 | 20 |
| 兔子 | PASS | 1 | 27 |
| 茶杯 | FAIL | 3 轮耗尽 | 椭圆外接圆出界 |
| 雪人 | PASS | 1 | 21 |
| 火箭 | PASS | 2 | 15 |
| 蘑菇 | PASS | 2 | 24 |
| 橘猫 | FAIL | 3 轮耗尽 | polygon/circle 字段混写 |
| 机器人 | PASS | 1 | 28 |

两个 FAIL 均为小模型的**几何精度边界**（坐标估算超出画布、shape 分支字段混淆），重试循环正确拦截并回喂错误——失败行为符合设计，未产出非法作品。

**prompt-v2 复验（坐标守则 + shape 防混淆）**：v2 针对 v1 的两个失败模式加入「8×8 网格估算法 / 外接圆出界自查清单 / 字段白名单（无 circle 类型、shape 字段互斥）」。真实 LLM 复跑同 9 条：**7/9 持平基线（口径 ≥6/9 持续达标），失败模式转变**——

- **字段混淆类失败被消除**：v1 三轮耗尽的橘猫在 v2 下 **1 轮通过**（31 部件）——防混淆守则直接生效
- **出界类失败仍在**：茶杯/蘑菇的椭圆外接圆出界，3 轮温度收紧重试内未解出——这是小模型坐标估算的能力边界，prompt 只能缓解不能根治，重试循环兜底保证不会产出非法作品（每次生成随机性大，单条成败有波动）
- 结论：字段/结构类错误 prompt 可解；数值精度类错误依赖重试循环，语义层合格率上限即当前小模型水平

### 2. 评估环：真实 VLM 复跑人工标尺 — **v2 ±1 一致率 5/9（未达标）→ v3 双维度修复后 form 维 9/9 ✓**

- **v2（critic-v1 单分标尺）**：VLM 调用通路、结构化评分 schema 合法性、critique 指向 part+field 的可执行性全部成立（9/9 合法 JSON），但 ±1 一致率仅 5/9——VLM 均分 7.3 vs 人工 8.7，根因是 critic 标尺把「描述一致性」混进总分（「圆头」vs 方头机器人、「挂满」vs 少量装饰球均被字面扣分），系统性严于人工的「形态完整」口径
- **v3（critic-v3 双维度，P3b-3）**：评分拆为 `form`（形态完整，与人工口径对齐）与 `consistency`（描述一致）两维独立打分，`score = round((form+consistency)/2)`。真实 VLM 复跑同 9 张：**form 维 ±1 一致率 9/9（口径 ≥8/9 达标）**；consistency 维独立工作（bot 圆头 vs 方头 consist=7、圣诞树「挂满」consist=8——描述字面扣分被隔离在该维，不再污染形态分）

### 3. 全链路 e2e — **真实 LLM + 真实 VLM 闭环 1 轮达标 ✓**

`eval-loop` CLI 全真实链路：「画一只坐着的橘猫」→ 真实 LLM 生成骨架 → 渲染 → 真实 VLM 评 7/10（verdict：形态成立、耳朵略不对称）→ ≥阈值交付，指纹 `sha256:219b53d3…`。渲染图人工核验：坐姿猫完整（头/耳/条纹/五官/胡须/围兜/四肢/尾），VLM critique 与图相符。

## 由此带来的仓库通用增强

- `chatCompletion` 共享 helper：非流式失败自动降级流式 SSE 累积（部分网关仅支持流式）
- 自定义鉴权头支持（构造参数 `headers` / env `T2S_HEADERS`，JSON）；`apiKey` 可省略（网关用自定义头时 Bearer 会被误判为会话令牌）

## 如何复跑（任意 OpenAI 兼容端点）

```bash
export T2S_PROVIDER=openai
export T2S_BASE_URL=https://api.example.com/v1        # 任意 OpenAI 兼容端点
export T2S_API_KEY=sk-xxx
export T2S_MODEL=<chat 模型>                            # 语义层
export T2S_CRITIC=openai
export T2S_VLM_MODEL=<vision 模型>                      # 评估环（需 supportsImages）
# 网关需要额外鉴权头时（可选）：export T2S_HEADERS='{"x-custom-auth":"..."}'

node text2skeleton/cli.mjs "画一只坐着的橘猫" --seed 42 --out output
node eval-loop/cli.mjs "画一只坐着的橘猫" --seed 42 --out output
```

## 边界与遗留

- 验证用的 WorkBuddy 通道为本环境私有（配置 gitignore，不入库）；公开仓库不绑定任何平台
- VLM 标尺偏差已于 critic-v3 修复（双维度拆分，form 维 9/9 对齐人工口径）；人工标尺如需对齐 consistency 维可按描述一致性口径重评
- 真实小模型几何精度有限：多轮重试后的合法率即当前语义层上限；提高上限需 P3a（shape 表达力）与 prompt 增强（坐标网格提示）
