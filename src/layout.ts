/**
 * Footer formatting, usage aggregation, slot resolution, and layout engine.
 *
 * Replicates Pi's native footer layout (and pi-token-speed's smart stats-line
 * wrapping) while allowing plugins and status routes to mount into any slot.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
	CachedSessionStats,
	CustomFooterConfig,
	FooterColor,
	FooterContextUsageLike,
	FooterModelLike,
	FooterRenderContext,
	FooterSlot,
	FooterThemeLike,
	ResolvedFooterItem,
	SessionUsageTotals,
	StatusRouteConfig,
	TuiTextHelpers,
} from "./types.ts";

const ANSI_CSI_PATTERN = /\x1b\[[0-9;]*m/;

export function hasAnsi(text: string): boolean {
	return ANSI_CSI_PATTERN.test(text);
}

export function sanitizeSingleLine(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

export function formatCwd(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	const relativeToHome = relative(resolve(home), resolve(cwd));
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export function applyColor(
	text: string,
	color: FooterColor,
	preserveAnsi: boolean,
	defaultColor: FooterColor,
	theme: FooterThemeLike,
): string {
	if (!text) return "";
	if (preserveAnsi && hasAnsi(text)) {
		return text;
	}
	const resolvedColor = color === "auto" ? defaultColor : color;
	if (!resolvedColor || resolvedColor === "auto") {
		return text;
	}
	return theme.fg(resolvedColor, text);
}

export function wrapStatsParts(
	parts: string[],
	width: number,
	helpers: Pick<TuiTextHelpers, "visibleWidth" | "wrapTextWithAnsi">,
): string[] {
	if (width <= 0) return [];
	const lines: string[] = [];
	let current = "";

	for (const part of parts) {
		const partWidth = helpers.visibleWidth(part);
		if (partWidth > width) {
			if (current) lines.push(current);
			const wrapped = helpers.wrapTextWithAnsi(part, width);
			lines.push(...wrapped.slice(0, -1));
			current = wrapped[wrapped.length - 1] ?? "";
		} else if (!current) {
			current = part;
		} else if (helpers.visibleWidth(current) + 1 + partWidth <= width) {
			current += ` ${part}`;
		} else {
			lines.push(current);
			current = part;
		}
	}

	if (current) lines.push(current);
	return lines;
}

export function buildStatsLines(
	parts: string[],
	right: string,
	width: number,
	helpers: TuiTextHelpers,
): string[] {
	if (width <= 0) return [];

	if (!right) {
		return wrapStatsParts(parts, width, helpers);
	}

	const rightWidth = helpers.visibleWidth(right);
	if (parts.length === 0) {
		if (rightWidth <= width) {
			return [`${" ".repeat(width - rightWidth)}${right}`];
		}
		return [helpers.truncateToWidth(right, width, "")];
	}

	const stats = parts.join(" ");
	const statsWidth = helpers.visibleWidth(stats);

	// Keep Pi's original single-row behavior while the statistics fit: the stats
	// stay intact and the right-hand label gets only the remaining width.
	if (statsWidth <= width) {
		if (statsWidth + 2 + rightWidth <= width) {
			return [`${stats}${" ".repeat(width - statsWidth - rightWidth)}${right}`];
		}
		const available = width - statsWidth - 2;
		const truncatedRight = available > 0 ? helpers.truncateToWidth(right, available, "") : "";
		return [
			`${stats}${" ".repeat(Math.max(0, width - statsWidth - helpers.visibleWidth(truncatedRight)))}${truncatedRight}`,
		];
	}

	// For wrapped stats, reserve room for the right-hand label on the final row.
	// Move a suffix of complete stat items there; earlier items wrap in order.
	let suffixStart = parts.length;
	const availableForSuffix = width - rightWidth - 2;
	for (let index = parts.length - 1; index >= 0; index--) {
		const suffix = parts.slice(index).join(" ");
		if (helpers.visibleWidth(suffix) <= availableForSuffix) suffixStart = index;
		else break;
	}

	if (suffixStart < parts.length) {
		const prefixLines = wrapStatsParts(parts.slice(0, suffixStart), width, helpers);
		const suffix = parts.slice(suffixStart).join(" ");
		const suffixWidth = helpers.visibleWidth(suffix);
		return [...prefixLines, `${suffix}${" ".repeat(width - suffixWidth - rightWidth)}${right}`];
	}

	// If the final stat item cannot share a row with the right-hand label, wrap
	// it to the available width and truncate the right label only when needed.
	const last = parts[parts.length - 1];
	if (!last) return wrapStatsParts(parts, width, helpers);
	const prefixLines = wrapStatsParts(parts.slice(0, -1), width, helpers);
	const rightBudget = Math.min(rightWidth, Math.max(0, width - 3));
	const lastStatsWidth = Math.max(1, width - rightBudget - (rightBudget > 0 ? 2 : 0));
	const wrappedLast = helpers.wrapTextWithAnsi(last, lastStatsWidth);
	const precedingLines = [...prefixLines];
	for (const wrappedLine of wrappedLast.slice(0, -1)) {
		const previous = precedingLines[precedingLines.length - 1];
		if (previous && helpers.visibleWidth(previous) + 1 + helpers.visibleWidth(wrappedLine) <= width) {
			precedingLines[precedingLines.length - 1] = `${previous} ${wrappedLine}`;
		} else {
			precedingLines.push(wrappedLine);
		}
	}
	const finalStats = wrappedLast[wrappedLast.length - 1] ?? "";
	const finalStatsWidth = helpers.visibleWidth(finalStats);
	const remainingForRight = Math.max(0, width - finalStatsWidth - 2);
	const truncatedRight =
		remainingForRight > 0
			? helpers.truncateToWidth(right, Math.min(rightBudget, remainingForRight), "")
			: "";
	const padding = truncatedRight
		? Math.max(2, width - finalStatsWidth - helpers.visibleWidth(truncatedRight))
		: 0;
	return [...precedingLines, `${finalStats}${" ".repeat(padding)}${truncatedRight}`];
}

export interface SessionUsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

export interface SessionEntryLike {
	type: string;
	usage?: SessionUsageLike;
	message?: {
		role?: string;
		usage?: SessionUsageLike;
	};
}

function addUsage(totals: SessionUsageTotals, usage: SessionUsageLike | undefined): void {
	if (!usage) return;
	totals.input += Number.isFinite(usage.input) ? (usage.input ?? 0) : 0;
	totals.output += Number.isFinite(usage.output) ? (usage.output ?? 0) : 0;
	totals.cacheRead += Number.isFinite(usage.cacheRead) ? (usage.cacheRead ?? 0) : 0;
	totals.cacheWrite += Number.isFinite(usage.cacheWrite) ? (usage.cacheWrite ?? 0) : 0;
	totals.cost += Number.isFinite(usage.cost?.total) ? (usage.cost?.total ?? 0) : 0;
}

export function computeSessionStats(
	entries: Iterable<SessionEntryLike>,
	sessionId: string,
	leafId: string | null,
): CachedSessionStats {
	const stats: CachedSessionStats = {
		sessionId,
		leafId,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};

	for (const entry of entries) {
		if (entry.type === "usage") {
			addUsage(stats, entry.usage);
		} else if (entry.type === "message" && entry.message?.role === "assistant") {
			addUsage(stats, entry.message.usage);
			const usage = entry.message.usage;
			if (usage) {
				const promptTokens =
					(usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
				stats.latestCacheHitRate =
					promptTokens > 0 ? ((usage.cacheRead ?? 0) / promptTokens) * 100 : undefined;
			}
		} else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
			addUsage(stats, entry.message.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsage(stats, entry.usage);
		}
	}

	return stats;
}

type OrderedSlotFragment = {
	order: number;
	seq: number;
	sortKey: string;
	rendered: string;
};

function evaluateRegisteredItem(
	item: ResolvedFooterItem,
	renderCtx: FooterRenderContext,
	statusRouteOverride: StatusRouteConfig | undefined,
): { slot: FooterSlot; order: number; text: string } | undefined {
	if (!item.visible) return undefined;

	const slot = statusRouteOverride?.slot ?? item.slot;
	if (slot === "hidden") return undefined;

	let rawText: string | undefined;
	if (item.render) {
		try {
			const result = item.render(renderCtx);
			if (Array.isArray(result)) {
				rawText = result.filter((part) => typeof part === "string" && part.length > 0).join(" ");
			} else if (typeof result === "string") {
				rawText = result;
			}
		} catch {
			return undefined;
		}
	} else if (item.statusKey) {
		rawText = renderCtx.extensionStatuses.get(item.statusKey) ?? item.text;
	} else {
		rawText = item.text;
	}

	if (typeof rawText !== "string") return undefined;
	const clean = sanitizeSingleLine(rawText);
	if (!clean) return undefined;

	const prefix = statusRouteOverride?.prefix ?? item.prefix;
	const suffix = statusRouteOverride?.suffix ?? item.suffix;
	const color = statusRouteOverride?.color ?? item.color;
	const preserveAnsi = statusRouteOverride?.preserveAnsi ?? item.preserveAnsi;
	const order = statusRouteOverride?.order ?? item.order;

	const defaultColor: FooterColor = slot === "status" ? "auto" : "dim";
	const colored = applyColor(clean, color, preserveAnsi, defaultColor, renderCtx.theme);
	const withAffixes = `${prefix}${colored}${suffix}`;

	return { slot, order, text: withAffixes };
}

export interface RenderFooterInput {
	width: number;
	theme: FooterThemeLike;
	helpers: TuiTextHelpers;
	cwd: string;
	homeDir?: string;
	gitBranch: string | null;
	sessionName: string | undefined;
	model: FooterModelLike | undefined;
	thinkingLevel: string | undefined;
	availableProviderCount: number;
	contextUsage: FooterContextUsageLike | undefined;
	autoCompactEnabled: boolean;
	sessionStats: SessionUsageTotals & { latestCacheHitRate?: number };
	extensionStatuses: ReadonlyMap<string, string>;
	registeredItems: readonly ResolvedFooterItem[];
	config: CustomFooterConfig;
}

export function renderFooterLines(input: RenderFooterInput): string[] {
	const {
		width,
		theme,
		helpers,
		cwd,
		homeDir,
		gitBranch,
		sessionName,
		model,
		thinkingLevel,
		availableProviderCount,
		contextUsage,
		autoCompactEnabled,
		sessionStats,
		extensionStatuses,
		registeredItems,
		config,
	} = input;

	if (width <= 0) return [];

	const renderCtx: FooterRenderContext = {
		width,
		theme,
		cwd,
		gitBranch,
		sessionName,
		model,
		thinkingLevel,
		availableProviderCount,
		contextUsage,
		sessionStats,
		extensionStatuses,
	};

	const slotBuckets: Record<Exclude<FooterSlot, "hidden">, OrderedSlotFragment[]> = {
		top: [],
		stats: [],
		right: [],
		status: [],
	};

	const claimedStatusKeys = new Set<string>();

	for (const item of registeredItems) {
		if (item.statusKey) {
			claimedStatusKeys.add(item.statusKey);
		}
		const routeOverride = item.statusKey ? config.statusRoutes[item.statusKey] : undefined;
		const evaluated = evaluateRegisteredItem(item, renderCtx, routeOverride);
		if (!evaluated || evaluated.slot === "hidden") continue;

		slotBuckets[evaluated.slot].push({
			order: evaluated.order,
			seq: item.seq,
			sortKey: item.id,
			rendered: evaluated.text,
		});
	}

	// Route any native ctx.ui.setStatus(key, text) entries not already claimed
	// by a registered item.
	const unclaimedKeys = Array.from(extensionStatuses.keys())
		.filter((key) => !claimedStatusKeys.has(key))
		.sort((a, b) => a.localeCompare(b));

	let unclaimedSeq = 1_000_000;
	for (const key of unclaimedKeys) {
		const rawText = extensionStatuses.get(key);
		if (typeof rawText !== "string") continue;
		const clean = sanitizeSingleLine(rawText);
		if (!clean) continue;

		const route = config.statusRoutes[key];
		const slot = route?.slot ?? config.defaultStatusSlot;
		if (slot === "hidden") continue;

		const order = route?.order ?? (slot === "status" ? 100 : 200);
		const color = route?.color ?? "auto";
		const preserveAnsi = route?.preserveAnsi ?? true;
		const prefix = route?.prefix ?? "";
		const suffix = route?.suffix ?? "";
		const defaultColor: FooterColor = slot === "status" ? "auto" : "dim";
		const colored = applyColor(clean, color, preserveAnsi, defaultColor, theme);

		slotBuckets[slot].push({
			order,
			seq: unclaimedSeq++,
			sortKey: key,
			rendered: `${prefix}${colored}${suffix}`,
		});
	}

	const sortFragments = (fragments: OrderedSlotFragment[]): string[] =>
		fragments
			.sort((a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey))
			.map((fragment) => fragment.rendered);

	// 1. Top line: cwd (git branch) • session name + "top" slot items
	const topSegments: string[] = [];
	if (config.builtIn.cwd) {
		let cwdLabel = formatCwd(cwd, homeDir);
		if (config.builtIn.gitBranch && gitBranch) {
			cwdLabel += ` (${gitBranch})`;
		}
		if (config.builtIn.sessionName && sessionName) {
			cwdLabel += ` • ${sessionName}`;
		}
		topSegments.push(theme.fg("dim", cwdLabel));
	} else {
		if (config.builtIn.gitBranch && gitBranch) {
			topSegments.push(theme.fg("dim", `(${gitBranch})`));
		}
		if (config.builtIn.sessionName && sessionName) {
			topSegments.push(theme.fg("dim", sessionName));
		}
	}

	const extraTop = sortFragments(slotBuckets.top);
	topSegments.push(...extraTop);

	// 2. Stats line: built-in usage stats (conceptual order 0) + "stats" slot items
	const builtInStats: string[] = [];
	if (config.builtIn.input && sessionStats.input) {
		builtInStats.push(theme.fg("dim", `↑${formatTokens(sessionStats.input)}`));
	}
	if (config.builtIn.output && sessionStats.output) {
		builtInStats.push(theme.fg("dim", `↓${formatTokens(sessionStats.output)}`));
	}
	if (config.builtIn.cacheRead && sessionStats.cacheRead) {
		builtInStats.push(theme.fg("dim", `R${formatTokens(sessionStats.cacheRead)}`));
	}
	if (config.builtIn.cacheWrite && sessionStats.cacheWrite) {
		builtInStats.push(theme.fg("dim", `W${formatTokens(sessionStats.cacheWrite)}`));
	}
	if (
		config.builtIn.cacheHitRate &&
		(sessionStats.cacheRead > 0 || sessionStats.cacheWrite > 0) &&
		sessionStats.latestCacheHitRate !== undefined
	) {
		builtInStats.push(theme.fg("dim", `CH${sessionStats.latestCacheHitRate.toFixed(1)}%`));
	}
	if (config.builtIn.cost && sessionStats.cost) {
		builtInStats.push(theme.fg("dim", `$${sessionStats.cost.toFixed(3)}`));
	}
	if (config.builtIn.context) {
		const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
		const contextPercent =
			contextUsage?.percent == null ? "?" : contextUsage.percent.toFixed(1);
		const contextPercentValue = contextUsage?.percent ?? 0;
		const auto = autoCompactEnabled ? " (auto)" : "";
		const contextText =
			contextPercent === "?"
				? `?/${formatTokens(contextWindow)}${auto}`
				: `${contextPercent}%/${formatTokens(contextWindow)}${auto}`;
		const contextDisplay =
			contextPercentValue > 90
				? theme.fg("error", contextText)
				: contextPercentValue > 70
					? theme.fg("warning", contextText)
					: theme.fg("dim", contextText);
		builtInStats.push(contextDisplay);
	}

	const statsBefore = sortFragments(slotBuckets.stats.filter((item) => item.order < 0));
	const statsAfter = sortFragments(slotBuckets.stats.filter((item) => item.order >= 0));
	const statsParts = [...statsBefore, ...builtInStats, ...statsAfter];

	// 3. Right side: "right" slot items (<0) + model/thinking + "right" slot items (>=0)
	const rightBefore = sortFragments(slotBuckets.right.filter((item) => item.order < 0));
	const rightAfter = sortFragments(slotBuckets.right.filter((item) => item.order >= 0));

	let modelRight = "";
	if (config.builtIn.model) {
		let label = model?.id ?? "no-model";
		if (config.builtIn.thinking && model?.reasoning) {
			const level = thinkingLevel || "off";
			label = level === "off" ? `${label} • thinking off` : `${label} • ${level}`;
		}
		if (config.builtIn.provider && availableProviderCount > 1 && model) {
			const withProvider = `(${model.provider}) ${label}`;
			const leftEstimate = helpers.visibleWidth(statsParts.join(" "));
			const extraRightWidth = helpers.visibleWidth([...rightBefore, ...rightAfter].join(" "));
			const rightPrefixPadding = extraRightWidth > 0 ? extraRightWidth + 1 : 0;
			if (leftEstimate + 2 + helpers.visibleWidth(withProvider) + rightPrefixPadding <= width) {
				label = withProvider;
			}
		}
		modelRight = theme.fg("dim", label);
	}

	const rightParts = [
		...rightBefore,
		...(modelRight ? [modelRight] : []),
		...rightAfter,
	];
	const right = rightParts.join(" ");

	const lines: string[] = [];
	if (topSegments.length > 0) {
		lines.push(
			helpers.truncateToWidth(topSegments.join(" "), width, theme.fg("dim", "...")),
		);
	}

	if (statsParts.length > 0 || right.length > 0) {
		lines.push(...buildStatsLines(statsParts, right, width, helpers));
	}

	// 4. Bottom status line: remaining extension statuses + "status" slot items
	const bottomStatuses = sortFragments(slotBuckets.status);
	if (bottomStatuses.length > 0) {
		lines.push(
			helpers.truncateToWidth(
				bottomStatuses.join(" "),
				width,
				theme.fg("dim", "..."),
			),
		);
	}

	return lines;
}
