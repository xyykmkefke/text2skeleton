// text2skeleton 云应用入口（发布 sandbox 要求单端口 HTTP 服务）。
// 本文件只负责「活着」与健康检查；LLM 中继由 WorkBuddy 平台托管的
// /.cloud/llm 网关提供（x-wb-webapp-access-key 鉴权），不经过本服务。
import { createServer } from "node:http";

const port = Number(process.env.PORT || 3000);

createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "text2skeleton", time: new Date().toISOString() }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({
    service: "text2skeleton 中继",
    llm: "POST /.cloud/llm/chat/completions（OpenAI 兼容，x-wb-webapp-access-key 鉴权，仅流式）",
    repo: "https://github.com/xyykmkefke/text2skeleton",
  }));
}).listen(port, "0.0.0.0", () => {
  console.log(`text2skeleton relay entry listening on :${port}`);
});
