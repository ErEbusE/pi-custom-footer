import assert from "node:assert/strict";
import { sep } from "node:path";
import test from "node:test";
import { cloneDefaultConfig } from "../src/config.ts";
import {
	applyColor,
	buildStatsLines,
	computeSessionStats,
	formatCwd,
	formatTokens,
	renderFooterLines,
} from "../src/layout.ts";
import { FooterRegistry } from "../src/registry.ts";
import type { FooterThemeLike, TuiTextHelpers } from "../src/types.ts";

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

function charDisplayWidth(ch: string): number {
	const code = ch.codePointAt(0) ?? 0;
	if (
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3000 && code <= 0x303f) ||
		(code >= 0xff00 && code <= 0xffef) ||
		code >= 0x1f300
	) {
		return 2;
	}
	return 1;
}

function measureWidth(text: string): number {
	let width = 0;
	for (const ch of stripAnsi(text)) {
		width += charDisplayWidth(ch);
	}
	return width;
}

function sliceByWidth(text: string, maxWidth: number): string {
	let width = 0;
	let out = "";
	for (const ch of stripAnsi(text)) {
		const w = charDisplayWidth(ch);
		if (width + w > maxWidth) break;
		out += ch;
		width += w;
	}
	return out;
}

const wideAwareHelpers: TuiTextHelpers = {
	visibleWidth: measureWidth,
	truncateToWidth(text: string, maxWidth: number, ellipsis = ""): string {
		if (maxWidth <= 0) return "";
		if (measureWidth(text) <= maxWidth) return text;
		const ellWidth = measureWidth(ellipsis);
		if (!ellipsis || maxWidth <= ellWidth) return sliceByWidth(text, maxWidth);
		return `${sliceByWidth(text, maxWidth - ellWidth)}${ellipsis}`;
	},
	wrapTextWithAnsi(text: string, width: number): string[] {
		if (width <= 0) return [];
		if (measureWidth(text) <= width) return [text];
		const lines: string[] = [];
		let current = "";
		let currentW = 0;
		for (const ch of stripAnsi(text)) {
			const w = charDisplayWidth(ch);
			if (currentW + w > width && current.length > 0) {
				lines.push(current);
				current = ch;
				currentW = w;
			} else {
				current += ch;
				currentW += w;
			}
		}
		if (current) lines.push(current);
		return lines;
	},
};

const plainTheme: FooterThemeLike = {
	fg(_color: string, text: string): string {
		return text;
	},
};

const tagTheme: FooterThemeLike = {
	fg(color: string, text: string): string {
		return `[${color}:${text}]`;
	},
};

test("formatTokens matches Pi compact token formatting", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(12600), "13k");
	assert.equal(formatTokens(1250000), "1.3M");
	assert.equal(formatTokens(12500000), "13M");
});

test("formatCwd abbreviates home directory without matching sibling prefixes", () => {
	const home = sep === "\\" ? "C:\\Users\\alice" : "/home/alice";
	const inside = sep === "\\" ? "C:\\Users\\alice\\repo" : "/home/alice/repo";
	const sibling = sep === "\\" ? "C:\\Users\\alice2\\repo" : "/home/alice2/repo";
	assert.equal(formatCwd(home, home), "~");
	assert.equal(formatCwd(inside, home), `~${sep}repo`);
	assert.equal(formatCwd(sibling, home), sibling);
});

