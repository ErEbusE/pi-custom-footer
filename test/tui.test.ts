import assert from "node:assert/strict";
import test from "node:test";
import { cloneDefaultConfig, resolveBuiltInItem } from "../src/config.ts";
import { FooterRegistry } from "../src/registry.ts";
import {
	CONFIGURATOR_HELP_TEXT,
	applyConfiguratorToRawConfig,
	createFooterConfiguratorComponent,
	type ConfiguratorResult,
} from "../src/tui.ts";
import type { CustomFooterConfig, FooterThemeLike, TuiTextHelpers } from "../src/types.ts";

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

function moveToRow(
	comp: ReturnType<typeof createFooterConfiguratorComponent>,
	predicate: (row: ReturnType<typeof comp.controller.getRows>[number]) => boolean,
): void {
	const rows = comp.controller.getRows();
	const targetIdx = rows.findIndex(predicate);
	assert.ok(targetIdx >= 0, "target row not found");
	while (comp.controller.selectedIndex < targetIdx) comp.handleInput("down");
	while (comp.controller.selectedIndex > targetIdx) comp.handleInput("up");
	assert.equal(comp.controller.selectedIndex, targetIdx);
}

test("TUI configurator displays clear help guide, moves built-ins via +/-, and interleaves extensions via ←/→", () => {
	const previews: CustomFooterConfig[] = [];
	let renderCount = 0;
	let finished: ConfiguratorResult | undefined;

	const registry = new FooterRegistry();
	// Pure render/text item without statusKey should also be editable in TUI
	registry.register({ id: "pure-ext", slot: "stats", order: 100, text: "[PURE]" });

	const comp = createFooterConfiguratorComponent({
		initialConfig: cloneDefaultConfig(),
		seenStatusKeys: new Set(["build-status"]),
		registeredItems: registry.getItems(),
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
			previews.push(cfg);
		},
		done(res) {
			finished = res;
		},
	});

	// Rendered output shows 4 slot headers and the unambiguous help bar
	const wideLines = comp.render(120);
	assert.equal(wideLines.at(-1), CONFIGURATOR_HELP_TEXT);
	assert.equal(
		CONFIGURATOR_HELP_TEXT,
		"↑/↓ move • ←/→ reorder • +/- slot • Space toggle • r reset • Enter save • Esc cancel",
	);
	assert.ok(wideLines.some((line) => line.includes("── top (order=10, clip) ──")));
	assert.ok(wideLines.some((line) => line.includes("── stats (order=20, wrap) ──")));

	// On defaultStatusSlot (row 0), both ←/→ and +/- cycle defaultStatusSlot
	assert.equal(comp.controller.selectedIndex, 0);
	comp.handleInput("right"); // status -> hidden
	assert.equal(comp.controller.getWorkingConfig().defaultStatusSlot, "hidden");
	comp.handleInput("-"); // hidden -> status
	assert.equal(comp.controller.getWorkingConfig().defaultStatusSlot, "status");

	// Navigation skips non-selectable header rows
	comp.handleInput("down");
	const firstAfterDefault = comp.controller.getRows()[comp.controller.selectedIndex];
	assert.equal(firstAfterDefault.kind, "builtin");
	assert.equal(firstAfterDefault.tag, "cwd");

	// Select built-in `cost` (in stats), toggle OFF with Space, then move to `right` with `+`
	moveToRow(comp, (r) => r.kind === "builtin" && r.tag === "cost");
	comp.handleInput("space");
	assert.equal(resolveBuiltInItem("cost", previews.at(-1)!).enabled, false);
	assert.equal(resolveBuiltInItem("cost", previews.at(-1)!).slot, "stats");

	// Press `+` to move `cost` from stats -> right; cursor must follow `cost` into right!
	comp.handleInput("+");
	const followedRow = comp.controller.getRows()[comp.controller.selectedIndex];
	assert.equal(followedRow.kind, "builtin");
	assert.equal(followedRow.tag, "cost");
	assert.equal(followedRow.slot, "right");
	assert.equal(followedRow.enabled, false); // Space toggle state preserved across slot moves

	// Reorder `cost` earlier inside `right` using `←` (before `thinking`)
	comp.handleInput("left");
	const rightTags = comp.controller
		.getRows()
		.flatMap((r) => r.kind === "builtin" && r.slot === "right" ? [r.tag] : []);
	assert.ok(rightTags.indexOf("cost") < rightTags.indexOf("thinking"));

	// Reorder pure registered item `pure-ext` earlier with `←` so it interleaves before `context` in stats
	moveToRow(comp, (r) => r.kind === "item" && r.key === "pure-ext");
	comp.handleInput("left");
	const statsOrderKeys = comp.controller
		.getRows()
		.flatMap((r) => (r.kind === "builtin" || r.kind === "item") && r.slot === "stats"
			? [r.kind === "builtin" ? r.tag : r.key] : []);
	assert.ok(statsOrderKeys.indexOf("pure-ext") < statsOrderKeys.indexOf("context"));

	// Move unclaimed `build-status` from status -> top via `=` (unshifted `+`), then toggle OFF
	moveToRow(comp, (r) => r.kind === "item" && r.key === "build-status");
	comp.handleInput("=");
	const movedExt = comp.controller.getRows()[comp.controller.selectedIndex];
	assert.equal(movedExt.kind, "item");
	assert.equal(movedExt.key, "build-status");
	assert.equal(movedExt.slot, "top");
	comp.handleInput("space");
	assert.equal(comp.controller.getWorkingConfig().items["build-status"]?.enabled, false);
	assert.equal(comp.controller.getWorkingConfig().items["build-status"]?.slot, "top");

	// Narrow render fits within terminal width
	const narrowLines = comp.render(50);
	assert.ok(narrowLines.length > 0);
	for (const line of narrowLines) {
		assert.ok(line.length <= 50);
	}

	comp.handleInput("enter");
	assert.equal(finished?.action, "save");
	if (finished?.action === "save") {
		assert.equal(finished.config.builtIn.cost?.enabled, false);
		assert.equal(finished.config.builtIn.cost?.slot, "right");
		assert.equal(finished.config.items["build-status"]?.slot, "top");
		assert.equal(finished.config.items["build-status"]?.enabled, false);
		assert.ok(
			(finished.config.items["pure-ext"]?.order ?? 999) <
				(finished.config.builtIn.context?.order ?? 70),
		);
	}
	assert.ok(renderCount >= 6);
});

