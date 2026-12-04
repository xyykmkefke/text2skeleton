/**
 * 语义层管线：文本 → LLM(≤3 轮, 温度收紧) → schema 预验 → genart 深校验
 *   → buildPackage(skeleton-flat) → 作品包 + 指纹 + SVG。
 *
 * 校验双保险：
 * - ajv 过 src/schema.json（draft-07 结构层：未知字段、枚举、类型）；
 * - genart validateSkeleton 深校验（数值层：坐标界内、椭圆外接圆、id 唯一）。
 * 失败信息结构化回喂 LLM 进入下一轮——错误信息本身就是最好的 few-shot 修正信号。
 */
import Ajv from "ajv";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSystemPrompt, buildRetryMessage, PROMPT_VERSION } from "./prompt.js";
import { planSubjects, buildPlanSystemPrompt, PLAN_PROMPT_VERSION, MAX_SUBJECTS } from "./plan.js";
import { validateSkeleton, SKELETON_SCHEMA_VERSION, PALETTES } from "./genart.js";
import { buildPackage, generateIR, renderSVG, generateComboIR } from "./genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const schemaJSON = JSON.parse(readFileSync(join(HERE, "schema.json"), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateSchema = ajv.compile(schemaJSON);

export const RETRY_TEMPERATURES = [0.7, 0.4, 0.2];

/**
 * 输入校验：空串与纯空白（空格/制表符/换行）一律拒绝。
 * 只判 `!text` 会放过 "   "——mock provider 随后回落到默认骨架，
 * 凭空产出一份带指纹的「作品」，把非法输入伪装成成功。
 */
function assertText(text) {
  if (typeof text !== "string" || text.trim() === "") throw new Error("text 必须是非空字符串");
}

/**
 * 生成参数在进入重试循环前校验：这些值最终会交给 buildPackage，若不合法会
 * 在**已经花掉一次 LLM 调用之后**才抛错，破坏 {ok:false} 契约；maxRounds 非法
 * 更会让循环一轮不跑（NaN/0/负数）或永不结束（Infinity），且结束后没有任何
 * 「参数非法」的信息——用户只能看到「0 轮后仍未通过校验：」。
 *
 * 边界与 genart buildPackage / spec/genart-1.schema.json 对齐：
 * seed 0..4294967295；render 尺寸 1..16384（不是骨架 canvas 的 100..4096）。
 * maxRounds 设上限 10：默认 3 已足够收敛，更大的值只会重复真实 LLM 调用。
 */
const MAX_ROUNDS_LIMIT = 10;
const SEED_MAX = 0xffffffff;
const DIM_MAX = 16384;

