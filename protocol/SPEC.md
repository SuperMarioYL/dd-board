# DD-Board 鉴别诊断协议 SPEC

- 版本：v0.3（m1 定稿；v0.2 与已发布状态机对齐并补 INV-3 / INV-4；v0.3 补 INV-5，明确空白探针、完整输出判定与 runner 失败语义）
- 状态：已定稿，可对外发布
- 字段权威实现：`src/schema.ts`（zod 定义是会话文件的唯一权威，本 SPEC 是其协议文本）
- 会话文件：`.ddboard/session.json` — 单一事实源，纯 JSON、git 友好
- 渲染产物：`board.md` / `board.html` 静态诊断板（`src/board.ts`）

## 1. 协议目标

Coding agent 修 Bug 最贵的浪费，是从不确立根因就连环试错。DD-Board 把诊断与治疗在协议层分开：

1. 动手修复前，agent 必须产出 top-N 个相互竞争的根因假设（默认 N=3，协议最少要求 2 条）；
2. 每个假设绑定一条最廉价的**区分性探针**——一条结果可机器判定的命令或测试；
3. 先跑探针拿到 verdict，再申请治疗授权；
4. 绑不出探针的假设被显式降级为「未验证猜测」（downgraded-guess），不允许混入事实叙述。

协议引擎模型无关：agent 由用户自带的 MCP host 提供（Claude Code、Cline 等），DD-Board 只持有会话状态机、治疗授权门与静态诊断板。

## 2. 会话文件字段定义

与 `src/schema.ts` 的 zod 定义一一对应，字段名、类型、可空性不得偏离。

### Probe — 区分性探针

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `cmd` | `string` | 最廉价的机器可判定命令；去空白后必须非空 |
| `expect` | `string` | 退出码或输出匹配，机器判定；去空白后必须非空（空白 `expect` 不能作为区分性证据） |

### ProbeResult — 探针判定证据

由 `record_probe_result` 落盘，跑过探针才存在。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `exitCode` | `number`（整数） | 探针进程退出码 |
| `durationMs` | `number`（非负） | 探针耗时（毫秒），供诊断板渲染 |
| `at` | `string`（ISO 8601 datetime，含时区偏移） | 判定落盘时间戳 |
| `outputSnippet?` | `string`（可选） | 判定依据的输出片段 |

### Hypothesis — 根因假设

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 会话内唯一标识 |
| `statement` | `string` | 根因假设陈述 |
| `probe` | `Probe \| null` | 绑定的区分性探针；绑不出探针即为 unprobeable |
| `status` | `"probeable" \| "unprobeable"` | 可由 `probe != null` 推导的冗余反范式副本，以本显式字段为准（见 §6） |
| `verdict` | `"untested" \| "confirmed" \| "refuted" \| "downgraded-guess"` | 判定状态（见 §3 状态转移） |
| `result` | `ProbeResult \| null` | 跑过探针才有：判定 + 耗时 + 证据 |

### DiagnosisSession — 诊断会话

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `bug` | `{ title: string, repro: string }` | 被诊断的 Bug 及其复现方式 |
| `hypotheses` | `Hypothesis[]` | top-N 根因假设，默认 N=3 |
| `treatmentAuthorizedAt` | `string`（ISO 8601 datetime，含时区偏移）`\| null` | 治疗授权时间；存在 untested 活假设时必为 `null` |

## 3. 会话生命周期

会话状态机由五个 MCP tools 驱动，顺序为：

```
start_session → propose_hypotheses → record_probe_result / downgrade_hypothesis → request_treatment
```

### 3.1 start_session

以 `bug.title` 与 `bug.repro` 创建会话：`hypotheses` 为空数组，`treatmentAuthorizedAt` 为 `null`。

### 3.2 propose_hypotheses

提交 top-N 根因假设（默认 N=3，协议最少要求 2 条）。每个假设必须绑定一条区分性探针（`cmd` + `expect`，两者去空白后均须非空），或显式声明绑不出探针（`probe = null`，`status = "unprobeable"`）。空白探针在写入前被拒绝，会话文件保持不变。

绑定探针的假设落盘时 `verdict = "untested"`，须先跑探针才能申请治疗授权。绑不出探针的假设在 propose 时即自动降级为 `verdict = "downgraded-guess"`（INV-2），不以 untested 身份混入治疗授权门——猜测从落盘那一刻起就是显式留痕的猜测。

### 3.3 record_probe_result

探针由 agent 在 host 侧执行（`probe.cmd`），把运行证据通过 `record_probe_result` 回报：按 §4 的判定语义得出 `confirmed` 或 `refuted`，同时写入 `ProbeResult`（`exitCode`、`durationMs`、`at`、可选 `outputSnippet`）。以最新一次判定为准。判定与证据必须成对落盘（INV-3）。

### 3.4 downgrade_hypothesis

把假设显式降级为未验证猜测：`verdict` 置为 `"downgraded-guess"`，`status` 置为 `"unprobeable"`（`probe = null`，已绑定的探针随之解除绑定）。适用于绑了探针但跑不出可判定结果的假设；propose 时即 `probe = null` 的假设已经是 downgraded-guess，此处是幂等确认。降级后的假设退出治疗授权门检查，但保留在会话与诊断板中作为留痕。已有 `confirmed` / `refuted` 判定的假设不能降级——判定是留痕。

### 3.5 request_treatment（治疗授权门）

