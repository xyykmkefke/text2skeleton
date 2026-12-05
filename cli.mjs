#!/usr/bin/env node
/**
 * text2skeleton CLI（「可验证文生图」S3 语义层 MVP）：
 *
 *   node cli.mjs "画一只坐着的橘猫"
 *   node cli.mjs "一只戴圣诞帽的雪人" --seed 2026 --palette aubade --out output/runs
 *   T2S_PROVIDER=openai T2S_BASE_URL=... T2S_API_KEY=... T2S_MODEL=... node cli.mjs "..."
 *
 * 产出（<out>/<slug>-<seed>/ 目录）：skeleton.json（骨架）、art.json（作品包·含指纹）、
 * render.svg / render.png（图）、report.json（轮数与过程）。
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { createProvider } from "./src/llm.js";
import { textToSkeleton, textToSkeletons } from "./src/pipeline.js";
import { SKELETON_SCHEMA_VERSION, PALETTES } from "./src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 取一个数字型选项值。
 * 之前直接 `Number(argv[++i])`：缺值或写了非数字时得到 NaN，
 * --max-rounds 的 NaN 让重试循环一轮都不跑，合法描述被报成「0 轮仍未通过校验」；
 * 而 `--max-rounds --seed 99` 会把 --seed 当成值吃掉、99 掉进 positional 污染描述。
 */
function numValue(argv, i, flag) {
  const raw = argv[i + 1];
  if (raw === undefined) return { error: `${flag} 需要一个数值参数` };
  // 负数本身是合法数字（"-5"），不能只按「以 - 开头」判成缺值；
  // 真正的缺值形态是下一个 token 为选项名（"--seed"），Number 会得 NaN。
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return { error: raw.startsWith("-") ? `${flag} 需要一个数值参数` : `${flag} 的值不是数字: ${JSON.stringify(raw)}` };
  }
  return { value: n };
}