test("computeSessionStats aggregates entries and guards against Infinity/NaN cache rates", () => {
	const stats = computeSessionStats(
		[
			{ type: "usage", usage: { input: 100, output: 20, cost: { total: 0.001 } } },
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 200, output: 50, cacheRead: 600, cacheWrite: 200, cost: { total: 0.004 } },
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					usage: { input: 50, output: 10, cost: { total: 0.001 } },
				},
			},
			{
				type: "compaction",
				usage: { input: 150, output: 40, cost: { total: 0.002 } },
			},
		],
		"s1",
		"l1",
	);

	assert.equal(stats.input, 500);
	assert.equal(stats.output, 120);
	assert.equal(stats.cacheRead, 600);
	assert.equal(stats.cacheWrite, 200);
	assert.ok(Math.abs(stats.cost - 0.008) < 1e-9);
	assert.equal(stats.latestCacheHitRate, 60);

	const badStats = computeSessionStats(
		[
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 10, cacheRead: Number.POSITIVE_INFINITY, cacheWrite: 0 },
				},
			},
		],
		"s2",
		"l2",
	);
	assert.equal(badStats.latestCacheHitRate, 0);

	const nanLines = renderFooterLines({
		width: 80,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp",
		gitBranch: null,
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: {
			input: 10,
			output: 5,
			cacheRead: 5,
			cacheWrite: 0,
			cost: 0,
			latestCacheHitRate: Number.NaN,
		},
		extensionStatuses: new Map(),
		registeredItems: [],
		config: cloneDefaultConfig(),
	});
	assert.ok(!nanLines.join("\n").includes("CHNaN%"));
});

test("buildStatsLines wraps CJK and narrow widths without exceeding width", () => {
	const lines = buildStatsLines(
		["↑1.5k", "↓500", "状态中文", "⚡45.2tok/s"],
		"claude-sonnet • high",
		28,
		wideAwareHelpers,
	);
	for (const line of lines) {
		assert.ok(measureWidth(line) <= 28, `line exceeded width: ${line}`);
	}

	assert.deepEqual(buildStatsLines(["a"], "model", 0, wideAwareHelpers), []);
	const narrowRightOnly = buildStatsLines([], "very-long-model-name", 8, wideAwareHelpers);
	assert.equal(narrowRightOnly.length, 1);
	assert.ok(measureWidth(narrowRightOnly[0]) <= 8);
});

test("renderFooterLines mounts registered statusKey items inline and respects programmatic routeStatus", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "output-speed",
		statusKey: "output-speed",
		slot: "stats",
		order: 100,
	});
	registry.routeStatus("output-speed", { slot: "right", order: -5 });
	registry.register({ id: "right-after", slot: "right", order: 100, text: "[fast]" });
	registry.register({ id: "top-tag", slot: "top", order: 100, text: "prod" });

	const statuses = new Map<string, string>([
		["output-speed", "⚡42.0tok/s"],
		["other-ext", "Ready"],
	]);

	const baseInput = {
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp/project",
		homeDir: "/home/user",
		gitBranch: "main",
		sessionName: "refactor",
		model: { id: "gpt-5", provider: "openai", reasoning: true, contextWindow: 200000 },
		thinkingLevel: "medium",
		availableProviderCount: 2,
		contextUsage: { tokens: 20000, contextWindow: 200000, percent: 10 },
		autoCompactEnabled: true,
		sessionStats: {
			input: 1200,
			output: 300,
			cacheRead: 800,
			cacheWrite: 0,
			cost: 0.015,
			latestCacheHitRate: 40,
		},
		extensionStatuses: statuses,
		registeredItems: registry.getItems(),
		apiStatusRoutes: registry.getStatusRoutes(),
		config: cloneDefaultConfig(),
	};

	// Stats = 48 cols, candidateRight with "(openai)" = 41 cols -> exact fit at 91 (48+2+41), omit provider at 90
	const lines91 = renderFooterLines({ ...baseInput, width: 91 });
	assert.equal(lines91.length, 3);
	assert.equal(lines91[0], "/tmp/project (main) • refactor prod");
	assert.ok(!lines91[1].includes("⚡42.0tok/s ⚡42.0tok/s"));
	assert.ok(lines91[1].endsWith("⚡42.0tok/s (openai) gpt-5 • medium [fast]"));
	assert.equal(lines91[2], "Ready");
	for (const line of lines91) {
		assert.ok(measureWidth(line) <= 91);
	}

	const lines90 = renderFooterLines({ ...baseInput, width: 90 });
	assert.ok(lines90[1].endsWith("⚡42.0tok/s gpt-5 • medium [fast]"));
	for (const line of lines90) {
		assert.ok(measureWidth(line) <= 90);
	}
});

