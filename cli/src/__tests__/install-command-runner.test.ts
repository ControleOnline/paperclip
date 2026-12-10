import { describe, expect, it } from "vitest";
import { runCommandWithDiagnostics } from "../commands/install.js";

const node = process.execPath;

describe("runCommandWithDiagnostics", () => {
  it("keeps only the tail of output beyond maxBuffer instead of failing", async () => {
    const script = "for (let i = 0; i < 2000; i++) process.stderr.write('line ' + i + '\\n'); process.stdout.write('done');";
    const result = await runCommandWithDiagnostics(node, ["-e", script], { maxBuffer: 1024 });
    expect(result.stdout).toBe("done");
    expect(result.stderr.length).toBeLessThanOrEqual(1024);
    expect(result.stderr).toContain("line 1999");
  });

  it("rejects with the stderr tail when the command fails", async () => {
    await expect(runCommandWithDiagnostics(node, ["-e", "console.error('boom'); process.exit(3)"])).rejects.toThrow(/exited with code 3[\s\S]*boom/);
  });

  it("honours the timeout", async () => {
    await expect(runCommandWithDiagnostics(node, ["-e", "setTimeout(() => {}, 10000)"], { timeout: 200 })).rejects.toThrow(/timed out/);
  });
});
