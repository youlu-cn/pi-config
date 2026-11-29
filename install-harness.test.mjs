import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./install-harness.sh", import.meta.url));

for (const force of [false, true]) {
	test(`symlink to copy isolates deployed files without changing source (force=${force})`, (t) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-install-test-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const source = join(dir, "source");
		const harness = join(source, "harnesses/pi");
		const target = join(dir, "agent");
		mkdirSync(source);
		copyFileSync(script, join(source, "install-harness.sh"));
		const write = (path, content) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
		};
		write(join(harness, "config/settings.json"), '{"packages":[]}\n');
		for (const name of ["session-ui"]) {
			write(join(harness, `extensions/${name}/index.ts`), "export default function () {}\n");
			write(join(harness, `plugin-configs/${name}/config.json`), '{"enabled":true}\n');
			symlinkSync(`../../plugin-configs/${name}/config.json`, join(harness, `extensions/${name}/config.json`));
		}
		write(join(harness, "extensions/fast/index.ts"), "export default function () {}\n");
		write(join(harness, "plugin-configs/fast/config.json"), '{"enabled":false}\n');
		const run = (...args) => execFileSync("bash", [join(source, "install-harness.sh"), "--target", target, ...args], { encoding: "utf8" });
		run();
		assert.ok(lstatSync(join(target, "settings.json")).isSymbolicLink());
		assert.ok(lstatSync(join(target, "extensions/fast")).isSymbolicLink());
		assert.equal(readFileSync(join(target, "fast.json"), "utf8"), '{"enabled":false}\n');
		const copyArgs = ["--mode", "copy", ...(force ? ["--force"] : [])];
		run(...copyArgs, "--dry-run");
		run(...copyArgs);
		assert.equal(lstatSync(join(target, "settings.json")).isSymbolicLink(), false);
		const sourceSessionUi = join(harness, "extensions/session-ui");
		const targetSessionUi = join(target, "extensions/session-ui");
		assert.equal(lstatSync(targetSessionUi).isSymbolicLink(), false);
		assert.equal(lstatSync(join(targetSessionUi, "config.json")).isSymbolicLink(), false);
		assert.equal(readFileSync(join(targetSessionUi, "config.json"), "utf8"), '{"enabled":true}\n');
		assert.equal(readlinkSync(join(sourceSessionUi, "config.json")), "../../plugin-configs/session-ui/config.json");
		assert.deepEqual(readdirSync(sourceSessionUi).sort(), ["config.json", "index.ts"]);
		writeFileSync(join(targetSessionUi, "config.json"), '{"enabled":false}\n');
		assert.equal(readFileSync(join(sourceSessionUi, "config.json"), "utf8"), '{"enabled":true}\n');
		assert.equal(lstatSync(join(target, "extensions/fast")).isSymbolicLink(), false);
		assert.equal(lstatSync(join(target, "fast.json")).isSymbolicLink(), false);
		assert.equal(readFileSync(join(target, "fast.json"), "utf8"), '{"enabled":false}\n');
	});
}

function setupRulesInstall(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-install-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, "source");
	const home = join(dir, "home");
	const target = join(dir, "agent");
	mkdirSync(join(source, "harnesses/pi/config"), { recursive: true });
	mkdirSync(join(source, "rules"), { recursive: true });
	copyFileSync(script, join(source, "install-harness.sh"));
	writeFileSync(join(source, "harnesses/pi/config/settings.json"), '{"packages":[]}\n');
	writeFileSync(join(source, "rules/AGENTS.md"), "# Global rules\n");
	// Detected: codex, cursor, claude code (config dirs). Not detected: opencode, grok, agy.
	for (const d of [".codex", ".cursor", ".claude"]) mkdirSync(join(home, d), { recursive: true });
	// Restricted PATH keeps host-installed harness binaries out of detection.
	const env = { PATH: "/usr/bin:/bin", HOME: home };
	const run = (input, ...args) =>
		execFileSync("/bin/bash", [join(source, "install-harness.sh"), "--target", target, ...args], { encoding: "utf8", env, input });
	return { source, home, target, run, rules: join(source, "rules/AGENTS.md") };
}

test("rules: --yes installs AGENTS.md only to detected harnesses", (t) => {
	const { home, target, run, rules } = setupRulesInstall(t);
	const output = run("", "--yes");
	assert.equal(readlinkSync(join(home, ".codex/AGENTS.md")), rules);
	assert.equal(readlinkSync(join(home, ".claude/CLAUDE.md")), rules);
	assert.equal(readlinkSync(join(target, "AGENTS.md")), rules);
	const cursorRule = readFileSync(join(home, ".cursor/rules/global-agents.mdc"), "utf8");
	assert.match(cursorRule, /^---\n[\s\S]*alwaysApply: true\n---\n\n# Global rules\n$/);
	for (const d of [".config/opencode", ".grok", ".gemini"]) assert.throws(() => lstatSync(join(home, d)));
	assert.match(output, /\[SKIP\] grok: not detected/);
	// Re-running is idempotent: no backups, nothing to ask.
	const again = run("");
	assert.doesNotMatch(again, /BACKUP|\? \[y\/N\]/);
});

test("rules: prompts per harness; declining skips only that harness", (t) => {
	const { home, target, run } = setupRulesInstall(t);
	// Prompt order: codex, cursor, claude code, pi (opencode/grok/agy are not detected).
	const output = run("n\ny\nno\n\n");
	assert.match(output, /Install AGENTS\.md for codex/);
	assert.throws(() => lstatSync(join(home, ".codex/AGENTS.md")));
	assert.ok(lstatSync(join(home, ".cursor/rules/global-agents.mdc")).isFile());
	assert.throws(() => lstatSync(join(home, ".claude/CLAUDE.md")));
	assert.throws(() => lstatSync(join(target, "AGENTS.md")));
	assert.match(output, /\[SKIP\] codex: declined/);
	assert.match(output, /\[SKIP\] pi: declined/);
});

test("rules: EOF on stdin and --dry-run both install nothing", (t) => {
	const { home, target, run } = setupRulesInstall(t);
	run("", "--dry-run", "--yes");
	run("");
	for (const p of [join(home, ".codex/AGENTS.md"), join(home, ".claude/CLAUDE.md"), join(target, "AGENTS.md"), join(home, ".cursor/rules")]) {
		assert.throws(() => lstatSync(p));
	}
});

test("rules: copy mode installs real files and does not re-prompt when up to date", (t) => {
	const { home, run, rules } = setupRulesInstall(t);
	run("", "--yes", "--mode", "copy");
	const codexRule = join(home, ".codex/AGENTS.md");
	assert.equal(lstatSync(codexRule).isSymbolicLink(), false);
	assert.equal(readFileSync(codexRule, "utf8"), readFileSync(rules, "utf8"));
	const again = run("", "--mode", "copy").split("Deploying rules...")[1];
	assert.doesNotMatch(again, /BACKUP|\? \[y\/N\]/);
	assert.match(again, /\[OK\] codex: already up to date/);
});
