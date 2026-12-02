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
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { createProvider } from "./src/llm.js";
import { textToSkeleton, textToSkeletons } from "./src/pipeline.js";
import { SKELETON_SCHEMA_VERSION } from "./src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed") args.seed = Number(argv[++i]);
    else if (a === "--palette") args.palette = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--provider") args.provider = argv[++i];
    else if (a === "--max-rounds") args.maxRounds = Number(argv[++i]);
    else if (a === "--combo") args.combo = true;
    else if (a === "--layout") args.layout = argv[++i];
    else if (a === "--no-png") args.noPng = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else args.positional.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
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

const seed = Number.isInteger(args.seed) && args.seed >= 0 ? args.seed : 42;
const palette = args.palette ?? "dorian";
const outDir = args.out ? resolve(args.out, "runs") : join(HERE, "output", "runs");
const provider = createProvider(args.provider ? { kind: args.provider } : {});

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
  JSON.stringify({ text, ok: true, rounds: result.rounds, attempts: result.attempts, ...result.meta }, null, 2)
);

console.log(`[text2skeleton] ✓ ${result.rounds} 轮通过校验（mode=${result.mode ?? "single"}）`);
if (result.mode === "combo") {
  console.log(`[text2skeleton] 主体 ${result.skeletons.length} 个，layout=${result.layout}: ${result.subjects.join(" / ")}`);
  console.log(`[text2skeleton] 各主体部件数: ${result.skeletons.map((s) => s.parts.length).join(" / ")}`);
} else {
  console.log(`[text2skeleton] 部件数: ${result.skeleton.parts.length}`);
}
console.log(`[text2skeleton] 指纹: ${result.fingerprint}`);
console.log(`[text2skeleton] 产物: ${runDir}`);