function parseArgs(argv) {
  const args = { positional: [] };
  const fail = (error) => {
    args.error = error;
    return args;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed" || a === "--max-rounds") {
      const { value, error } = numValue(argv, i, a);
      if (error) return fail(error);
      i++;
      if (a === "--seed") args.seed = value;
      else args.maxRounds = value;
    } else if (a === "--palette" || a === "--out" || a === "--provider" || a === "--layout") {
      const v = argv[i + 1];
      // 空串也是「没给值」：`--out ""` 以前会被 falsy 判断静默当默认值，
      // 产物悄悄落到仓库 output/runs。
      if (v === undefined || v === "" || v.startsWith("--")) return fail(`${a} 需要一个${v === "" ? "非空" : ""}参数值`);
      i++;
      if (a === "--palette") args.palette = v;
      else if (a === "--out") args.out = v;
      else if (a === "--provider") args.provider = v;
      else args.layout = v;
    } else if (a === "--combo") args.combo = true;
    else if (a === "--no-png") args.noPng = true;
    else if (a === "--help" || a === "-h") args.help = true;
    // 以 - 开头但未命中的 token 不能当描述：`--seed=7` 这类写法会静默失效，
    // 还会把 "--seed=7" 拼进真实 LLM 的描述文本。
    else if (a.startsWith("-")) return fail(`未知选项 ${a}（支持的选项见 --help）`);
    else args.positional.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
// 参数本身写错（缺值/非数字）优先于用法提示报出来，否则用户会盯着用法发呆
if (args.error) {
  console.error(`[text2skeleton] ${args.error}`);
  process.exit(1);
}
const text = args.positional.join(" ");
// 纯空白（空格/制表符/换行）与空串同等对待：走用法提示，不进入管线
if (args.help || text.trim() === "") {
  console.log(`用法: node cli.mjs "<绘画描述>" [选项]
选项:
  --seed <n>          随机种子（默认 42；只影响风格/配色，不影响形状）
  --palette <name>    dorian|nocturne|aubade|rhapsody|reverie（默认 dorian）
  --out <dir>         输出目录（默认 output/runs）
  --provider <kind>   mock|openai（默认 mock，或 env T2S_PROVIDER）
  --max-rounds <n>    LLM 重试上限（默认 3）
  --combo             多主体模式：规划器拆主体（1–4 个）→ 骨架数组 → skeleton-combo 并排渲染
  --layout <dir>      combo 排布 row|column（缺省由规划器决定）
  --no-png            只出 SVG，不出 PNG`);
  process.exit(args.help ? 0 : 1);
}

// 语义上不合法的数字不再静默改写：--seed -5 以前被悄悄换回 42，
// --max-rounds 0 则一轮不跑却报成「0 轮后仍未通过校验」，都让用户以为参数生效了。
// 上界与 buildPackage/spec 对齐（seed 32 位；max-rounds 上限 10 防真实端点被刷）。
if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0 || args.seed > 0xffffffff)) {
  console.error(`[text2skeleton] --seed 必须是 [0, 4294967295] 内的整数，收到 ${args.seed}`);
  process.exit(1);
}
if (args.maxRounds !== undefined && (!Number.isInteger(args.maxRounds) || args.maxRounds < 1 || args.maxRounds > 10)) {
  console.error(`[text2skeleton] --max-rounds 必须是 1..10 的整数，收到 ${args.maxRounds}`);
  process.exit(1);
}
const seed = args.seed ?? 42;
const palette = args.palette ?? "dorian";
// 非法调色板名会一路走到 genart validateParams 抛错，CLI 打出整段栈（指向
// genart-runtime 内部文件），用户看不出是自己参数写错了。在入口按合法表挡住。
if (!Object.hasOwn(PALETTES, palette)) {
  console.error(`[text2skeleton] 未知调色板 ${JSON.stringify(palette)}，可选: ${Object.keys(PALETTES).join("|")}`);
  process.exit(1);
}
// --out 就是「输出目录」本身（帮助文本与 README 示例都这么写）；以前再拼一层
// "runs"，`--out output/runs` 会写到 output/runs/runs/，与文档不符。
const outDir = args.out ? resolve(args.out) : join(HERE, "output", "runs");
// --out 指向已存在的文件时，mkdirSync 会抛原始 ENOTDIR 栈，用户看不出是自己参数写错。
// 在入口挡掉（此时还没调用 LLM，不浪费一次真实请求）。
if (args.out && existsSync(outDir)) {
  let isDir = false;
  try {
    isDir = statSync(outDir).isDirectory();
  } catch {
    /* 交给后续 mkdir 报错 */
  }
  if (!isDir) {
    console.error(`[text2skeleton] --out 必须是一个目录，收到 ${JSON.stringify(args.out)}（该路径已存在且不是目录）`);
    process.exit(1);
  }
}
// --layout 只对 combo 有意义：单主体路径根本不会用到它，静默忽略会让用户
// 以为排布已生效。显式提示比悄悄无效更可诊断。
if (args.layout !== undefined && !args.combo) {
  console.error("[text2skeleton] --layout 仅在 --combo 多主体模式下生效，请加 --combo 或去掉 --layout");
  process.exit(1);
}
// provider kind 也在入口校验：非法值交给 createProvider 会先打出 llm.js 的栈，
// 用户看到的首行不是「未知 provider kind」。错误文案与 palette/seed 同口径。
const providerKind = args.provider ?? process.env.T2S_PROVIDER ?? "mock";
if (providerKind !== "mock" && providerKind !== "openai") {
  console.error(`[text2skeleton] 未知 provider ${JSON.stringify(providerKind)}，可选: mock|openai`);
  process.exit(1);
}
const provider = createProvider({ kind: providerKind });

console.log(`[text2skeleton] schema=${SKELETON_SCHEMA_VERSION} provider=${provider.kind} seed=${seed} palette=${palette}`);
console.log(`[text2skeleton] 描述: ${text}`);

