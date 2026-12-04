/**
 * text2skeleton 测试（T2 语义 MVP）。
 * 覆盖：JSON 提取、schema 预验、genart 深校验对齐、重试循环（scripted provider）、
 * mock provider 全链路、指纹确定性。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { extractJSON, schemaErrors, deepValidate, textToSkeleton, textToSkeletons } from "../src/pipeline.js";
import { createProvider } from "../src/llm.js";
import { verifyPackage } from "../src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const snowman = () => JSON.parse(readFileSync(join(ROOT, "fixtures", "snowman.json"), "utf8"));

// ————— extractJSON —————

test("extractJSON: 裸 JSON", () => {
  const r = extractJSON('{"a":1}');
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { a: 1 });
});

test("extractJSON: markdown 栅栏", () => {
  const r = extractJSON('这是骨架：\n```json\n{"a":1}\n```\n希望有帮助');
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { a: 1 });
});

test("extractJSON: 前后夹杂解释文字", () => {
  const r = extractJSON('好的，输出如下 {"a":{"b":2}} 以上');
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { a: { b: 2 } });
});

test("extractJSON: 无 JSON / 语法错误", () => {
  assert.equal(extractJSON("抱歉我不会").ok, false);
  assert.equal(extractJSON('{"a":1,,}').ok, false);
  assert.equal(extractJSON("").ok, false);
});

// ————— schemaErrors（ajv 预验） —————

test("schema: 合法雪人通过", () => {
  assert.equal(schemaErrors(snowman()), null);
});

test("schema: 未知字段拒绝", () => {
  const bad = snowman();
  bad.style = { palette: "aubade" };
  const errs = schemaErrors(bad);
  assert.ok(errs && errs.some((e) => e.includes("style")));
});

test("schema: stroke 槽位用于 fill 部件被拒", () => {
  const bad = snowman();
  delete bad.parts[0];
  bad.parts.unshift({ id: "bad", role: "stripe", shape: { type: "ellipse", cx: 100, cy: 100, rx: 10, ry: 10 } });
  const errs = schemaErrors(bad);
  assert.ok(errs && errs.length > 0);
});

test("schema: path 少于 2 段被拒", () => {
  const bad = snowman();
  bad.parts[0].segments = [{ c: "M", x: 1, y: 1 }];
  assert.ok(schemaErrors(bad) !== null);
});

test("schema: width 越界被拒", () => {
  const bad = snowman();
  bad.parts[0].width = 200;
  assert.ok(schemaErrors(bad) !== null);
});

test("schema: canvas 尺寸越界被拒", () => {
  const bad = snowman();
  bad.canvas.width = 8192;
  assert.ok(schemaErrors(bad) !== null);
});

// ————— deepValidate（genart 深校验，与 genart-runtime 单一真源对齐） —————

test("deepValidate: 合法骨架返回清洗副本", () => {
  const clean = deepValidate(snowman());
  assert.equal(clean.canvas.width, 800);
  assert.ok(clean.parts.length > 0);
});

test("deepValidate: 坐标出界抛错（schema 验不出、深校验兜底）", () => {
  const bad = snowman();
  const idx = bad.parts.findIndex((p) => p.shape?.type === "ellipse"); // ball-bottom
  bad.parts[idx].shape.cx = 900; // 800×800 画布外
  assert.equal(schemaErrors(bad), null); // ajv 不知道画布尺寸语义
  assert.throws(() => deepValidate(bad), /超出画布/);
});

// ————— 重试循环（scripted provider） —————

test("pipeline: 一次成功", async () => {
  const provider = createProvider({ kind: "scripted", responses: [JSON.stringify(snowman())] });
  const r = await textToSkeleton({ text: "画一个雪人", provider, seed: 42 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 1);
  assert.ok(r.fingerprint.startsWith("sha256:"));
  assert.equal(verifyPackage(r.pack).ok, true);
});

test("pipeline: 第 1 轮坏输出 → 第 2 轮修正成功", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ["抱歉，我不会输出 JSON", JSON.stringify(snowman())],
  });
  const r = await textToSkeleton({ text: "画一个雪人", provider, seed: 42 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 2);
  assert.equal(r.attempts[0].ok, false);
  assert.match(r.attempts[0].errors[0], /JSON/);
  assert.equal(r.attempts[1].ok, true);
});

test("pipeline: 深校验失败回喂 → 下一轮修正", async () => {
  const bad = snowman();
  bad.parts.find((p) => p.shape?.type === "ellipse").shape.cx = 5000; // 出界
  const provider = createProvider({
    kind: "scripted",
    responses: [JSON.stringify(bad), JSON.stringify(snowman())],
  });
  const r = await textToSkeleton({ text: "画一个雪人", provider, seed: 42 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 2);
  assert.match(r.attempts[0].errors.join(";"), /超出画布/);
});

test("pipeline: 3 轮全失败 → ok:false, 温度收紧", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ["垃圾输出1", "垃圾输出2", "垃圾输出3"],
  });
  const r = await textToSkeleton({ text: "画一个雪人", provider, seed: 42 });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 3);
  assert.deepEqual(r.attempts.map((a) => a.temperature), [0.7, 0.4, 0.2]);
});

test("pipeline: maxRounds=1 限制轮数", async () => {
  const provider = createProvider({ kind: "scripted", responses: ["坏"] });
  const r = await textToSkeleton({ text: "画一个雪人", provider, seed: 42, maxRounds: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 1);
});

test("pipeline: 非法 maxRounds 在调用 provider 前被拒绝（不再 0 轮空报错）", async () => {
  let calls = 0;
  const provider = {
    kind: "probe",
    async chat() {
      calls++;
      throw new Error("不该被调用");
    },
  };
  for (const bad of [NaN, 0, -1, 3.5, Infinity, "3", 11]) {
    await assert.rejects(() => textToSkeleton({ text: "雪人", provider, maxRounds: bad }), /maxRounds 必须是 1\.\.10 的整数/);
  }
  assert.equal(calls, 0);
});

test("pipeline: 非法 seed/palette/宽高在调用 provider 前被拒绝", async () => {
  let calls = 0;
  const provider = {
    kind: "probe",
    async chat() {
      calls++;
      throw new Error("不该被调用");
    },
  };
  await assert.rejects(() => textToSkeleton({ text: "雪人", provider, seed: -5 }), /seed 必须是 \[0, 4294967295\]/);
  await assert.rejects(() => textToSkeleton({ text: "雪人", provider, seed: 4294967296 }), /seed 必须是 \[0, 4294967295\]/);
  await assert.rejects(() => textToSkeleton({ text: "雪人", provider, palette: "bogus" }), /未知调色板/);
  await assert.rejects(() => textToSkeleton({ text: "雪人", provider, width: 0 }), /width 必须是 1\.\.16384/);
  await assert.rejects(() => textToSkeleton({ text: "雪人", provider, height: 16385 }), /height 必须是 1\.\.16384/);
  assert.equal(calls, 0);
});

test("pipeline: 上界内的合法值不再被误拒（4097 宽、32 位 seed、10 轮）", async () => {
  const provider = createProvider({ kind: "mock" });
  const wide = await textToSkeleton({ text: "雪人", provider, width: 4097, height: 4097 });
  assert.equal(wide.ok, true);
  assert.equal(wide.meta.width, 4097);
  const seeded = await textToSkeleton({ text: "雪人", provider, seed: 0xffffffff });
  assert.equal(seeded.ok, true);
  const rounds = await textToSkeleton({ text: "雪人", provider, maxRounds: 10 });
  assert.equal(rounds.ok, true);
});

test("textToSkeletons: 非法 maxRounds 同口径拒绝", async () => {
  const provider = createProvider({ kind: "mock" });
  await assert.rejects(() => textToSkeletons({ text: "雪人", provider, maxRounds: NaN }), /maxRounds 必须是 1\.\.10 的整数/);
});

test("pipeline: 空串与纯空白输入一律拒绝（不伪造作品）", async () => {
  const provider = createProvider({ kind: "mock" });
  for (const blank of ["", "   ", "\t\n ", "\u3000"]) {
    await assert.rejects(() => textToSkeleton({ text: blank, provider, seed: 42 }), /text 必须是非空字符串/);
  }
});

test("pipeline: 首尾带空白的正常描述仍可通过", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "  雪人  ", provider, seed: 42 });
  assert.equal(r.ok, true);
  assert.ok(r.skeleton.parts.length > 0);
});

test("schema: 首段不是 M 在结构层被拒（不再白耗一轮深校验重试）", () => {
  const bad = {
    canvas: { width: 800, height: 800 },
    parts: [{ id: "a", role: "body", width: 10, segments: [{ c: "L", x: 100, y: 100 }, { c: "L", x: 200, y: 200 }] }],
  };
  const errs = schemaErrors(bad);
  assert.ok(errs && errs.length > 0);
  // 合法骨架（首段 M）不受影响
  assert.equal(schemaErrors(snowman()), null);
});

// ————— mock provider 全链路 + 指纹确定性 —————

test("mock provider: 雪人关键词命中", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "戴帽子笑眯眯的雪人", provider, seed: 7 });
  assert.equal(r.ok, true);
  const ids = r.skeleton.parts.map((p) => p.id);
  assert.ok(ids.includes("hat-brim"));
});

test("mock provider: 猫关键词命中（跨仓库样例）", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "画一只坐着的橘猫", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.ok(r.skeleton.parts.some((p) => p.id === "whisker-l1"));
});

test("mock provider: 描述里含「错误」不再被误判成重试轮", async () => {
  const botIds = JSON.parse(
    readFileSync(join(ROOT, "..", "genart-runtime", "examples", "skeletons", "bot.json"), "utf8")
  ).parts.map((p) => p.id);
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "画一个显示错误提示的机器人", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.skeleton.parts.map((p) => p.id), botIds);
});

test("mock provider: 描述里含「请修正后」也不被误判成重试轮", async () => {
  const botIds = JSON.parse(
    readFileSync(join(ROOT, "..", "genart-runtime", "examples", "skeletons", "bot.json"), "utf8")
  ).parts.map((p) => p.id);
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "画一个写着请修正后的机器人", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.skeleton.parts.map((p) => p.id), botIds);
});

test("指纹确定性: 同骨架同 seed 一致, 异 seed 不同", async () => {
  const provider = createProvider({ kind: "mock" });
  const a = await textToSkeleton({ text: "雪人", provider, seed: 100 });
  const b = await textToSkeleton({ text: "雪人", provider, seed: 100 });
  const c = await textToSkeleton({ text: "雪人", provider, seed: 101 });
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
});

test("CLI 级验证: buildPackage 产物结构完整", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeleton({ text: "火箭升空", provider, seed: 314, palette: "aubade" });
  assert.equal(r.ok, true);
  assert.equal(r.pack.algorithm.id, "skeleton-flat");
  assert.equal(r.pack.params.palette, "aubade");
  assert.ok(r.svg.includes("<svg"));
});

// ————— SSE 流解析（llm.js）—————
// 只找 "\n\n" 会漏 CRLF 帧与流末无空行的收尾帧，两种都会静默返回残缺正文。

/** 起一个假网关：语义同 chatCompletion 的降级路径（非流式 400 → 流式）。 */
async function withFakeStream(frames, fn) {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!/"stream":true/.test(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "request_stream_required" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const f of frames) res.write(f);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, chatCompletion);
  } finally {
    server.close();
  }
}

