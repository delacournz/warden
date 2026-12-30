#!/usr/bin/env bun
/**
 * Vendor the contract a warden-api serves and generate its types.
 *   bun run spec:pull                   production
 *   bun run spec:pull --staging         staging
 *   bun run spec:pull --local [port]    a warden-api running on this machine (default port 3010)
 *   bun run spec:pull <url | file>      another one (a file path is relative to this package)
 */
import { specSource } from "./source";
import { loadSpec, writeContract } from "./spec";

const source = specSource(process.argv.slice(2));
const spec = source.success ? await loadSpec(source.data, (url) => fetch(url)) : source;
if (!spec.success) {
	console.error(`spec:pull: ${spec.error}`);
	process.exit(1);
}
await writeContract(spec.data);
console.log(`vendored ${source.success ? source.data : ""} and generated its types`);