const result = await (args.combo
  ? textToSkeletons({ text, provider, seed, palette, layout: args.layout, maxRounds: args.maxRounds })
  : textToSkeleton({ text, provider, seed, palette, maxRounds: args.maxRounds }));

if (!result.ok) {
  if (result.stage === "plan") {
    console.error(`[text2skeleton] 主体规划 ${result.attempts?.length ?? 0} 轮后仍未通过校验：`);
    for (const a of result.attempts ?? []) {
      console.error(`  第 ${a.round + 1} 轮: ${(a.errors ?? []).slice(0, 4).join(" | ")}`);
    }
  } else if (result.stage === "combo") {
    console.error(`[text2skeleton] 多主体排布失败：${result.error}`);
  } else if (result.stage === "semantic" && result.perSubject) {
    console.error(`[text2skeleton] 主体 ${result.failedSubject}（"${result.perSubject[result.failedSubject]?.subject}"）未通过校验：`);
    const bad = result.perSubject[result.failedSubject];
    for (const a of bad?.attempts ?? []) {
      console.error(`  第 ${a.round + 1} 轮 (t=${a.temperature}): ${(a.errors ?? []).slice(0, 4).join(" | ")}`);
    }
  } else {
    console.error(`[text2skeleton] ${result.attempts.length} 轮后仍未通过校验：`);
    for (const a of result.attempts) {
      console.error(`  第 ${a.round + 1} 轮 (t=${a.temperature}): ${a.errors.slice(0, 4).join(" | ")}`);
    }
  }
  process.exit(2);
}

const slug = `t2s-${Date.now()}-${seed}`;
const runDir = join(outDir, slug);
try {
  mkdirSync(runDir, { recursive: true });
  if (result.mode === "combo") {
    writeFileSync(join(runDir, "skeletons.json"), JSON.stringify({ layout: result.layout, subjects: result.subjects, skeletons: result.skeletons }, null, 2));
  } else {
    writeFileSync(join(runDir, "skeleton.json"), JSON.stringify(result.skeleton, null, 2));
  }
  writeFileSync(join(runDir, "art.json"), JSON.stringify(result.pack, null, 2));
  writeFileSync(join(runDir, "render.svg"), result.svg);
  if (!args.noPng) {
    const png = new Resvg(result.svg, { fitTo: { mode: "width", value: result.meta.width } }).render().asPng();
    writeFileSync(join(runDir, "render.png"), png);
  }
  writeFileSync(
    join(runDir, "report.json"),
    JSON.stringify({ text, ok: true, rounds: result.rounds, totalRounds: result.totalRounds, attempts: result.attempts, ...result.meta }, null, 2)
  );
} catch (e) {
  // 写到一半失败（磁盘满/权限/同名占位）时，原先会留下缺 png/report 的半成品
  // run 目录并抛裸栈。这里清掉本轮目录并给出可诊断的错误。
  try {
    rmSync(runDir, { recursive: true, force: true });
  } catch {
    /* 清理失败不掩盖原始错误 */
  }
  console.error(`[text2skeleton] 写入产物失败，已清理半成品目录 ${runDir}: ${e.message}`);
  process.exit(1);
}

console.log(`[text2skeleton] ✓ ${result.rounds} 轮通过校验（mode=${result.mode ?? "single"}）`);
if (result.mode === "combo") {
  console.log(`[text2skeleton] 主体 ${result.skeletons.length} 个，layout=${result.layout}: ${result.subjects.join(" / ")}`);
  console.log(`[text2skeleton] 各主体部件数: ${result.skeletons.map((s) => s.parts.length).join(" / ")}`);
} else {
  console.log(`[text2skeleton] 部件数: ${result.skeleton.parts.length}`);
}
console.log(`[text2skeleton] 指纹: ${result.fingerprint}`);
console.log(`[text2skeleton] 产物: ${runDir}`);
