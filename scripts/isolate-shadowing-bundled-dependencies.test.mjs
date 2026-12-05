import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isolateShadowingBundledDependencies } from "./prepare-bundled-package.mjs";

function writePackage(directory, manifest) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
}

test("a hoisted bundled-graph copy of a direct dependency moves below the bundled packages that use it", () => {
  const root = mkdtempSync(join(tmpdir(), "bundled-shadow-"));
  try {
    const modules = join(root, "node_modules");
    writePackage(join(modules, "zod"), { name: "zod", version: "4.4.3" });
    writePackage(join(modules, "@agentclientprotocol/claude-agent-acp"), { name: "@agentclientprotocol/claude-agent-acp", dependencies: { zod: "^4.0.0" } });
    writePackage(join(modules, "@agentclientprotocol/sdk"), { name: "@agentclientprotocol/sdk", peerDependencies: { zod: "^4.0.0" } });
    // A nested user of zod resolves through its top-level owner.
    writePackage(join(modules, "chat"), { name: "chat" });
    writePackage(join(modules, "chat/node_modules/inner"), { name: "inner", dependencies: { zod: "*" } });
    // A package with its own copy keeps it.
    writePackage(join(modules, "acpx"), { name: "acpx", dependencies: { zod: "^4.6.7" } });
    writePackage(join(modules, "acpx/node_modules/zod"), { name: "zod", version: "4.6.7" });
    writePackage(join(modules, "unrelated"), { name: "unrelated" });

    const moved = isolateShadowingBundledDependencies(root, {
      dependencies: { zod: "^4.6.6", acpx: "0.22.0", "@agentclientprotocol/claude-agent-acp": "0.73.0", chat: "1.0.0" },
    }, ["acpx", "@agentclientprotocol/claude-agent-acp", "chat"]);

    assert.deepEqual(moved, ["zod"]);
    assert.equal(existsSync(join(modules, "zod")), false);
    const version = (path) => JSON.parse(readFileSync(join(modules, path, "package.json"), "utf8")).version;
    assert.equal(version("@agentclientprotocol/claude-agent-acp/node_modules/zod"), "4.4.3");
    assert.equal(version("@agentclientprotocol/sdk/node_modules/zod"), "4.4.3");
    assert.equal(version("chat/node_modules/zod"), "4.4.3");
    assert.equal(version("acpx/node_modules/zod"), "4.6.7");
    assert.equal(existsSync(join(modules, "unrelated/node_modules/zod")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundled dependencies and packages absent from the graph are left alone", () => {
  const root = mkdtempSync(join(tmpdir(), "bundled-shadow-"));
  try {
    writePackage(join(root, "node_modules/acpx"), { name: "acpx" });
    assert.deepEqual(isolateShadowingBundledDependencies(root, { dependencies: { acpx: "0.22.0", zod: "^4.6.6" } }, ["acpx"]), []);
    assert.equal(existsSync(join(root, "node_modules/acpx/package.json")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
