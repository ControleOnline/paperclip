import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nameLocalProviderCommand } from "./process-title.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function commOf(named: { command: string; args: string[] }, env: Record<string, string>): Promise<string> {
  const child = spawn(named.command, named.args, { env, stdio: "ignore" });
  try {
    let comm = "";
    await vi.waitFor(
      () => {
        comm = fs.readFileSync(`/proc/${child.pid}/comm`, "utf8").trim();
        expect(comm).toMatch(/^ppc-/);
      },
      { timeout: 5_000 },
    );
    return comm;
  } finally {
    child.kill();
  }
}

describe.skipIf(process.platform !== "linux")("nameLocalProviderCommand", () => {
  it("runs a native CLI under ppc-<cli>", async () => {
    const env = { PATH: process.env.PATH ?? "" };
    const named = nameLocalProviderCommand("sleep", ["10"], env);

    expect(await commOf(named, env)).toBe("ppc-sleep");
  });

  it("titles a Node CLI through its interpreter, not NODE_OPTIONS", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-process-title-"));
    roots.push(root);
    const script = path.join(root, "gemini");
    fs.writeFileSync(script, "#!/usr/bin/env node\nsetTimeout(() => {}, 10_000);\n", { mode: 0o755 });
    const env = { PATH: `${root}${path.delimiter}${path.dirname(process.execPath)}` };

    const named = nameLocalProviderCommand("gemini", ["--flag"], env);

    expect(named.args.at(-1)).toBe("--flag");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(await commOf(named, env)).toBe("ppc-gemini");
  });

  it("keeps a command it cannot resolve", () => {
    expect(nameLocalProviderCommand("no-such-cli", ["a"], { PATH: "/nonexistent" })).toEqual({
      command: "no-such-cli",
      args: ["a"],
    });
  });
});
