import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { judgeProbe } from "../dist/server.js";
import { loadSessionFromFile, saveSessionToFile } from "../dist/session.js";

// 与 board.test.ts 相同约定：先 npm run build，再 node --test。
// 每个用例把编译产物 dist/server.js 作为真实 stdio MCP server 拉起，
// 用 SDK client 走完整协议（脚本化 MCP client demo，即 m2 里程碑的验收路径）。
const SERVER_ENTRY = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const execFileAsync = promisify(execFile);

const BUG = {
  title: "checkout 500 on empty cart",
  repro: "curl -s localhost:3000/checkout | jq '.error'",
};

type RawHypothesis = {
  id: string;
  statement: string;
  probe: unknown;
  status: string;
  verdict: string;
  result: Record<string, unknown> | null;
};
type RawSession = {
  bug: { title: string; repro: string };
  hypotheses: RawHypothesis[];
  treatmentAuthorizedAt: string | null;
};

/** Spawn dist/server.js in a temp cwd and run `run` against it as an MCP client. */
async function withServer(
  run: (client: Client, dir: string) => Promise<void>,
  options?: { command: string; args: string[] },
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ddboard-server-test-"));
  const transport = new StdioClientTransport({
    command: options?.command ?? process.execPath,
    args: options?.args ?? [SERVER_ENTRY],
    cwd: dir,
    stderr: "pipe",
  });
  let serverStderr = "";
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    serverStderr += String(chunk);
  });
  const client = new Client({ name: "dd-board-test", version: "0.0.0" });
  try {
    await client.connect(transport);
    await run(client, dir);
  } catch (error) {
    if (serverStderr.trim() !== "") {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n— server stderr —\n${serverStderr}`);
    }
    throw error;
  } finally {
    try {
      await client.close();
    } catch {
      // 子进程可能已退出
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

async function readSession(dir: string): Promise<RawSession> {
  const raw = await readFile(path.join(dir, ".ddboard", "session.json"), "utf8");
  return JSON.parse(raw) as RawSession;
}

test("happy path: start → propose → record probes → treatment authorized", async () => {
  await withServer(async (client, dir) => {
    // exactly the five protocol tools
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "downgrade_hypothesis",
        "propose_hypotheses",
        "record_probe_result",
        "request_treatment",
        "start_session",
      ],
    );

    const started = await call(client, "start_session", { bug: BUG });
    assert.match(textOf(started), /会话已创建/);
    assert.match(textOf(started), /session id: dd-/);
    assert.match(textOf(started), /createdAt \d{4}-\d{2}-\d{2}T/);

    await call(client, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        {
          id: "h-2",
          statement: "缓存击穿导致空指针",
          probe: { cmd: "grep -rn cache src/cart.ts", expect: "no cache module" },
        },
        {
          id: "h-3",
          statement: "风控规则误杀",
          probe: { cmd: "grep -rn risk src/cart.ts", expect: "exit code 1" },
        },
      ],
    });

    // 判定语义（SPEC §4）：h-1 退出码匹配 → confirmed；h-2 输出包含 expect → confirmed；h-3 退出码不匹配 → refuted
    const r1 = await call(client, "record_probe_result", {
      hypothesisId: "h-1",
      result: { exitCode: 0, durationMs: 42, at: "2026-10-12T08:00:00.000Z" },
    });
    assert.match(textOf(r1), /h-1] verdict: confirmed/);
    const r2 = await call(client, "record_probe_result", {
      hypothesisId: "h-2",
      result: {
        exitCode: 1,
        durationMs: 12,
        at: "2026-10-12T08:01:00.000Z",
        outputSnippet: "src/cart.ts: no cache module found",
      },
    });
    assert.match(textOf(r2), /h-2] verdict: confirmed/);
    const r3 = await call(client, "record_probe_result", {
      hypothesisId: "h-3",
      result: { exitCode: 0, durationMs: 8, at: "2026-10-12T08:02:00.000Z" },
    });
    assert.match(textOf(r3), /h-3] verdict: refuted/);

    const authorized = await call(client, "request_treatment", {
      summary: "修复除零：空购物车直接返回空结算页",
    });
    assert.notEqual(authorized.isError, true);
    assert.match(textOf(authorized), /治疗已授权/);

    // 会话文件是单一事实源：verdict、证据、授权时间全部落盘
    const session = await readSession(dir);
    assert.deepEqual(
      session.hypotheses.map((h) => [h.id, h.verdict, h.status]),
      [
        ["h-1", "confirmed", "probeable"],
        ["h-2", "confirmed", "probeable"],
        ["h-3", "refuted", "probeable"],
      ],
    );
    assert.deepEqual(session.hypotheses[0].result, {
      exitCode: 0,
      durationMs: 42,
      at: "2026-10-12T08:00:00.000Z",
    });
    assert.equal(session.bug.title, BUG.title);
    assert.ok(session.treatmentAuthorizedAt !== null);

    // 授权后再追加假设会被拒（否则会话文件将违反 INV-1）
    const afterAuth = await call(client, "propose_hypotheses", {
      hypotheses: [
        { id: "h-9", statement: "又一条", probe: null },
        { id: "h-10", statement: "再一条", probe: null },
      ],
    });
    assert.equal(afterAuth.isError, true);
    assert.match(textOf(afterAuth), /已授权/);
  });
});

test("treatment gate refuses while hypotheses are untested and names the gap list", async () => {
  await withServer(async (client, dir) => {
    await call(client, "start_session", { bug: BUG });
    await call(client, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        {
          id: "h-2",
          statement: "缓存击穿导致空指针",
          probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 0" },
        },
      ],
    });

    const refused = await call(client, "request_treatment", { summary: "直接改除零判断" });
    assert.equal(refused.isError, true);
    const refusal = textOf(refused);
    assert.match(refusal, /治疗授权被拒绝/);
    assert.match(refusal, /INV-1/);
    assert.match(refusal, /untested 假设——h-1、h-2/);

    // 授权未发生：treatmentAuthorizedAt 必须仍为 null（INV-1 的落盘约束）
    const session = await readSession(dir);
    assert.equal(session.treatmentAuthorizedAt, null);
  });
});

test("hypotheses without a runnable probe must be downgraded before treatment is authorized", async () => {
  await withServer(async (client, dir) => {
    await call(client, "start_session", { bug: BUG });
    await call(client, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        { id: "h-2", statement: "上游网关抖动", probe: null },
      ],
    });

    // INV-2：绑不出探针的假设落盘即自动降级，不以 untested 身份混入治疗授权门
    const afterPropose = await readSession(dir);
    const h2AfterPropose = afterPropose.hypotheses.find((h) => h.id === "h-2");
    assert.ok(h2AfterPropose !== undefined);
    assert.equal(h2AfterPropose.verdict, "downgraded-guess");
    assert.equal(h2AfterPropose.status, "unprobeable");

    // 授权门此时仍被 h-1 挡住：缺口清单只点名未验证的 h-1，不含已降级的 h-2
    const refused = await call(client, "request_treatment", { summary: "先修除零" });
    assert.equal(refused.isError, true);
    const refusal = textOf(refused);
    assert.match(refusal, /untested 假设——h-1/);
    assert.doesNotMatch(refusal, /h-2/);

    // h-1 绑了探针但跑不出判定：显式降级后退出授权门检查
    const downgraded = await call(client, "downgrade_hypothesis", { hypothesisId: "h-1" });
    assert.match(textOf(downgraded), /h-1] 已降级为 downgraded-guess/);

    // 全部假设均已判定或显式降级：授权门放行（INV-1 允许全降级会话）
    const authorized = await call(client, "request_treatment", { summary: "修复除零" });
    assert.match(textOf(authorized), /治疗已授权/);

    // 降级留痕：probe 解除绑定，status 同步为 unprobeable（SPEC §3.4/§6）
    const session = await readSession(dir);
    const h1 = session.hypotheses.find((h) => h.id === "h-1");
    assert.ok(h1 !== undefined);
    assert.equal(h1.verdict, "downgraded-guess");
    assert.equal(h1.status, "unprobeable");
    assert.equal(h1.probe, null);
    assert.ok(session.treatmentAuthorizedAt !== null);
  });
});

test("parallel record_probe_result calls both persist — no lost verdicts (5/5 trials)", async () => {
  await withServer(async (client, dir) => {
    for (let trial = 0; trial < 5; trial += 1) {
      await call(client, "start_session", { bug: BUG });
      await call(client, "propose_hypotheses", {
        hypotheses: [
          {
            id: "h-1",
            statement: "空购物车触发除零",
            probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
          },
          {
            id: "h-2",
            statement: "缓存击穿导致空指针",
            probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 1" },
          },
        ],
      });

      // MCP host 会并行发起 tool 调用：两次 record_probe_result 同时出发
      const [first, second] = await Promise.all([
        call(client, "record_probe_result", {
          hypothesisId: "h-1",
          result: { exitCode: 0, durationMs: 42, at: "2026-10-12T08:00:00.000Z" },
        }),
        call(client, "record_probe_result", {
          hypothesisId: "h-2",
          result: { exitCode: 0, durationMs: 12, at: "2026-10-12T08:01:00.000Z" },
        }),
      ]);
      assert.notEqual(first.isError, true);
      assert.notEqual(second.isError, true);

      // 会话文件是单一事实源：两条判定与证据都必须落盘（读改写已串行化）
      const session = await readSession(dir);
      assert.deepEqual(
        session.hypotheses.map((h) => [h.id, h.verdict, h.result !== null]),
        [
          ["h-1", "confirmed", true],
          ["h-2", "refuted", true],
        ],
        `trial ${trial}`,
      );
      assert.equal(session.hypotheses[0]?.result?.durationMs, 42);
      assert.equal(session.hypotheses[1]?.result?.durationMs, 12);

      // 成功写入后不留下临时文件或锁目录
      const entries = await readdir(path.join(dir, ".ddboard"));
      assert.deepEqual(entries, ["session.json"], `trial ${trial}: ${entries.join(", ")}`);
    }
  });
});

test("protocol minimums and audit-trail guards reject with clear errors", async () => {
  await withServer(async (client) => {
    // 没有 start_session：一切工具都不可用
    const early = await call(client, "propose_hypotheses", {
      hypotheses: [
        { id: "h-1", statement: "a", probe: null },
        { id: "h-2", statement: "b", probe: null },
      ],
    });
    assert.equal(early.isError, true);
    assert.match(textOf(early), /start_session/);

    await call(client, "start_session", { bug: BUG });

    // 协议最少 2 条假设
    const tooFew = await call(client, "propose_hypotheses", {
      hypotheses: [{ id: "h-1", statement: "只有一条", probe: null }],
    });
    assert.equal(tooFew.isError, true);
    assert.match(textOf(tooFew), /最少要求 2 条/);

    await call(client, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        { id: "h-2", statement: "上游网关抖动", probe: null },
      ],
    });

    // 假设 id 在会话内唯一
    const duplicate = await call(client, "propose_hypotheses", {
      hypotheses: [
        { id: "h-1", statement: "重复 id", probe: null },
        { id: "h-3", statement: "新假设", probe: null },
      ],
    });
    assert.equal(duplicate.isError, true);
    assert.match(textOf(duplicate), /假设 id 重复：h-1/);

    // 未知假设 id
    const unknown = await call(client, "record_probe_result", {
      hypothesisId: "h-9",
      result: { exitCode: 0, durationMs: 1, at: "2026-10-12T08:00:00.000Z" },
    });
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown), /假设不存在：h-9/);

    // unprobeable 假设没有探针可跑，只能降级
    const onUnprobeable = await call(client, "record_probe_result", {
      hypothesisId: "h-2",
      result: { exitCode: 0, durationMs: 1, at: "2026-10-12T08:00:00.000Z" },
    });
    assert.equal(onUnprobeable.isError, true);
    assert.match(textOf(onUnprobeable), /unprobeable/);

    // 已有探针判定的假设不能降级——判定是留痕
    await call(client, "record_probe_result", {
      hypothesisId: "h-1",
      result: { exitCode: 0, durationMs: 42, at: "2026-10-12T08:00:00.000Z" },
    });
    const downgradeJudged = await call(client, "downgrade_hypothesis", { hypothesisId: "h-1" });
    assert.equal(downgradeJudged.isError, true);
    assert.match(textOf(downgradeJudged), /判定是留痕/);
  });
});


test("propose_hypotheses rejects blank probe fields without touching the session", async () => {
  await withServer(async (client, dir) => {
    await call(client, "start_session", { bug: BUG });
    await call(client, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        {
          id: "h-2",
          statement: "缓存击穿导致空指针",
          probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 1" },
        },
      ],
    });
    const sessionFile = path.join(dir, ".ddboard", "session.json");
    const before = await readFile(sessionFile, "utf8");

    const badCases = [
      { cmd: "echo hi", expect: "" },
      { cmd: "echo hi", expect: "   " },
      { cmd: "", expect: "exit code 0" },
      { cmd: "   ", expect: "exit code 0" },
    ];
    for (const [index, badProbe] of badCases.entries()) {
      const rejected = await call(client, "propose_hypotheses", {
        hypotheses: [
          { id: `h-bad-${index}`, statement: "空白探针", probe: badProbe },
          { id: "h-3", statement: "上游网关抖动", probe: null },
        ],
      });
      assert.equal(rejected.isError, true, `blank probe case ${index}`);
      assert.equal(await readFile(sessionFile, "utf8"), before, `session unchanged for case ${index}`);
      assert.equal((await readSession(dir)).hypotheses.length, 2);
    }
  });
});

test("judgeProbe never confirms a blank expect and keeps non-blank controls", () => {
  const result = (outputSnippet: string) => ({
    exitCode: 0,
    durationMs: 1,
    at: "2026-10-12T08:00:00.000Z",
    outputSnippet,
  });
  for (const expect of ["", "   "]) {
    for (const outputSnippet of ["anything", "", "a   b"]) {
      const judged = judgeProbe({ cmd: "echo x", expect }, result(outputSnippet));
      assert.equal(judged.verdict, "refuted", `expect=${JSON.stringify(expect)} output=${JSON.stringify(outputSnippet)}`);
      assert.ok(judged.basis.trim().length > 0);
    }
  }
  assert.equal(judgeProbe({ cmd: "echo x", expect: "hi" }, result("unrelated-output")).verdict, "refuted");
  assert.equal(judgeProbe({ cmd: "echo x", expect: "hi" }, result("hi")).verdict, "confirmed");
});

test("request_treatment enforces the two-hypothesis minimum and keeps the gate closed", async () => {
  await withServer(async (client, dir) => {
    const sessionFile = path.join(dir, ".ddboard", "session.json");
    await mkdir(path.dirname(sessionFile), { recursive: true });

    const judged = (id: string, verdict: "confirmed" | "refuted") => ({
      id,
      statement: `${id} statement`,
      probe: { cmd: "true", expect: "exit code 0" },
      status: "probeable",
      verdict,
      result: { exitCode: 0, durationMs: 1, at: "2026-10-12T08:00:00.000Z" },
    });

    await writeFile(
      sessionFile,
      JSON.stringify({
        bug: BUG,
        hypotheses: [judged("h-1", "confirmed")],
        treatmentAuthorizedAt: null,
      }),
    );
    const one = await call(client, "request_treatment", { summary: "修掉唯一一条" });
    assert.equal(one.isError, true);
    assert.match(textOf(one), /最少要求 2 条/);
    assert.equal((await readSession(dir)).treatmentAuthorizedAt, null);

    // 0 条假设的模板仍然拒绝治疗
    await writeFile(
      sessionFile,
      JSON.stringify({ bug: BUG, hypotheses: [], treatmentAuthorizedAt: null }),
    );
    const zero = await call(client, "request_treatment", { summary: "空会话" });
    assert.equal(zero.isError, true);
    assert.match(textOf(zero), /最少要求 2 条/);
    assert.equal((await readSession(dir)).treatmentAuthorizedAt, null);

    // 2 条已判定假设照常放行
    await writeFile(
      sessionFile,
      JSON.stringify({
        bug: BUG,
        hypotheses: [judged("h-1", "confirmed"), judged("h-2", "refuted")],
        treatmentAuthorizedAt: null,
      }),
    );
    const two = await call(client, "request_treatment", { summary: "修复已验证根因" });
    assert.notEqual(two.isError, true);
    assert.match(textOf(two), /治疗已授权/);
    assert.ok((await readSession(dir)).treatmentAuthorizedAt !== null);
  });
});

test("saveSessionToFile writes atomically and preserves the prior session on failure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ddboard-atomic-test-"));
  try {
    const sessionFile = path.join(dir, ".ddboard", "session.json");
    const initial = {
      bug: { title: "keep me", repro: "y" },
      hypotheses: [
        {
          id: "h-1",
          statement: "a",
          probe: { cmd: "true", expect: "exit code 0" },
          status: "probeable",
          verdict: "confirmed",
          result: { exitCode: 0, durationMs: 1, at: "2026-10-12T08:00:00.000Z" },
        },
        {
          id: "h-2",
          statement: "b",
          probe: { cmd: "false", expect: "exit code 0" },
          status: "probeable",
          verdict: "refuted",
          result: { exitCode: 1, durationMs: 1, at: "2026-10-12T08:01:00.000Z" },
        },
      ],
      treatmentAuthorizedAt: "2026-10-12T09:00:00.000Z",
    };
    await saveSessionToFile(sessionFile, initial);
    assert.deepEqual(await readdir(path.dirname(sessionFile)), ["session.json"]);
    const before = await readFile(sessionFile, "utf8");
    assert.deepEqual(await loadSessionFromFile(sessionFile), initial);

    // 子进程在 16-block RLIMIT_FSIZE 下写一个巨大的合法会话：写入中途 EFBIG
    const sessionModuleUrl = new URL("../dist/session.js", import.meta.url).href;
    const scriptPath = path.join(dir, "writer-failure.mjs");
    await writeFile(
      scriptPath,
      `
const { saveSessionToFile } = await import(${JSON.stringify(sessionModuleUrl)});
const session = {
  bug: { title: "huge", repro: "y" },
  hypotheses: [
    { id: "h-1", statement: "a".repeat(100000), probe: null, status: "unprobeable", verdict: "downgraded-guess", result: null },
    { id: "h-2", statement: "b", probe: null, status: "unprobeable", verdict: "downgraded-guess", result: null }
  ],
  treatmentAuthorizedAt: null
};
try {
  await saveSessionToFile(process.argv[2], session);
  console.log("WROTE");
} catch (error) {
  console.log("FAILED:" + (error && error.code ? error.code : String(error)));
}
`,
    );
    const { stdout } = await execFileAsync(
      "/bin/sh",
      [
        "-c",
        'ulimit -f 16; exec "$1" "$2" "$3"',
        "sh",
        process.execPath,
        scriptPath,
        sessionFile,
      ],
      { cwd: dir },
    );
    assert.match(stdout, /FAILED:EFBIG/);
    assert.equal(await readFile(sessionFile, "utf8"), before, "prior session stays byte-for-byte intact");
    assert.deepEqual(await loadSessionFromFile(sessionFile), initial);
    assert.deepEqual(await readdir(path.dirname(sessionFile)), ["session.json"], "temp file cleaned up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed MCP session write leaves the prior session readable", async () => {
  const shell = "/bin/sh";
  const args = [
    "-c",
    'ulimit -f 16; exec "$1" "$2"',
    "sh",
    process.execPath,
    SERVER_ENTRY,
  ];
  await withServer(
    async (client, dir) => {
      const started = await call(client, "start_session", { bug: BUG });
      assert.notEqual(started.isError, true);
      const sessionFile = path.join(dir, ".ddboard", "session.json");
      const before = await readFile(sessionFile, "utf8");

      const failed = await call(client, "propose_hypotheses", {
        hypotheses: [
          {
            id: "h-1",
            statement: "x".repeat(100000),
            probe: { cmd: "echo hi", expect: "exit code 0" },
          },
          {
            id: "h-2",
            statement: "缓存击穿导致空指针",
            probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 1" },
          },
        ],
      });
      assert.equal(failed.isError, true);
      assert.equal(await readFile(sessionFile, "utf8"), before, "session file untouched after failed write");
      assert.deepEqual(await readdir(path.join(dir, ".ddboard")), ["session.json"]);

      // 后续 MCP 请求仍读到先前的合法会话，而不是「不是合法 JSON」
      const recovered = await call(client, "propose_hypotheses", {
        hypotheses: [
          {
            id: "h-1",
            statement: "空购物车触发除零",
            probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
          },
          {
            id: "h-2",
            statement: "缓存击穿导致空指针",
            probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 1" },
          },
        ],
      });
      assert.notEqual(recovered.isError, true, textOf(recovered));
      const session = await readSession(dir);
      assert.equal(session.bug.title, BUG.title);
      assert.equal(session.hypotheses.length, 2);
    },
    { command: shell, args },
  );
});

test("sequential cross-process calls persist both verdicts and release the lock after errors", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ddboard-cross-process-seq-"));
  const connect = async (): Promise<Client> => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_ENTRY],
      cwd: dir,
      stderr: "pipe",
    });
    const client = new Client({ name: "dd-board-test", version: "0.0.0" });
    await client.connect(transport);
    return client;
  };
  const clientA = await connect();
  const clientB = await connect();
  try {
    await call(clientA, "start_session", { bug: BUG });
    await call(clientA, "propose_hypotheses", {
      hypotheses: [
        {
          id: "h-1",
          statement: "空购物车触发除零",
          probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
        },
        {
          id: "h-2",
          statement: "缓存击穿导致空指针",
          probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 0" },
        },
      ],
    });
    const first = await call(clientA, "record_probe_result", {
      hypothesisId: "h-1",
      result: { exitCode: 0, durationMs: 42, at: "2026-10-12T08:00:00.000Z" },
    });
    assert.notEqual(first.isError, true, textOf(first));
    const second = await call(clientB, "record_probe_result", {
      hypothesisId: "h-2",
      result: { exitCode: 0, durationMs: 12, at: "2026-10-12T08:01:00.000Z" },
    });
    assert.notEqual(second.isError, true, textOf(second));

    const session = await readSession(dir);
    assert.deepEqual(
      session.hypotheses.map((h) => [h.id, h.verdict]),
      [
        ["h-1", "confirmed"],
        ["h-2", "confirmed"],
      ],
    );

    // 临界区内报错后锁必须释放：另一个进程的后续调用正常完成
    const failed = await call(clientB, "record_probe_result", {
      hypothesisId: "h-404",
      result: { exitCode: 0, durationMs: 1, at: "2026-10-12T08:02:00.000Z" },
    });
    assert.equal(failed.isError, true);
    const authorized = await call(clientA, "request_treatment", { summary: "修复已验证根因" });
    assert.notEqual(authorized.isError, true, textOf(authorized));
    assert.match(textOf(authorized), /治疗已授权/);
    assert.deepEqual(await readdir(path.join(dir, ".ddboard")), ["session.json"]);
  } finally {
    await Promise.allSettled([clientA.close(), clientB.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("two MCP server processes sharing one project persist both verdicts (20/20 trials)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ddboard-cross-process-"));
  const connect = async (): Promise<Client> => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_ENTRY],
      cwd: dir,
      stderr: "pipe",
    });
    const client = new Client({ name: "dd-board-test", version: "0.0.0" });
    await client.connect(transport);
    return client;
  };
  const clientA = await connect();
  const clientB = await connect();
  try {
    for (let trial = 0; trial < 20; trial += 1) {
      await call(clientA, "start_session", { bug: BUG });
      await call(clientA, "propose_hypotheses", {
        hypotheses: [
          {
            id: "h-1",
            statement: "空购物车触发除零",
            probe: { cmd: "npm test -- cart.empty", expect: "exit code 0" },
          },
          {
            id: "h-2",
            statement: "缓存击穿导致空指针",
            probe: { cmd: "grep -rn cache src/cart.ts", expect: "exit code 1" },
          },
        ],
      });
      const [first, second] = await Promise.all([
        call(clientA, "record_probe_result", {
          hypothesisId: "h-1",
          result: { exitCode: 0, durationMs: 42, at: "2026-10-12T08:00:00.000Z" },
        }),
        call(clientB, "record_probe_result", {
          hypothesisId: "h-2",
          result: { exitCode: 0, durationMs: 12, at: "2026-10-12T08:01:00.000Z" },
        }),
      ]);
      assert.notEqual(first.isError, true, `trial ${trial}: ${textOf(first)}`);
      assert.notEqual(second.isError, true, `trial ${trial}: ${textOf(second)}`);
      const session = await readSession(dir);
      assert.deepEqual(
        session.hypotheses.map((h) => [h.id, h.verdict, h.result !== null]),
        [
          ["h-1", "confirmed", true],
          ["h-2", "refuted", true],
        ],
        `trial ${trial}: LOST -> ${session.hypotheses.map((h) => `${h.id}=${h.verdict}`).join(" ")}`,
      );
      assert.equal(session.hypotheses[0]?.result?.durationMs, 42);
      assert.equal(session.hypotheses[1]?.result?.durationMs, 12);
    }
  } finally {
    await Promise.allSettled([clientA.close(), clientB.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