function assertGenerationParams({ seed, palette, width, height, maxRounds }) {
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ROUNDS_LIMIT) {
    throw new Error(`maxRounds 必须是 1..${MAX_ROUNDS_LIMIT} 的整数，收到 ${String(maxRounds)}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > SEED_MAX) {
    throw new Error(`seed 必须是 [0, ${SEED_MAX}] 内的整数，收到 ${String(seed)}`);
  }
  if (!Object.hasOwn(PALETTES, palette)) throw new Error(`未知调色板 ${JSON.stringify(palette)}`);
  for (const [name, value] of [["width", width], ["height", height]]) {
    if (!Number.isInteger(value) || value < 1 || value > DIM_MAX) {
      throw new Error(`${name} 必须是 1..${DIM_MAX} 的整数，收到 ${String(value)}`);
    }
  }
}

/** 从 LLM 原始输出提取 JSON：剥 markdown 栅栏、截取首尾大括号。 */
export function extractJSON(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "LLM 输出为空" };
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { ok: false, error: "输出中没有找到 JSON 对象（缺少 { }）" };
  }
  text = text.slice(start, end + 1);
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, error: `JSON 解析失败: ${e.message}` };
  }
}

/** schema 预验（ajv）。合法返回 null，否则返回错误信息数组。 */
export function schemaErrors(value) {
  const ok = validateSchema(value);
  if (ok) return null;
  return validateSchema.errors.map((e) => {
    const where = e.instancePath || "(根)";
    if (e.keyword === "additionalProperties") {
      return `${where}: 存在未定义的字段 "${e.params.additionalProperty}"`;
    }
    if (e.keyword === "oneOf") {
      return `${where}: 部件结构不合法（必须且只能提供 shape（fill 部件）或 segments+width（stroke 部件）其一）`;
    }
    return `${where}: ${e.message}`;
  });
}

/** 深校验（genart validateSkeleton）。合法返回干净骨架，非法抛错。 */
export function deepValidate(value) {
  return validateSkeleton(value);
}

/**
 * 文本 → 骨架 → 作品包。
 * @returns 成功 { ok:true, skeleton, pack, fingerprint, svg, rounds, attempts, meta }
 *          失败 { ok:false, attempts, meta }
 */
export async function textToSkeleton({
  text,
  provider,
  seed = 42,
  palette = "dorian",
  width = 800,
  height = 800,
  maxRounds = RETRY_TEMPERATURES.length,
} = {}) {
  assertText(text);
  assertGenerationParams({ seed, palette, width, height, maxRounds });
  if (!provider) throw new Error("必须提供 provider（createProvider 的产物）");
  const messages = [
    { role: "system", content: buildSystemPrompt() },
    { role: "user", content: text },
  ];
  const attempts = [];
  for (let round = 0; round < maxRounds; round++) {
    const temperature = RETRY_TEMPERATURES[Math.min(round, RETRY_TEMPERATURES.length - 1)];
    const raw = await provider.chat(messages, { temperature, responseFormat: "json" });

    const ex = extractJSON(raw);
    if (!ex.ok) {
      attempts.push({ round, temperature, ok: false, errors: [ex.error] });
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: buildRetryMessage([ex.error]) });
      continue;
    }

    let errors = schemaErrors(ex.value);
    if (errors) {
      attempts.push({ round, temperature, ok: false, errors });
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: buildRetryMessage(errors) });
      continue;
    }

    let clean;
    try {
      clean = deepValidate(ex.value);
    } catch (e) {
      errors = [e.message];
      attempts.push({ round, temperature, ok: false, errors });
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: buildRetryMessage(errors) });
      continue;
    }

    const pack = buildPackage({
      seed,
      algorithm: "skeleton-flat",
      params: { skeleton: clean, palette },
      render: { target: "svg", width, height },
    });
    const ir = generateIR(pack, pack.render);
    const svg = renderSVG(ir, pack.render);
    attempts.push({ round, temperature, ok: true });
    return {
      ok: true,
      skeleton: clean,
      pack,
      fingerprint: pack.fingerprint,
      svg,
      rounds: round + 1,
      attempts,
      meta: { prompt: PROMPT_VERSION, schema: SKELETON_SCHEMA_VERSION, palette, seed, width, height },
    };
  }
  return { ok: false, attempts, meta: { prompt: PROMPT_VERSION, schema: SKELETON_SCHEMA_VERSION } };
}

/**
 * 文本 → 多主体骨架 → combo 作品包（多主体 = 编排层 N 次单主体调用）。
 *
 * 流程：planSubjects（规划主体数与排布）→ 逐主体 textToSkeleton（各自全套校验+重试）
 *   → buildPackage(algorithm="skeleton-combo") → 作品包 + 指纹 + SVG。
 * 单主体时（subjects.length===1）退化为普通 textToSkeleton，不产生 combo 包。
 *
 * @returns 单主体 { ok:true, mode:"single", skeleton, pack, fingerprint, svg, rounds, attempts, meta }
 *          多主体 { ok:true, mode:"combo", skeletons, layout, subjects, pack, fingerprint, svg, perSubject, meta }
 *          规划失败 { ok:false, stage:"plan", attempts }
 *          某主体失败 { ok:false, stage:"semantic", failedSubject, perSubject, meta }
 *          combo 打包失败 { ok:false, stage:"combo", error, perSubject, meta }
 */
export async function textToSkeletons({
  text,
  provider,
  seed = 42,
  palette = "dorian",
  layout,
  width = 800,
  height = 800,
  maxRounds = RETRY_TEMPERATURES.length,
} = {}) {
  assertText(text);
  assertGenerationParams({ seed, palette, width, height, maxRounds });
  if (!provider) throw new Error("必须提供 provider（createProvider 的产物）");

  const plan = await planSubjects({ text, provider });
  if (!plan.ok) {
    return { ok: false, stage: "plan", attempts: plan.attempts, meta: { plan: PLAN_PROMPT_VERSION } };
  }

  const perSubject = [];
  const skeletons = [];
  let firstResult = null;
  for (let i = 0; i < plan.subjects.length; i++) {
    const r = await textToSkeleton({ text: plan.subjects[i], provider, seed, palette, width, height, maxRounds });
    perSubject.push({ index: i, subject: plan.subjects[i], ok: r.ok, rounds: r.ok ? r.rounds : undefined, attempts: r.attempts ?? [] });
    if (!r.ok) {
      return {
        ok: false,
        stage: "semantic",
        failedSubject: i,
        perSubject,
        meta: { plan: PLAN_PROMPT_VERSION, prompt: PROMPT_VERSION, schema: SKELETON_SCHEMA_VERSION },
      };
    }
    skeletons.push(r.skeleton);
    if (i === 0) firstResult = r;
  }

  if (skeletons.length === 1) {
    // 单主体：直接复用第 0 个主体的结果（skeleton-flat 路径，不产生 combo 包）
    return {
      ok: true,
      mode: "single",
      skeleton: firstResult.skeleton,
      pack: firstResult.pack,
      fingerprint: firstResult.fingerprint,
      svg: firstResult.svg,
      rounds: firstResult.rounds,
      totalRounds: firstResult.rounds,
      attempts: firstResult.attempts,
      subjects: plan.subjects,
      meta: { ...firstResult.meta, plan: PLAN_PROMPT_VERSION, planRounds: plan.rounds },
    };
  }

  const cleanLayout = layout ?? plan.layout ?? "row";
  let pack;
  let ir;
  let svg;
  try {
    pack = buildPackage({
      seed,
      algorithm: "skeleton-combo",
      params: { skeletons, palette, layout: cleanLayout },
      render: { target: "svg", width, height },
    });
    // 排布/渲染也可能因画布过小（width=1 时 cell≤0）或参数越界抛错；
    // 它们同属 combo 打包失败，必须在同一个 try 里，否则会逃逸
    // textToSkeletons 文档承诺的 {ok:false, stage:"combo"}。
    ir = generateComboIR(pack, pack.render);
    svg = renderSVG(ir, pack.render);
  } catch (e) {
    // 打包失败与「某个主体语义失败」是两回事：这里每个主体都已通过校验，
    // 出错的是 combo 参数（layout/palette/gap 越界）。原先复用 stage:"semantic"
    // + failedSubject:-1，CLI 会打印「主体 -1（"undefined"）未通过校验」并把
    // 真正原因（meta.comboError）藏起来——用户看到一条空报错。
    return {
      ok: false,
      stage: "combo",
      error: e.message,
      perSubject,
      meta: { plan: PLAN_PROMPT_VERSION, prompt: PROMPT_VERSION, schema: SKELETON_SCHEMA_VERSION, comboError: e.message },
    };
  }
  // combo 没有单一「本轮」：rounds 取各主体中最大轮数（CLI 的「N 轮通过校验」
  // 与 --max-rounds 口径一致），totalRounds 保留各主体轮数之和供遥测。
  // 以前 rounds 是求和，2 个主体各 1 轮会显示「2 轮」，--max-rounds 1 下看似超限。
  const rounds = perSubject.reduce((m, p) => Math.max(m, p.rounds ?? 0), 0);
  const totalRounds = perSubject.reduce((sum, p) => sum + (p.rounds ?? 0), 0);
  return {
    ok: true,
    mode: "combo",
    skeletons,
    layout: cleanLayout,
    subjects: plan.subjects,
    pack,
    fingerprint: pack.fingerprint,
    svg,
    perSubject,
    rounds,
    totalRounds,
    attempts: perSubject.map((p) => ({ subject: p.subject, attempts: p.attempts })),
    meta: {
      plan: PLAN_PROMPT_VERSION,
      planRounds: plan.rounds,
      prompt: PROMPT_VERSION,
      schema: SKELETON_SCHEMA_VERSION,
      palette,
      seed,
      width,
      height,
    },
  };
}
