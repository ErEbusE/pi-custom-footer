import assert from "node:assert/strict";
import test from "node:test";
import { cloneDefaultConfig } from "../src/config.ts";
import {
	applyConfiguratorToRawConfig,
	createFooterConfiguratorComponent,
	type ConfiguratorResult,
} from "../src/tui.ts";
import type { FooterThemeLike, TuiTextHelpers } from "../src/types.ts";

const plainTheme: FooterThemeLike = {
	fg(_color: string, text: string): string {
		return text;
	},
};

const simpleHelpers: Pick<TuiTextHelpers, "truncateToWidth" | "visibleWidth"> = {
	visibleWidth: (text: string) => text.length,
	truncateToWidth: (text: string, maxWidth: number, ellipsis = "") =>
		text.length <= maxWidth ? text : text.slice(0, Math.max(0, maxWidth - ellipsis.length)) + ellipsis,
};

function createKeybindings() {
	const map: Record<string, string> = {
		up: "tui.select.up",
		down: "tui.select.down",
		pageUp: "tui.select.pageUp",
		pageDown: "tui.select.pageDown",
		enter: "tui.select.confirm",
		escape: "tui.select.cancel",
	};
	return {
		matches(data: string, action: string) {
			return map[data] === action;
		},
	};
}

test("TUI configurator toggles built-in flags, reorders tags within a zone, and updates live preview", () => {
	const previews: Array<{ cost: boolean; statsOrder: string[] }> = [];
	let renderCount = 0;
	let finished: ConfiguratorResult | undefined;

	const comp = createFooterConfiguratorComponent({
		initialConfig: cloneDefaultConfig(),
		seenStatusKeys: new Set(["build-status"]),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: {
			requestRender() {
				renderCount++;
			},
		},
		theme: plainTheme,
		keybindings: createKeybindings(),
		helpers: simpleHelpers,
		matchesKey: (data, key) => data === key,
		onPreviewChange(cfg) {
			previews.push({
				cost: cfg.builtIn.cost,
				statsOrder: cfg.builtInOrder.filter(
					(t) =>
						t === "input" ||
						t === "output" ||
						t === "cacheRead" ||
						t === "cacheWrite" ||
						t === "cacheHitRate" ||
						t === "cost" ||
						t === "context",
				),
			});
		},
		done(res) {
			finished = res;
		},
	});

	// Row 0 is defaultStatusSlot; rows 1..3 are top; row 4 is input, ..., row 9 is cost, row 10 is context
	const rows = comp.controller.getRows();
	const costIdx = rows.findIndex((r) => r.kind === "builtin" && r.tag === "cost");
	assert.ok(costIdx > 0);
	for (let i = 0; i < costIdx; i++) comp.handleInput("down");

	// Toggle cost OFF and move it earlier twice (before cacheWrite)
	comp.handleInput("space");
	comp.handleInput("[");
	comp.handleInput("[");
	assert.equal(previews.at(-1)?.cost, false);
	const statsOrder = previews.at(-1)?.statsOrder ?? [];
	assert.ok(statsOrder.indexOf("cost") < statsOrder.indexOf("cacheHitRate"));
	assert.ok(statsOrder.indexOf("cost") < statsOrder.indexOf("cacheWrite"));

	// Verify rendered output fits terminal width
	const lines = comp.render(50);
	assert.ok(lines.length > 0);
	for (const line of lines) {
		assert.ok(line.length <= 50);
	}

	// Move to extension row (last row), cycle slot and adjust order
	const extIdx = comp.controller.getRows().findIndex((r) => r.kind === "status-route" && r.key === "build-status");
	while (comp.controller.selectedIndex < extIdx) comp.handleInput("down");
	comp.handleInput("right"); // status -> hidden -> ... wait: status -> hidden (index 3 -> 4)
	comp.handleInput("right"); // hidden -> stats (wraps to 0)
	comp.handleInput("["); // order 200 -> 190

	comp.handleInput("enter");
	assert.equal(finished?.action, "save");
	if (finished?.action === "save") {
		assert.equal(finished.config.builtIn.cost, false);
		assert.equal(finished.config.statusRoutes["build-status"]?.slot, "stats");
		assert.equal(finished.config.statusRoutes["build-status"]?.order, 190);
	}
	assert.ok(renderCount >= 5);
});

test("TUI configurator cancel returns cancel action and reset clears edits", () => {
	let finished: ConfiguratorResult | undefined;
	const cfg = cloneDefaultConfig();
	cfg.builtIn.cwd = false;
	cfg.statusRoutes["ext-a"] = { slot: "stats", order: 10 };

	const comp = createFooterConfiguratorComponent({
		initialConfig: cfg,
		seenStatusKeys: new Set(["ext-a"]),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: { requestRender() {} },
		theme: plainTheme,
		keybindings: createKeybindings(),
		helpers: simpleHelpers,
		matchesKey: (data, key) => data === key,
		onPreviewChange() {},
		done(res) {
			finished = res;
		},
	});

	comp.handleInput("r");
	assert.equal(comp.controller.getWorkingConfig().builtIn.cwd, true);
	assert.deepEqual(comp.controller.getWorkingConfig().statusRoutes, {});

	// Applying reset config to raw preserves unknown top-level fields and deletes removed routes
	const raw: Record<string, unknown> = {
		customNote: "keep",
		statusRoutes: { "ext-a": { slot: "stats", order: 10 } },
	};
	applyConfiguratorToRawConfig(raw, comp.controller.getWorkingConfig(), cfg);
	assert.equal(raw.customNote, "keep");
	assert.deepEqual(raw.statusRoutes, {});

	comp.handleInput("escape");
	assert.equal(finished?.action, "cancel");
});
