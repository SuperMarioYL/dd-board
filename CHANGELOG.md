# Changelog

## 0.2.0 — 2026-11-10

修正性发布：会话文件是单一事实源，这一版把「并发写丢更新」和「校验器放行不可能状态」两个漏洞补上，并把 SPEC 与已发布的状态机对齐。

### 并发写不再丢判定（fix-concurrent-session-writes）

- MCP host 会并行发起 tool 调用；`loadSession` → 改内存 → `saveSession` 的读改写周期此前没有串行化，后一次写入会用它自己的旧快照覆盖前一次。实测 20/20 次并发 `record_probe_result` 丢一条 verdict（两次调用都返回成功）。现在五个 tool 全部经 `withSessionLock` 串行执行，复测 0/20 丢失。

### 审计留痕不变式（fix-audit-trail-invariants）

- 新增 **INV-3 证据绑定**：`confirmed`/`refuted` 判定必须同时存在其 `result` 证据，反向亦然。此前 `ddboard validate` 放行「判定已确认 + result 为 null」的会话，诊断板会打印「已确认」却没有一条探针结果。
- 新增 **INV-4 id 唯一**：会话内假设 id 不得重复（此前只有 `propose_hypotheses` 拦，文件边界不拦，诊断板会出现两张同 id 的假设卡）。

### SPEC 对齐（fix-spec-drift）

- `protocol/SPEC.md` §3.2 / §3.4 / §4 改正为已发布的行为：`probe=null` 的假设在 propose 时即自动降级；探针由 agent 在 host 侧执行并经 `record_probe_result` 回报（`src/probes.ts` 是自带的 host 侧参考 runner），服务端不执行子进程。SPEC 版本升至 v0.2。

### 测试与版本（fix-test-needs-build / chore-version-lockstep-v0-2-0）

- `npm test` 现在先构建再跑测试（`pretest`），干净检出不再因缺 `dist/` 而 10 个用例全红。
- 版本全部表面锁步到 0.2.0，新增 `test/version.test.ts` 断言各表面与 `VERSION` 一致；站点 demo 命令按新构建重新录制。

## 0.1.0 — 2026-10-12

首个发布版本：鉴别诊断协议从 SPEC 到静态诊断板全链路打通。

### m1 — 协议定稿（lock_protocol_spec）

- `protocol/SPEC.md`：会话状态机、探针判定语义、unprobeable 降级规则、治疗授权条件。
- zod 会话 schema（`src/schema.ts`）：字段定义 + INV-1 治疗授权门 + INV-2 显式降级，读写边界强制。

### m2 — MCP 门（enforce_mcp_gates）

- MCP server 五个工具：`start_session` / `propose_hypotheses` / `record_probe_result` / `downgrade_hypothesis` / `request_treatment`。
- 治疗授权门：存在 untested 活假设时 `request_treatment` 被拒并返回缺口清单。

### m3 — 诊断板（render_diagnosis_board）

- CLI：`ddboard init`（会话模板 + MCP 配置片段）、`ddboard validate`（逐条 zod issues、非零码退出）、`ddboard render`（board.md / board.html 静态诊断板）、`ddboard mcp`（stdio server）。
- 探针 runner（`src/probes.ts`）：child_process 执行探针、超时守卫（30s）、复用协议判定规则。
- 示例会话 `examples/session.example.json` 通过 `ddboard validate`。
