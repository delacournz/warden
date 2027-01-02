import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import a11yMd from "../../../skills/warden/references/a11y.md" with { type: "text" };
import authoringMd from "../../../skills/warden/references/authoring.md" with { type: "text" };
import cloudMd from "../../../skills/warden/references/cloud.md" with { type: "text" };
import commandsMd from "../../../skills/warden/references/commands.md" with { type: "text" };
import hostsMd from "../../../skills/warden/references/hosts.md" with { type: "text" };
import leasesMd from "../../../skills/warden/references/leases.md" with { type: "text" };
import nativeMd from "../../../skills/warden/references/native.md" with { type: "text" };
import perfMd from "../../../skills/warden/references/perf.md" with { type: "text" };
import physicalMd from "../../../skills/warden/references/physical.md" with { type: "text" };
import specsMd from "../../../skills/warden/references/specs.md" with { type: "text" };
import suitesMd from "../../../skills/warden/references/suites.md" with { type: "text" };
import troubleshootingMd from "../../../skills/warden/references/troubleshooting.md" with { type: "text" };
import troubleshootingAxMd from "../../../skills/warden/references/troubleshooting-ax.md" with { type: "text" };
import troubleshootingBuildsMd from "../../../skills/warden/references/troubleshooting-builds.md" with { type: "text" };
import troubleshootingClaimsMd from "../../../skills/warden/references/troubleshooting-claims.md" with { type: "text" };
import troubleshootingConditionsMd from "../../../skills/warden/references/troubleshooting-conditions.md" with {
	type: "text",
};
import troubleshootingDrivingMd from "../../../skills/warden/references/troubleshooting-driving.md" with {
	type: "text",
};
import troubleshootingHostsMd from "../../../skills/warden/references/troubleshooting-hosts.md" with { type: "text" };
import troubleshootingPhysicalMd from "../../../skills/warden/references/troubleshooting-physical.md" with {
	type: "text",
};
import troubleshootingRunnersMd from "../../../skills/warden/references/troubleshooting-runners.md" with {
	type: "text",
};
import troubleshootingSpecsMd from "../../../skills/warden/references/troubleshooting-specs.md" with { type: "text" };
import troubleshootingViewMd from "../../../skills/warden/references/troubleshooting-view.md" with { type: "text" };
import uiMd from "../../../skills/warden/references/ui.md" with { type: "text" };
import ruleMd from "../../../skills/warden/rules/warden.md" with { type: "text" };
import skillMd from "../../../skills/warden/SKILL.md" with { type: "text" };

/**
 * The warden agent skill folder. Source of truth: `skills/warden/` at the repo root (so
 * `skills add delacournz/warden` finds it); embedded here by `bun build --compile`.
 */
export const SKILL_NAME = "warden";

export const SKILL_PATHS = [
	"SKILL.md",
	"references/ui.md",
	"references/commands.md",
	"references/leases.md",
	"references/a11y.md",
	"references/perf.md",
	"references/physical.md",
	"references/specs.md",
	"references/authoring.md",
	"references/suites.md",
	"references/cloud.md",
	"references/hosts.md",
	"references/native.md",
	"references/troubleshooting.md",
	"references/troubleshooting-claims.md",
	"references/troubleshooting-driving.md",
	"references/troubleshooting-ax.md",
	"references/troubleshooting-specs.md",
	"references/troubleshooting-builds.md",
	"references/troubleshooting-conditions.md",
	"references/troubleshooting-physical.md",
	"references/troubleshooting-hosts.md",
	"references/troubleshooting-runners.md",
	"references/troubleshooting-view.md",
] as const;
export type SkillPath = (typeof SKILL_PATHS)[number];

export const SKILL_FILES: Readonly<Record<SkillPath, string>> = {
	"SKILL.md": skillMd,
	"references/ui.md": uiMd,
	"references/commands.md": commandsMd,
	"references/leases.md": leasesMd,
	"references/a11y.md": a11yMd,
	"references/perf.md": perfMd,
	"references/physical.md": physicalMd,
	"references/specs.md": specsMd,
	"references/authoring.md": authoringMd,
	"references/suites.md": suitesMd,
	"references/cloud.md": cloudMd,
	"references/hosts.md": hostsMd,
	"references/native.md": nativeMd,
	"references/troubleshooting.md": troubleshootingMd,
	"references/troubleshooting-claims.md": troubleshootingClaimsMd,
	"references/troubleshooting-driving.md": troubleshootingDrivingMd,
	"references/troubleshooting-ax.md": troubleshootingAxMd,
	"references/troubleshooting-specs.md": troubleshootingSpecsMd,
	"references/troubleshooting-builds.md": troubleshootingBuildsMd,
	"references/troubleshooting-conditions.md": troubleshootingConditionsMd,
	"references/troubleshooting-physical.md": troubleshootingPhysicalMd,
	"references/troubleshooting-hosts.md": troubleshootingHostsMd,
	"references/troubleshooting-runners.md": troubleshootingRunnersMd,
	"references/troubleshooting-view.md": troubleshootingViewMd,
};

export const SKILL_MD: string = SKILL_FILES["SKILL.md"];

/** The always-loaded rule, installed as `~/.claude/rules/warden.md` (not part of the skill folder install). */
export const RULE_PATH = "rules/warden.md";
export const RULE_MD: string = ruleMd;

/** An embedded file by its path inside `skills/warden/` (`SKILL.md`, `references/ui.md`, `rules/warden.md`). */
export function embeddedFile(name: string): string | undefined {
	if (name === RULE_PATH) return RULE_MD;
	for (const path of SKILL_PATHS) if (path === name) return SKILL_FILES[path];
	return undefined;
}

/** Skill files under `dir` that are absent or differ from the embedded copy (shared by install + doctor). */
export function staleSkillFiles(dir: string): { missing: SkillPath[]; outdated: SkillPath[] } {
	const missing: SkillPath[] = [];
	const outdated: SkillPath[] = [];
	for (const path of SKILL_PATHS) {
		const file = join(dir, path);
		if (!existsSync(file)) missing.push(path);
		else if (readFileSync(file, "utf8") !== SKILL_FILES[path]) outdated.push(path);
	}
	return { missing, outdated };
}

/** The folder the skill's files live in: `dir`, or the folder it links to. A link to nothing is removed, so `dir` becomes a real folder. */
function skillTarget(dir: string): string {
	try {
		if (!lstatSync(dir).isSymbolicLink()) return dir;
	} catch {
		return dir;
	}
	if (existsSync(dir)) return realpathSync(dir);
	unlinkSync(dir);
	return dir;
}

const REFERENCES = "references";

/**
 * Write the embedded skill folder to `dir` (an agent's `skills/warden`), each file through a temp file + rename.
 * A `references/*.md` the skill no longer has is removed; any other file there is left alone.
 */
export function writeSkillFolder(dir: string): void {
	const target = skillTarget(dir);
	for (const path of SKILL_PATHS) {
		const file = join(target, path);
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.tmp-${process.pid}`;
		writeFileSync(tmp, SKILL_FILES[path]);
		renameSync(tmp, file);
	}
	const kept = new Set<string>(SKILL_PATHS);
	for (const name of readdirSync(join(target, REFERENCES))) {
		if (name.endsWith(".md") && !kept.has(`${REFERENCES}/${name}`)) rmSync(join(target, REFERENCES, name));
	}
}
