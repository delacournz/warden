#!/usr/bin/env bun
/**
 * Before `host attach` on a machine of its own (the `tailnet` leg's host): save this shell's environment for
 * `host-warden.ts`, as `run.ts` does for its loopback host. Run it in the step that attaches.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { HOST_ENV_FILE, hostEnvFile } from "./host-env";

const home = wardenHome(process.env);
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(join(home, HOST_ENV_FILE), JSON.stringify(hostEnvFile(process.env)), { mode: 0o600 });
