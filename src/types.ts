/**
 * Shared TypeScript contracts for pi-custom-footer.
 *
 * Kept free of runtime dependencies so plugins and unit tests can import
 * these types under plain Node.js without the Pi host runtime.
 */

export type VisibleFooterSlot = "top" | "stats" | "right" | "status";

export type FooterSlot = VisibleFooterSlot | "hidden";

/** A logical row, independent of terminal wrapping, and a side within it. */
export interface FooterPlace {
	row: string;
	side: "left" | "right";
}

export interface FooterRowConfig {
	order?: number;
	overflow?: "clip" | "wrap";
}

export type FooterColor =
	| "auto"
	| "dim"
	| "muted"
	| "text"
	| "accent"
	| "success"
	| "warning"
	| "error"
	| (string & {});

export interface FooterThemeLike {
	fg(color: string, text: string): string;
}

export interface FooterModelLike {
	id: string;
	provider: string;
	contextWindow?: number;
	reasoning?: boolean;
}

export interface FooterContextUsageLike {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface SessionUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface CachedSessionStats extends SessionUsageTotals {
	sessionId: string;
	leafId: string | null;
	entryCount?: number;
	latestCacheHitRate?: number;
}

export interface FooterRenderContext {
	width: number;
	theme: FooterThemeLike;
	cwd: string;
	gitBranch: string | null;
	sessionName: string | undefined;
	model: FooterModelLike | undefined;
	thinkingLevel: string | undefined;
	availableProviderCount: number;
	contextUsage: FooterContextUsageLike | undefined;
	usingSubscription?: boolean;
	sessionStats: SessionUsageTotals & { latestCacheHitRate?: number };
	extensionStatuses: ReadonlyMap<string, string>;
}

export type FooterItemRenderer = (
	context: FooterRenderContext,
) => string | string[] | undefined | null;

export type BuiltInTag =
	| "cwd"
	| "gitBranch"
	| "sessionName"
	| "input"
	| "output"
	| "cacheRead"
	| "cacheWrite"
	| "cacheHitRate"
	| "cost"
	| "context"
	| "provider"
	| "model"
	| "thinking";

export interface FooterItemRegistration {
	/** Unique identifier for this footer entry (upserts if already registered). */
	id: string;
	/** Target footer slot. Defaults to replaced tag's slot (if `replaces` is set) or "stats". */
	slot?: FooterSlot;
	/** Named placement, preferred over slot when both are supplied. */
	place?: FooterPlace;
	/** On the right, display the entire item or omit it (e.g. a metric and its unit). Defaults to true. */
	truncate?: boolean;
	/** Optional native `ctx.ui.setStatus(key, text)` key to bind to. */
	statusKey?: string;
	/** Numeric order within the slot (lower renders earlier; defaults to 100). */
	order?: number;
	/** Static or pushed text used when `render` is omitted and `statusKey` is absent/empty. */
	text?: string;
	/** Dynamic renderer invoked on every footer render pass. */
	render?: FooterItemRenderer;
	/** Theme foreground token or "auto" (preserves existing ANSI, else falls back to slot default). */
	color?: FooterColor;
	/** Preserve existing ANSI escape sequences instead of re-wrapping with `color`. Defaults to true. */
	preserveAnsi?: boolean;
	/** Optional prefix placed before the rendered text (outside empty checks). */
	prefix?: string;
	/** Optional suffix placed after the rendered text (outside empty checks). */
	suffix?: string;
	/** Toggle item visibility without unregistering it. Defaults to true. */
	visible?: boolean;
	/** Built-in footer tag(s) to replace in-place when this item renders non-empty output. */
	replaces?: BuiltInTag | BuiltInTag[];
	/** Optional owning plugin/source identifier for bulk cleanup or diagnostics. */
	source?: string;
}

export interface FooterItemUpdate {
	id: string;
	place?: FooterPlace;
	truncate?: boolean;
	slot?: FooterSlot;
	statusKey?: string;
	order?: number;
	text?: string;
	render?: FooterItemRenderer;
	color?: FooterColor;
	preserveAnsi?: boolean;
	prefix?: string;
	suffix?: string;
	visible?: boolean;
	replaces?: BuiltInTag | BuiltInTag[];
	source?: string;
}

export interface ResolvedFooterItem {
	id: string;
	slot: FooterSlot;
	slotExplicit: boolean;
	place?: FooterPlace;
	truncate?: boolean;
	statusKey?: string;
	order: number;
	seq: number;
	text?: string;
	render?: FooterItemRenderer;
	color: FooterColor;
	preserveAnsi: boolean;
	prefix: string;
	suffix: string;
	visible: boolean;
	replaces: readonly BuiltInTag[];
	source?: string;
}

/**
 * Shared per-item placement & visibility configuration for built-in tags and
 * extension/status items.
 */
export interface SlotItemConfig {
	place?: FooterPlace;
	enabled?: boolean;
	slot?: VisibleFooterSlot;
	order?: number;
}

/**
 * Configuration override for a registered footer item (by `id`) or a native
 * `ctx.ui.setStatus(key, text)` entry (by `statusKey`).
 */
export interface FooterItemConfig extends SlotItemConfig {
	truncate?: boolean;
	color?: FooterColor;
	preserveAnsi?: boolean;
	prefix?: string;
	suffix?: string;
	replaces?: BuiltInTag | BuiltInTag[];
}

/**
 * Programmatic status route configuration passed to `api.routeStatus()`.
 */
export interface StatusRouteConfig {
	truncate?: boolean;
	place?: FooterPlace;
	enabled?: boolean;
	slot?: FooterSlot;
	order?: number;
	color?: FooterColor;
	preserveAnsi?: boolean;
	prefix?: string;
	suffix?: string;
	replaces?: BuiltInTag | BuiltInTag[];
}

export interface CustomFooterConfig {
	rows?: Record<string, FooterRowConfig>;
	enabled: boolean;
	defaultStatusSlot: FooterSlot;
	builtIn: Partial<Record<BuiltInTag, SlotItemConfig>>;
	items: Record<string, FooterItemConfig>;
}

export interface CustomFooterApi {
	readonly version: 1;
	register(item: FooterItemRegistration): () => void;
	update(idOrPatch: string | FooterItemUpdate, patch?: Omit<FooterItemUpdate, "id">): boolean;
	unregister(id: string): boolean;
	unregisterSource(source: string): number;
	routeStatus(statusKey: string, route: FooterSlot | StatusRouteConfig): () => void;
	getItems(): readonly ResolvedFooterItem[];
	requestRender(): void;
}

export interface TuiTextHelpers {
	truncateToWidth(text: string, maxWidth: number, ellipsis?: string): string;
	visibleWidth(text: string): number;
	wrapTextWithAnsi(text: string, width: number): string[];
}
