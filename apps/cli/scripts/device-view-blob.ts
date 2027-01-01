#!/usr/bin/env bun
/**
 * `bun scripts/device-view-blob.ts <repoRoot> <outFile>`: bundle the MCP device view (`packages/embed/src/view`) into
 * the one HTML file `bun build --compile` embeds and `warden mcp` serves.
 */
import { writePageBlob } from "../src/mcp/device-view/page";

const [repoRoot, outFile] = process.argv.slice(2);
if (!repoRoot || !outFile) {
	console.error("usage: device-view-blob.ts <repoRoot> <outFile>");
	process.exit(2);
}
const written = await writePageBlob(repoRoot, outFile);
if (!written.success) {
	console.error(written.error);
	process.exit(1);
}
console.log(outFile);
