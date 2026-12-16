import assert from "node:assert/strict";
import test from "node:test";

// 与其他用例相同约定：先 npm run build，再 node --test。
import { PROBE_TIMEOUT_MS, runProbe } from "../dist/probes.js";
import { ProbeResultSchema } from "../dist/schema.js";
import { judgeProbe } from "../dist/server.js";

const MAX_OUTPUT_CHARS = 4_000;
const TRUNCATION_MARKER = "\n…（输出片段已截断）";

test("runProbe judges a matching probe as confirmed with persisted evidence", async () => {
  const run = await runProbe({ cmd: "echo probe evidence ready", expect: "probe evidence" });
  assert.equal(run.verdict, "confirmed");
  assert.match(run.basis, /输出片段包含 expect/);
  assert.equal(run.result.exitCode, 0);
  assert.ok(run.result.durationMs >= 0);
  assert.match(run.result.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(run.result.outputSnippet?.includes("probe evidence ready"));
  // 证据本身必须是可落盘的 ProbeResult（record_probe_result 的入参形状）
  assert.deepEqual(ProbeResultSchema.parse(run.result), run.result);
});

test("runProbe judges exit-code expectations and refutes mismatches", async () => {
  const confirmed = await runProbe({ cmd: "sh -c 'exit 3'", expect: "exit code 3" });
  assert.equal(confirmed.verdict, "confirmed");
  assert.equal(confirmed.result.exitCode, 3);
  assert.match(confirmed.basis, /exitCode 3 == 3/);

  // echo 以退出码 0 结束，与 "exit code 1" 不匹配 → refuted
  const refuted = await runProbe({ cmd: "echo nothing relevant", expect: "exit code 1" });
  assert.equal(refuted.verdict, "refuted");
  assert.equal(refuted.result.exitCode, 0);
});

test("non-zero probes still record their exit code instead of throwing", async () => {
  const run = await runProbe({ cmd: "sh -c 'echo boom >&2; exit 7'", expect: "exit code 0" });
  assert.equal(run.result.exitCode, 7);
  assert.ok(run.result.outputSnippet?.includes("boom"));
  assert.equal(run.verdict, "refuted");
});

test("a probe exceeding the timeout throws a clear error and records no verdict", async () => {
  assert.equal(PROBE_TIMEOUT_MS, 30_000);
  await assert.rejects(
    runProbe({ cmd: "sleep 5", expect: "exit code 0" }, 300),
    /探针超时被终止（上限 300ms）：sleep 5/,
  );
});

test("runProbe judges the full output while the capped snippet keeps the match", async () => {
  const target = "TARGET";
  const run = await runProbe({
    cmd: `node -e "process.stdout.write('x'.repeat(4000) + '${target}')"`,
    expect: target,
  });
  assert.equal(run.verdict, "confirmed");
  assert.equal(run.result.exitCode, 0);
  assert.ok(run.result.outputSnippet !== undefined);
  assert.ok(run.result.outputSnippet.length <= MAX_OUTPUT_CHARS + TRUNCATION_MARKER.length + 1);
  assert.ok(run.result.outputSnippet.includes(target));
  assert.ok(run.result.outputSnippet.endsWith(TRUNCATION_MARKER.trim()));
  // 落盘的证据必须能复现同一个 verdict
  assert.equal(
    judgeProbe({ cmd: "x", expect: target }, run.result).verdict,
    "confirmed",
  );

  // 控制组：匹配在 0 和 3000 偏移处仍 confirmed，不匹配仍 refuted
  const atZero = await runProbe({
    cmd: `node -e "process.stdout.write('DONE' + 'x'.repeat(4000))"`,
    expect: "DONE",
  });
  assert.equal(atZero.verdict, "confirmed");
  const atOffset = await runProbe({
    cmd: `node -e "process.stdout.write('x'.repeat(3000) + 'DONE' + 'x'.repeat(2000))"`,
    expect: "DONE",
  });
  assert.equal(atOffset.verdict, "confirmed");
  const missing = await runProbe({
    cmd: `node -e "process.stdout.write('x'.repeat(4000))"`,
    expect: "DONE",
  });
  assert.equal(missing.verdict, "refuted");
  assert.ok(missing.result.outputSnippet !== undefined);
  assert.ok(missing.result.outputSnippet.length <= MAX_OUTPUT_CHARS + TRUNCATION_MARKER.length + 1);
});

test("real exit codes remain unchanged", async () => {
  const one = await runProbe({ cmd: "sh -c 'exit 1'", expect: "exit code 1" });
  assert.equal(one.verdict, "confirmed");
  assert.equal(one.result.exitCode, 1);

  const three = await runProbe({ cmd: "sh -c 'exit 3'", expect: "exit code 1" });
  assert.equal(three.verdict, "refuted");
  assert.equal(three.result.exitCode, 3);
});

test("killed or maxBuffer-overflow probes report a runner error instead of exit code 1", async () => {
  await assert.rejects(
    runProbe({ cmd: "sh -c 'kill -9 $$'", expect: "exit code 1" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /未记录判定/);
      assert.match(message, /SIGKILL/);
      return true;
    },
  );

  await assert.rejects(
    runProbe({
      cmd: `node -e "process.stdout.write('x'.repeat(17 * 1024 * 1024))"`,
      expect: "exit code 1",
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /未记录判定/);
      assert.match(message, /ERR_CHILD_PROCESS_STDIO_MAXBUFFER/);
      return true;
    },
  );
});
