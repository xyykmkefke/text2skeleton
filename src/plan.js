/**
 * 多主体规划器（text→combo 打通的第一跳）。
 *
 * 设计原则：**多主体 = 编排层 N 次单主体调用**，绝不让 LLM 在共享画布上一次画多主体——
 * prompt-v2 的 8×8 网格估算法以「单主体居中构图」为前提，多主体同画布必然出界/重叠。
 * 本模块只回答两件事：画几个主体（1–4）、怎么排（row/column），每个主体拆成
 * **自包含**的单主体描述后，逐个走 textToSkeleton 的全套校验（schema + 深校验 + 重试）。
 */

export const PLAN_PROMPT_VERSION = "plan-v1";
export const MAX_SUBJECTS = 4;

export function buildPlanSystemPrompt() {
  return `你是多主体绘画规划器：判断用户的绘画描述需要画几个**独立主体**（1–${MAX_SUBJECTS} 个），并决定排布方向。

# 输出格式（硬性）
只输出一个 JSON 对象，不要 markdown、不要解释：
{ "layout": "row" | "column", "subjects": ["主体绘画描述", ...] }

# 规则
1. subjects 长度 1–${MAX_SUBJECTS}：
   - 单主体（一个角色/一个物体/一个场景）→ subjects 长度为 1，原样保留用户描述的核心内容；
   - 多主体 → 拆成 N 条**各自完整**的单主体描述，每条 ≤40 字。
2. 拆分后的描述必须自包含：不得出现「左边的」「另一只」「旁边」等相对指代（每个主体在自己的画布上独立绘制，互相看不见对方）。
3. 不要虚构描述里没有的主体；不要把同一个主体的部件拆成两个主体（帽子属于戴帽子的人，不算独立主体）。
4. layout：row=左右并排（默认，适合角色并排、大小对比）；column=上下排列（适合天空+地面、堆叠场景、倒影）。
5. 用户没明确说排布方向时用 row。

# 示例
输入「画一只猫和一只戴帽子的雪人」→ {"layout":"row","subjects":["一只坐着的橘猫","一个戴帽子的雪人"]}
输入「天空中有太阳，地上有一座房子」→ {"layout":"column","subjects":["一轮太阳","一座小房子"]}
输入「画一只坐着的橘猫」→ {"layout":"row","subjects":["一只坐着的橘猫"]}`;
}

/** 规划输出结构校验。合法返回 null，否则错误信息数组。 */
export function planErrors(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["规划输出必须是 JSON 对象"];
  const errs = [];
  const keys = Object.keys(value);
  const unknown = keys.filter((k) => !["layout", "subjects"].includes(k));
  if (unknown.length > 0) errs.push(`存在未定义的字段: ${unknown.join(", ")}`);
  if (value.layout !== "row" && value.layout !== "column") errs.push(`layout 必须是 "row" 或 "column"，收到 ${JSON.stringify(value.layout)}`);
  if (!Array.isArray(value.subjects)) errs.push("subjects 必须是字符串数组");
  else {
    if (value.subjects.length < 1 || value.subjects.length > MAX_SUBJECTS) {
      errs.push(`subjects 长度必须在 1–${MAX_SUBJECTS}，收到 ${value.subjects.length}`);
    }
    value.subjects.forEach((s, i) => {
      if (typeof s !== "string" || s.trim() === "") errs.push(`subjects[${i}] 必须是非空字符串`);
      else if (s.length > 80) errs.push(`subjects[${i}] 超过 80 字（拆分后的单主体描述应精炼）`);
    });
  }
  return errs.length > 0 ? errs : null;
}

/**
 * 文本 → 主体规划（≤2 轮，温度收紧）。
 * @returns {ok:true, layout, subjects, rounds, attempts} 或 {ok:false, attempts}
 */
export async function planSubjects({ text, provider, maxRounds = 2 } = {}) {
  if (typeof text !== "string" || text.trim() === "") throw new Error("text 必须是非空字符串");
  // 与 pipeline 同口径：非法轮数会让循环一轮不跑并返回 {ok:false, attempts:[]}，
  // 调用方只能看到「主体规划 0 轮后仍未通过校验：」这种没有原因的空报错。
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error(`maxRounds 必须是 ≥1 的整数，收到 ${String(maxRounds)}`);
  }
  if (!provider) throw new Error("必须提供 provider（createProvider 的产物）");
  const messages = [
    { role: "system", content: buildPlanSystemPrompt() },
    { role: "user", content: text },
  ];
  const TEMPS = [0.3, 0.1];
  const attempts = [];
  for (let round = 0; round < Math.min(maxRounds, TEMPS.length); round++) {
    const temperature = TEMPS[round];
    const raw = await provider.chat(messages, { temperature, responseFormat: "json" });
    // 复用管线层的 JSON 提取（栅栏剥离/大括号截取）
    const { extractJSON } = await import("./pipeline.js");
    const ex = extractJSON(raw);
    if (!ex.ok) {
      attempts.push({ round, ok: false, errors: [ex.error] });
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `你上一次的输出无法解析（${ex.error}），请修正后重新只输出一个 JSON 对象。` });
      continue;
    }
    const errs = planErrors(ex.value);
    if (errs) {
      attempts.push({ round, ok: false, errors: errs });
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `你上一次的规划有如下错误，请修正后重新输出完整的规划 JSON：\n- ${errs.join("\n- ")}` });
      continue;
    }
    attempts.push({ round, ok: true });
    return { ok: true, layout: ex.value.layout, subjects: ex.value.subjects.map((s) => s.trim()), rounds: round + 1, attempts };
  }
  return { ok: false, attempts };
}
