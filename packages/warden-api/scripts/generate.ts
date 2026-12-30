#!/usr/bin/env bun
/** Generate the types again from the vendored contract, without the network. */
import { loadSpec, SPEC_PATH, writeContract } from "./spec";

const spec = await loadSpec(SPEC_PATH, (url) => fetch(url));
if (!spec.success) {
	console.error(`spec:generate: ${spec.error}`);
	process.exit(1);
}
await writeContract(spec.data);
console.log("generated the types from the vendored contract");
