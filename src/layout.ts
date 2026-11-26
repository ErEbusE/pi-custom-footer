/**
 * Footer formatting, usage aggregation, slot resolution, and layout engine.
 *
 * Replicates Pi's native footer layout (and pi-token-speed's smart stats-line
 * wrapping) while allowing plugins and status routes to mount into any slot.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { normalizeBuiltInOrder } from "./config.ts";
import { defaultSlotForBuiltInTag, normalizeReplaces } from "./registry.ts";
import type {
	BuiltInTag,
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

const ANSI_SGR_PATTERN = /\x1b\[[0-9;]*m/;
const OSC_ESCAPE_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const NON_SGR_CSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-ln-z]/g;

export function hasAnsi(text: string): boolean {
	return ANSI_SGR_PATTERN.test(text);
}

function stripUnsafeEscapes(text: string): string {
	return text.replace(OSC_ESCAPE_PATTERN, "").replace(NON_SGR_CSI_PATTERN, "");
}

export function sanitizeSingleLine(text: string): string {
	return stripUnsafeEscapes(text).replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export function sanitizeAffix(text: string): string {
	return stripUnsafeEscapes(text).replace(/[\r\n\t]/g, " ");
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
	try {
		return theme.fg(resolvedColor, text);
	} catch {
		return text;
	}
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

function finiteNumber(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addUsage(totals: SessionUsageTotals, usage: SessionUsageLike | undefined): void {
	if (!usage) return;
	totals.input += finiteNumber(usage.input);
	totals.output += finiteNumber(usage.output);
	totals.cacheRead += finiteNumber(usage.cacheRead);
	totals.cacheWrite += finiteNumber(usage.cacheWrite);
	totals.cost += finiteNumber(usage.cost?.total);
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
				const input = finiteNumber(usage.input);
				const cacheRead = finiteNumber(usage.cacheRead);
				const cacheWrite = finiteNumber(usage.cacheWrite);
				const promptTokens = input + cacheRead + cacheWrite;
				const rate = promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
				stats.latestCacheHitRate = rate !== undefined && Number.isFinite(rate) ? rate : undefined;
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

function formatSlotText(
	rawText: string,
	slot: Exclude<FooterSlot, "hidden">,
	options: {
		color?: FooterColor;
		preserveAnsi?: boolean;
		prefix?: string;
		suffix?: string;
	},
	theme: FooterThemeLike,
): string | undefined {
	const clean = sanitizeSingleLine(rawText);
	if (!clean) return undefined;
	const defaultColor: FooterColor = slot === "status" ? "auto" : "dim";
	const colored = applyColor(
		clean,
		options.color ?? "auto",
		options.preserveAnsi ?? true,
		defaultColor,
		theme,
	);
	const prefix = options.prefix ? sanitizeAffix(options.prefix) : "";
	const suffix = options.suffix ? sanitizeAffix(options.suffix) : "";
	return `${prefix}${colored}${suffix}`;
}

type EvaluatedItemResult =
	| { status: "render"; slot: FooterSlot; order: number; text: string }
	| { status: "empty" }
	| { status: "thrown" };

function evaluateRegisteredItem(
	item: ResolvedFooterItem,
	renderCtx: FooterRenderContext,
	statusRouteOverride: StatusRouteConfig | undefined,
): EvaluatedItemResult {
	if (!item.visible) return { status: "empty" };

	const slot = statusRouteOverride?.slot ?? item.slot;
	if (slot === "hidden") return { status: "empty" };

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
			return { status: "thrown" };
		}
	} else if (item.statusKey) {
		rawText = renderCtx.extensionStatuses.get(item.statusKey) ?? item.text;
	} else {
		rawText = item.text;
	}

	if (typeof rawText !== "string") return { status: "empty" };

	const formatted = formatSlotText(
		rawText,
		slot,
		{
			color: statusRouteOverride?.color ?? item.color,
			preserveAnsi: statusRouteOverride?.preserveAnsi ?? item.preserveAnsi,
			prefix: statusRouteOverride?.prefix ?? item.prefix,
			suffix: statusRouteOverride?.suffix ?? item.suffix,
		},
		renderCtx.theme,
	);
	if (!formatted) return { status: "empty" };

	return {
		status: "render",
		slot,
		order: statusRouteOverride?.order ?? item.order,
		text: formatted,
	};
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
	apiStatusRoutes?: ReadonlyMap<string, StatusRouteConfig>;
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
		apiStatusRoutes,
		config,
	} = input;

	if (width <= 0) return [];

	const safeGitBranch = gitBranch ? sanitizeSingleLine(gitBranch) : null;
	const safeSessionName = sessionName ? sanitizeSingleLine(sessionName) : undefined;
	const safeStatsSnapshot = { ...sessionStats };

	const renderCtx: FooterRenderContext = {
		width,
		theme,
		cwd,
		gitBranch: safeGitBranch,
		sessionName: safeSessionName,
		model,
		thinkingLevel,
		availableProviderCount,
		contextUsage,
		sessionStats: Object.freeze({ ...sessionStats }),
		extensionStatuses,
	};

	const slotBuckets: Record<Exclude<FooterSlot, "hidden">, OrderedSlotFragment[]> = {
		top: [],
		stats: [],
		right: [],
		status: [],
	};

	const anchorReplacements = new Map<BuiltInTag, OrderedSlotFragment[]>();
	const suppressedBuiltInTags = new Set<BuiltInTag>();
	const claimedStatusKeys = new Set<string>();

	const pushAnchorReplacement = (tag: BuiltInTag, fragment: OrderedSlotFragment) => {
		const list = anchorReplacements.get(tag);
		if (list) list.push(fragment);
		else anchorReplacements.set(tag, [fragment]);
	};

	const attachEvaluatedFragment = (
		slot: Exclude<FooterSlot, "hidden">,
		fragment: OrderedSlotFragment,
		replaces: readonly BuiltInTag[],
	) => {
		for (const tag of replaces) {
			suppressedBuiltInTags.add(tag);
		}
		if (replaces.length > 0 && slot === defaultSlotForBuiltInTag(replaces[0])) {
			pushAnchorReplacement(replaces[0], fragment);
		} else {
			slotBuckets[slot].push(fragment);
		}
	};

	const resolveStatusOverride = (statusKey: string): StatusRouteConfig | undefined => {
		const apiRoute = apiStatusRoutes?.get(statusKey);
		const cfgRoute = Object.hasOwn(config.statusRoutes, statusKey)
			? config.statusRoutes[statusKey]
			: undefined;
		if (!apiRoute && !cfgRoute) return undefined;
		return { ...apiRoute, ...cfgRoute };
	};

	for (const item of registeredItems) {
		const routeOverride = item.statusKey ? resolveStatusOverride(item.statusKey) : undefined;
		const evaluated = evaluateRegisteredItem(item, renderCtx, routeOverride);

		if (item.statusKey && evaluated.status !== "thrown") {
			claimedStatusKeys.add(item.statusKey);
		}
		if (evaluated.status !== "render" || evaluated.slot === "hidden") continue;

		const effectiveReplaces =
			routeOverride && "replaces" in routeOverride
				? normalizeReplaces(routeOverride.replaces)
				: item.replaces;

		attachEvaluatedFragment(
			evaluated.slot,
			{
				order: evaluated.order,
				seq: item.seq,
				sortKey: item.id,
				rendered: evaluated.text,
			},
			effectiveReplaces,
		);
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

		const route = resolveStatusOverride(key);
		const effectiveReplaces = route && "replaces" in route ? normalizeReplaces(route.replaces) : [];
		const fallbackSlot =
			effectiveReplaces.length > 0
				? defaultSlotForBuiltInTag(effectiveReplaces[0])
				: config.defaultStatusSlot;
		const slot = route?.slot ?? fallbackSlot;
		if (slot === "hidden") continue;

		const formatted = formatSlotText(
			rawText,
			slot,
			{
				color: route?.color,
				preserveAnsi: route?.preserveAnsi,
				prefix: route?.prefix,
				suffix: route?.suffix,
			},
			theme,
		);
		if (!formatted) continue;

		const order = route?.order ?? (slot === "status" ? 100 : 200);
		attachEvaluatedFragment(
			slot,
			{
				order,
				seq: unclaimedSeq++,
				sortKey: key,
				rendered: formatted,
			},
			effectiveReplaces,
		);
	}

	const sortFragments = (fragments: OrderedSlotFragment[]): string[] =>
		fragments
			.sort((a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey))
			.map((fragment) => fragment.rendered);

	const effectiveOrder = normalizeBuiltInOrder(config.builtInOrder);

	// 1. Top line: cwd (git branch) • session name + "top" slot items
	const topSegments: string[] = [];
	const defaultTopOrder = ["cwd", "gitBranch", "sessionName"] as const;
	const topOrder = effectiveOrder.filter(
		(tag): tag is (typeof defaultTopOrder)[number] =>
			tag === "cwd" || tag === "gitBranch" || tag === "sessionName",
	);
	const isDefaultTopOrder =
		topOrder.length === defaultTopOrder.length &&
		topOrder.every((tag, idx) => tag === defaultTopOrder[idx]);
	const hasTopReplacements =
		suppressedBuiltInTags.has("cwd") ||
		suppressedBuiltInTags.has("gitBranch") ||
		suppressedBuiltInTags.has("sessionName");

	if (!hasTopReplacements && isDefaultTopOrder) {
		if (config.builtIn.cwd) {
			let cwdLabel = sanitizeSingleLine(formatCwd(cwd, homeDir));
			if (config.builtIn.gitBranch && safeGitBranch) {
				cwdLabel += ` (${safeGitBranch})`;
			}
			if (config.builtIn.sessionName && safeSessionName) {
				cwdLabel += ` • ${safeSessionName}`;
			}
			topSegments.push(applyColor(cwdLabel, "dim", false, "dim", theme));
		} else {
			if (config.builtIn.gitBranch && safeGitBranch) {
				topSegments.push(applyColor(`(${safeGitBranch})`, "dim", false, "dim", theme));
			}
			if (config.builtIn.sessionName && safeSessionName) {
				topSegments.push(applyColor(safeSessionName, "dim", false, "dim", theme));
			}
		}
	} else {
		for (const tag of topOrder) {
			const anchors = anchorReplacements.get(tag);
			if (anchors && anchors.length > 0) {
				topSegments.push(...sortFragments(anchors));
				continue;
			}
			if (suppressedBuiltInTags.has(tag) || !config.builtIn[tag]) continue;
			if (tag === "cwd") {
				topSegments.push(
					applyColor(sanitizeSingleLine(formatCwd(cwd, homeDir)), "dim", false, "dim", theme),
				);
			} else if (tag === "gitBranch" && safeGitBranch) {
				topSegments.push(applyColor(`(${safeGitBranch})`, "dim", false, "dim", theme));
			} else if (tag === "sessionName" && safeSessionName) {
				const label = topSegments.length > 0 ? `• ${safeSessionName}` : safeSessionName;
				topSegments.push(applyColor(label, "dim", false, "dim", theme));
			}
		}
	}

	const extraTop = sortFragments(slotBuckets.top);
	topSegments.push(...extraTop);

	// 2. Stats line: built-in usage stats + in-place replacements + "stats" slot items
	const renderBuiltInStatsTag = (
		tag: "input" | "output" | "cacheRead" | "cacheWrite" | "cacheHitRate" | "cost" | "context",
	): string | undefined => {
		switch (tag) {
			case "input":
				return safeStatsSnapshot.input
					? applyColor(`↑${formatTokens(safeStatsSnapshot.input)}`, "dim", false, "dim", theme)
					: undefined;
			case "output":
				return safeStatsSnapshot.output
					? applyColor(`↓${formatTokens(safeStatsSnapshot.output)}`, "dim", false, "dim", theme)
					: undefined;
			case "cacheRead":
				return safeStatsSnapshot.cacheRead
					? applyColor(`R${formatTokens(safeStatsSnapshot.cacheRead)}`, "dim", false, "dim", theme)
					: undefined;
			case "cacheWrite":
				return safeStatsSnapshot.cacheWrite
					? applyColor(`W${formatTokens(safeStatsSnapshot.cacheWrite)}`, "dim", false, "dim", theme)
					: undefined;
			case "cacheHitRate":
				return (safeStatsSnapshot.cacheRead > 0 || safeStatsSnapshot.cacheWrite > 0) &&
					typeof safeStatsSnapshot.latestCacheHitRate === "number" &&
					Number.isFinite(safeStatsSnapshot.latestCacheHitRate)
					? applyColor(`CH${safeStatsSnapshot.latestCacheHitRate.toFixed(1)}%`, "dim", false, "dim", theme)
					: undefined;
			case "cost":
				return safeStatsSnapshot.cost
					? applyColor(`$${safeStatsSnapshot.cost.toFixed(3)}`, "dim", false, "dim", theme)
					: undefined;
			case "context": {
				const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
				const contextPercent =
					contextUsage?.percent == null ? "?" : contextUsage.percent.toFixed(1);
				const contextPercentValue = contextUsage?.percent ?? 0;
				const auto = autoCompactEnabled ? " (auto)" : "";
				const contextText =
					contextPercent === "?"
						? `?/${formatTokens(contextWindow)}${auto}`
						: `${contextPercent}%/${formatTokens(contextWindow)}${auto}`;
				const contextColor: FooterColor =
					contextPercentValue > 90 ? "error" : contextPercentValue > 70 ? "warning" : "dim";
				return applyColor(contextText, contextColor, false, "dim", theme);
			}
		}
	};

	const statsTagsOrder = effectiveOrder.filter(
		(tag): tag is
			| "input"
			| "output"
			| "cacheRead"
			| "cacheWrite"
			| "cacheHitRate"
			| "cost"
			| "context" =>
			tag === "input" ||
			tag === "output" ||
			tag === "cacheRead" ||
			tag === "cacheWrite" ||
			tag === "cacheHitRate" ||
			tag === "cost" ||
			tag === "context",
	);

	const builtInStats: string[] = [];
	for (const tag of statsTagsOrder) {
		const anchors = anchorReplacements.get(tag);
		if (anchors && anchors.length > 0) {
			builtInStats.push(...sortFragments(anchors));
		}
		if (config.builtIn[tag] && !suppressedBuiltInTags.has(tag)) {
			const rendered = renderBuiltInStatsTag(tag);
			if (rendered) builtInStats.push(rendered);
		}
	}

	const statsBefore = sortFragments(slotBuckets.stats.filter((item) => item.order < 0));
	const statsAfter = sortFragments(slotBuckets.stats.filter((item) => item.order >= 0));
	const statsParts = [...statsBefore, ...builtInStats, ...statsAfter];

	// 3. Right side: "right" slot items (<0) + provider/model/thinking + "right" slot items (>=0)
	const rightBefore = sortFragments(slotBuckets.right.filter((item) => item.order < 0));
	const rightAfter = sortFragments(slotBuckets.right.filter((item) => item.order >= 0));

	const thinkingSuffix =
		config.builtIn.thinking && model?.reasoning
			? thinkingLevel && thinkingLevel !== "off"
				? thinkingLevel
				: "thinking off"
			: undefined;

	const defaultRightOrder = ["provider", "model", "thinking"] as const;
	const rightOrder = effectiveOrder.filter(
		(tag): tag is (typeof defaultRightOrder)[number] =>
			tag === "provider" || tag === "model" || tag === "thinking",
	);
	const isDefaultRightOrder =
		rightOrder.length === defaultRightOrder.length &&
		rightOrder.every((tag, idx) => tag === defaultRightOrder[idx]);
	const hasRightReplacements =
		suppressedBuiltInTags.has("provider") ||
		suppressedBuiltInTags.has("model") ||
		suppressedBuiltInTags.has("thinking");

	const rightBuiltInParts: string[] = [];
	if (!hasRightReplacements && isDefaultRightOrder) {
		if (config.builtIn.model) {
			let label = model?.id ?? "no-model";
			if (thinkingSuffix) {
				label = `${label} • ${thinkingSuffix}`;
			}
			if (config.builtIn.provider && availableProviderCount > 1 && model) {
				const withProvider = `(${model.provider}) ${label}`;
				const leftEstimate = helpers.visibleWidth(statsParts.join(" "));
				const candidateRight = [...rightBefore, withProvider, ...rightAfter].join(" ");
				const leftReserve = leftEstimate > 0 ? leftEstimate + 2 : 0;
				if (leftReserve + helpers.visibleWidth(candidateRight) <= width) {
					label = withProvider;
				}
			}
			rightBuiltInParts.push(applyColor(label, "dim", false, "dim", theme));
		} else if (thinkingSuffix) {
			rightBuiltInParts.push(applyColor(thinkingSuffix, "dim", false, "dim", theme));
		}
	} else {
		const buildRightPieces = (includeBuiltInProvider: boolean): string[] => {
			const pieces: string[] = [];
			let hasModelLikeBeforeThinking = false;
			for (const tag of rightOrder) {
				const anchors = anchorReplacements.get(tag);
				if (anchors && anchors.length > 0) {
					pieces.push(...sortFragments(anchors));
					if (tag === "model") hasModelLikeBeforeThinking = true;
					continue;
				}
				if (suppressedBuiltInTags.has(tag)) continue;
				if (tag === "provider") {
					if (includeBuiltInProvider && config.builtIn.provider && availableProviderCount > 1 && model) {
						pieces.push(applyColor(`(${model.provider})`, "dim", false, "dim", theme));
					}
				} else if (tag === "model") {
					if (config.builtIn.model) {
						pieces.push(applyColor(model?.id ?? "no-model", "dim", false, "dim", theme));
						hasModelLikeBeforeThinking = true;
					}
				} else if (tag === "thinking") {
					if (thinkingSuffix) {
						const text = hasModelLikeBeforeThinking ? `• ${thinkingSuffix}` : thinkingSuffix;
						pieces.push(applyColor(text, "dim", false, "dim", theme));
					}
				}
			}
			return pieces;
		};

		const providerAnchors = anchorReplacements.get("provider");
		const providerNeedsWidthCheck =
			(!providerAnchors || providerAnchors.length === 0) &&
			!suppressedBuiltInTags.has("provider") &&
			config.builtIn.provider &&
			availableProviderCount > 1 &&
			Boolean(model);

		let includeProvider = false;
		if (providerNeedsWidthCheck) {
			const withProviderPieces = buildRightPieces(true);
			const leftEstimate = helpers.visibleWidth(statsParts.join(" "));
			const candidateRight = [...rightBefore, ...withProviderPieces, ...rightAfter].join(" ");
			const leftReserve = leftEstimate > 0 ? leftEstimate + 2 : 0;
			includeProvider = leftReserve + helpers.visibleWidth(candidateRight) <= width;
		}
		rightBuiltInParts.push(...buildRightPieces(includeProvider));
	}

	const rightParts = [...rightBefore, ...rightBuiltInParts, ...rightAfter];
	const right = rightParts.join(" ");

	const lines: string[] = [];
	if (topSegments.length > 0) {
		lines.push(
			helpers.truncateToWidth(
				topSegments.join(" "),
				width,
				applyColor("...", "dim", false, "dim", theme),
			),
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
				applyColor("...", "dim", false, "dim", theme),
			),
		);
	}

	return lines;
}
