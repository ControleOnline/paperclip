import { readlinkSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeRuntimeContextSnapshot } from "../../contracts/runtime-context.js";
import { materializeNativeRuntimeSkills, releaseMaterializedNativeRuntimeSkills } from "../runtime-context-materializer.js";

/** Assigned assets live outside the protected credential/runtime tree. */
export async function createAcpxRuntimeSkillLease(context: NativeRuntimeContextSnapshot | null) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-acpx-skills-")));
  const skills = join(root, "skills");
  // Same owner marker as adapter-utils `createOwnedTempDir` (this package does not
  // depend on it): lets the server sweep the lease if the runner dies before close (#209).
  await writeFile(join(root, ".paperclip-owner.json"), JSON.stringify({
    pid: process.pid,
    processStartedAt: Math.round(Date.now() - process.uptime() * 1000),
    createdAt: Date.now(),
    pidNamespace: currentPidNamespace(),
  }), { mode: 0o600 }).catch(async (error) => { await rm(root, { recursive: true, force: true }); throw error; });
  const close = async () => {
    await releaseMaterializedNativeRuntimeSkills(skills);
    await rm(root, { recursive: true, force: true });
  };
  try {
    await materializeNativeRuntimeSkills(context, skills);
    return { readRoots: context?.skills.length ? [await realpath(skills)] : [], close };
  } catch (error) {
    await close();
    throw error;
  }
}

function currentPidNamespace(): string | null {
  try { return readlinkSync("/proc/self/ns/pid"); } catch { return null; }
}
