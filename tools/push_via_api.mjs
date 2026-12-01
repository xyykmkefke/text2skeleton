/**
 * Git Data API 兜底推送（git-over-HTTPS 本机不通时用；gh 走自己的通道）。
 * 用法: node tools/push_via_api.mjs <owner/repo> <branch> "<commit message>"
 * 前提: gh 已登录；远端分支不存在（空仓库或新分支）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
let head = null;
try {
  head = gh(`ref/heads/${branch}`).object.sha;
} catch {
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

const files = execFileSync("git", ["-c", "core.quotepath=false", "ls-files"], { cwd: ROOT, encoding: "utf8" })
  .trim()
  .split("\n");
console.log(`push_via_api: ${files.length} 个文件 → ${repo}@${branch}`);

const tree = [];
for (const f of files) {
  const content = readFileSync(join(ROOT, f)).toString("base64");
  const { sha } = gh("blobs", { content, encoding: "base64" });
  tree.push({ path: f.replace(/\\/g, "/"), mode: "100644", type: "blob", sha });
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
