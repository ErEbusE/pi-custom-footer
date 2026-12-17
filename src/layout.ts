/**
 * Footer formatting, usage aggregation, unified slot resolution, and layout engine.
 *
 * Replicates Pi's native footer layout (and smart stats-line wrapping) while
 * treating built-in tags, registered items, and native setStatus keys as
 * first-class peers in a single unified slot + order pipeline.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	layoutRows,
	type LayoutSlot,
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

type Part = {
	text: string;
	truncate?: boolean;
	tag?: BuiltInTag;
	compact?: (width: number) => string;
};

function makePart(text: string): Part { return { text }; }
function isProtected(part: Part): boolean { return part.tag === "model" || part.tag === "thinking"; }

function partsWidth(parts: Part[], { visibleWidth }: TuiTextHelpers): number {
	return visibleWidth(parts.map((part) => part.text).join(" "));
}

function fitRight(parts: Part[], width: number, helpers: TuiTextHelpers): string {
	const { visibleWidth, truncateToWidth } = helpers;
	if (width <= 0) return "";
	if (partsWidth(parts, helpers) <= width) return parts.map((part) => part.text).join(" ");

	// Shorten the model before sacrificing a separable thinking label. At
	// extremely small widths there is no space to show both.
	let protectedParts = parts.filter(isProtected);
	if (partsWidth(protectedParts, helpers) > width) {
		const model = protectedParts.find((p) => p.tag === "model");
		const thinking = protectedParts.find((p) => p.tag === "thinking");
		const modelBudget = thinking ? width - visibleWidth(thinking.text) - 1 : width;
		if (model && modelBudget >= 4) {
			protectedParts = [{ ...model, text: truncateToWidth(model.text, modelBudget, "…") }, ...(thinking ? [thinking] : [])];
		} else if (model) {
			protectedParts = [{ ...model, text: truncateToWidth(model.text, width, width > 3 ? "…" : "") }];
		} else if (thinking) {
			protectedParts = [{ ...thinking, text: truncateToWidth(thinking.text, width, "") }];
		}
		if (partsWidth(protectedParts, helpers) > width) return "";
		return protectedParts.map((p) => p.text).join(" ");
	}

	const fitted: string[] = [];
	let used = 0;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const laterProtected = parts.slice(i + 1).filter(isProtected);
		const reserve = laterProtected.length ? partsWidth(laterProtected, helpers) + 1 : 0;
		const gap = fitted.length ? 1 : 0;
		const budget = width - used - gap - reserve;
		if (budget <= 0) continue;
		const fullWidth = visibleWidth(part.text);
		const label = fullWidth <= budget ? part.text :
			part.truncate === false ? "" : truncateToWidth(part.text, budget, "");
		const size = visibleWidth(label);
		if (!size || size > budget) continue;
		fitted.push(label);
		used += gap + size;
	}
	return fitted.join(" ");
}

function clipLeft(parts: Part[], width: number, helpers: TuiTextHelpers, ellipsis: string): string {
	const { visibleWidth, truncateToWidth } = helpers;
	if (partsWidth(parts, helpers) <= width) return parts.map((p) => p.text).join(" ");
	const compact = [...parts];
	for (let i = 0; i < compact.length; i++) {
		const part = compact[i];
		if (!part.compact) continue;
		const before = compact.slice(0, i);
		const after = compact.slice(i + 1).filter((p) => p.compact);
		// Give a following branch enough room for a useful prefix before
		// collapsing the whole line into an ellipsis.
		const reserve = after.reduce((sum, p) => sum + Math.min(8, visibleWidth(p.text)) + 1, 0);
		const budget = width - (before.length ? partsWidth(before, helpers) + 1 : 0) - reserve;
		const label = budget > 0 ? part.compact(budget) : "";
		compact[i] = { ...part, text: label };
	}
	return truncateToWidth(compact.map((p) => p.text).filter(Boolean).join(" "), width, ellipsis);
}

// Prioritize left layout, with a narrow exception for the built-in model group.
// A registered/native right label alone never adds a physical line.
function buildRow(
	parts: Part[],
	rightParts: Part[],
	width: number,
	helpers: TuiTextHelpers,
	clipEllipsis?: string,
): string[] {
	if (width <= 0) return [];
	const { visibleWidth, truncateToWidth } = helpers;
	const protectedParts = rightParts.filter(isProtected);
	const wrap = clipEllipsis === undefined;
	let leftBudget = width;
	if (!wrap && protectedParts.length && parts.some((p) => p.compact) &&
		partsWidth(parts, helpers) + 2 + partsWidth(protectedParts, helpers) > width) {
		const reserved = Math.min(partsWidth(protectedParts, helpers), Math.floor(width / 2));
		leftBudget = Math.max(1, width - reserved - 2);
	}
	const left = wrap ? wrapStatsParts(parts.map((p) => p.text), leftBudget, helpers)
		: [clipLeft(parts, leftBudget, helpers, clipEllipsis)];
	const lines = left
		.map((line) => visibleWidth(line) > width ? truncateToWidth(line, width, "") : line)
		.filter((line) => visibleWidth(line) > 0 && visibleWidth(line) <= width);
	if (!rightParts.length) return lines;

	const last = lines.at(-1) ?? "";
	let leftWidth = visibleWidth(last);
	let budget = width - leftWidth - (leftWidth ? 2 : 0);
	if (partsWidth(rightParts, helpers) > budget && rightParts.some((p) => p.tag === "provider")) {
		rightParts = rightParts.filter((p) => p.tag !== "provider");
	}
	let leftLine = last;

	if (wrap && last && protectedParts.length && partsWidth(protectedParts, helpers) > budget) {
		const finalItem = parts.at(-1)?.text;
		const split = finalItem && last.endsWith(` ${finalItem}`) &&
			visibleWidth(finalItem) + 2 + partsWidth(protectedParts, helpers) <= width;
		if (split && finalItem) {
			lines[lines.length - 1] = last.slice(0, -(finalItem.length + 1));
			leftLine = finalItem;
		} else {
			leftLine = "";
		}
		leftWidth = visibleWidth(leftLine);
		budget = width - leftWidth - (leftWidth ? 2 : 0);
	}

	const label = fitRight(rightParts, budget, helpers);
	const labelWidth = visibleWidth(label);
	if (!labelWidth || labelWidth > budget) {
		if (leftLine && leftLine !== last) lines.push(leftLine);
		return lines;
	}
	if (leftLine && leftLine === last) lines.pop();
	lines.push(leftLine + " ".repeat(width - leftWidth - labelWidth) + label);
	return lines;
}

export function buildStatsLines(
	parts: string[],
	right: string,
	width: number,
	helpers: TuiTextHelpers,
): string[] {
	return buildRow(parts.map(makePart), right ? [makePart(right)] : [], width, helpers);
}

const pathGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function shortenPath(path: string, width: number, { visibleWidth }: TuiTextHelpers): string {
	if (visibleWidth(path) <= width) return path;
	const tail = path.split(sep).filter(Boolean).at(-1) ?? path;
	const prefix = `…${sep}`;
	if (visibleWidth(prefix + tail) <= width) return prefix + tail;
	const marker = width > 1 ? "…" : "";
	let suffix = "";
	for (const { segment } of Array.from(pathGraphemes.segment(tail)).reverse()) {
		if (visibleWidth(marker + segment + suffix) > width) break;
		suffix = segment + suffix;
	}
	return marker + suffix;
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
	rendered: Part;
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
			rendered: Part;
	  };

function formatSlotText(
	rawText: string,
	slot: LayoutSlot,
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

	const slotEntries = new Map<LayoutSlot, UnifiedSlotEntry[]>();
	const entriesFor = (slot: LayoutSlot) => {
		let entries = slotEntries.get(slot);
		if (!entries) {
			entries = [];
			slotEntries.set(slot, entries);
		}
		return entries;
	};
	const suppressedBuiltInTags = new Set<BuiltInTag>();
	const anchorReplacements = new Map<BuiltInTag, OrderedSlotFragment[]>();
	const claimedStatusKeys = new Set<string>();

	const attachExtensionFragment = (
		slot: LayoutSlot,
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
			entriesFor(slot).push({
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
				rendered: { text: formatted, truncate: resolved.override?.truncate ?? item.truncate },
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
				rendered: { text: formatted, truncate: resolved.override?.truncate },
			},
			resolved.replaces,
			resolved.followsAnchorOrder,
		);
	}

	// 4. Insert all built-in tags into their effective slots.
	for (let i = 0; i < BUILT_IN_TAGS.length; i++) {
		const tag = BUILT_IN_TAGS[i];
		const spec = resolvedBuiltIns.get(tag)!;
		entriesFor(spec.slot).push({
			kind: "builtin",
			tag,
			order: spec.order,
			seq: i,
			sortKey: tag,
		});
	}

	const sortFragments = (fragments: OrderedSlotFragment[]): Part[] =>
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
			slot: LayoutSlot;
			hasPrecedingInSlot: boolean;
			hasModelBeforeInSlot: boolean;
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
				return availableProviderCount > 1 && model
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
	const renderSlot = (slot: LayoutSlot): Part[] => {
		const sorted = sortSlotEntries(slotEntries.get(slot) ?? []);
		const parts: Part[] = [];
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
			});
			if (rendered) {
				const tag = entry.tag;
				const dim = (text: string) => applyColor(text, "dim", false, "dim", theme);
				let compact: Part["compact"];
				if (tag === "cwd") {
					const path = sanitizeSingleLine(formatCwd(cwd, homeDir));
					compact = (width) => dim(shortenPath(path, width, helpers));
				} else if (tag === "gitBranch" && safeGitBranch) {
					compact = (width) => width >= 4
						? dim(`(${helpers.truncateToWidth(safeGitBranch, width - 2, "…")})`)
						: helpers.truncateToWidth(rendered, width, "");
				}
				parts.push({ text: rendered, tag, compact });
				if (entry.tag === "model") seenModelInSlot = true;
			}
		}

		return parts;
	};

	// 5. Budget each logical row independently.
	const lines: string[] = [];
	for (const row of layoutRows(config, slotEntries.keys())) {
		const left = renderSlot(row.left);
		const right = renderSlot(row.right);
		if (!left.length && !right.length) continue;
		lines.push(...buildRow(left, right, width, helpers,
			row.overflow === "clip" ? applyColor("...", "dim", false, "dim", theme) : undefined,
		));
	}
	return lines;
}
