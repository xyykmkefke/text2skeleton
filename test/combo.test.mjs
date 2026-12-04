/**
 * 多主体（text→combo）测试：规划器校验、编排退化（单主体）、combo 打包渲染、
 * 各主体失败归因、mock provider 规划检测、指纹确定性。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { planErrors, planSubjects } from "../src/plan.js";
import { textToSkeletons } from "../src/pipeline.js";
import { createProvider } from "../src/llm.js";
import { verifyPackage, generateComboIR, renderSVG, COMBO_ALGORITHM } from "../src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const snowman = () => JSON.parse(readFileSync(join(ROOT, "fixtures", "snowman.json"), "utf8"));
const rocket = () => JSON.parse(readFileSync(join(ROOT, "fixtures", "rocket.json"), "utf8"));
const cat = () =>
  JSON.parse(readFileSync(join(ROOT, "..", "genart-runtime", "examples", "skeletons", "cat.json"), "utf8"));

/** 主体骨架响应（scripted provider 直接给合法骨架 JSON）。 */
const sk = (name) => JSON.stringify(name());

// ————— planErrors —————

test("planErrors: 合法规划通过", () => {
  assert.equal(planErrors({ layout: "row", subjects: ["一只猫", "一个雪人"] }), null);
  assert.equal(planErrors({ layout: "column", subjects: ["一轮太阳"] }), null);
});

test("planErrors: layout 非法 / 长度越界 / 空串 / 未知字段 / 非对象", () => {
  assert.ok(planErrors({ layout: "grid", subjects: ["猫"] }) !== null);
  assert.ok(planErrors({ layout: "row", subjects: [] }) !== null);
  assert.ok(planErrors({ layout: "row", subjects: ["a", "b", "c", "d", "e"] }) !== null);
  assert.ok(planErrors({ layout: "row", subjects: ["猫", ""] }) !== null);
  assert.ok(planErrors({ layout: "row", subjects: ["猫"], extra: 1 }) !== null);
  assert.ok(planErrors("猫和雪人") !== null);
  assert.ok(planErrors(null) !== null);
});

test("planErrors: 描述超长拒绝（80 字上限）", () => {
  assert.ok(planErrors({ layout: "row", subjects: ["猫".repeat(81)] }) !== null);
});

// ————— planSubjects（scripted） —————

test("planSubjects: 一轮通过，描述被 trim", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["  一只坐着的橘猫  ","一个戴帽子的雪人"]}'],
  });
  const r = await planSubjects({ text: "画一只猫和一只雪人", provider });
  assert.equal(r.ok, true);
  assert.deepEqual(r.subjects, ["一只坐着的橘猫", "一个戴帽子的雪人"]);
  assert.equal(r.rounds, 1);
});

test("planSubjects: 非法规划回喂修正后第二轮通过", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"diagonal","subjects":["猫"]}', '{"layout":"row","subjects":["猫"]}'],
  });
  const r = await planSubjects({ text: "画一只猫", provider });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 2);
  assert.deepEqual(r.attempts[0].errors.map((e) => e.includes("layout")), [true]);
});

test("planSubjects: 两轮耗尽返回 ok:false", async () => {
  const provider = createProvider({ kind: "scripted", responses: ["不会", "还是不会"] });
  const r = await planSubjects({ text: "画只猫", provider });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 2);
});

test("planSubjects: 非法 maxRounds 在调用 provider 前被拒绝", async () => {
  let calls = 0;
  const provider = {
    kind: "probe",
    async chat() {
      calls++;
      throw new Error("不该被调用");
    },
  };
  for (const bad of [NaN, 0, -1, 1.5]) {
    await assert.rejects(() => planSubjects({ text: "画只猫", provider, maxRounds: bad }), /maxRounds 必须是 ≥1 的整数/);
  }
  assert.equal(calls, 0);
});

// ————— textToSkeletons 编排 —————

test("textToSkeletons: 单主体退化为 skeleton-flat 路径（mode=single）", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只坐着的橘猫"]}', sk(cat)],
  });
  const r = await textToSkeletons({ text: "画一只坐着的橘猫", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.mode, "single");
  assert.equal(r.pack.algorithm.id, "skeleton-flat");
  assert.equal(r.subjects.length, 1);
  assert.equal(r.meta.planRounds, 1);
  assert.ok(r.fingerprint);
});

test("textToSkeletons: 双主体 → combo 包，指纹确定性（同 seed 同指纹）", async () => {
  const mkProvider = () =>
    createProvider({
      kind: "scripted",
      responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), sk(snowman)],
    });
  const r1 = await textToSkeletons({ text: "画一只猫和一个雪人", provider: mkProvider(), seed: 7 });
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, "combo");
  assert.equal(r1.pack.algorithm.id, "skeleton-combo");
  assert.equal(r1.skeletons.length, 2);
  assert.equal(r1.layout, "row");
  assert.deepEqual(r1.subjects, ["一只猫", "一个雪人"]);
  assert.ok(r1.svg.includes("<svg"));
  const r2 = await textToSkeletons({ text: "画一只猫和一个雪人", provider: mkProvider(), seed: 7 });
  assert.equal(r2.fingerprint, r1.fingerprint);
  // 包级门禁：verifyPackage 全过
  assert.equal(verifyPackage(r1.pack).ok, true);
});

