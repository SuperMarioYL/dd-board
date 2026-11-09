import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