test("renderFooterLines sanitizes non-SGR escapes/newlines and isolates failing renderers/themes", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "broken-with-status",
		statusKey: "fallback-key",
		slot: "stats",
		render: () => {
			throw new Error("boom");
		},
	});
	registry.register({
		id: "ansi-and-osc",
		slot: "stats",
		order: 100,
		prefix: "|\n",
		text: "\x1b]0;title\x07\x1b[32m✓\x1b[39m ok\nnext",
	});

	const throwingTheme: FooterThemeLike = {
		fg(color: string, text: string): string {
			if (color === "unknown-color") throw new Error("bad color");
			return tagTheme.fg(color, text);
		},
	};
	assert.equal(applyColor("hi", "unknown-color", true, "dim", throwingTheme), "hi");

	const lines = renderFooterLines({
		width: 120,
		theme: throwingTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp",
		gitBranch: "feat\nbranch",
		sessionName: "line1\nline2",
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: new Map([["fallback-key", "native-ok"]]),
		registeredItems: registry.getItems(),
		config: cloneDefaultConfig(),
	});

	assert.equal(lines.length, 3);
	assert.equal(lines[0], "[dim:/tmp] [dim:(feat branch)] [dim:• line1 line2]");
	assert.ok(lines[1].includes("| \x1b[32m✓\x1b[39m ok next"));
	assert.ok(!lines[1].includes("\x1b]0;"));
	assert.equal(lines[2], "native-ok");
});

test("renderFooterLines invokes dynamic render callbacks with frozen sessionStats copy", () => {
	const registry = new FooterRegistry();
	const originalStats = { input: 10, output: 77, cacheRead: 0, cacheWrite: 0, cost: 0 };
	registry.register({
		id: "dynamic-ctx",
		slot: "stats",
		order: -5,
		render: (ctx) => {
			assert.throws(() => {
				ctx.sessionStats.output = 9999;
			});
			return `${ctx.gitBranch ?? "no-git"}:${ctx.sessionStats.output}`;
		},
	});

	const lines = renderFooterLines({
		width: 120,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp",
		gitBranch: "feat/x",
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: originalStats,
		extensionStatuses: new Map(),
		registeredItems: registry.getItems(),
		config: cloneDefaultConfig(),
	});

	assert.equal(originalStats.output, 77);
	assert.ok(lines[1].startsWith("feat/x:77 ↑10 ↓77"));
});

