#!/usr/bin/env node
// Scripted MCP client demo: spawns dist/server.js over stdio and walks the
// protocol flow — start_session, propose_hypotheses, a refused treatment
// request, two probe verdicts, and the authorized treatment request.
// Run from the repository root after `npm run build`.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(repoRoot, "dist/server.js")],
  cwd: process.cwd(),
  stderr: "pipe",
});
const client = new Client({ name: "dd-board-demo", version: "0.3.0" });

const textOf = (result) =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

async function show(name, args) {
  console.log(`\n$ ${name} ${JSON.stringify(args)}`);
  const result = await client.callTool({ name, arguments: args });
  const prefix = result.isError ? "[dd-board → agent] (tool error)" : "[dd-board → agent]";
  console.log(`${prefix}\n${textOf(result)}`);
  await new Promise((resolve) => setTimeout(resolve, 250));
}

await client.connect(transport);

const bug = {
  title: "商品详情页偶发返回价格翻新前的旧价格",
  repro: "对同一商品并发触发价格翻新与详情读取：node scripts/repro/price-cache-race.ts --iterations 200，约 5% 的响应携带翻新前的缓存价格",
};

await show("start_session", { bug });
await show("propose_hypotheses", {
  hypotheses: [
    {
      id: "h-1",
      statement: "缓存翻新采用「先删后写」，并发读在删除窗口命中旧副本",
      probe: {
        cmd: "node scripts/repro/price-cache-race.ts --iterations 200 --assert-refresh-order",
        expect: "stale price read during refresh",
      },
    },
    {
      id: "h-2",
      statement: "Redis 连接池耗尽导致详情接口回退到进程内旧缓存",
      probe: {
        cmd: "node scripts/repro/price-cache-redis-pool.ts --pool-size 1 --fail-on-fallback",
        expect: "exit code 1",
      },
    },
    {
      id: "h-3",
      statement: "上游价格服务在发布窗口写入了脏数据（上游访问日志已滚动过期，无法用一条廉价命令区分）",
      probe: null,
    },
  ],
});
await show("request_treatment", { summary: "直接改缓存翻新顺序，先发版" });
await show("record_probe_result", {
  hypothesisId: "h-1",
  result: {
    exitCode: 1,
    durationMs: 4123,
    at: "2026-10-12T08:41:07.000Z",
    outputSnippet:
      "AssertionError: expected refreshed price after delete, got stale price read during refresh (198/200 iterations)",
  },
});
await show("record_probe_result", {
  hypothesisId: "h-2",
  result: {
    exitCode: 0,
    durationMs: 2876,
    at: "2026-10-12T08:47:33.000Z",
    outputSnippet:
      "redis pool exhausted under load, but in-process fallback never triggered; 0/200 responses served from stale local cache",
  },
});
await show("request_treatment", { summary: "修复翻新竞态：改为先写后删，避免删除窗口命中旧副本" });

await client.close();
