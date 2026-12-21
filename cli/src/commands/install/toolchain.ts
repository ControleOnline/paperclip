import fs from "node:fs";
import path from "node:path";

function hasExecutableOnPath(name: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? "").split(path.delimiter).filter(Boolean).some((entry) => {
    try {
      fs.accessSync(path.join(entry, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The runner package compiles its Rust daemon with cargo unless release
 * artifacts are staged. A production host normally has no Rust toolchain, so
 * fail up front with an actionable message instead of after a long pnpm install.
 */
export function assertSourceBuildToolchain(checkoutPath: string, env: NodeJS.ProcessEnv, identifier: string): void {
  const needsCargo = fs.existsSync(path.join(checkoutPath, "packages", "paperclip-runner", "runner", "Cargo.toml"));
  if (!needsCargo || env.PAPERCLIP_RELEASE_RUNNER_ARTIFACTS_DIR?.trim() || hasExecutableOnPath("cargo", env)) return;
  throw new Error(`No prebuilt payload is published for ${identifier} yet, and building it from source needs the Rust toolchain (cargo), which this host does not have. Wait for the fork's payload workflow to publish payload-${identifier} and retry, or install cargo.`);
}

export function gitBuildEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  // Source builds need devDependencies (esbuild, typescript); ambient NODE_ENV=production
  // makes pnpm/npm omit them, so the checkout build must not inherit it.
  delete env.NODE_ENV;
  return env;
}