test("unified slot pipeline moves built-ins across slots, interleaves plugins by order, and adapts context formatting", () => {
	const registry = new FooterRegistry();
	// Interleave between output (20) and cacheRead (30)
	registry.register({ id: "mid-badge", slot: "stats", order: 25, text: "[MID]" });

	const config = cloneDefaultConfig();
	// Move cost & context to top, move model & thinking together to top, move provider to stats, move sessionName to status
	config.builtIn.cost = { slot: "top", order: 40 };
	config.builtIn.model = { slot: "top", order: 50 };
	config.builtIn.thinking = { slot: "top", order: 60 };
	config.builtIn.provider = { slot: "stats", order: 5 };
	config.builtIn.sessionName = { slot: "status", order: 10 };
	// Move context to right
	config.builtIn.context = { slot: "right", order: 10 };

	const lines = renderFooterLines({
		width: 140,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp/app",
		gitBranch: "main",
		sessionName: "my-sess",
		model: { id: "gpt-5", provider: "openai", reasoning: true, contextWindow: 100000 },
		thinkingLevel: "high",
		availableProviderCount: 2,
		contextUsage: { tokens: 20000, contextWindow: 100000, percent: 20 },
		autoCompactEnabled: false,
		sessionStats: { input: 1200, output: 300, cacheRead: 500, cacheWrite: 0, cost: 0.01 },
		extensionStatuses: new Map(),
		registeredItems: registry.getItems(),
		config,
	});

	// top: model + thinking moved together -> thinking still gets "• high" because model precedes it in same slot!
	assert.equal(lines[0], "/tmp/app (main) $0.010 gpt-5 • high");
	// stats: provider moved to stats (no right-width drop), plugin interleaved at order=25 between output and cacheRead
	assert.ok(lines[1].startsWith("(openai) ↑1.2k ↓300 [MID] R500"));
	// right: context moved to right
	assert.ok(lines[1].endsWith("20.0%/100k"));
	// status: sessionName moved out of top -> standalone without leading "• "
	assert.equal(lines[2], "my-sess");

	// When thinking is moved away from model into stats, it drops the "• " prefix
	const configSplitThinking = cloneDefaultConfig();
	configSplitThinking.builtIn.thinking = { slot: "stats", order: 80 };
	const splitLines = renderFooterLines({
		width: 140,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp/app",
		gitBranch: "main",
		sessionName: "my-sess",
		model: { id: "gpt-5", provider: "openai", reasoning: true, contextWindow: 100000 },
		thinkingLevel: "high",
		availableProviderCount: 1,
		contextUsage: { tokens: 20000, contextWindow: 100000, percent: 20 },
		autoCompactEnabled: false,
		sessionStats: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: new Map(),
		registeredItems: [],
		config: configSplitThinking,
	});
	assert.ok(splitLines[1].includes("20.0%/100k high"));
	assert.ok(!splitLines[1].includes("• high"));
	assert.ok(splitLines[1].endsWith("gpt-5"));
});

test("replaces follows target built-in tag across slots and falls back when empty", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "custom-io",
		statusKey: "io-stat",
		replaces: ["input", "output"],
	});
	registry.register({
		id: "custom-cost",
		statusKey: "cost-stat",
		replaces: "cost",
	});
	registry.register({
		id: "custom-model",
		replaces: "model",
		text: "CustomModel",
	});

	const config = cloneDefaultConfig();
	// Move cost to top -> custom-cost (no explicit slot) must follow cost into top!
	config.builtIn.cost = { slot: "top", order: 40 };

	const base = {
		width: 140,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp/app",
		gitBranch: "main",
		sessionName: "s1",
		model: { id: "gpt-5", provider: "openai", reasoning: true, contextWindow: 100000 },
		thinkingLevel: "high",
		availableProviderCount: 2,
		contextUsage: { tokens: 20000, contextWindow: 100000, percent: 20 },
		autoCompactEnabled: true,
		sessionStats: { input: 1200, output: 300, cacheRead: 500, cacheWrite: 0, cost: 0.01 },
		registeredItems: registry.getItems(),
		config,
	};

	const activeLines = renderFooterLines({
		...base,
		extensionStatuses: new Map([
			["io-stat", "IO:1.2k/300"],
			["cost-stat", "COST:$0.01"],
		]),
	});
	assert.equal(activeLines[0], "/tmp/app (main) • s1 COST:$0.01");
	assert.ok(activeLines[1].includes("IO:1.2k/300 R500 20.0%/100k (auto)"));
	assert.ok(!activeLines[1].includes("↑1.2k"));
	assert.ok(!activeLines[1].includes("↓300"));
	assert.ok(activeLines[1].endsWith("(openai) CustomModel • high"));

	// Empty statusKey falls back to native built-in in its moved slot
	const fallbackLines = renderFooterLines({
		...base,
		extensionStatuses: new Map(),
	});
	assert.equal(fallbackLines[0], "/tmp/app (main) • s1 $0.010");
	assert.ok(fallbackLines[1].includes("↑1.2k ↓300 R500 20.0%/100k (auto)"));
});

test("disabling a registered status-bound item via config.items does not leak statusKey to bottom line", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "speed-item",
		statusKey: "speed",
		slot: "stats",
		order: 100,
	});
	const config = cloneDefaultConfig();
	config.items["speed-item"] = { enabled: false };

	const lines = renderFooterLines({
		width: 120,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp",
		gitBranch: null,
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: new Map([["speed", "⚡40tok/s"]]),
		registeredItems: registry.getItems(),
		config,
	});
	assert.ok(!lines.join("\n").includes("⚡40tok/s"));
});

