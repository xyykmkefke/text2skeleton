/**
 * LLM provider 抽象（text2skeleton 刻意做小：不训练模型，只调用）。
 *
 * 三种 provider：
 * - scripted：按序返回预设响应——测试用（重试路径、坏好交替）；
 * - mock：确定性关键词→骨架映射——无密钥演示，全链路跑通（输出即合法骨架）；
 * - openai：任意 OpenAI 兼容端点（Chat Completions, JSON mode）——真实语义层，
 *   配置 env: T2S_BASE_URL / T2S_API_KEY / T2S_MODEL。
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

function loadSkeleton(name, base) {
  return JSON.parse(readFileSync(join(base, `${name}.json`), "utf8"));
}

const MOCK_KEYWORDS = [
  { re: /雪人/, name: "snowman", dir: join(ROOT, "fixtures") },
  { re: /火箭|飞船|导弹/, name: "rocket", dir: join(ROOT, "fixtures") },
  { re: /蘑菇/, name: "mushroom", dir: join(ROOT, "fixtures") },
  { re: /机器人/, name: "bot", dir: join(ROOT, "..", "genart-runtime", "examples", "skeletons") },
  { re: /猫|喵/, name: "cat", dir: join(ROOT, "..", "genart-runtime", "examples", "skeletons") },
];

export function createProvider(options = {}) {
  const kind = options.kind ?? process.env.T2S_PROVIDER ?? "mock";
  if (kind === "scripted") {
    const responses = [...options.responses];
    let i = 0;
    return {
      kind,
      async chat() {
        if (i >= responses.length) throw new Error("scripted provider: 响应已耗尽");
        return responses[i++];
      },
    };
  }
  if (kind === "mock") {
    return {
      kind,
      async chat(messages) {
        // 重试轮（最后一条 user 含「错误」）：换一个保证合法的输出
        const last = messages[messages.length - 1]?.content ?? "";
        if (typeof last === "string" && last.includes("错误")) {
          return JSON.stringify(loadSkeleton("snowman", join(ROOT, "fixtures")));
        }
        const text = messages.find((m) => m.role === "user")?.content ?? "";
        for (const { re, name, dir } of MOCK_KEYWORDS) {
          if (re.test(text)) return JSON.stringify(loadSkeleton(name, dir));
        }
        return JSON.stringify(loadSkeleton("mushroom", join(ROOT, "fixtures")));
      },
    };
  }
  if (kind === "openai") {
    const baseURL = options.baseURL ?? process.env.T2S_BASE_URL;
    const apiKey = options.apiKey ?? process.env.T2S_API_KEY;
    const model = options.model ?? process.env.T2S_MODEL;
    if (!baseURL || !apiKey || !model) {
      throw new Error("openai provider 需要 T2S_BASE_URL / T2S_API_KEY / T2S_MODEL（或构造参数 baseURL/apiKey/model）");
    }
    return {
      kind,
      async chat(messages, { temperature } = {}) {
        const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages,
            temperature,
            response_format: { type: "json_object" },
          }),
        });
        if (!res.ok) {
          throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        }
        const data = await res.json();
        return data.choices?.[0]?.message?.content ?? "";
      },
    };
  }
  throw new Error(`未知 provider kind: ${JSON.stringify(kind)}（scripted/mock/openai）`);
}
