import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 版本锁步守卫：dd-board 的版本号出现在包清单、MCP server 常量、CHANGELOG、
// 两个 README、产品站点与协议 SPEC 里，release.yml 又要求 tag == package.json
// 的版本。任何一处漏改都会让其中某个表面对外撒谎，因此在这里一次性断言。
const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relative: string) => readFileSync(path.join(REPO_ROOT, relative), "utf8");

const version = read("VERSION").trim();

test("VERSION is a bare semver", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
});

test("package manifests carry the VERSION version", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  assert.equal(pkg.version, version, "package.json version");

  const lock = JSON.parse(read("package-lock.json")) as {
    version: string;
    packages: Record<string, { version?: string }>;
  };
  assert.equal(lock.version, version, "package-lock.json version");
  assert.equal(lock.packages[""]?.version, version, "package-lock.json packages[''] version");
});

test("the MCP server advertises the VERSION version", () => {
  const server = read("src/server.ts");
  const match = /name: "dd-board", version: "([^"]+)"/.exec(server);
  assert.ok(match, "src/server.ts must declare the MCP server name and version");
  assert.equal(match[1], version);
});

test("the newest CHANGELOG heading is exactly the VERSION version", () => {
  const headings = [...read("CHANGELOG.md").matchAll(/^## (\d+\.\d+\.\d+) — \d{4}-\d{2}-\d{2}$/gm)];
  assert.ok(headings.length > 0, "CHANGELOG.md must use '## <version> — <date>' headings");
  assert.equal(headings[0]?.[1], version);
});

test("both README roadmaps mark the VERSION version as shipped", () => {
  assert.ok(read("README.md").includes(`**已实现（${version}）**`), "README.md shipped marker");
  assert.ok(read("README.en.md").includes(`**Shipped (${version})**`), "README.en.md shipped marker");
});

test("the product site advertises the VERSION version", () => {
  const site = JSON.parse(read("web/site.json")) as {
    demo: { note: Record<string, string> };
    meta: { source_version: string };
  };
  assert.equal(site.meta.source_version, `v${version}`);
  for (const locale of ["zh", "en"]) {
    assert.ok(
      site.demo.note[locale]?.includes(`v${version}`),
      `web/site.json demo note (${locale}) must quote v${version}`,
    );
  }
});

test("the SPEC revision matches the package major.minor", () => {
  const majorMinor = version.split(".").slice(0, 2).join(".");
  const match = /^- 版本：v(\d+\.\d+)/m.exec(read("protocol/SPEC.md"));
  assert.ok(match, "protocol/SPEC.md must carry a '- 版本：vX.Y' line");
  assert.equal(match[1], majorMinor);
});

test("the READMEs embed the recorded demo artifact and rendered board preview", () => {
  assert.ok(existsSync(path.join(REPO_ROOT, "assets/demo.cast")), "assets/demo.cast must exist");
  assert.ok(existsSync(path.join(REPO_ROOT, "assets/board-preview.png")), "assets/board-preview.png must exist");

  const cast = readFileSync(path.join(REPO_ROOT, "assets/demo.cast"), "utf8").split("\n");
  const header = JSON.parse(cast[0] ?? "{}") as { version?: number; width?: number; height?: number };
  assert.equal(header.version, 2, "demo.cast is asciicast v2");
  assert.ok(cast.length > 1, "demo.cast must contain recorded events");
  assert.ok(
    cast.slice(1).some((line) => {
      try {
        return JSON.parse(line)[1] === "o";
      } catch {
        return false;
      }
    }),
    "demo.cast must contain terminal output events",
  );

  for (const readme of ["README.md", "README.en.md"]) {
    const text = read(readme);
    assert.ok(text.includes("./assets/demo.cast"), `${readme} links the recorded demo`);
    assert.ok(text.includes("./assets/board-preview.png"), `${readme} embeds the board preview`);
  }
});

test("docs/demo-results.json records the treatment-gate transcript from a real run", () => {
  const results = JSON.parse(read("docs/demo-results.json")) as {
    steps: { label: string; output: string }[];
  };
  const gateStep = results.steps.find((step) => step.label.startsWith("run the MCP protocol flow"));
  assert.ok(gateStep, "demo-results.json records the MCP protocol flow");
  assert.ok(gateStep.output.includes("治疗授权被拒绝（INV-1）：存在 2 条 untested 假设——h-1、h-2"));
  assert.ok(gateStep.output.includes("治疗已授权"));
});

test("shipped demo artifacts do not leak internal workspace paths", () => {
  const parts = [
    "\\/Users\\/[A-Za-z0-9._-]+",
    "ai" + "-radar",
    "workspace\\/(?:builds|products|projects)",
    "scan-2026-\\d",
    "\\.builder_",
    "\\.build_metadata",
    "dd-demo-driver",
    "dd-mcp-demo",
  ];
  const forbidden = new RegExp(parts.join("|"));
  for (const file of [
    "README.md",
    "README.en.md",
    "assets/demo.cast",
    "assets/demo.tape",
    "assets/demo-script.md",
    "docs/demo-results.json",
    "examples/mcp-flow.mjs",
  ]) {
    assert.doesNotMatch(read(file), forbidden, `${file} must not contain internal workspace paths`);
  }
});

test("assets/demo.cast is a truthful recording consistent with docs/demo-results.json", () => {
  const lines = read("assets/demo.cast").trimEnd().split("\n");
  const header = JSON.parse(lines[0] ?? "{}") as { version?: number; command?: string };
  assert.equal(header.version, 2, "demo.cast is asciicast v2");
  assert.equal(header.command, undefined, "demo.cast records the interactive shell, not a private driver");

  const events = lines.slice(1).map((line) => JSON.parse(line) as [number, string, string]);
  for (let i = 1; i < events.length; i += 1) {
    assert.ok(events[i]![0] >= events[i - 1]![0], "demo.cast timestamps must be monotonic");
  }
  const text = events
    .filter(([, kind]) => kind === "o")
    .map(([, , data]) => data)
    .join("")
    .replace(/\r\n/g, "\n");

  const results = JSON.parse(read("docs/demo-results.json")) as {
    steps: { label: string; command: string; output: string }[];
  };
  for (const step of results.steps) {
    assert.ok(text.includes(step.command), `demo.cast echoes the recorded command: ${step.command}`);
    assert.ok(text.includes(step.output), `demo.cast contains the recorded output for: ${step.label}`);
  }
  assert.ok(
    !text.includes("/private/tmp/dd-board/examples/session.example.json"),
    "relative-path commands must not print absolute workspace paths",
  );
  assert.ok(text.includes("OK: examples/session.example.json"), "validate prints the relative session path");
});
