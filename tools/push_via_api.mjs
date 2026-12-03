/**
 * Git Data API 兜底推送（git-over-HTTPS 本机不通时用；gh 走自己的通道）。
 * 用法: node tools/push_via_api.mjs <owner/repo> <branch> "<commit message>"
 * 前提: gh 已登录；远端分支不存在（空仓库或新分支）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const [repo, branch = "master", ...msgParts] = process.argv.slice(2);
if (!repo || msgParts.length === 0) {
  console.error('用法: node tools/push_via_api.mjs <owner/repo> <branch> "<commit message>"');
  process.exit(1);
}
const message = msgParts.join(" ");

const gh = (path, body, method) =>
  JSON.parse(
    execFileSync("gh", ["api", `repos/${repo}/git/${path}`, ...(body ? ["--input", "-"] : []), ...(method ? ["-X", method] : [])], {
      input: body ? JSON.stringify(body) : undefined,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    })
  );

// —— 空仓库解锁：Git Data API 对无 commit 仓库 409，先经 contents API 放占位文件 ——
// 只有「ref 确实不存在（404）」才当空仓库。以前 catch 无差别吞掉 401/403/5xx/HTML，
// 只要 ref 端失败而 contents 端可用，就会往非空分支写一个 bootstrap 提交。
let head = null;
try {
  head = gh(`ref/heads/${branch}`).object.sha;
} catch (e) {
  const detail = String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0];
  if (!/HTTP 404|Not Found/i.test(detail)) {
    console.error(`push_via_api: 读取 ref refs/heads/${branch} 失败（非 404，未做任何写入）: ${detail}`);
    process.exit(1);
  }
  const { commit } = JSON.parse(
    execFileSync(
      "gh",
      ["api", `repos/${repo}/contents/.github/bootstrap.txt`, "--input", "-"],
      { input: JSON.stringify({ message: "bootstrap: unlock git data api", content: Buffer.from("bootstrap\n").toString("base64"), branch }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
    )
  );
  head = commit.sha;
  console.log(`bootstrap commit ${head}`);
}

// 只上传普通文件（100644/100755）。符号链接（120000）在 Linux 上 readFileSync
// 会读出链接目标内容并当普通 blob 推上去（本地文件外泄）；其它 git 对象同理。
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const entries = execFileSync("git", ["-c", "core.quotepath=false", "ls-files", "-s"], { cwd: ROOT, encoding: "utf8" })
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const tab = line.indexOf("\t");
    return { mode: line.slice(0, tab).split(" ")[0], path: line.slice(tab + 1) };
  });

const files = [];
for (const { mode, path } of entries) {
  if (mode === "120000") {
    console.error(`  跳过符号链接 ${path}（不上传链接目标内容）`);
    continue;
  }
  if (mode !== "100644" && mode !== "100755") {
    console.error(`  跳过非普通文件 ${path}（mode ${mode}）`);
    continue;
  }
  const size = statSync(join(ROOT, path)).size;
  if (size > MAX_BLOB_BYTES) {
    console.error(`  跳过超大文件 ${path}（${size} 字节 > ${MAX_BLOB_BYTES}）`);
    continue;
  }
  files.push({ path, mode });
}
console.log(`push_via_api: ${files.length} 个文件 → ${repo}@${branch}`);

const tree = [];
for (const { path: f, mode } of files) {
  const content = readFileSync(join(ROOT, f)).toString("base64");
  const { sha } = gh("blobs", { content, encoding: "base64" });
  tree.push({ path: f.replace(/\\/g, "/"), mode, type: "blob", sha });
  process.stdout.write(`  blob ${f} ✓\n`);
}

const { sha: treeSha } = gh("trees", { tree });
console.log(`tree ${treeSha}`);
const { sha: commitSha, ...meta } = gh("commits", { message, tree: treeSha, parents: head ? [head] : [] });
console.log(`commit ${commitSha} (${meta.commit?.author?.name})`);
if (head) {
  gh(`refs/heads/${branch}`, { sha: commitSha, force: false }, "PATCH");
} else {
  gh("refs", { ref: `refs/heads/${branch}`, sha: commitSha });
}
console.log(`ref refs/heads/${branch} → ${commitSha}`);
console.log("done ✓");