授权前检查 INV-1（§5）与 INV-5（§5）：存在 untested 活假设时拒绝，并返回缺口清单（所有 `verdict = "untested"` 的假设 id）；会话假设少于 2 条（0 条模板或只有 1 条假设）同样拒绝，不写入 `treatmentAuthorizedAt`。全部检查通过才写入 `treatmentAuthorizedAt`。

### verdict 状态转移

```
probe = null        ──propose_hypotheses──→ downgraded-guess（落盘即自动降级）
probe != null       ──propose_hypotheses──→ untested
untested            ──record_probe_result──→ confirmed | refuted
untested            ──downgrade_hypothesis──→ downgraded-guess（探针解绑）
```

## 4. 探针判定语义

探针执行方式与判定规则是两件事，本协议只规定后者：agent 在 host 侧执行 `probe.cmd`，把 `ProbeResult` 回报给 `record_probe_result`（服务端不执行子进程——仓库自带的 `src/probes.ts` 是 host 侧的可选参考 runner，复用同一套判定规则，不是服务端行为）。

判定规则：对比回报的证据与 `probe.expect`——

- `expect` 去空白后为空时一律 `refuted`，并给出非空判定依据（空白字符串不能证明或排除任何假设）；
- `expect` 形如 `exit code N`（忽略大小写与首尾空白）时按退出码判定：`ProbeResult.exitCode === N` 即 `confirmed`，否则 `refuted`；
- 其他 `expect` 按输出片段判定：`ProbeResult.outputSnippet` 包含该字符串即 `confirmed`，否则（含未提供片段）`refuted`。

参考 runner（`src/probes.ts`）在截断前用完整原始输出判定；落盘 `outputSnippet` 的 4000 字符上限只影响持久化，且当 `expect` 的命中位置超过上限时保留包含命中位置的窗口，使落盘证据重新判定得到相同 verdict。探针被超时、信号终止或超出输出缓冲区上限终止时没有数字退出码，runner 报错且不产生 verdict——绝不合成退出码。

判定不依赖任何模型输出——探针的结论必须是机器可判定的。

## 5. 协议不变式

五条不变式由 `src/schema.ts` 在会话校验时强制（`parseSession` / `ddboard validate`）。

### INV-1 治疗授权门

`treatmentAuthorizedAt` 非 `null` 时，不存在 `verdict = "untested"` 的假设——即每个未降级假设的 verdict 必须属于 `{confirmed, refuted}`。存在未验证活假设时，治疗授权请求被拒绝并返回缺口清单。

### INV-2 unprobeable 显式降级

`status = "unprobeable"` 的假设必须显式标记为 `verdict = "downgraded-guess"`。猜测就是猜测：不允许留在上下文里冒充已验证事实。

### INV-3 证据绑定

`verdict` 为 `confirmed` 或 `refuted` 的假设，必须同时落盘其判定依据 `result`；反之，`result` 只能出现在 `confirmed` / `refuted` 的假设上。留痕口径是判定级 + 证据级（§7），任何一半都不能单独存在：没有证据的「已确认」不是已验证根因，没有判定的探针结果也不是留痕。

### INV-4 假设 id 唯一

同一会话内假设 `id` 不得重复。诊断板的假设卡、排除留痕与治疗授权门的缺口清单都按 `id` 引用假设，重复 `id` 会让留痕指向两条不同的假设。

### INV-5 假设数量下限

会话要么是 0 条假设的 init/start_session 模板，要么包含至少 2 条相互竞争的根因假设；只有 1 条假设的会话被 schema 拒绝，治疗授权门同样拒绝少于 2 条假设的治疗请求。

## 6. status 字段权威规则

`Hypothesis.status` 完全可由 `probe != null` 推导，属冗余反范式字段：

- **以显式 `status` 字段为准**；
- 写入方（init / record_probe_result 等工具）在写会话时负责同步 `status` 与 `probe != null`；
- 消费方（诊断板、授权门）读取显式字段，不做二次推导。

## 7. 审计留痕定义

「可审计留痕」的口径为**判定级 + 证据级**两层：

- 判定级：每个假设的 `verdict`（`confirmed` / `refuted` / `downgraded-guess`）；
- 证据级：每个跑过的探针落盘 `result` —— `exitCode`、`durationMs`、时间戳 `at`、可选输出片段 `outputSnippet`。

会话文件是纯 JSON 且 git 友好，历史判定变更通过版本历史追溯。静态诊断板 `board.md` / `board.html` 是该留痕的可读投影：假设卡（判定与显式 `status`）、探针结果（命令、判定、耗时）、被排除分支的完整留痕、治疗授权状态（含假设数量下限与未验证缺口）。

## 8. 接入 MCP host

`ddboard init` 生成 `.ddboard/session.json` 会话模板与 MCP 配置片段；把片段粘进所在 host 的 MCP 配置文件后重启会话：

| Host | MCP 配置文件 |
| --- | --- |
| Claude Code | 项目级 `.mcp.json`，或 `~/.claude.json` 根级 `mcpServers` |
| Cline | `~/.cline/data/settings/cline_mcp_settings.json` |

## 9. 校验

会话文件必须通过 zod 校验（字段定义 + INV-1 至 INV-5）：

```
ddboard validate .ddboard/session.json
```

示例会话见 `examples/session.example.json`；校验失败时返回逐条 `addIssue` 错误（含假设 id 与违反的不变式）。

会话写入使用同目录临时文件 + fsync + 原子 rename，写入中途失败不会截断既有会话；同一会话的读改写周期由进程内队列与 `.ddboard/session.lock` 目录锁共同串行化，多个 MCP server 进程共享同一项目目录也不会互相覆盖判定。
