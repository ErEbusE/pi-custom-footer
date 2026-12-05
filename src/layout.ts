/**
 * Footer formatting, usage aggregation, unified slot resolution, and layout engine.
 *
 * Replicates Pi's native footer layout (and smart stats-line wrapping) while
 * treating built-in tags, registered items, and native setStatus keys as
 * first-class peers in a single unified slot + order pipeline.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	resolveBuiltInItem,
	resolveRegisteredItemState,
	resolveUnclaimedItemState,
	type ResolvedBuiltInSpec,
} from "./config.ts";
import { BUILT_IN_TAGS } from "./registry.ts";
import type {
	BuiltInTag,
	CachedSessionStats,
	CustomFooterConfig,
	FooterColor,
	FooterContextUsageLike,
	FooterModelLike,
	FooterRenderContext,
	FooterThemeLike,
	ResolvedFooterItem,
	SessionUsageTotals,
	StatusRouteConfig,
	TuiTextHelpers,
	VisibleFooterSlot,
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
	kind?: string;
	provider?: string;
	model?: string;
	note?: string;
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
	entryCount?: number,
): CachedSessionStats {
	const stats: CachedSessionStats = {
		sessionId,
		leafId,
		...(entryCount !== undefined ? { entryCount } : {}),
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

type UnifiedSlotEntry =
	| {
			kind: "builtin";
			tag: BuiltInTag;
			order: number;
			seq: number;
			sortKey: string;
	  }
	| {
			kind: "item";
			order: number;
			seq: number;
			sortKey: string;
			rendered: string;
	  };

function formatSlotText(
	rawText: string,
	slot: VisibleFooterSlot,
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
	usingSubscription?: boolean;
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
		usingSubscription,
		sessionStats,
		extensionStatuses,
		registeredItems,
		apiStatusRoutes,
		config,
	} = input;

	if (width <= 0) return [];

	const safeGitBranch = gitBranch ? sanitizeSingleLine(gitBranch) : null;
	const safeSessionName = sessionName ? sanitizeSingleLine(sessionName) : undefined;
	const safeStatsSnapshot: SessionUsageTotals & { latestCacheHitRate?: number } = Object.freeze({
		input: finiteNumber(sessionStats.input),
		output: finiteNumber(sessionStats.output),
		cacheRead: finiteNumber(sessionStats.cacheRead),
		cacheWrite: finiteNumber(sessionStats.cacheWrite),
		cost: finiteNumber(sessionStats.cost),
		...(typeof sessionStats.latestCacheHitRate === "number" &&
		Number.isFinite(sessionStats.latestCacheHitRate)
			? { latestCacheHitRate: sessionStats.latestCacheHitRate }
			: {}),
	});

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
		...(usingSubscription !== undefined ? { usingSubscription } : {}),
		sessionStats: safeStatsSnapshot,
		extensionStatuses,
	};

	// 1. Resolve all 13 built-in items into their effective slot, order, and enabled state.
	const resolvedBuiltIns = new Map<BuiltInTag, ResolvedBuiltInSpec>();
	for (const tag of BUILT_IN_TAGS) {
		resolvedBuiltIns.set(tag, resolveBuiltInItem(tag, config));
	}

	const slotEntries: Record<VisibleFooterSlot, UnifiedSlotEntry[]> = {
		top: [],
		stats: [],
		right: [],
		status: [],
	};
	const suppressedBuiltInTags = new Set<BuiltInTag>();
	const anchorReplacements = new Map<BuiltInTag, OrderedSlotFragment[]>();
	const claimedStatusKeys = new Set<string>();

	const attachExtensionFragment = (
		slot: VisibleFooterSlot,
		fragment: OrderedSlotFragment,
		replaces: readonly BuiltInTag[],
		followsAnchorOrder: boolean,
	) => {
		for (const tag of replaces) {
			suppressedBuiltInTags.add(tag);
		}
		if (replaces.length > 0 && followsAnchorOrder) {
			const anchorTag = replaces[0];
			const existing = anchorReplacements.get(anchorTag);
			if (existing) existing.push(fragment);
			else anchorReplacements.set(anchorTag, [fragment]);
		} else {
			slotEntries[slot].push({
				kind: "item",
				order: fragment.order,
				seq: fragment.seq,
				sortKey: fragment.sortKey,
				rendered: fragment.rendered,
			});
		}
	};

	// 2. Evaluate registered footer items.
	for (const item of registeredItems) {
		const resolved = resolveRegisteredItemState(item, config, apiStatusRoutes);
		if (!resolved.enabled) {
			if (item.statusKey) claimedStatusKeys.add(item.statusKey);
			continue;
		}

		let rawText: string | undefined;
		let threw = false;
		if (item.render) {
			try {
				const result = item.render(renderCtx);
				if (Array.isArray(result)) {
					rawText = result.filter((part) => typeof part === "string" && part.length > 0).join(" ");
				} else if (typeof result === "string") {
					rawText = result;
				}
			} catch {
				threw = true;
			}
		} else if (item.statusKey) {
			rawText = extensionStatuses.get(item.statusKey) ?? item.text;
		} else {
			rawText = item.text;
		}

		if (threw) continue;
		if (item.statusKey) claimedStatusKeys.add(item.statusKey);
		if (typeof rawText !== "string") continue;

		const formatted = formatSlotText(
			rawText,
			resolved.slot,
			{
				color: resolved.override?.color ?? item.color,
				preserveAnsi: resolved.override?.preserveAnsi ?? item.preserveAnsi,
				prefix: resolved.override?.prefix ?? item.prefix,
				suffix: resolved.override?.suffix ?? item.suffix,
			},
			theme,
		);
		if (!formatted) continue;

		attachExtensionFragment(
			resolved.slot,
			{
				order: resolved.order,
				seq: 1000 + item.seq,
				sortKey: item.id,
				rendered: formatted,
			},
			resolved.replaces,
			resolved.followsAnchorOrder,
		);
	}

	// 3. Evaluate unclaimed native ctx.ui.setStatus(key, text) entries.
	const unclaimedKeys = Array.from(extensionStatuses.keys())
		.filter((key) => !claimedStatusKeys.has(key))
		.sort((a, b) => a.localeCompare(b));

	let unclaimedSeq = 1_000_000;
	for (const key of unclaimedKeys) {
		const rawText = extensionStatuses.get(key);
		if (typeof rawText !== "string") continue;

		const resolved = resolveUnclaimedItemState(key, config, apiStatusRoutes);
		if (!resolved.enabled) continue;

		const formatted = formatSlotText(
			rawText,
			resolved.slot,
			{
				color: resolved.override?.color,
				preserveAnsi: resolved.override?.preserveAnsi,
				prefix: resolved.override?.prefix,
				suffix: resolved.override?.suffix,
			},
			theme,
		);
		if (!formatted) continue;

		attachExtensionFragment(
			resolved.slot,
			{
				order: resolved.order,
				seq: unclaimedSeq++,
				sortKey: key,
				rendered: formatted,
			},
			resolved.replaces,
			resolved.followsAnchorOrder,
		);
	}

	// 4. Insert all built-in tags into their effective slots.
	for (let i = 0; i < BUILT_IN_TAGS.length; i++) {
		const tag = BUILT_IN_TAGS[i];
		const spec = resolvedBuiltIns.get(tag)!;
		slotEntries[spec.slot].push({
			kind: "builtin",
			tag,
			order: spec.order,
			seq: i,
			sortKey: tag,
		});
	}

	const sortFragments = (fragments: OrderedSlotFragment[]): string[] =>
		[...fragments]
			.sort((a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey))
			.map((fragment) => fragment.rendered);

	const sortSlotEntries = (entries: UnifiedSlotEntry[]): UnifiedSlotEntry[] =>
		[...entries].sort(
			(a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey),
		);

	// Context-adaptive renderer for any built-in tag in any slot.
	const renderBuiltInTag = (
		tag: BuiltInTag,
		ctx: {
			slot: VisibleFooterSlot;
			hasPrecedingInSlot: boolean;
			hasModelBeforeInSlot: boolean;
			includeProvider: boolean;
		},
	): string | undefined => {
		switch (tag) {
			case "cwd":
				return applyColor(sanitizeSingleLine(formatCwd(cwd, homeDir)), "dim", false, "dim", theme);
			case "gitBranch":
				return safeGitBranch
					? applyColor(`(${safeGitBranch})`, "dim", false, "dim", theme)
					: undefined;
			case "sessionName": {
				if (!safeSessionName) return undefined;
				const label =
					ctx.slot === "top" && ctx.hasPrecedingInSlot ? `• ${safeSessionName}` : safeSessionName;
				return applyColor(label, "dim", false, "dim", theme);
			}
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
				return safeStatsSnapshot.cost || usingSubscription
					? applyColor(
							`$${safeStatsSnapshot.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`,
							"dim",
							false,
							"dim",
							theme,
						)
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
			case "provider":
				return ctx.includeProvider && availableProviderCount > 1 && model
					? applyColor(`(${model.provider})`, "dim", false, "dim", theme)
					: undefined;
			case "model":
				return applyColor(model?.id ?? "no-model", "dim", false, "dim", theme);
			case "thinking": {
				if (!model?.reasoning) return undefined;
				const suffix =
					thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : "thinking off";
				const text = ctx.hasModelBeforeInSlot ? `• ${suffix}` : suffix;
				return applyColor(text, "dim", false, "dim", theme);
			}
		}
	};

	// Unified renderer for any visible slot.
	const renderSlot = (
		slot: VisibleFooterSlot,
		options?: { includeProvider?: boolean },
	): string[] => {
		const sorted = sortSlotEntries(slotEntries[slot]);
		const parts: string[] = [];
		let seenModelInSlot = false;

		for (const entry of sorted) {
			if (entry.kind === "item") {
				parts.push(entry.rendered);
				continue;
			}

			const anchors = anchorReplacements.get(entry.tag);
			if (anchors && anchors.length > 0) {
				parts.push(...sortFragments(anchors));
				if (entry.tag === "model") seenModelInSlot = true;
			}

			const spec = resolvedBuiltIns.get(entry.tag)!;
			if (!spec.enabled || suppressedBuiltInTags.has(entry.tag)) {
				continue;
			}

			const rendered = renderBuiltInTag(entry.tag, {
				slot,
				hasPrecedingInSlot: parts.length > 0,
				hasModelBeforeInSlot: seenModelInSlot,
				includeProvider: slot === "right" ? (options?.includeProvider ?? true) : true,
			});
			if (rendered) {
				parts.push(rendered);
				if (entry.tag === "model") seenModelInSlot = true;
			}
		}

		return parts;
	};

	// 5. Render each slot through the unified pipeline.
	const topParts = renderSlot("top");
	const statsParts = renderSlot("stats");

	const providerSpec = resolvedBuiltIns.get("provider")!;
	const providerNeedsRightWidthCheck =
		providerSpec.slot === "right" &&
		providerSpec.enabled &&
		!suppressedBuiltInTags.has("provider") &&
		!(anchorReplacements.get("provider")?.length) &&
		availableProviderCount > 1 &&
		Boolean(model);

	let rightParts: string[];
	if (providerNeedsRightWidthCheck) {
		const candidateWithProvider = renderSlot("right", { includeProvider: true });
		const leftEstimate = helpers.visibleWidth(statsParts.join(" "));
		const leftReserve = leftEstimate > 0 ? leftEstimate + 2 : 0;
		const fitsWithProvider =
			leftReserve + helpers.visibleWidth(candidateWithProvider.join(" ")) <= width;
		rightParts = fitsWithProvider
			? candidateWithProvider
			: renderSlot("right", { includeProvider: false });
	} else {
		rightParts = renderSlot("right", { includeProvider: true });
	}

	const statusParts = renderSlot("status");

	// 6. Assemble output lines.
	const lines: string[] = [];
	if (topParts.length > 0) {
		lines.push(
			helpers.truncateToWidth(
				topParts.join(" "),
				width,
				applyColor("...", "dim", false, "dim", theme),
			),
		);
	}

	const right = rightParts.join(" ");
	if (statsParts.length > 0 || right.length > 0) {
		lines.push(...buildStatsLines(statsParts, right, width, helpers));
	}

	if (statusParts.length > 0) {
		lines.push(
			helpers.truncateToWidth(
				statusParts.join(" "),
				width,
				applyColor("...", "dim", false, "dim", theme),
			),
		);
	}

	return lines;
}