test("textToSkeletons: combo 成功返回 rounds/totalRounds/attempts（CLI 不再打 undefined）", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), sk(snowman)],
  });
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, Math.max(...r.perSubject.map((p) => p.rounds ?? 0)));
  assert.equal(r.totalRounds, r.perSubject.reduce((s, p) => s + (p.rounds ?? 0), 0));
  assert.equal(r.attempts.length, 2);
  assert.deepEqual(r.attempts.map((a) => a.subject), ["一只猫", "一个雪人"]);
  assert.ok(r.attempts.every((a) => Array.isArray(a.attempts)));
});

test("textToSkeletons: combo rounds 取各主体最大轮数（不再把 1 轮×2 显示成 2 轮）", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', "垃圾", sk(cat), sk(snowman)],
  });
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 7, maxRounds: 2 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.perSubject.map((p) => p.rounds), [2, 1]);
  assert.equal(r.rounds, 2);
  assert.equal(r.totalRounds, 3);
});

test("textToSkeletons: layout 参数覆盖规划器的方向", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), sk(snowman)],
  });
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 7, layout: "column" });
  assert.equal(r.ok, true);
  assert.equal(r.layout, "column");
});

test("textToSkeletons: 某主体连续失败 → stage=semantic + failedSubject 归因", async () => {
  const bad = JSON.stringify({ canvas: { width: 800, height: 800 }, parts: [{ id: "x", role: "body", shape: { type: "ellipse", cx: 400, cy: 400, rx: 900, ry: 10 } }] });
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), bad, bad, bad],
  });
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 7 });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "semantic");
  assert.equal(r.failedSubject, 1);
  assert.equal(r.perSubject[0].ok, true);
  assert.equal(r.perSubject[1].ok, false);
});

test("textToSkeletons: 纯空白输入与单主体路径同口径拒绝", async () => {
  const provider = createProvider({ kind: "mock" });
  await assert.rejects(() => textToSkeletons({ text: "   ", provider, seed: 42 }), /text 必须是非空字符串/);
});

test("textToSkeletons: 规划器耗尽 → stage=plan", async () => {
  const provider = createProvider({ kind: "scripted", responses: ["不会", "还是不会"] });
  const r = await textToSkeletons({ text: "画只猫", provider });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "plan");
});

test("textToSkeletons: 三主体 → combo 渲染成功，combo IR 复用可达", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["猫","雪人","火箭"]}', sk(cat), sk(snowman), sk(rocket)],
  });
  const r = await textToSkeletons({ text: "画一只猫、一个雪人和一枚火箭", provider, seed: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.skeletons.length, 3);
  assert.ok(r.svg.includes("<svg"));
  assert.equal(COMBO_ALGORITHM.id, "skeleton-combo");
});

// ————— mock provider 规划检测 —————

test("mock provider: 规划调用返回单主体规划（不虚构）", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await planSubjects({ text: "画一只猫和一只狗", provider });
  assert.equal(r.ok, true);
  assert.deepEqual(r.subjects, ["画一只猫和一只狗"]); // mock 不拆分
  assert.equal(r.layout, "row");
});

test("mock provider: textToSkeletons 全链路单主体可跑通", async () => {
  const provider = createProvider({ kind: "mock" });
  const r = await textToSkeletons({ text: "一只雪人", provider, seed: 42 });
  assert.equal(r.ok, true);
  assert.equal(r.mode, "single");
});

// ————— combo IR / 渲染一致性 —————

test("generateComboIR: 骨架数组直接渲染（桥接导出可用）", () => {
  const pack = {
    seed: 7,
    algorithm: COMBO_ALGORITHM,
    params: { skeletons: [cat(), snowman()], palette: "dorian", layout: "row", gap: 32, jitter: 2 },
    render: { target: "svg", width: 800, height: 800 },
  };
  const ir = generateComboIR(pack, pack.render);
  assert.ok(ir.length > 1);
  const svg = renderSVG(ir, pack.render);
  assert.ok(svg.includes("<svg"));
});

test("textToSkeletons: combo 打包失败 → stage=combo 带原因（不再伪装成主体 -1 失败）", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), sk(snowman)],
  });
  // 两个主体都合法，只有排布方向非法：报错必须指向 combo 参数，而不是某个主体
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 7, layout: "diagonal" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "combo");
  assert.match(r.error, /layout/);
  assert.equal(r.failedSubject, undefined); // 没有主体失败，不该背这个锅
  assert.deepEqual(r.perSubject.map((p) => p.ok), [true, true]);
});

test("textToSkeletons: 画布小到排不下时返回 stage=combo，而不是抛出 rejection", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', sk(cat), sk(snowman)],
  });
  // width=1 能过参数校验，但 combo 的 cell≤0；generateComboIR 的抛错必须被归到 combo 失败
  const r = await textToSkeletons({ text: "画一只猫和一个雪人", provider, seed: 1, width: 1, height: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "combo");
  assert.match(r.error, /放不下|cell/);
  assert.deepEqual(r.perSubject.map((p) => p.ok), [true, true]);
});
