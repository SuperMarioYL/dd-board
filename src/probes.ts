/**
 * Probe runner — executes a hypothesis's discriminating probe (probe.cmd) as
 * a child process, records the evidence as a ProbeResult, and judges the
 * verdict with the protocol's single judging rule (judgeProbe, SPEC §4).
 *
 * The runner performs no network access of its own: the only side effects are
 * those of the user's own probe command. Probes are shell commands, so exit
 * codes and combined stdout/stderr are the machine-judgeable evidence.
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import { judgeProbe } from "./server.js";
import type { Probe, ProbeResult } from "./schema.js";

const execAsync = promisify(exec);

/** Hard wall-clock limit for one probe — a probe must be cheap by protocol. */
export const PROBE_TIMEOUT_MS = 30_000;

/** Cap the persisted output snippet so session files stay reviewable. */
const MAX_OUTPUT_CHARS = 4_000;
const TRUNCATION_MARKER = "\n…（输出片段已截断）";

export interface ProbeRun {
  /** Evidence to persist via record_probe_result / saveSessionToFile. */
  result: ProbeResult;
  /** Protocol verdict judged by judgeProbe — never a model's opinion. */
  verdict: "confirmed" | "refuted";
  /** Human-readable judging basis (exit-code or substring match). */
  basis: string;
}

/**
 * Build the persisted output snippet. Judging always happens on the full raw
 * output; only persistence is capped. When a substring expect would fall past
 * the cap, keep a window centered on the match so the stored evidence
 * re-judges to the same verdict through record_probe_result.
 */
function buildOutputSnippet(output: string, expect: string): string | undefined {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length <= MAX_OUTPUT_CHARS) {
    return trimmed;
  }
  const expectTrimmed = expect.trim();
  const isExitCodeExpect = /^exit code \d+$/i.test(expectTrimmed);
  if (expectTrimmed.length > 0 && !isExitCodeExpect && expect.length <= MAX_OUTPUT_CHARS) {
    const matchIndex = output.indexOf(expect);
    if (matchIndex >= 0) {
      const padding = Math.floor((MAX_OUTPUT_CHARS - expect.length) / 2);
      const start = Math.max(
        0,
        Math.min(matchIndex - padding, output.length - MAX_OUTPUT_CHARS),
      );
      return `${output.slice(start, start + MAX_OUTPUT_CHARS)}${TRUNCATION_MARKER}`;
    }
  }
  return `${trimmed.slice(0, MAX_OUTPUT_CHARS)}${TRUNCATION_MARKER}`;
}

/**
 * Run one probe and judge it. Throws a clear error when the probe exceeds
 * timeoutMs, is terminated by a signal, or overflows the output buffer: those
 * runs have no numeric exit code and record no verdict — the hypothesis stays
 * untested until a cheaper probe or a downgrade settles it.
 */
export async function runProbe(
  probe: Probe,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<ProbeRun> {
  const startedAt = Date.now();
  let exitCode: number;
  let output: string;
  try {
    const { stdout, stderr } = await execAsync(probe.cmd, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    exitCode = 0;
    output = stdout + stderr;
  } catch (error) {
    const err = error as Error & {
      code?: number | string | null;
      signal?: string | null;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    if (err.killed) {
      throw new Error(
        `探针超时被终止（上限 ${timeoutMs}ms）：${probe.cmd} —— 探针必须是最廉价的机器可判定命令，请换更小的探针或降级该假设`,
      );
    }
    if (typeof err.code !== "number") {
      const cause = [
        err.signal ? `signal ${err.signal}` : null,
        err.code ? `code ${err.code}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(", ");
      throw new Error(
        `探针执行失败（未记录判定）：${probe.cmd} —— ${cause || "no numeric exit code"}；进程被信号终止或输出超出缓冲区上限时不产生退出码，请换更小的探针或降级该假设`,
      );
    }
    exitCode = err.code;
    output = (err.stdout ?? "") + (err.stderr ?? "");
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  const at = new Date().toISOString();
  // Judge on the full raw output — the persistence cap must not change the verdict.
  const { verdict, basis } = judgeProbe(probe, {
    exitCode,
    durationMs,
    at,
    outputSnippet: output,
  });
  const outputSnippet = buildOutputSnippet(output, probe.expect);
  const result: ProbeResult = {
    exitCode,
    durationMs,
    at,
    ...(outputSnippet !== undefined ? { outputSnippet } : {}),
  };
  return { result, verdict, basis };
}
