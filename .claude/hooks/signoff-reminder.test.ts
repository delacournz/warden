import { describe, expect, test } from "bun:test";
import { classify, reminderFor } from "./signoff-reminder";

describe("classify", () => {
	test.each([
		["gh pr create --base develop", "opened"],
		["git push -u origin feat/x", "moved"],
		["git add . && git push", "moved"],
		["gh pr update-branch 12", "moved"],
		["cd x; gh pr create", "opened"],
	])("%s -> %s", (command, expected) => {
		expect(classify(command)).toBe(expected as "opened" | "moved");
	});

	test.each([
		["ls"],
		["gh pr view 3"],
		["gh pr merge 3 --rebase"],
		['echo "git push"'],
		['git commit -m "git push later"'],
		["git status"],
	])("%s -> no reminder", (command) => {
		expect(classify(command)).toBeNull();
	});

	test("create wins over push in one chain", () => {
		expect(classify("git push -u origin x && gh pr create")).toBe("opened");
	});
});

describe("reminderFor", () => {
	test("names the SHA-binding and the command", () => {
		expect(reminderFor("opened")).toContain("bun run signoff");
		expect(reminderFor("moved")).toContain("previous SHA");
	});
});
