# DD-Board 演示 — init → MCP 协议流程 → validate → render（约 14s）
#
# 录制产物：assets/demo.cast（asciinema v2 格式，plan 指定的 demo 载体）。
# 录制环境：vhs（charmbracelet/vhs）或 asciinema；在干净的仓库 checkout（/tmp/dd-board）中运行。
# 已知坑：vhs 0.12.x 配 ffmpeg 9 会在编码阶段报
#   `Invalid 0xRRGGBB[AA] color string: ''`（fillborders）→ render failed: exit status 234。
#   用 ffmpeg 7/8（brew install ffmpeg@7 并放早 PATH）即可正常出片。
# 若要 GIF 而非 .cast，把下面 Output 的扩展名换成 .gif。

Output assets/demo.cast
Set Width 1150
Set Height 700
Set FontSize 15
Set Theme {"name": "Dracula"}
Set TypingSpeed 10ms

Hide
Type "rm -rf /tmp/dd-board /tmp/dd-board-bin && git clone https://github.com/SuperMarioYL/dd-board.git /tmp/dd-board && cd /tmp/dd-board && npm ci --silent && npm run build --silent && mkdir -p /tmp/dd-board-bin && ln -sf /tmp/dd-board/dist/cli.js /tmp/dd-board-bin/ddboard && export PATH=/tmp/dd-board-bin:$PATH && clear" Enter
Show

# ---- 1. version + init：生成会话模板与 MCP 配置片段 ----------------------
Type "ddboard --version" Enter
Sleep 1000ms

Type "ddboard init" Enter
Sleep 2500ms

Type "cat .ddboard/session.json" Enter
Sleep 1500ms

# ---- 2-4. MCP 协议流程（由 examples/mcp-flow.mjs 驱动真实 MCP server）----
# start_session → propose_hypotheses（含一条 unprobeable 自动降级）
# → request_treatment 被授权门拒绝 → record_probe_result 逐条落盘
# → request_treatment 授权放行
Type "node examples/mcp-flow.mjs" Enter
Sleep 5000ms

# ---- 5. validate + render：静态诊断板 ------------------------------------
Type "ddboard validate examples/session.example.json" Enter
Sleep 1500ms

Type "ddboard render examples/session.example.json" Enter
Sleep 1500ms

Type "cat board.md" Enter
Sleep 4000ms