const sseFrame = (text, eol = "\n") =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}${eol}${eol}`;

test("SSE: LF 分帧正常累积", async () => {
  const out = await withFakeStream([sseFrame("AA"), sseFrame("BB"), "data: [DONE]\n\n"], (baseURL, chat) =>
    chat({ baseURL, payload: { model: "m", messages: [] } })
  );
  assert.equal(out, "AABB");
});

test("SSE: CRLF 分帧不被丢弃（规范允许 CRLF）", async () => {
  const out = await withFakeStream(
    [sseFrame("AA", "\r\n"), sseFrame("BB", "\r\n"), "data: [DONE]\r\n\r\n"],
    (baseURL, chat) => chat({ baseURL, payload: { model: "m", messages: [] } })
  );
  assert.equal(out, "AABB");
});

test("SSE: 末帧不带结尾空行时仍被收下", async () => {
  const out = await withFakeStream([sseFrame("AA"), 'data: {"choices":[{"delta":{"content":"BB"}}]}\n'], (baseURL, chat) =>
    chat({ baseURL, payload: { model: "m", messages: [] } })
  );
  assert.equal(out, "AABB");
});

test("SSE: error 帧上抛真实原因，而不是返回空串被当成「输出为空」", async () => {
  await assert.rejects(
    () =>
      withFakeStream(['data: {"error":{"message":"quota exceeded","code":429}}\n\n'], (baseURL, chat) =>
        chat({ baseURL, payload: { model: "m", messages: [] } })
      ),
    /quota exceeded \(429\)/
  );
});

test("SSE: 中文多字节被 chunk 切开仍能拼回", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const frame = Buffer.from(sseFrame("雪人"));
  const xueAt = frame.indexOf(Buffer.from("雪"));
  assert.ok(xueAt > 0, "帧里应包含「雪」");
  const split = xueAt + 1; // 切在「雪」的 3 字节序列中间，而不是 ASCII 头部
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!/"stream":true/.test(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "request_stream_required" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame.subarray(0, split));
      setTimeout(() => {
        res.write(frame.subarray(split));
        res.end("data: [DONE]\n\n");
      }, 5);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const out = await chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } });
    assert.equal(out, "雪人");
  } finally {
    server.close();
  }
});

test("chatCompletion: 200 但 body 是 error 信封 → 抛出真实错误", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "quota exceeded", code: 429 } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /quota exceeded \(429\)/
    );
  } finally {
    server.close();
  }
});

test("chatCompletion: 200 但 body 不是 JSON → 可诊断错误而非原始 SyntaxError", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>bad gateway</html>");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /返回非 JSON 响应: <html>bad gateway<\/html>/
    );
  } finally {
    server.close();
  }
});

// ————— 凭据不进错误输出 —————

test("createProvider: 畸形 T2S_HEADERS 只报固定文案，不回显原值", () => {
  const prev = process.env.T2S_HEADERS;
  const secret = "SUPERSECRET-access-key-123";
  process.env.T2S_HEADERS = `{"x-wb-webapp-access-key":"${secret}"`;
  try {
    assert.throws(
      () => createProvider({ kind: "openai", baseURL: "http://x.test", apiKey: "k", model: "m" }),
      (e) => /T2S_HEADERS 不是合法 JSON/.test(e.message) && !e.message.includes(secret)
    );
  } finally {
    if (prev === undefined) delete process.env.T2S_HEADERS;
    else process.env.T2S_HEADERS = prev;
  }
});

test("chatCompletion: BASE_URL 含用户名/密码时拒绝且不回显密码", async () => {
  const { chatCompletion } = await import("../src/llm.js");
  await assert.rejects(
    () => chatCompletion({ baseURL: "https://user:SUPERSECRET@example.invalid/v1", payload: { model: "m", messages: [] } }),
    (e) => /不能包含用户名\/密码/.test(e.message) && !e.message.includes("SUPERSECRET")
  );
});

test("chatCompletion: baseURL 带 query 时后缀拼到 pathname 上（query 保留不被污染）", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  let seen = "";
  const server = createServer((req, res) => {
    seen = req.url;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const out = await chatCompletion({
      baseURL: `http://127.0.0.1:${server.address().port}/v1?key=SECRET`,
      payload: { model: "m", messages: [] },
    });
    assert.equal(out, "ok");
    assert.equal(seen, "/v1/chat/completions?key=SECRET");
  } finally {
    server.close();
  }
});

