// 骨架 schema 一致性测试 · P0-3 漂移防护
//
// 两份独立定义：
//   结构层 A = text2skeleton/src/schema.json（draft-07，ajv；pipeline.js:20-22 编译）
//   数值层 B = genart-runtime/src/skeleton.js 的 validateSkeleton（pipeline.js:100-102 调用）
// 目标：同一批骨架两边结论一致；反例覆盖未知字段 / 坐标越界 / 重复 id；
//       任一侧单独改 role 枚举、坐标界、id 唯一性、additionalProperties，本测试应变红。
//
// 相对路径按 test/ 解析：../src/genart.js、../src/schema.json、../fixtures/、../examples/e2e/。
// ajv 由 text2skeleton/node_modules 提供（Node 向上解析，与 pipeline.js 同源）。

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import Ajv from "ajv";
import { validateSkeleton, FILL_ROLES, STROKE_ROLES } from "../src/genart.js";

const schema = JSON.parse(readFileSync(new URL("../src/schema.json", import.meta.url), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validateSchema = ajv.compile(schema);

const ajvAccepts = (o) => validateSchema(o) === true;
const genartAccepts = (o) => {
  try {
    validateSkeleton(o);
    return true;
  } catch {
    return false;
  }
};

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const listJson = (dirRel) =>
  readdirSync(new URL(dirRel, import.meta.url))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => dirRel + f);
const nameOf = (rel) => rel.split("/").pop();
const clone = (o) => JSON.parse(JSON.stringify(o));

const FIXTURES = listJson("../fixtures/");
const E2E = listJson("../examples/e2e/");
const MUSHROOM = "../fixtures/mushroom.json";
const CHRISTMAS = "../examples/e2e/christmas-tree.json";

function assertBothAccept(obj, label) {
  const a = ajvAccepts(obj);
  const g = genartAccepts(obj);
  assert.equal(a, g, `${label}: 两边结论应一致（ajv=${a}, genart=${g}）`);
  assert.equal(a, true, `${label}: 应被接受，实际被拒`);
}

// ---------- 正例：fixtures 与 e2e 骨架两边都接受 ----------
describe("正例 · fixtures 与 e2e 骨架两边都接受", () => {
  for (const rel of FIXTURES) {
    test(`fixtures/${nameOf(rel)}`, () => assertBothAccept(readJson(rel), rel));
  }
  for (const rel of E2E) {
    test(`e2e/${nameOf(rel)}（剥离 description 后的纯骨架）`, () => {
      const obj = readJson(rel);
      delete obj.description;
      assertBothAccept(obj, `${rel} [stripped]`);
    });
  }
});

describe("e2e 原样（含 description）：两边应一致拒绝", () => {
  for (const rel of E2E) {
    test(nameOf(rel), () => {
      const obj = readJson(rel);
      if (!("description" in obj)) return;
      assert.equal(ajvAccepts(obj), false, "schema: 顶层 additionalProperties:false 拒绝 description");
      assert.equal(genartAccepts(obj), false, "genart: 顶层白名单仅 canvas/parts，拒绝 description");
    });
  }
});

// ---------- 反例 1：未知字段（两边应一致拒绝） ----------
describe("反例 · 未知字段：两边应一致拒绝", () => {
  test("顶层未定义字段 __extra", () => {
    const obj = clone(readJson(MUSHROOM));
    obj.__extra = 1;
    assert.equal(ajvAccepts(obj), false, "schema.json 应拒绝顶层未知字段");
    assert.equal(genartAccepts(obj), false, "genart 应拒绝顶层未知字段");
  });
  test("部件未定义字段 foo", () => {
    const obj = clone(readJson(MUSHROOM));
    obj.parts.find((p) => Array.isArray(p.segments)).foo = 1;
    assert.equal(ajvAccepts(obj), false, "schema.json 应拒绝部件未知字段");
    assert.equal(genartAccepts(obj), false, "genart 应拒绝部件未知字段");
  });
});

// ---------- 反例 2：坐标越界 ----------
// 当前行为：schema.json 只约束 type:number，不做 canvas 范围校验 → 放行；
// genart validateSkeleton 做界内校验 → 拒绝。下面把不一致显式固化，供决定以哪边为准。
describe("反例 · 坐标越界：当前 schema.json 放行 / genart 拒绝（漂移点）", () => {
  test("ellipse 圆心 cx 越界", () => {
    const obj = clone(readJson(MUSHROOM));
    obj.parts.find((p) => p.shape && p.shape.type === "ellipse").shape.cx = 5000;
    assert.equal(ajvAccepts(obj), true, "漂移: schema.json 当前放行越界坐标 cx=5000");
    assert.equal(genartAccepts(obj), false, "genart 拒绝越界坐标");
  });
  test("ellipse 外接圆越界（cx 界内但 cx+rx 出界）", () => {
    const obj = clone(readJson(MUSHROOM));
    const s = obj.parts.find((p) => p.shape && p.shape.type === "ellipse").shape;
    s.cx = 790;
    s.rx = 50;
    s.ry = 50;
    assert.equal(ajvAccepts(obj), true, "漂移: schema.json 不校验外接圆范围，放行");
    assert.equal(genartAccepts(obj), false, "genart 校验外接圆 max(rx,ry) 越界并拒绝");
  });
  test("polygon 顶点越界", () => {
    const obj = clone(readJson(CHRISTMAS));
    delete obj.description;
    obj.parts.find((p) => p.shape && p.shape.type === "polygon").shape.points[0].x = 5000;
    assert.equal(ajvAccepts(obj), true, "漂移: schema.json 不校验 polygon 顶点范围，放行");
    assert.equal(genartAccepts(obj), false, "genart 拒绝越界顶点");
  });
  test("stroke segment 坐标越界", () => {
    const obj = clone(readJson(MUSHROOM));
    const p = obj.parts.find((x) => Array.isArray(x.segments));
    p.segments[0].x = 5000;
    assert.equal(ajvAccepts(obj), true, "漂移: schema.json 不校验 segment 坐标范围，放行");
    assert.equal(genartAccepts(obj), false, "genart 拒绝越界 segment");
  });
});

// ---------- 反例 3：重复 id ----------
// 当前行为：schema.json(draft-07) 无法表达"数组内某属性唯一" → 放行；
// genart validateSkeleton 用 Set 去重 → 拒绝。显式固化这一不一致。
describe("反例 · 重复 id：当前 schema.json 放行 / genart 拒绝（漂移点）", () => {
  test("两个部件使用相同 id", () => {
    const obj = clone(readJson(MUSHROOM));
    obj.parts[1].id = obj.parts[0].id;
    assert.equal(ajvAccepts(obj), true, "漂移: schema.json 无 id 唯一性约束，放行重复 id");
    assert.equal(genartAccepts(obj), false, "genart 用 Set 去重，拒绝重复 id");
  });
});

// ---------- 次要漂移：结构层更严 ----------
// 反方向：schema.json 的分支 additionalProperties:false 比 genart 的字段白名单更严。
describe("次要漂移 · schema.json 更严 / genart 放行", () => {
  test("fill 部件额外携带 width", () => {
    const obj = clone(readJson(MUSHROOM));
    obj.parts.find((p) => p.shape && p.shape.type === "ellipse").width = 10;
    assert.equal(ajvAccepts(obj), false, "schema: fill 分支 additionalProperties:false 拒绝多余 width");
    assert.equal(genartAccepts(obj), true, "genart: 部件字段白名单含 width，fill 分支静默丢弃");
  });
  test("ellipse 形状额外携带跨类型字段 points", () => {
    const obj = clone(readJson(MUSHROOM));
    const s = obj.parts.find((p) => p.shape && p.shape.type === "ellipse").shape;
    s.points = [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }];
    assert.equal(ajvAccepts(obj), false, "schema: ellipse 分支 additionalProperties:false 拒绝 points");
    assert.equal(genartAccepts(obj), true, "genart: shape 字段白名单是全类型并集，放行 points");
  });
});

