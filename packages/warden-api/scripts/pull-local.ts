#!/usr/bin/env bun
/**
 * Vendor the contract from a local checkout of warden-monorepo, as it is on disk, and generate its types. For a
 * developer's machine only: CI has no such checkout.
 *   bun run spec:pull:local             ../warden-monorepo, beside this repo's main checkout
 *   bun run spec:pull:local <folder>    another checkout, such as a worktree
 */
import { resolve } from "node:path";
import { err, ok } from "@delacour/warden-types/result";
import { findSpec, runGit, siblingFolder } from "./local-spec";
import { loadSpec, writeContract } from "./spec";

function locate() {
	if (process.env.CI) return err("runs on a developer's machine only, not in CI");
	const given = process.argv[2];
	const folder = given === undefined ? siblingFolder(import.meta.dir, runGit) : ok(resolve(given));
	return folder.success ? findSpec(folder.data, runGit) : folder;
}

const file = locate();
const spec = file.success ? await loadSpec(file.data, (url) => fetch(url)) : file;
if (!spec.success) {
	console.error(`spec:pull:local: ${spec.error}`);
	process.exit(1);
}
await writeContract(spec.data);
console.log(`vendored ${file.success ? file.data : ""} and generated its types`);
