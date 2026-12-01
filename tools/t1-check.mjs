/**
 * T1 联调验收（「可验证文生图」S3 / text2skeleton）：
 * 骨架样例 ≥5 个全部通过 genart validateSkeleton + buildPackage，
 * 渲染 SVG → PNG 供人眼核验（生存规则：渲染 → 看图 → 修）。
 *
 * 用法: node tools/t1-check.mjs
 */
import { readFileSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { validateSkeleton, buildPackage, verifyPackage, generateIR, renderSVG } from "../src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

// —— 装载全部骨架样例（本仓库 fixtures + genart examples）——
const fixturesDir = join(ROOT, "fixtures");
const genartDir = join(ROOT, "..", "genart-runtime", "examples", "skeletons");
const skeletons = [];
for (const dir of [fixturesDir, genartDir]) {
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    skeletons.push({ name: f.replace(/\.json$/, ""), json: JSON.parse(readFileSync(join(dir, f), "utf8")), from: dir === fixturesDir ? "fixtures" : "genart" });
  }
}

// —— 矩阵：每个骨架过校验 + 至少 2 个 (seed, palette) 组合出图 ——
const matrix = [
  { seed: 42, palette: "dorian" },
  { seed: 2026, palette: "aubade" },
];

const outDir = join(ROOT, "output", "t1");
mkdirSync(outDir, { recursive: true });

let pass = 0, fail = 0;
const failures = [];
const rendered = [];

for (const sk of skeletons) {
  let clean;
  try {
    clean = validateSkeleton(sk.json);
  } catch (e) {
    fail++; failures.push(`${sk.name}: 校验失败 → ${e.message}`);
    continue;
  }
  for (const { seed, palette } of matrix) {
    try {
      const pack = buildPackage({
        seed,
        algorithm: "skeleton-flat",
        params: { skeleton: clean, palette },
        render: { target: "svg", width: 800, height: 800 },
      });
      const vp = verifyPackage(pack);
      if (!vp.ok) throw new Error(`指纹复核失败: ${vp.errors.join("; ")}`);
      const ir = generateIR(pack, pack.render);
      const svg = renderSVG(ir, pack.render);
      const pngName = `t1-${sk.name}-${seed}-${palette}.png`;
      const png = new Resvg(svg, { fitTo: { mode: "width", value: 800 } }).render().asPng();
      writeFileSync(join(outDir, pngName), png);
      const svgName = `t1-${sk.name}-${seed}-${palette}.svg`;
      writeFileSync(join(outDir, svgName), svg);
      pass++;
      rendered.push(pngName);
    } catch (e) {
      fail++; failures.push(`${sk.name} (${seed}/${palette}): ${e.message}`);
    }
  }
}

console.log(`T1 联调: ${skeletons.length} 个骨架样例, ${pass} 个组合通过, ${fail} 失败`);
for (const f of failures) console.log(`  ✗ ${f}`);
if (fail > 0) process.exit(1);
console.log(`产物: ${outDir}`);
