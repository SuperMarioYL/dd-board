/**
 * Session file IO — .ddboard/session.json is the single source of truth for
 * one differential diagnosis. Every read and write goes through parseSession,
 * so the protocol invariants (INV-1 treatment gate, INV-2 downgrade rule, ...)
 * are enforced at the file boundary, not just at the MCP tool boundary.
 *
 * The MCP server (src/server.ts) keeps its own path resolution because it
 * resolves the session against the host's working directory; both it and this
 * module's CLI writers share the same atomic write helper and cross-process
 * lock so a failed write can never truncate the audit trail and concurrent
 * processes cannot lose each other's verdicts.
 */

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { parseSession, type DiagnosisSession } from "./schema.js";

/** Session file location, relative to the project root. */
export const SESSION_DIR = ".ddboard";
export const SESSION_FILE = path.join(SESSION_DIR, "session.json");

/** Lock directory guarding the session read-modify-write cycle. */
export const SESSION_LOCK = path.join(SESSION_DIR, "session.lock");

const LOCK_RETRY_MS = 5;
const LOCK_TIMEOUT_MS = 10_000;

/** Format zod issues as the one-line-per-issue report shown to the operator. */
export function formatSessionIssues(error: ZodError): string {
  return error.issues
    .map((issue) => `- ${issue.path.join(".") || "session"}: ${issue.message}`)
    .join("\n");
}

/**
 * Load and validate a session file. ENOENT and malformed JSON become errors
 * with actionable guidance; a schema violation propagates as ZodError so
 * callers (e.g. `ddboard validate`) can print the per-issue report.
 */
export async function loadSessionFromFile(filePath: string): Promise<DiagnosisSession> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `会话文件不存在：${filePath} —— 先运行 ddboard init，或在 coding agent 里用 start_session 创建`,
      );
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `${filePath} 不是合法 JSON —— 会话文件是单一事实源，请修复后重试或从 git 历史回溯`,
    );
  }
  return parseSession(parsed);
}

/**
 * Write a text file atomically: serialize into a unique temp file in the same
 * directory, fsync it, then rename it over the destination. The previous valid
 * file stays intact if any step fails, and the temp file is always cleaned up.
 */
export async function atomicWriteFile(filePath: string, data: string): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tempFile = path.join(
    directory,
    `${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempFile, "wx");
    await handle.writeFile(data, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempFile, filePath);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不掩盖原始写入错误
      }
    }
    try {
      await rm(tempFile, { force: true });
    } catch {
      // 清理失败不掩盖原始写入错误
    }
    throw error;
  }
}

/** Persist pretty-printed JSON with a trailing newline through the atomic writer. */
export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Run `task` while holding an exclusive, process-shared lock directory created
 * atomically with mkdir. Concurrent Node processes sharing one project root
 * serialize their load-mutate-save cycles instead of overwriting each other's
 * verdicts. The lock is released in finally after success or failure.
 */
export async function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  timeoutMs: number = LOCK_TIMEOUT_MS,
): Promise<T> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const startedAt = Date.now();
  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`等待会话文件锁超时（${timeoutMs}ms）：${lockPath}`);
      }
      await new Promise((resolve) =>
        setTimeout(resolve, LOCK_RETRY_MS + Math.floor(Math.random() * LOCK_RETRY_MS)),
      );
    }
  }
  try {
    return await task();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}

/** Validate against the zod schema before every persist, then write atomically. */
export async function saveSessionToFile(
  filePath: string,
  session: DiagnosisSession,
): Promise<void> {
  parseSession(session);
  await atomicWriteJson(filePath, session);
}