// ---------- 真源绑定：枚举 / 画布界 ----------
describe("真源绑定 · role 枚举与 canvas 界（任一侧漂移即红）", () => {
  const oneOf = schema.definitions.part.oneOf;
  const fillBranch = oneOf.find((b) => b.properties && b.properties.shape);
  const strokeBranch = oneOf.find((b) => b.properties && b.properties.segments);

  test("fill role 枚举 == genart FILL_ROLES", () => {
    assert.deepEqual([...fillBranch.properties.role.enum].sort(), [...FILL_ROLES].sort());
  });
  test("stroke role 枚举 == genart STROKE_ROLES", () => {
    assert.deepEqual([...strokeBranch.properties.role.enum].sort(), [...STROKE_ROLES].sort());
  });
  test("canvas 结构层界为 100..4096 整数", () => {
    const c = schema.properties.canvas.properties;
    assert.equal(c.width.minimum, 100);
    assert.equal(c.width.maximum, 4096);
    assert.equal(c.height.minimum, 100);
    assert.equal(c.height.maximum, 4096);
  });
  test("canvas 数值层边界与结构层一致（100/4096 收，99/4097 拒）", () => {
    const skel = (w) => ({
      canvas: { width: w, height: 800 },
      parts: [{ id: "a", role: "body", shape: { type: "ellipse", cx: 50, cy: 50, rx: 10, ry: 10 } }],
    });
    assert.equal(ajvAccepts(skel(100)), true);
    assert.equal(genartAccepts(skel(100)), true);
    assert.equal(ajvAccepts(skel(4096)), true);
    assert.equal(genartAccepts(skel(4096)), true);
    assert.equal(ajvAccepts(skel(99)), false);
    assert.equal(genartAccepts(skel(99)), false);
    assert.equal(ajvAccepts(skel(4097)), false);
    assert.equal(genartAccepts(skel(4097)), false);
  });
});