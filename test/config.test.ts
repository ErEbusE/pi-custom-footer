import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	cloneDefaultConfig,
	loadCustomFooterConfig,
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