test("TUI configurator handles tied orders cleanly when reordering with ←/→", () => {
	const cfg = cloneDefaultConfig();
	cfg.items["ext-a"] = { slot: "status", order: 100 };
	cfg.items["ext-b"] = { slot: "status", order: 100 };

	const comp = createFooterConfiguratorComponent({
		initialConfig: cfg,
		seenStatusKeys: new Set(["ext-a", "ext-b"]),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: { requestRender() {} },
		theme: plainTheme,
		keybindings: createKeybindings(),
		helpers: simpleHelpers,
		matchesKey: (data, key) => data === key,
		onPreviewChange() {},
		done() {},
	});

	moveToRow(comp, (r) => r.kind === "item" && r.key === "ext-b");
	comp.handleInput("left");
	const statusKeys = comp.controller
		.getRows()
		.flatMap((r) => r.kind === "item" && r.slot === "status" ? [r.key] : []);
	assert.deepEqual(statusKeys, ["ext-b", "ext-a"]);
});

test("TUI configurator cancel returns cancel action, reset clears edits, and raw patch preserves metadata", () => {
	let finished: ConfiguratorResult | undefined;
	const cfg = cloneDefaultConfig();
	cfg.builtIn.cwd = { enabled: false, slot: "stats", order: 5 };
	cfg.items["ext-a"] = { slot: "stats", order: 10, enabled: true };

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

	// Toggle defaultStatusSlot via Space: status -> hidden -> status
	comp.handleInput("space");
	assert.equal(comp.controller.getWorkingConfig().defaultStatusSlot, "hidden");
	comp.handleInput("space");
	assert.equal(comp.controller.getWorkingConfig().defaultStatusSlot, "status");

	// Reset restores defaults
	comp.handleInput("r");
	assert.deepEqual(comp.controller.getWorkingConfig().builtIn, {});
	assert.deepEqual(comp.controller.getWorkingConfig().items, {});

	// Applying reset config to raw preserves unknown top-level fields and deletes removed items
	const raw: Record<string, unknown> = {
		customNote: "keep",
		items: {
			"ext-a": { slot: "stats", order: 10, color: "accent" },
			"untouched-item": { slot: "top", color: "success" },
		},
	};
	applyConfiguratorToRawConfig(raw, comp.controller.getWorkingConfig(), cfg);
	assert.equal(raw.customNote, "keep");
	assert.deepEqual(raw.builtIn, {});
	assert.deepEqual(raw.items, { "untouched-item": { slot: "top", color: "success" } });

	comp.handleInput("escape");
	assert.equal(finished?.action, "cancel");
});