test("chatCompletion: 上游错误体回显 apiKey 时脱敏", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const key = "sk-super-secret-123";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `bad key ${key}` } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, apiKey: key, payload: { model: "m", messages: [] } }),
      (e) => e.message.includes("***") && !e.message.includes(key)
    );
  } finally {
    server.close();
  }
});

test("chatCompletion: 编码/base64/截断形态的 apiKey 也脱敏", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const key = "sk-a+b/c=d&e=f";
  const base64 = Buffer.from(key, "utf8").toString("base64");
  const body = JSON.stringify({
    error: { message: `enc=${encodeURIComponent(key)} b64=${base64} trunc=${key.slice(0, 8)}` },
  });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, apiKey: key, payload: { model: "m", messages: [] } }),
      (e) =>
        !e.message.includes(key) &&
        !e.message.includes(encodeURIComponent(key)) &&
        !e.message.includes(base64) &&
        e.message.split("***").length >= 4
    );
  } finally {
    server.close();
  }
});

test("chatCompletion: 超时包成带超时值的明确错误", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req) => req.resume()); // 不响应
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] }, timeoutMs: 50 }),
      (e) => e.name === "Error" && /LLM 请求超时（50ms）/.test(e.message)
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("chatCompletion: 5xx 错误体含 stream 字样不再重复请求", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    req.on("end", () => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream stream reset" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /HTTP 503: .*upstream stream reset/
    );
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
});

