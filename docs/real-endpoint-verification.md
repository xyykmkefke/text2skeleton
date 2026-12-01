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

### 2. 评估环：真实 VLM 复跑人工标尺 — **±1 容差一致率 5/9（口径 ≥8/9，未达标，如实记录）**

- VLM 调用通路、结构化评分 schema 合法性、critique 指向 part+field 的可执行性**全部成立**（9/9 返回合法 JSON，issues 0–4 条/张，均含可执行 suggestion）
- 分歧解读：VLM 均分 7.3 vs 人工均分 8.7——**标尺口径差异**，非通路缺陷。critic-v1 标尺是「与文本描述一致性 + 视觉质量」双维度（VLM 按字面扣分：「圆头」vs 方头机器人、「挂满」vs 少量装饰球、围巾与身体同色难辨），人工标尺当时主要评「形态完整性（畸形/隐身）」。真实 VLM 比人工更严格是合理行为。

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
- VLM 标尺偏差提示后续可调：critic prompt 可区分「形态完整」与「描述一致」两个维度分别打分，或人工标尺按同口径重评
- 真实小模型几何精度有限：多轮重试后的合法率即当前语义层上限；提高上限需 P3a（shape 表达力）与 prompt 增强（坐标网格提示）