test("TUI configurator decodes Kitty CSI-u and xterm modifyOtherKeys printable keys via decodePrintableKey", () => {
	let finished: ConfiguratorResult | undefined;
	const decodePrintableKey = (data: string): string | undefined => {
		const map: Record<string, string> = {
			"\x1b[106u": "j",
			"\x1b[27;2;43~": "+", // xterm modifyOtherKeys Shift+= (+)
			"\x1b[61:43;2u": "+", // Kitty CSI-u Shift+= (+)
			"\x1b[45u": "-",
			"\x1b[114u": "r",
			"\x1b[113u": "q",
		};
		return map[data];
	};

	const comp = createFooterConfiguratorComponent({
		initialConfig: cloneDefaultConfig(),
		seenStatusKeys: new Set(),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: { requestRender() {} },
		theme: plainTheme,
		keybindings: createKeybindings(),
		helpers: simpleHelpers,
		matchesKey: (data, key) => data === key,
		decodePrintableKey,
		onPreviewChange() {},
		done(res) {
			finished = res;
		},
	});

	// Move down to `cwd` via Kitty CSI-u `j`, then move `cwd` from top -> stats via modifyOtherKeys `+`
	comp.handleInput("\x1b[106u");
	assert.equal(comp.controller.getRows()[comp.controller.selectedIndex].kind, "builtin");
	comp.handleInput("\x1b[27;2;43~");
	assert.equal(resolveBuiltInItem("cwd", comp.controller.getWorkingConfig()).slot, "stats");

	// Move `cwd` again stats -> right via Kitty CSI-u shifted `+`, then back to stats via `-`
	comp.handleInput("\x1b[61:43;2u");
	assert.equal(resolveBuiltInItem("cwd", comp.controller.getWorkingConfig()).slot, "right");
	comp.handleInput("\x1b[45u");
	assert.equal(resolveBuiltInItem("cwd", comp.controller.getWorkingConfig()).slot, "stats");

	// Ctrl+r sequence (not decoded as printable) must NOT reset config
	comp.handleInput("\x1b[114;5u");
	assert.equal(resolveBuiltInItem("cwd", comp.controller.getWorkingConfig()).slot, "stats");

	// Kitty CSI-u `r` resets config and `q` cancels
	comp.handleInput("\x1b[114u");
	assert.deepEqual(comp.controller.getWorkingConfig().builtIn, {});
	comp.handleInput("\x1b[113u");
	assert.equal(finished?.action, "cancel");
});

