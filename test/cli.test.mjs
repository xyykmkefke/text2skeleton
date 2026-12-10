/**
 * CLI 参数解析测试（cli.mjs）。
 *
 * 覆盖此前三类「参数写错却看不出是在哪错」的行为：
 * - --max-rounds 缺值/非数字 → Number() 得 NaN → 重试循环 0 轮 → 合法描述被报成
 *   「0 轮后仍未通过校验」；
 * - --max-rounds --seed 99 → --seed 被当成值吃掉、99 落进 positional 污染描述；
 * - --seed -5 / --max-rounds 0 被静默改写，用户以为参数生效了；
 * - 非法调色板名一路走到 genart 内部抛错，CLI 打出整段栈。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");

function run(args, extraEnv = {}) {
  // 隔离环境：cli.mjs 的 createProvider({}) 会读 T2S_*，继承外部 env 会让测试
  // 改打真实端点（T2S_PROVIDER=openai）或直接失败。强制 mock 并清掉其余变量。
  const { T2S_PROVIDER, T2S_BASE_URL, T2S_API_KEY, T2S_MODEL, T2S_HEADERS, ...rest } = process.env;
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...rest, T2S_PROVIDER: "mock", ...extraEnv },
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

test("CLI: --max-rounds 缺值 → 报缺值并以 1 退出（不是 0 轮校验失败）", () => {
  const r = run(["画一个雪人", "--max-rounds", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--max-rounds 需要一个数值参数/);
  assert.doesNotMatch(r.out + r.err, /0 轮后仍未通过校验/);
});

test("CLI: --max-rounds 非数字 → 报非数字并以 1 退出", () => {
  const r = run(["画一个雪人", "--max-rounds", "abc", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--max-rounds 的值不是数字/);
});

test("CLI: --max-rounds 后面跟另一个选项时不吞掉它（描述不被污染）", () => {
  const r = run(["画一个雪人", "--max-rounds", "--seed", "99", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--max-rounds 需要一个数值参数/);
  // 解析在进入管线前就失败，stdout 必须为空；若 99 被吞进 positional，
  // 会打印「描述: 画一个雪人 99」并尝试出图。
  assert.equal(r.out, "");
});

test("CLI: --seed 负数不再静默改回 42，而是明确拒绝", () => {
  const r = run(["画一个雪人", "--seed", "-5", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--seed 必须是 \[0, 4294967295\]/);
});

test("CLI: --max-rounds 0 明确拒绝（原先一轮不跑却报校验失败）", () => {
  const r = run(["画一个雪人", "--max-rounds", "0", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--max-rounds 必须是 1\.\.10/);
});

test("CLI: --max-rounds 超上限与 --seed 超 32 位都被入口挡住", () => {
  const rounds = run(["画一个雪人", "--max-rounds", "11", "--no-png"]);
  assert.equal(rounds.code, 1);
  assert.match(rounds.err, /--max-rounds 必须是 1\.\.10/);
  assert.doesNotMatch(rounds.err, /at .*pipeline\.js/);

  const seed = run(["画一个雪人", "--seed", "4294967296", "--no-png"]);
  assert.equal(seed.code, 1);
  assert.match(seed.err, /--seed 必须是 \[0, 4294967295\]/);
  assert.doesNotMatch(seed.err, /at .*pipeline\.js/);
});

test("CLI: 未知调色板在入口挡住，不打出 genart 内部栈", () => {
  const r = run(["画一个雪人", "--palette", "bogus", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /未知调色板 "bogus"/);
  assert.match(r.err, /dorian\|nocturne/);
  assert.doesNotMatch(r.err, /skeleton-flat\.js/);
});

test("CLI: 合法参数仍正常出图（回归）", () => {
  // 写进临时目录：以前不给 --out 会落在仓库 output/runs，测试跑多少轮就堆多少。
  const dir = mkdtempSync(join(tmpdir(), "t2s-ok-"));
  try {
    const r = run(["画一个雪人", "--seed", "7", "--palette", "aubade", "--max-rounds", "2", "--out", dir, "--no-png"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /✓ \d+ 轮通过校验/);
    assert.match(r.out, /指纹: sha256:/);
    assert.equal(readdirSync(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: 未知选项（如 --seed=7）明确报错，不再静默拼进描述", () => {
  const dir = mkdtempSync(join(tmpdir(), "t2s-unknown-"));
  try {
    const r = run(["画猫", "--seed=7", "--out", dir, "--no-png"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /未知选项 --seed=7/);
    assert.equal(r.out, "");
    assert.equal(readdirSync(dir).length, 0, "不应进入管线/写出产物");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --layout 不带 --combo 时明确报错，不再静默忽略", () => {
  const r = run(["雪人", "--layout", "row", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--layout 仅在 --combo 多主体模式下生效/);
  assert.equal(r.out, "");
});

test("CLI: --out 空串被拒绝，不再静默落到仓库 output/runs", () => {
  const r = run(["雪人", "--out", "", "--no-png"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--out 需要一个非空参数值/);
  assert.equal(r.out, "");
});

test("CLI: 非法 --provider / T2S_PROVIDER 在入口明确报错，首行不是 llm.js 栈", () => {
  const viaFlag = run(["画猫", "--provider", "bogus", "--no-png"]);
  assert.equal(viaFlag.code, 1);
  assert.match(viaFlag.err, /未知 provider "bogus"，可选: mock\|openai/);
  assert.match(viaFlag.err.split("\n")[0], /未知 provider/, "首行就该是可读文案");
  assert.doesNotMatch(viaFlag.err, /at createProvider|llm\.js:/);

  const viaEnv = run(["画猫", "--no-png"], { T2S_PROVIDER: "bogus" });
  assert.equal(viaEnv.code, 1);
  assert.match(viaEnv.err.split("\n")[0], /未知 provider "bogus"/);
});

test("CLI: --out 指向已存在文件 → 明确报错且不进管线（不抛 ENOTDIR 栈）", () => {
  const dir = mkdtempSync(join(tmpdir(), "t2s-outfile-"));
  const asFile = join(dir, "not-a-dir");
  writeFileSync(asFile, "x");
  try {
    const r = run(["画一个雪人", "--out", asFile, "--no-png"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /--out 必须是一个目录/);
    assert.doesNotMatch(r.err, /mkdirSync|ENOTDIR/);
    assert.equal(r.out, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: 写盘中途失败会清理半成品 run 目录并明确报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "t2s-wfail-"));
  const frozen = 1700000000000; // 与 test/fixtures/freeze-date.cjs 一致
  const runDir = join(dir, `t2s-${frozen}-42`);
  // 预占 art.json 为目录，让 CLI 写完 skeleton.json 后在 art.json 处失败
  mkdirSync(join(runDir, "art.json"), { recursive: true });
  const preload = join(HERE, "fixtures", "freeze-date.cjs");
  try {
    // 路径含空格时必须加引号，且用正斜杠：NODE_OPTIONS 会把反斜杠当转义吃掉
    const preloadUrl = preload.replaceAll("\\", "/");
    const r = run(["画一个雪人", "--out", dir, "--no-png"], { NODE_OPTIONS: `--require "${preloadUrl}"` });
    assert.equal(r.code, 1);
    assert.match(r.err, /写入产物失败，已清理半成品目录/);
    assert.doesNotMatch(r.err, /at .*writeFileSync/);
    assert.equal(existsSync(runDir), false, "半成品 run 目录应被清理");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --out 直接写入指定目录，不再多套一层 runs/", () => {
  const dir = mkdtempSync(join(tmpdir(), "t2s-out-"));
  try {
    const r = run(["画一个雪人", "--out", dir, "--no-png"]);
    assert.equal(r.code, 0, r.err);
    const entries = readdirSync(dir);
    assert.equal(entries.length, 1, `应只有一个 run 目录，实际: ${entries.join(", ")}`);
    assert.ok(!entries.includes("runs"), "不应再嵌套 runs/");
    assert.match(entries[0], /^t2s-\d+-42$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
