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

/** 把网关返回的 error 字段（字符串/对象）压成一句可诊断的话。 */
function formatError(err) {
  if (err === null || err === undefined) return "未知错误";
  if (typeof err === "string") return err;
  if (typeof err === "object" && typeof err.message === "string") {
    return err.code ? `${err.message} (${err.code})` : err.message;
  }
  return JSON.stringify(err);
}

/**
 * 上游响应体可能回显请求头；错误文案又会被 CLI/CI 原样打印。
 * 把已知的 apiKey 与自定义头值从任何将输出的文本里抹掉，避免密钥进日志。
 */
function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (typeof s !== "string" || s.length < 4) continue;
    // 上游可能以 URL 编码、base64 或截断前缀回显同一个值，只替换明文会漏。
    const variants = [s, encodeURIComponent(s), Buffer.from(s, "utf8").toString("base64"), s.slice(0, 8)];
    for (const v of variants) {
      if (typeof v === "string" && v.length >= 4) out = out.split(v).join("***");
    }
  }
  return out;
}

/**
 * 构造 chat/completions URL。fetch 对含 userinfo 的 URL 会抛 TypeError 并
 * 回显完整 URL（含密码），所以提前拒绝并给固定文案；非法 URL 也不回显原值。
 * 后缀必须拼到 pathname 上：直接字符串拼接会把 "/chat/completions" 接到
 * query 后面（pathname 仍是 /v1，?key= 的值被污染）。
 */
function chatURL(baseURL) {
  let url;
  try {
    url = new URL(String(baseURL));
  } catch {
    throw new Error("baseURL 不是合法 URL");
  }
  if (url.username || url.password) {
    throw new Error("baseURL 不能包含用户名/密码（凭据请用 apiKey 或自定义请求头）");
  }
  url.hash = "";
  url.pathname = url.pathname.replace(/\/$/, "") + "/chat/completions";
  return url.href;
}

// 上游响应体无上限时，被控/故障端点可在超时前推入巨量数据把 CLI/CI 打爆。
// 错误体只用于诊断（最终只取前 300 字），200 正文正常是几十 KB 的骨架 JSON。
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** 按字节上限读取响应体：超过上限立即取消流并标记 truncated。 */
async function readLimited(res, limitBytes) {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limitBytes - bytes;
      bytes += value.byteLength;
      if (value.byteLength > remaining) {
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        await reader.cancel().catch(() => {});
        return { text: text + decoder.decode(), truncated: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), truncated: false };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已 cancel */
    }
  }
}

/**
 * OpenAI 兼容 chat 调用：先发非流式请求；若网关报错指向「仅支持流式」
 * （如 Genie BaaS 的 request_stream_required），自动降级为 SSE 累积。
 * headers 允许调用方补充自定义头（某些网关需要额外鉴权头）。
 * 默认 180s 超时（真实端点 TTFT 可达 28s，防端点挂起时闭环卡死）。
 *
 * 超时/中止原本抛原生 TimeoutError，CLI 会以未捕获栈收场；这里统一包成
 * 带超时值的可诊断错误，调用方（pipeline/CLI）不必理解 DOMException。
 */
export async function chatCompletion(options = {}) {
  try {
    return await doChatCompletion(options);
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new Error(`${options.label ?? "LLM"} 请求超时（${options.timeoutMs ?? 180_000}ms）`);
    }
    throw e;
  }
}

