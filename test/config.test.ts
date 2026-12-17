import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	cloneDefaultConfig,
	compactBuiltInConfig,
	loadCustomFooterConfig,
	layoutRows,
	patchUserFooterConfig,
	resolveBuiltInItem,
	resolveUserConfigPath,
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
				builtIn: {
					cost: { enabled: false, slot: "top", order: 40 },
					unknownTag: { enabled: false },
				},
				items: {
					"output-speed": { slot: "stats", order: 55 },
					"codex-compact": { slot: "right", order: 10 },
				},
			}),
		);

		writeFileSync(
			join(projectDir, ".pi", "custom-footer.json"),
			JSON.stringify({
				builtIn: {
					cost: { enabled: true },
				},
				items: {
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
		// Project enabled=true merged over user slot="top", order=40
		assert.deepEqual(resolveBuiltInItem("cost", loaded.config), {
			tag: "cost",
			enabled: true,
			slot: "top",
			order: 40,
		});
		assert.deepEqual(resolveBuiltInItem("input", loaded.config), {
			tag: "input",
			enabled: true,
			slot: "stats",
			order: 10,
		});
		assert.deepEqual(loaded.config.items["output-speed"], { slot: "stats", order: 55 });
		assert.deepEqual(loaded.config.items["codex-compact"], { slot: "stats", order: 90 });
		assert.equal(loaded.projectConfigExists, true);
		assert.equal(loaded.projectOverrides?.defaultStatusSlot, undefined);
		assert.deepEqual(loaded.projectOverrides?.builtIn.cost, { enabled: true });
		assert.deepEqual(loaded.projectOverrides?.items["codex-compact"], { slot: "stats", order: 90 });
		assert.equal(loaded.warnings.length, 2);
		assert.ok(loaded.warnings.some((w) => w.includes("unknownTag")));
		assert.ok(loaded.warnings.some((w) => w.includes("defaultStatusSlot")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("saveUserFooterConfig compacts built-in defaults and round-trips configuration", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-save-"));
	try {
		const agentDir = join(root, "agent");
		const cfg = cloneDefaultConfig();
		cfg.defaultStatusSlot = "stats";
		cfg.builtIn.cost = { slot: "top", order: 40 };
		cfg.builtIn.input = { enabled: true, slot: "stats", order: 10 }; // matches defaults -> stripped
		cfg.items["output-speed"] = { slot: "stats", order: 55, enabled: true };

		const savedPath = saveUserFooterConfig(cfg, { agentDir });
		const rawSaved = JSON.parse(readFileSync(savedPath, "utf8")) as Record<string, unknown>;
		assert.deepEqual(rawSaved.builtIn, { cost: { slot: "top", order: 40 } });

		const reloaded = loadCustomFooterConfig({ agentDir });
		assert.equal(savedPath, reloaded.userConfigPath);
		assert.equal(reloaded.warnings.length, 0);
		assert.deepEqual(reloaded.config.builtIn, compactBuiltInConfig(cfg.builtIn));
		assert.deepEqual(reloaded.config.items, cfg.items);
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
			JSON.stringify({ customNote: "keep-me", items: { existing: { slot: "top" } } }),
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

test("loadCustomFooterConfig validates visible slots and items.replaces tags", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-replaces-"));
	try {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "custom-footer.json"),
			JSON.stringify({
				builtIn: {
					cost: { slot: "hidden", order: "bad" },
				},
				items: {
					"my-io": { replaces: ["input", "output", "bad-tag"], slot: "hidden" },
				},
			}),
		);
		const loaded = loadCustomFooterConfig({ agentDir });
		assert.deepEqual(loaded.config.items["my-io"]?.replaces, ["input", "output"]);
		assert.equal(loaded.config.items["my-io"]?.slot, undefined);
		assert.equal(loaded.config.builtIn.cost?.slot, undefined);
		assert.equal(loaded.config.builtIn.cost?.order, undefined);
		assert.equal(loaded.warnings.length, 4);
		assert.ok(loaded.warnings.some((w) => w.includes("replaces")));
		assert.ok(loaded.warnings.some((w) => w.includes("builtIn.cost.slot")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveUserConfigPath expands tilde agentDir and loadCustomFooterConfig honors projectTrusted", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-trust-"));
	try {
		assert.equal(
			resolveUserConfigPath({ agentDir: "~/custom-agent", homeDir: root }),
			join(root, "custom-agent", "custom-footer.json"),
		);
		assert.equal(
			resolveUserConfigPath({ agentDir: "~", homeDir: root }),
			join(root, "custom-footer.json"),
		);

		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pi", "custom-footer.json"),
			JSON.stringify({ builtIn: { cost: { enabled: false } } }),
		);

		const untrusted = loadCustomFooterConfig({
			agentDir,
			cwd: projectDir,
			projectTrusted: false,
		});
		assert.equal(untrusted.projectConfigExists, true);
		assert.equal(untrusted.projectConfigIgnored, true);
		assert.equal(untrusted.projectOverrides, undefined);
		assert.equal(resolveBuiltInItem("cost", untrusted.config).enabled, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rows merge by name while place and legacy slot replace each other atomically", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-custom-footer-rows-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const place = { row: "speed", side: "right" } as const;
		writeFileSync(join(agentDir, "custom-footer.json"), JSON.stringify({
			rows: { speed: { order: 25, overflow: "wrap" } },
			builtIn: { cost: { slot: "top", enabled: false } },
			items: { a: { place, order: 5 }, b: { slot: "stats" } },
		}));
		writeFileSync(join(cwd, ".pi", "custom-footer.json"), JSON.stringify({
			rows: { speed: { order: 8 }, "bad.name": {}, x: { overflow: "random" } },
			builtIn: { cost: { place } },
			items: { a: { slot: "right" }, b: { place }, c: { place: { row: "x", side: "center" } } },
		}));
		const { config, warnings } = loadCustomFooterConfig({ agentDir, cwd });
		assert.deepEqual(config.rows?.speed, { order: 8, overflow: "wrap" });
		assert.deepEqual(config.builtIn.cost, { enabled: false, place });
		assert.deepEqual(config.items.a, { slot: "right", order: 5 });
		assert.deepEqual(config.items.b, { place });
		assert.equal(config.items.c.place, undefined);
		assert.equal(warnings.length, 3);
		assert.deepEqual(loadCustomFooterConfig({ agentDir, cwd, projectTrusted: false }).config.items.a, { place, order: 5 });
		saveUserFooterConfig(config, { agentDir });
		assert.deepEqual(loadCustomFooterConfig({ agentDir }).config, config);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("row lookups ignore inherited options and compact aliases of built-in defaults", () => {
	const config = cloneDefaultConfig();
	config.rows = Object.create({ toString: { order: -5, overflow: "wrap" } });
	assert.deepEqual(layoutRows(config, ["toString.left"]).at(-1), {
		row: "toString", left: "toString.left", right: "toString.right", order: 100, overflow: "clip",
	});
	assert.deepEqual(compactBuiltInConfig({ cost: { place: { row: "stats", side: "left" } } }), {});
});