test("named sides work with +/- and Space; saving edits never copies untouched project placement", () => {
	const cfg = cloneDefaultConfig();
	cfg.rows = { metrics: { order: 25, overflow: "wrap" } };
	cfg.items.speed = { slot: "right", order: 65 };
	cfg.items.other = { place: { row: "metrics", side: "left" }, order: 8 };
	cfg.builtIn.cost = { place: { row: "metrics", side: "right" }, order: 9 };
	const comp = createFooterConfiguratorComponent({
		initialConfig: cfg,
		projectOverrides: { builtIn: { cost: cfg.builtIn.cost }, items: { other: cfg.items.other } },
		seenStatusKeys: new Set(["speed", "other"]),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: { requestRender() {} },
		theme: plainTheme,
		keybindings: createKeybindings(),
		helpers: simpleHelpers,
		matchesKey: (data, key) => data === key,
		onPreviewChange() {},
		done() {},
	});
	moveToRow(comp, (r) => r.kind === "item" && r.key === "speed");
	comp.handleInput("+");
	comp.handleInput("space");
	assert.deepEqual(comp.controller.getWorkingConfig().items.speed,
		{ place: { row: "metrics", side: "left" }, order: 18, enabled: false });
	comp.handleInput("+");
	comp.handleInput("space");
	comp.handleInput("left");
	const saved = comp.controller.getWorkingConfig();
	assert.deepEqual(saved.items.speed, { place: { row: "metrics", side: "right" }, order: 19, enabled: true });
	const raw: Record<string, unknown> = { items: { speed: { slot: "right", color: "accent" } } };
	applyConfiguratorToRawConfig(raw, saved, cfg);
	assert.deepEqual(raw.items, { speed: { ...saved.items.speed, color: "accent" } });
	assert.deepEqual(raw.builtIn, {}, "project placement never causes a global reorder");
	assert.equal(raw.rows, undefined);
	comp.handleInput("+");
	assert.equal(saved.items.speed.slot, "status");
	assert.equal(saved.items.speed.place, undefined);
});

test("reset clears hidden user layout fields while preserving project rules and JSON-only row definitions", () => {
	const cfg = cloneDefaultConfig();
	cfg.rows = { activity: { order: 35, overflow: "wrap" } };
	const project = { defaultStatusSlot: "status" as const, builtIn: { cost: { slot: "stats" as const } }, items: {} };
	cfg.builtIn.cost = { slot: "stats" };
	const comp = createFooterConfiguratorComponent({
		initialConfig: cfg,
		projectOverrides: project,
		seenStatusKeys: new Set(["check"]),
		registeredItems: [],
		apiStatusRoutes: new Map(),
		tui: { requestRender() {} }, theme: plainTheme, keybindings: createKeybindings(),
		helpers: simpleHelpers, matchesKey: (data, key) => data === key,
		onPreviewChange() {}, done() {},
	});
	const raw = {
		defaultStatusSlot: "right", builtIn: { cost: { slot: "top", explanation: "keep" } },
		items: { check: { slot: "top", order: 20, color: "accent", truncate: false } }, rows: cfg.rows,
	};
	comp.handleInput("r");
	moveToRow(comp, (row) => row.kind === "item" && row.key === "check");
	comp.handleInput("space");
	applyConfiguratorToRawConfig(raw, comp.controller.getWorkingConfig(), cfg, { reset: true, project });
	assert.equal(raw.defaultStatusSlot, undefined);
	assert.deepEqual(raw.builtIn, { cost: { explanation: "keep" } });
	assert.deepEqual(raw.items, { check: { color: "accent", truncate: false, enabled: false } });
	assert.deepEqual(raw.rows, cfg.rows);
	assert.equal(comp.controller.getWorkingConfig().builtIn.cost?.slot, "stats");
});

test("same-named native and registered items appear separately until explicitly bound", () => {
	const registry = new FooterRegistry();
	registry.register({ id: "io", text: "independent" });
	const deps = {
		initialConfig: cloneDefaultConfig(), seenStatusKeys: new Set(["io"]),
		registeredItems: registry.getItems(), apiStatusRoutes: new Map(),
		tui: { requestRender() {} }, theme: plainTheme, keybindings: createKeybindings(),
		helpers: simpleHelpers, matchesKey: (data: string, key: string) => data === key,
		onPreviewChange() {}, done() {},
	};
	const labels = (regs: typeof deps.registeredItems) =>
		createFooterConfiguratorComponent({ ...deps, registeredItems: regs }).controller.getRows()
			.flatMap((row) => row.kind === "item" ? [row.label] : []);
	assert.deepEqual(labels(registry.getItems()), ["ext:io", "native:io"]);
	registry.update("io", { statusKey: "io" });
	assert.deepEqual(labels(registry.getItems()), ["ext:io"]);
});
