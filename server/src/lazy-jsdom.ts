import { createRequire } from "node:module";
import type * as JsdomModule from "jsdom";

// jsdom adds ~650 modules and ~60 MB of heap at startup, yet it is only needed
// when an SVG upload, an announcement animation or a GitHub attachment body is
// sanitized. Load it on first use instead of at import time. jsdom is CommonJS,
// so a synchronous require keeps the callers synchronous.
let cached: typeof JsdomModule | null = null;

export function loadJsdom(): typeof JsdomModule {
  if (!cached) {
    const require = createRequire(import.meta.url);
    cached = require("jsdom") as typeof JsdomModule;
  }
  return cached;
}