test("computeSessionStats counts Pi 1.8.0 pi.appendUsage entries of any kind and preserves latestCacheHitRate", () => {
	const entries = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 100, output: 40, cacheRead: 300, cacheWrite: 0, cost: { total: 0.005 } },
			},
		},
		{
			type: "usage",
			kind: "subagent",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			note: "explorer",
			usage: { input: 250, output: 60, cacheRead: 50, cacheWrite: 100, cost: { total: 0.012 } },
		},
		{
			type: "usage",
			kind: "cache_warm",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: { input: 0, output: 0, cacheRead: 500, cacheWrite: 0, cost: { total: 0.003 } },
		},
	];

	const stats = computeSessionStats(entries, "sess-usage", "leaf-usage", entries.length);
	assert.equal(stats.entryCount, 3);
	assert.equal(stats.input, 350);
	assert.equal(stats.output, 100);
	assert.equal(stats.cacheRead, 850);
	assert.equal(stats.cacheWrite, 100);
	assert.ok(Math.abs(stats.cost - 0.02) < 1e-9);
	// Usage entries do not overwrite the latest assistant message cache hit rate (300 / 400 = 75%).
	assert.equal(stats.latestCacheHitRate, 75);
});

test("renderFooterLines formats subscription cost with (sub) suffix and exposes usingSubscription in context", () => {
	const registry = new FooterRegistry();
	let observedSub: boolean | undefined;
	registry.register({
		id: "sub-check",
		slot: "stats",
		order: 80,
		render: (ctx) => {
			observedSub = ctx.usingSubscription;
			return undefined;
		},
	});

	const linesZeroCost = renderFooterLines({
		width: 100,
		theme: plainTheme,
		helpers: wideAwareHelpers,
		cwd: "/tmp",
		gitBranch: null,
		sessionName: undefined,
		model: { id: "claude-sonnet", provider: "anthropic" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		usingSubscription: true,
		sessionStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: new Map(),
		registeredItems: registry.getItems(),
		config: cloneDefaultConfig(),
	});
	assert.equal(observedSub, true);
	assert.ok(linesZeroCost[1].includes("$0.000 (sub)"));
});

function namedFixture({ thinking = false } = {}) {
	const registry = new FooterRegistry();
	const config = cloneDefaultConfig();
	for (const tag of ["cwd", "context", "model", "provider"] as const) config.builtIn[tag] = { enabled: false };
	const extensionStatuses = new Map<string, string>();
	const render = (width: number) => renderFooterLines({
		width, theme: plainTheme, helpers: wideAwareHelpers, config, extensionStatuses,
		cwd: "/tmp", gitBranch: null, sessionName: undefined, availableProviderCount: 2,
		model: { id: "model", provider: "api", reasoning: thinking }, thinkingLevel: thinking ? "high" : undefined,
		contextUsage: undefined, autoCompactEnabled: false,
		sessionStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		registeredItems: registry.getItems(), apiStatusRoutes: registry.getStatusRoutes(),
	});
	return { config, registry, extensionStatuses, render };
}

test("each row lays out left items before clipping its own right side, including after resize", () => {
	const { config, registry, render } = namedFixture();
	config.rows = { speed: { order: 15, overflow: "wrap" }, empty: { order: 1 } };
	let calls = 0;
	registry.register({ id: "one", place: { row: "speed", side: "left" }, text: "10tok/s" });
	registry.register({ id: "two", place: { row: "speed", side: "left" }, text: "TTFT200ms" });
	registry.register({ id: "r", place: { row: "speed", side: "right" }, render: () => {
		calls++;
		return "gpt-very-long";
	} });
	registry.register({ id: "s", slot: "stats", text: "ok" });
	registry.register({ id: "status", slot: "right", text: "model" });
	assert.deepEqual(render(16), ["10tok/s", "TTFT200ms  gpt-v", "ok         model"]);
	assert.equal(calls, 1);
	assert.deepEqual(render(17), ["10tok/s TTFT200ms", "ok          model"]);
	assert.deepEqual(render(18), ["10tok/s TTFT200ms", "ok           model"]);
	assert.deepEqual(render(19), ["10tok/s TTFT200ms", "ok            model"]);
	assert.deepEqual(render(20), ["10tok/s TTFT200ms  g", "ok             model"]);
	assert.deepEqual(render(16), ["10tok/s", "TTFT200ms  gpt-v", "ok         model"]);
	registry.update("r", { visible: false });
	assert.deepEqual(render(16), ["10tok/s", "TTFT200ms", "ok         model"]);
	assert.equal(calls, 6);
});

test("named right side drops provider first; anchors follow moved tags or fall back when empty", () => {
	const { config, registry, render } = namedFixture();
	config.builtIn.model = { place: { row: "latency", side: "right" } };
	config.builtIn.provider = { place: { row: "latency", side: "right" } };
	registry.register({ id: "left", place: { row: "latency", side: "left" }, text: "A" });
	registry.register({ id: "alias", replaces: "model", text: "short" });
	assert.deepEqual(render(14), ["A  (api) short"]);
	assert.deepEqual(render(13), ["A       short"]);
	assert.deepEqual(render(7), ["A  shor"]);
	registry.update("alias", { text: "" });
	assert.deepEqual(render(7), ["A  mod…"]);
	registry.update("left", { slot: "top" });
	assert.deepEqual(render(7), ["A", "  model"]);
	registry.update("left", { place: { row: "latency", side: "left" } });
	assert.deepEqual(render(7), ["A  mod…"]);
});

test("ANSI, wide chars, a one-cell viewport and native routes respect each row's budget", () => {
	const { config, registry, extensionStatuses, render } = namedFixture();
	config.rows = { custom: { overflow: "wrap" } };
	registry.register({ id: "wide", place: { row: "custom", side: "left" }, text: "\x1b[32m状态\x1b[0m" });
	registry.routeStatus("speed", { slot: "hidden", place: { row: "custom", side: "right" } });
	extensionStatuses.set("speed", "😊fast");
	assert.deepEqual(render(0), []);
	for (let w = 1; w < 20; w++) {
		for (const line of render(w)) assert.ok(measureWidth(line) > 0 && measureWidth(line) <= w);
	}
	assert.deepEqual(render(7).map(stripAnsi), ["状态"]);
	assert.deepEqual(render(8).map(stripAnsi), ["状态  😊"]);
	config.items.speed = { slot: "top" };
	assert.deepEqual(render(8).map(stripAnsi), ["😊fast", "状态"]);
});

test("four items sharing one source toggle independently without leaking a claimed native summary", () => {
	const { config, registry, extensionStatuses, render } = namedFixture();
	extensionStatuses.set("output-speed", "summary");
	const ids = ["live", "avg", "ttft", "avgTTFT"];
	for (const [i, id] of ids.entries()) {
		registry.register({ id, source: "speed", statusKey: i === 0 ? "output-speed" : undefined,
			place: { row: i < 2 ? "top" : "perf", side: i % 2 === 0 ? "left" : "right" }, render: () => id });
	}
	for (let mask = 0; mask < 16; mask++) {
		ids.forEach((id, i) => { config.items[id] = { enabled: Boolean(mask & (1 << i)) }; });
		const lines = render(32);
		assert.deepEqual(lines.flatMap((line) => line.trim().split(/ +/)), ids.filter((_, i) => mask & (1 << i)));
		assert.equal(lines.length, Number(Boolean(mask & 3)) + Number(Boolean(mask & 12)));
	}
	assert.equal(registry.unregisterSource("speed"), 4);
	assert.deepEqual(render(32), ["summary"]);
});

test("phone-width stats preserve model and thinking without fragmenting existing statistics", () => {
	const { config, registry, render } = namedFixture({ thinking: true });
	config.builtIn.model = {};
	config.builtIn.thinking = {};
	config.builtIn.provider = {};
	const long = "A".repeat(37);
	registry.register({ id: "prefix", slot: "stats", text: long, order: 1 });
	registry.register({ id: "tail", slot: "stats", text: "TTFT200ms", order: 2 });
	for (const width of [40, 48, 50, 60]) {
		const lines = render(width);
		const visible = lines.map(stripAnsi).join(" ");
		assert.ok(visible.includes(long));
		assert.ok(visible.includes("TTFT200ms"));
		assert.ok(visible.includes("model • high"));
		assert.ok(lines.every((line) => measureWidth(line) <= width));
	}
	assert.deepEqual(render(48), [long, "TTFT200ms" + " ".repeat(27) + "model • high"]);
	config.builtIn.model = { place: { row: "t", side: "right" } };
	config.builtIn.thinking = { place: { row: "t", side: "right" } };
	config.rows = { t: { overflow: "wrap" } };
	registry.register({ id: "full", place: { row: "t", side: "left" }, text: "L".repeat(50) });
	assert.equal(render(50).at(-1)?.trim(), "model • high");
});

test("explicit atomic right values do not lose units; ordinary native labels may still clip", () => {
	const { registry, extensionStatuses, config, render } = namedFixture();
	const left = "L".repeat(19);
	registry.register({ id: "left", place: { row: "metrics", side: "left" }, text: left });
	registry.register({ id: "ttft", place: { row: "metrics", side: "right" }, text: "TTFT120ms", truncate: false });
	assert.deepEqual(render(27), [left]);
	assert.deepEqual(render(30), [left + "  TTFT120ms"]);

	extensionStatuses.set("ext-progress", "Loading build");
	config.items["ext-progress"] = { place: { row: "metrics", side: "right" }, order: 110 };
	assert.deepEqual(render(27), [left + "  Loadin"]);
	config.items["ext-progress"].truncate = false;
	assert.deepEqual(render(27), [left]);
});

test("clip rows compress the path tail and branch prefix to show right-hand model and thinking", () => {
	const config = cloneDefaultConfig();
	config.builtIn.model = { place: { row: "top", side: "right" } };
	config.builtIn.thinking = { place: { row: "top", side: "right" } };
	config.builtIn.provider = { place: { row: "top", side: "right" } };
	config.builtIn.context = { enabled: false };
	for (const width of [40, 50, 60]) {
		const [line] = renderFooterLines({
			config, width, theme: plainTheme, helpers: wideAwareHelpers,
			cwd: "/home/chats/extra/very-long/absolute/path/project", gitBranch: "feat/very-long-feature-name",
			sessionName: undefined, model: { id: "gpt-model-code", provider: "api", reasoning: true },
			thinkingLevel: "high", contextUsage: undefined, autoCompactEnabled: false,
			availableProviderCount: 2, sessionStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
			extensionStatuses: new Map(), registeredItems: [],
		});
		assert.match(line, /…\/project/);
		assert.match(line, /\(feat\//);
		assert.match(line, width === 40 ? /gpt-model-co… • high$/ : /gpt-model-code • high$/);
		assert.ok(measureWidth(line) <= width);
	}
});

test("native statuses use the map's latest value and only explicit binding claims a native key", () => {
	const { registry, extensionStatuses, render } = namedFixture();
	extensionStatuses.set("io", "old");
	extensionStatuses.set("io", "latest");
	registry.register({ id: "io", text: "distinct" });
	assert.deepEqual(render(60), ["distinct", "latest"]);
	registry.update("io", { statusKey: "io" });
	assert.deepEqual(render(60), ["latest"]);
	registry.update("io", { visible: false });
	assert.deepEqual(render(60), []);
	registry.unregister("io");
	assert.deepEqual(render(60), ["latest"]);
	extensionStatuses.delete("io");
	assert.deepEqual(render(60), []);
});
