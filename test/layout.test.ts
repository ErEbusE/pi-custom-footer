import assert from "node:assert/strict";
import { sep } from "node:path";
import test from "node:test";
import { cloneDefaultConfig } from "../src/config.ts";
import {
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

const mockHelpers: TuiTextHelpers = {
	visibleWidth(text: string): number {
		return stripAnsi(text).length;
	},
	truncateToWidth(text: string, maxWidth: number, ellipsis = ""): string {
		if (maxWidth <= 0) return "";
		const plain = stripAnsi(text);
		if (plain.length <= maxWidth) return text;
		if (!ellipsis || maxWidth <= stripAnsi(ellipsis).length) {
			return plain.slice(0, maxWidth);
		}
		const keep = Math.max(0, maxWidth - stripAnsi(ellipsis).length);
		return `${plain.slice(0, keep)}${ellipsis}`;
	},
	wrapTextWithAnsi(text: string, width: number): string[] {
		if (width <= 0) return [];
		const plain = stripAnsi(text);
		if (plain.length <= width) return [text];
		const lines: string[] = [];
		for (let i = 0; i < plain.length; i += width) {
			lines.push(plain.slice(i, i + width));
		}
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

test("computeSessionStats aggregates assistant, usage, toolResult, and compaction entries", () => {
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
});

test("buildStatsLines wraps stats cleanly while keeping right-hand model on last line", () => {
	const lines = buildStatsLines(
		["↑1.5k", "↓500", "R10k", "CH80.0%", "$0.012", "12.3%/200k (auto)", "⚡45.2tok/s TTFT200ms"],
		"claude-sonnet • high",
		60,
		mockHelpers,
	);
	assert.equal(lines.length, 2);
	assert.ok(lines[0].includes("↑1.5k"));
	assert.ok(lines[1].endsWith("claude-sonnet • high"));
	assert.ok(lines[1].includes("⚡45.2tok/s TTFT200ms"));
	for (const line of lines) {
		assert.ok(line.length <= 60);
	}
});

test("renderFooterLines mounts registered statusKey items inline and excludes them from bottom line", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "output-speed",
		statusKey: "output-speed",
		slot: "stats",
		order: 100,
	});
	registry.register({
		id: "custom-badge",
		slot: "right",
		order: 10,
		text: "[fast]",
	});
	registry.register({
		id: "top-tag",
		slot: "top",
		order: 10,
		text: "prod",
	});

	const statuses = new Map<string, string>([
		["output-speed", "⚡42.0tok/s TTFT150ms"],
		["other-ext", "Ready"],
	]);

	const lines = renderFooterLines({
		width: 120,
		theme: plainTheme,
		helpers: mockHelpers,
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
		config: cloneDefaultConfig(),
	});

	assert.equal(lines.length, 3);
	assert.equal(lines[0], "/tmp/project (main) • refactor prod");
	assert.ok(lines[1].includes("↑1.2k ↓300 R800 CH40.0% $0.015 10.0%/200k (auto) ⚡42.0tok/s TTFT150ms"));
	assert.ok(lines[1].endsWith("(openai) gpt-5 • medium [fast]"));
	assert.equal(lines[2], "Ready");
});

test("renderFooterLines preserves pre-styled ANSI statuses while applying dim to plain text", () => {
	const registry = new FooterRegistry();
	registry.register({ id: "plain", statusKey: "plain", slot: "stats", order: 10 });
	registry.register({ id: "ansi", statusKey: "ansi", slot: "stats", order: 20 });

	const statuses = new Map<string, string>([
		["plain", "plain-stat"],
		["ansi", "\x1b[32m✓\x1b[39m ok"],
	]);

	const lines = renderFooterLines({
		width: 120,
		theme: tagTheme,
		helpers: mockHelpers,
		cwd: "/tmp",
		gitBranch: null,
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: statuses,
		registeredItems: registry.getItems(),
		config: cloneDefaultConfig(),
	});

	assert.ok(lines[1].includes("[dim:plain-stat]"));
	assert.ok(lines[1].includes("\x1b[32m✓\x1b[39m ok"));
	assert.ok(!lines[1].includes("[dim:\x1b[32m"));
});

test("renderFooterLines respects config statusRoutes overrides and defaultStatusSlot promotion", () => {
	const registry = new FooterRegistry();
	registry.register({ id: "spd", statusKey: "output-speed", slot: "stats", order: 100 });

	const config = cloneDefaultConfig();
	config.defaultStatusSlot = "stats";
	config.statusRoutes["noisy"] = { slot: "hidden" };
	config.statusRoutes["output-speed"] = { slot: "right", order: -10, color: "accent" };

	const statuses = new Map<string, string>([
		["output-speed", "⚡99tok/s"],
		["codex-compact", "ctx 40%"],
		["noisy", "should-hide"],
	]);

	const lines = renderFooterLines({
		width: 120,
		theme: tagTheme,
		helpers: mockHelpers,
		cwd: "/tmp",
		gitBranch: null,
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: true,
		sessionStats: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: statuses,
		registeredItems: registry.getItems(),
		config,
	});

	// No bottom status line because codex-compact was promoted, output-speed moved to right, noisy hidden
	assert.equal(lines.length, 2);
	assert.ok(lines[1].includes("[dim:ctx 40%]"));
	assert.ok(lines[1].includes("[accent:⚡99tok/s] [dim:m1]"));
	assert.ok(!lines.join("\n").includes("should-hide"));
});

test("renderFooterLines invokes dynamic render callbacks with context", () => {
	const registry = new FooterRegistry();
	registry.register({
		id: "dynamic-ctx",
		slot: "stats",
		order: -5,
		render: (ctx) => `${ctx.gitBranch ?? "no-git"}:${ctx.sessionStats.output}`,
	});

	const lines = renderFooterLines({
		width: 120,
		theme: plainTheme,
		helpers: mockHelpers,
		cwd: "/tmp",
		gitBranch: "feat/x",
		sessionName: undefined,
		model: { id: "m1", provider: "p1" },
		thinkingLevel: "off",
		availableProviderCount: 1,
		contextUsage: undefined,
		autoCompactEnabled: false,
		sessionStats: { input: 10, output: 77, cacheRead: 0, cacheWrite: 0, cost: 0 },
		extensionStatuses: new Map(),
		registeredItems: registry.getItems(),
		config: cloneDefaultConfig(),
	});

	assert.ok(lines[1].startsWith("feat/x:77 ↑10 ↓77"));
});