async function doChatCompletion({ baseURL, apiKey, model, headers = {}, payload, label = "LLM", timeoutMs = 180_000 }) {
  const url = chatURL(baseURL);
  // apiKey 缺省时不发 Authorization（某些网关用自定义头鉴权，Bearer 会被误判为会话令牌）
  const baseHeaders = {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...headers,
  };
  // 错误文案里出现这些值时一律脱敏（上游可能回显请求头）。URL query 里
  // 也可能带凭据（部分网关用 ?key=...），一并纳入。
  const secrets = [apiKey, ...Object.values(headers)];
  try {
    for (const v of new URL(url).searchParams.values()) secrets.push(v);
  } catch {
    /* chatURL 已校验，不会走到这里 */
  }
  const safe = (text) => redact(text, secrets);
  const post = (stream) =>
    fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: stream ? { ...baseHeaders, accept: "text/event-stream" } : baseHeaders,
      body: JSON.stringify({ ...payload, ...(stream ? { stream: true } : {}) }),
    });
  let res = await post(false);
  if (!res.ok) {
    const { text: errText } = await readLimited(res, MAX_ERROR_BODY_BYTES);
    // 仅在明确的「仅支持流式」信号下降级：笼统 400 或结构化 stream 错误码。
    // 以前 5xx 错误体里只要出现 "stream" 二字就会再发一次流式请求，把首个
    // 错误覆盖成第二次的（且重复计费）。
    if (res.status === 400 || /request_stream_required|only\s+stream/i.test(errText)) {
      res = await post(true);
      if (!res.ok) {
        const { text: retryErr } = await readLimited(res, MAX_ERROR_BODY_BYTES);
        throw new Error(`${label} HTTP ${res.status}: ${safe(retryErr).slice(0, 300)}`);
      }
      return await readSSEContent(res, label, safe);
    }
    throw new Error(`${label} HTTP ${res.status}: ${safe(errText).slice(0, 300)}`);
  }
  // 200 也可能是错误信封（配额/鉴权），或干脆是网关的 HTML 错误页：
  // 以前 res.json() 直接抛原始 SyntaxError、data.error 被 ?? "" 丢掉，
  // 上游只看到空串，把真实原因误报成「LLM 输出为空」。
  const { text: raw, truncated } = await readLimited(res, MAX_RESPONSE_BYTES);
  if (truncated) throw new Error(`${label} 响应超过 ${MAX_RESPONSE_BYTES} 字节上限`);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${label} HTTP ${res.status} 返回非 JSON 响应: ${safe(raw).slice(0, 300)}`);
  }
  if (data && typeof data === "object" && data.error) {
    throw new Error(`${label} 返回错误: ${safe(formatError(data.error))}`);
  }
  return data?.choices?.[0]?.message?.content ?? "";
}

/** 解析 OpenAI 兼容 SSE 流，累积 delta.content。 */
async function readSSEContent(res, label = "LLM", safe = (s) => s) {
  if (!res.body) throw new Error(`${label} 流式响应没有 body（HTTP ${res.status}）`);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let streamError = null;
  let finished = false;
  // 帧按空行分隔，但分隔符可能是 LF 也可能是 CRLF（SSE 规范两种都合法，
  // 部分网关固定用 CRLF）。只找 "\n\n" 会让整条流一帧都切不出来，
  // 最终返回空串——上游拿到 "" 后按「LLM 输出为空」重试，真实内容全被丢掉。
  const flush = (frame) => {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return true;
      try {
        const parsed = JSON.parse(data);
        // 200 的流里也会出现 error 帧（配额耗尽/鉴权失败），必须上抛，
        // 否则会被当成空 delta 吞掉，最终只报「LLM 输出为空」。
        if (parsed && typeof parsed === "object" && parsed.error) {
          streamError = parsed.error;
          return true;
        }
        content += parsed.choices?.[0]?.delta?.content ?? "";
      } catch {
        /* 跳过非 JSON 帧 */
      }
    }
    return false;
  };
  let streamBytes = 0;
  for await (const chunk of res.body) {
    streamBytes += chunk.byteLength;
    if (streamBytes > MAX_RESPONSE_BYTES) {
      throw new Error(`${label} 流式响应超过 ${MAX_RESPONSE_BYTES} 字节上限`);
    }
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    let doneInChunk = false;
    // 见到 [DONE] 只标记完成，不立即 break：同一 chunk 里后续还可能有 error 帧
    // （有的网关把收尾错误排在 DONE 之后），提前退出会把上游错误静默吞掉。
    while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + buffer.slice(idx).match(/^\r?\n\r?\n/)[0].length);
      if (flush(frame)) doneInChunk = true;
    }
    if (doneInChunk) {
      finished = true;
      break;
    }
  }
  // 流结束时缓冲区里可能还剩最后一帧没有结尾空行（有些网关的收尾方式），
  // 直接丢弃会静默少掉一段正文，这里补一次 flush。
  if (!finished && buffer.trim() !== "") flush(buffer);
  if (streamError) throw new Error(`${label} 流式返回错误: ${safe(formatError(streamError))}`);
  return content;
}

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
        // 多主体规划调用（system 含规划器标记）：mock 永远拆成单主体——确定性，不虚构
        const sys = messages.find((m) => m.role === "system")?.content ?? "";
        if (sys.includes("多主体绘画规划器")) {
          const text = messages.find((m) => m.role === "user")?.content ?? "";
          return JSON.stringify({ layout: "row", subjects: [text.slice(0, 80)] });
        }
        // 重试轮（最后一条 user 是 buildRetryMessage/规划修正提示）：换一个保证合法的输出。
        // 不能只判「错误」二字——用户描述里出现「画一个显示错误提示的机器人」时，
        // 首次请求就会被误判成重试轮，返回雪人骨架（与描述不符却 ok:true）。
        // 也不能只判「请修正后」——首次描述可能恰好包含该短语；必须已有回喂历史
        // （system+user+assistant+user），才可能是重试轮。
        const last = messages[messages.length - 1]?.content ?? "";
        if (messages.length > 2 && typeof last === "string" && last.includes("请修正后")) {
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
    // T2S_HEADERS 里通常就是鉴权头。JSON.parse 的 SyntaxError 会被 Node 连
    // 原始字符串一起打印（含密钥），所以这里只抛固定文案，绝不回显原值。
    let headers = options.headers;
    if (headers === undefined) {
      const rawHeaders = process.env.T2S_HEADERS;
      if (rawHeaders) {
        try {
          headers = JSON.parse(rawHeaders);
        } catch {
          throw new Error("T2S_HEADERS 不是合法 JSON（为避免泄漏，不回显原值）");
        }
        if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
          throw new Error("T2S_HEADERS 必须是 JSON 对象（形如 {\"x-auth\":\"...\"}）");
        }
      } else {
        headers = {};
      }
    }
    if (!baseURL || !model || (!apiKey && !Object.keys(headers).length)) {
      throw new Error("openai provider 需要 T2S_BASE_URL / T2S_API_KEY / T2S_MODEL（或构造参数 baseURL/apiKey/model；网关用自定义头鉴权时可免 apiKey）");
    }
    return {
      kind,
      async chat(messages, { temperature } = {}) {
        return chatCompletion({
          baseURL,
          apiKey,
          model,
          headers,
          payload: { model, messages, temperature, response_format: { type: "json_object" } },
        });
      },
    };
  }
  throw new Error(`未知 provider kind: ${JSON.stringify(kind)}（scripted/mock/openai）`);
}
