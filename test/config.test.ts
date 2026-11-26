import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	cloneDefaultConfig,
	loadCustomFooterConfig,
	patchUserFooterConfig,
	saveUserFooterConfig,
} from "../src/config.ts";

test("loadCustomFooterConfig merges user and project configs and reports warnings safely", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-test-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });

		writeFileSync(
			join(agentDir, "custom-footer.json"),
			JSON.stringify({
				defaultStatusSlot: "stats",
				statusRoutes: {
					"output-speed": { slot: "stats", order: 100 },
					"codex-compact": "right",
				},
				builtIn: { cost: false },
			}),
		);

		writeFileSync(
			join(projectDir, ".pi", "custom-footer.json"),
			JSON.stringify({
				statusRoutes: {
					"codex-compact": { slot: "stats", order: 90 },
				},
				defaultStatusSlot: "invalid-slot",
			}),
		);

		const loaded = loadCustomFooterConfig({
			agentDir,
			cwd: projectDir,
			configDirName: ".pi",
		});

		assert.equal(loaded.config.defaultStatusSlot, "stats");
		assert.equal(loaded.config.builtIn.cost, false);
		assert.equal(loaded.config.builtIn.input, true);
		assert.deepEqual(loaded.config.statusRoutes["output-speed"], { slot: "stats", order: 100 });
		assert.deepEqual(loaded.config.statusRoutes["codex-compact"], { slot: "stats", order: 90 });
		assert.equal(loaded.projectConfigExists, true);
		assert.equal(loaded.warnings.length, 1);
		assert.ok(loaded.warnings[0].includes("defaultStatusSlot"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("saveUserFooterConfig round-trips configuration", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-save-"));
	try {
		const agentDir = join(root, "agent");
		const cfg = cloneDefaultConfig();
		cfg.defaultStatusSlot = "stats";
		cfg.statusRoutes["output-speed"] = { slot: "stats", order: 50 };

		const savedPath = saveUserFooterConfig(cfg, { agentDir });
		const reloaded = loadCustomFooterConfig({ agentDir });
		assert.equal(savedPath, reloaded.userConfigPath);
		assert.equal(reloaded.warnings.length, 0);
		assert.deepEqual(reloaded.config, cfg);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("patchUserFooterConfig preserves unknown keys and refuses to overwrite broken JSON", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-patch-"));
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const cfgPath = join(agentDir, "custom-footer.json");

		writeFileSync(
			cfgPath,
			JSON.stringify({ customNote: "keep-me", statusRoutes: { existing: { slot: "top" } } }),
		);
		const okRes = patchUserFooterConfig(
			(raw) => {
				raw.defaultStatusSlot = "stats";
			},
			{ agentDir },
		);
		assert.equal(okRes.ok, true);
		const updated = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
		assert.equal(updated.customNote, "keep-me");
		assert.equal(updated.defaultStatusSlot, "stats");
		assert.equal("builtIn" in updated, false);

		// Broken JSON must not be clobbered
		const brokenRaw = "{ broken json, }";
		writeFileSync(cfgPath, brokenRaw);
		const badRes = patchUserFooterConfig(
			(raw) => {
				raw.defaultStatusSlot = "status";
			},
			{ agentDir },
		);
		assert.equal(badRes.ok, false);
		assert.equal(readFileSync(cfgPath, "utf8"), brokenRaw);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("loadCustomFooterConfig validates statusRoutes.replaces tags", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-replaces-"));
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "custom-footer.json"),
			JSON.stringify({
				statusRoutes: {
					"my-io": { replaces: ["input", "output", "bad-tag"] },
				},
			}),
		);
		const loaded = loadCustomFooterConfig({ agentDir });
		assert.deepEqual(loaded.config.statusRoutes["my-io"]?.replaces, ["input", "output"]);
		assert.equal(loaded.warnings.length, 1);
		assert.ok(loaded.warnings[0].includes("replaces"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("loadCustomFooterConfig validates and normalizes builtInOrder", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-order-"));
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "custom-footer.json"),
			JSON.stringify({
				builtInOrder: ["context", "cost", "context", "bad-tag"],
			}),
		);
		const loaded = loadCustomFooterConfig({ agentDir });
		assert.equal(loaded.config.builtInOrder[0], "context");
		assert.equal(loaded.config.builtInOrder[1], "cost");
		assert.equal(loaded.config.builtInOrder.length, 13);
		assert.equal(loaded.warnings.length, 1);
		assert.ok(loaded.warnings[0].includes("builtInOrder"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
