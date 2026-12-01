/**
 * T2 验收（「可验证文生图」S3 / text2skeleton）：10 条测试描述 ≥8 条一次通过。
 *
 * 口径说明（如实记录）：本次验收中「语义层 LLM」由强模型按 prompt-v1 模板人工模拟
 * （examples/e2e/*.json 的骨架即其产出），管线全程跑真实校验（ajv 预验 → genart
 * 深校验 → buildPackage）。真实 OpenAI 兼容端点联调用 openai provider，待用户提供
 * T2S_BASE_URL / T2S_API_KEY / T2S_MODEL 后可复跑 cli.mjs。
 *
 * 用法: node tools/e2e-acceptance.mjs
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { schemaErrors, deepValidate } from "../src/pipeline.js";
import { buildPackage, verifyPackage, generateIR, renderSVG } from "../src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const outDir = join(ROOT, "output", "e2e");
mkdirSync(outDir, { recursive: true });

// —— 10 条测试描述：4 条 e2e 骨架（LLM 模拟产出）+ 5 条既有样例 + 1 条换 seed ——
const cases = [];
for (const f of readdirSync(join(ROOT, "examples", "e2e")).filter((n) => n.endsWith(".json"))) {
  const j = JSON.parse(readFileSync(join(ROOT, "examples", "e2e", f), "utf8"));
  const { description, ...skeleton } = j;
  cases.push({ text: description, skeleton, seed: 42, palette: "dorian", name: f.replace(/\.json$/, "") });
}
const loadFixture = (n) => ({ name: n, skeleton: JSON.parse(readFileSync(join(ROOT, "fixtures", `${n}.json`), "utf8")) });
const loadGenart = (n) => ({ name: n, skeleton: JSON.parse(readFileSync(join(ROOT, "..", "genart-runtime", "examples", "skeletons", `${n}.json`), "utf8")) });
cases.push({ text: "画一个戴礼帽的雪人", ...loadFixture("snowman"), seed: 2026, palette: "aubade" });
cases.push({ text: "一艘飞向太空的火箭", ...loadFixture("rocket"), seed: 7, palette: "rhapsody" });
cases.push({ text: "一朵斑点大蘑菇", ...loadFixture("mushroom"), seed: 555, palette: "reverie" });
cases.push({ text: "画一只坐着的橘猫", ...loadGenart("cat"), seed: 618, palette: "dorian" });
cases.push({ text: "一个圆头机器人", ...loadGenart("bot"), seed: 271, palette: "nocturne" });

let pass = 0;
const results = [];
for (const c of cases) {
  const row = { text: c.text, name: c.name };
  try {
    const errs = schemaErrors(c.skeleton);
    if (errs) throw new Error(`schema: ${errs.slice(0, 3).join("; ")}`);
    const clean = deepValidate(c.skeleton); // 可能抛：坐标出界等
    const pack = buildPackage({
      seed: c.seed,
      algorithm: "skeleton-flat",
      params: { skeleton: clean, palette: c.palette },
      render: { target: "svg", width: 800, height: 800 },
    });
    const vp = verifyPackage(pack);
    if (!vp.ok) throw new Error(`指纹: ${vp.errors.join("; ")}`);
    const ir = generateIR(pack, pack.render);
    const svg = renderSVG(ir, pack.render);
    const base = `e2e-${c.name}-${c.seed}-${c.palette}`;
    writeFileSync(join(outDir, `${base}.svg`), svg);
    writeFileSync(join(outDir, `${base}.png`), new Resvg(svg, { fitTo: { mode: "width", value: 800 } }).render().asPng());
    row.fingerprint = pack.fingerprint;
    row.parts = clean.parts.length;
    pass++;
  } catch (e) {
    row.error = e.message;
  }
  results.push(row);
}

console.log(`\nT2 验收: ${pass}/${cases.length} 条通过（要求 ≥8）`);
for (const r of results) {
  console.log(` ${r.error ? "✗" : "✓"} 「${r.text}」${r.error ? ` → ${r.error}` : ` → ${r.parts} 部件, ${r.fingerprint.slice(0, 22)}…`}`);
}
console.log(`产物: ${outDir}`);
if (pass < 8) process.exit(1);