test("SSE: [DONE] 之后同一 chunk 的 error 帧仍上抛", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!/"stream":true/.test(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "request_stream_required" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: [DONE]\n\ndata: {"error":{"message":"quota","code":429}}\n\n');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /quota \(429\)/
    );
  } finally {
    server.close();
  }
});

test("chatCompletion: 200 超过 1MiB 的响应被拒绝，不再全量缓冲", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.on("error", () => {});
      res.writeHead(200, { "content-type": "application/json" });
      res.write("x".repeat(1024 * 1024));
      res.end("x".repeat(512 * 1024));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /响应超过 1048576 字节上限/
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("chatCompletion: 超大错误体只保留限量内容（错误文案仍然短）", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.on("error", () => {});
      res.writeHead(500, { "content-type": "text/plain" });
      res.write("E".repeat(200 * 1024));
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      (e) => /HTTP 500/.test(e.message) && e.message.length < 400
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("chatCompletion: 流式累计超过 1MiB 被拒绝", async () => {
  const { createServer } = await import("node:http");
  const { chatCompletion } = await import("../src/llm.js");
  const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "A".repeat(4000) } }] })}\n\n`;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!/"stream":true/.test(body)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "request_stream_required" }));
        return;
      }
      res.on("error", () => {});
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 400; i++) res.write(frame);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => chatCompletion({ baseURL: `http://127.0.0.1:${server.address().port}`, payload: { model: "m", messages: [] } }),
      /流式响应超过 1048576 字节上限/
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
