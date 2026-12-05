/**
 * Interactive TUI configurator for pi-custom-footer.
 *
 * Host-agnostic so it runs inside Pi's `ctx.ui.custom()` and can also be
 * unit-tested directly under Node.js.
 */

import {
	cloneDefaultConfig,
	compactBuiltInConfig,
	resolveBuiltInItem,
	resolveRegisteredItemState,
	resolveUnclaimedItemState,
	type ProjectConfigOverrides,
} from "./config.ts";
import {
	BUILT_IN_DEFAULTS,
	BUILT_IN_TAGS,
	FOOTER_SLOTS,
	VISIBLE_FOOTER_SLOTS,
} from "./registry.ts";
import type {
	BuiltInTag,
	CustomFooterConfig,
	FooterItemConfig,
	FooterSlot,
	FooterThemeLike,
	ResolvedFooterItem,
	SlotItemConfig,
	StatusRouteConfig,
	TuiTextHelpers,
	VisibleFooterSlot,
} from "./types.ts";

export type ConfiguratorRow =
	| { kind: "default-slot" }
	| { kind: "header"; slot: VisibleFooterSlot; count: number }
	| {
			kind: "builtin";
			tag: BuiltInTag;
			slot: VisibleFooterSlot;
			order: number;
			enabled: boolean;
			seq: number;
			sortKey: string;
	  }
	| {
			kind: "item";
			key: string;
			statusKey?: string;
			label: string;
			slot: VisibleFooterSlot;
			order: number;
			enabled: boolean;
			seq: number;
			sortKey: string;
			fromProject: boolean;
	  };

type SlotItemRow = Extract<ConfiguratorRow, { kind: "builtin" | "item" }>;

export type ConfiguratorResult =
	| { action: "save"; config: CustomFooterConfig }
	| { action: "cancel" };

export interface FooterConfiguratorDeps {
	initialConfig: CustomFooterConfig;
	projectOverrides?: ProjectConfigOverrides;
	seenStatusKeys: ReadonlySet<string>;
	registeredItems: readonly ResolvedFooterItem[];
	apiStatusRoutes: ReadonlyMap<string, StatusRouteConfig>;
	tui: { requestRender(): void };
	theme: FooterThemeLike;
	keybindings: { matches(data: string, action: string): boolean };
	helpers: Pick<TuiTextHelpers, "truncateToWidth" | "visibleWidth">;
	matchesKey(data: string, key: string): boolean;
	decodePrintableKey?(data: string): string | undefined;
	onPreviewChange(config: CustomFooterConfig): void;
	done(result: ConfiguratorResult): void;
}

const TAG_LABELS: Record<BuiltInTag, string> = {
	cwd: "cwd (working dir)",
	gitBranch: "gitBranch (branch)",
	sessionName: "sessionName (session)",
	input: "input (↑ tokens)",
	output: "output (↓ tokens)",
	cacheRead: "cacheRead (R tokens)",
	cacheWrite: "cacheWrite (W tokens)",
	cacheHitRate: "cacheHitRate (CH %)",
	cost: "cost ($ total)",
	context: "context (% / window)",
	provider: "provider ((name))",
	model: "model (id)",
	thinking: "thinking (level)",
};

const MAX_VISIBLE_ROWS = 16;

export const CONFIGURATOR_HELP_TEXT =
	"↑/↓ move • ←/→ reorder • +/- slot • Space toggle • r reset • Enter save • Esc cancel";

export function cloneFooterConfig(config: CustomFooterConfig): CustomFooterConfig {
	const builtIn: Partial<Record<BuiltInTag, SlotItemConfig>> = {};
	for (const tag of BUILT_IN_TAGS) {
		const entry = config.builtIn[tag];
		if (entry) {
			builtIn[tag] = { ...entry };
		}
	}

	const items: Record<string, FooterItemConfig> = {};
	for (const [key, item] of Object.entries(config.items)) {
		items[key] = {
			...item,
			...(item.replaces
				? { replaces: Array.isArray(item.replaces) ? [...item.replaces] : item.replaces }
				: {}),
		};
	}

	return {
		enabled: config.enabled,
		defaultStatusSlot: config.defaultStatusSlot,
		builtIn,
		items,
	};
}

function rowIdentity(row: ConfiguratorRow): string | undefined {
	if (row.kind === "default-slot") return "default-slot";
	if (row.kind === "builtin") return `builtin:${row.tag}`;
	if (row.kind === "item") return `item:${row.key}`;
	return undefined;
}

function isSelectableRow(row: ConfiguratorRow | undefined): boolean {
	return Boolean(row && row.kind !== "header");
}

export class FooterConfiguratorController {
	private working: CustomFooterConfig;
	private readonly projectOverrides?: ProjectConfigOverrides;
	private readonly registeredItems: readonly ResolvedFooterItem[];
	private readonly unclaimedKeys: string[];
	private readonly apiStatusRoutes: ReadonlyMap<string, StatusRouteConfig>;
	private readonly onPreviewChange: (config: CustomFooterConfig) => void;
	private readonly requestRender: () => void;
	private readonly done: (result: ConfiguratorResult) => void;
	private lastActiveDefaultSlot: VisibleFooterSlot;

	selectedIndex = 0;
	scrollOffset = 0;

	constructor(deps: FooterConfiguratorDeps) {
		this.working = cloneFooterConfig(deps.initialConfig);
		this.projectOverrides = deps.projectOverrides;
		this.registeredItems = [...deps.registeredItems];
		this.apiStatusRoutes = deps.apiStatusRoutes;
		this.onPreviewChange = deps.onPreviewChange;
		this.requestRender = () => deps.tui.requestRender();
		this.done = deps.done;
		this.lastActiveDefaultSlot =
			this.working.defaultStatusSlot === "hidden" ? "stats" : this.working.defaultStatusSlot;

		const claimedKeys = new Set<string>();
		for (const item of this.registeredItems) {
			claimedKeys.add(item.id);
			if (item.statusKey) claimedKeys.add(item.statusKey);
		}

		const unclaimedSet = new Set<string>();
		for (const key of deps.seenStatusKeys) {
			if (!claimedKeys.has(key)) unclaimedSet.add(key);
		}
		for (const key of Object.keys(this.working.items)) {
			if (!claimedKeys.has(key)) unclaimedSet.add(key);
		}
		for (const key of deps.apiStatusRoutes.keys()) {
			if (!claimedKeys.has(key)) unclaimedSet.add(key);
		}
		if (deps.projectOverrides) {
			for (const key of Object.keys(deps.projectOverrides.items)) {
				if (!claimedKeys.has(key)) unclaimedSet.add(key);
			}
		}

		this.unclaimedKeys = Array.from(unclaimedSet).sort((a, b) => a.localeCompare(b));
	}

	getWorkingConfig(): CustomFooterConfig {
		return this.working;
	}

	isDefaultSlotSelected(): boolean {
		return this.getRows()[this.selectedIndex]?.kind === "default-slot";
	}

	private buildSlotBuckets(): Record<VisibleFooterSlot, SlotItemRow[]> {
		const buckets: Record<VisibleFooterSlot, SlotItemRow[]> = {
			top: [],
			stats: [],
			right: [],
			status: [],
		};

		for (let i = 0; i < BUILT_IN_TAGS.length; i++) {
			const tag = BUILT_IN_TAGS[i];
			const spec = resolveBuiltInItem(tag, this.working);
			buckets[spec.slot].push({
				kind: "builtin",
				tag,
				slot: spec.slot,
				order: spec.order,
				enabled: spec.enabled,
				seq: i,
				sortKey: tag,
			});
		}

		for (const item of this.registeredItems) {
			const state = resolveRegisteredItemState(item, this.working, this.apiStatusRoutes);
			const fromProject = Boolean(
				this.projectOverrides &&
					(Object.hasOwn(this.projectOverrides.items, item.id) ||
						(item.statusKey && Object.hasOwn(this.projectOverrides.items, item.statusKey))),
			);
			const label =
				item.statusKey && item.statusKey !== item.id
					? `ext:${item.id} (${item.statusKey})`
					: `ext:${item.id}`;
			buckets[state.slot].push({
				kind: "item",
				key: item.id,
				statusKey: item.statusKey,
				label,
				slot: state.slot,
				order: state.order,
				enabled: state.enabled,
				seq: 1000 + item.seq,
				sortKey: item.id,
				fromProject,
			});
		}

		let unclaimedSeq = 1_000_000;
		for (const key of this.unclaimedKeys) {
			const state = resolveUnclaimedItemState(key, this.working, this.apiStatusRoutes);
			const fromProject = Boolean(
				this.projectOverrides && Object.hasOwn(this.projectOverrides.items, key),
			);
			buckets[state.slot].push({
				kind: "item",
				key,
				statusKey: key,
				label: `ext:${key}`,
				slot: state.slot,
				order: state.order,
				enabled: state.enabled,
				seq: unclaimedSeq++,
				sortKey: key,
				fromProject,
			});
		}

		for (const slot of VISIBLE_FOOTER_SLOTS) {
			buckets[slot].sort(
				(a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey),
			);
		}

		return buckets;
	}

	getRows(): ConfiguratorRow[] {
		const buckets = this.buildSlotBuckets();
		const rows: ConfiguratorRow[] = [{ kind: "default-slot" }];
		for (const slot of VISIBLE_FOOTER_SLOTS) {
			const entries = buckets[slot];
			rows.push({ kind: "header", slot, count: entries.length });
			rows.push(...entries);
		}
		return rows;
	}

	private findNearestSelectable(
		rows: readonly ConfiguratorRow[],
		startIndex: number,
		preferredDirection: 1 | -1,
	): number {
		if (rows.length === 0) return 0;
		const clamped = Math.max(0, Math.min(rows.length - 1, startIndex));
		if (isSelectableRow(rows[clamped])) return clamped;

		for (
			let idx = clamped + preferredDirection;
			idx >= 0 && idx < rows.length;
			idx += preferredDirection
		) {
			if (isSelectableRow(rows[idx])) return idx;
		}
		for (
			let idx = clamped - preferredDirection;
			idx >= 0 && idx < rows.length;
			idx -= preferredDirection
		) {
			if (isSelectableRow(rows[idx])) return idx;
		}
		return 0;
	}

	private clampSelection(rows: readonly ConfiguratorRow[], direction: 1 | -1 = 1): void {
		if (rows.length === 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			return;
		}
		this.selectedIndex = this.findNearestSelectable(rows, this.selectedIndex, direction);

		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollOffset + MAX_VISIBLE_ROWS) {
			this.scrollOffset = this.selectedIndex - MAX_VISIBLE_ROWS + 1;
		}

		// Keep the group header immediately above the selected row visible when possible.
		if (
			this.selectedIndex > 0 &&
			this.scrollOffset === this.selectedIndex &&
			rows[this.selectedIndex - 1]?.kind === "header"
		) {
			this.scrollOffset = this.selectedIndex - 1;
		}

		const maxScroll = Math.max(0, rows.length - MAX_VISIBLE_ROWS);
		if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
		if (this.scrollOffset < 0) this.scrollOffset = 0;
	}

	private focusIdentity(id: string): void {
		const rows = this.getRows();
		const found = rows.findIndex((row) => rowIdentity(row) === id);
		if (found >= 0) {
			this.selectedIndex = found;
		}
		this.clampSelection(rows);
	}

	moveSelection(delta: number): void {
		const rows = this.getRows();
		if (rows.length === 0 || delta === 0) return;

		const direction: 1 | -1 = delta > 0 ? 1 : -1;
		if (Math.abs(delta) === 1) {
			let next = this.selectedIndex + direction;
			while (next >= 0 && next < rows.length && !isSelectableRow(rows[next])) {
				next += direction;
			}
			if (next >= 0 && next < rows.length && isSelectableRow(rows[next])) {
				this.selectedIndex = next;
			}
		} else {
			this.selectedIndex = this.findNearestSelectable(rows, this.selectedIndex + delta, direction);
		}
		this.clampSelection(rows, direction);
		this.requestRender();
	}

	private commitPreview(): void {
		this.onPreviewChange(cloneFooterConfig(this.working));
		this.requestRender();
	}

	private updateBuiltInOverride(tag: BuiltInTag, patch: Partial<SlotItemConfig>): void {
		const current = resolveBuiltInItem(tag, this.working);
		const next: SlotItemConfig = {
			enabled: patch.enabled ?? current.enabled,
			slot: patch.slot ?? current.slot,
			order: patch.order ?? current.order,
		};
		const def = BUILT_IN_DEFAULTS[tag];
		const compact: SlotItemConfig = {};
		if (next.enabled !== true) compact.enabled = next.enabled;
		if (next.slot !== def.slot) compact.slot = next.slot;
		if (next.order !== def.order) compact.order = next.order;

		if (Object.keys(compact).length === 0) {
			delete this.working.builtIn[tag];
		} else {
			this.working.builtIn[tag] = compact;
		}
	}

	private updateItemOverride(key: string, patch: Partial<FooterItemConfig>): void {
		const prev = this.working.items[key] ?? {};
		this.working.items[key] = { ...prev, ...patch };
	}

	private setRowOrder(row: SlotItemRow, order: number): void {
		if (row.kind === "builtin") {
			this.updateBuiltInOverride(row.tag, { order });
		} else {
			this.updateItemOverride(row.key, { order });
		}
	}

	toggleCurrent(): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row || row.kind === "header") return;

		if (row.kind === "default-slot") {
			if (this.working.defaultStatusSlot === "hidden") {
				this.working.defaultStatusSlot = this.lastActiveDefaultSlot;
			} else {
				this.lastActiveDefaultSlot = this.working.defaultStatusSlot;
				this.working.defaultStatusSlot = "hidden";
			}
			this.commitPreview();
			return;
		}

		if (row.kind === "builtin") {
			this.updateBuiltInOverride(row.tag, { enabled: !row.enabled });
			this.commitPreview();
			return;
		}

		this.updateItemOverride(row.key, { enabled: !row.enabled });
		this.commitPreview();
	}

	cycleSlot(delta: number): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row || row.kind === "header") return;

		if (row.kind === "default-slot") {
			const idx = FOOTER_SLOTS.indexOf(this.working.defaultStatusSlot);
			const next = FOOTER_SLOTS[(idx + delta + FOOTER_SLOTS.length) % FOOTER_SLOTS.length];
			this.working.defaultStatusSlot = next;
			if (next !== "hidden") {
				this.lastActiveDefaultSlot = next;
			}
			this.commitPreview();
			return;
		}

		const id = rowIdentity(row)!;
		const idx = VISIBLE_FOOTER_SLOTS.indexOf(row.slot);
		const nextSlot =
			VISIBLE_FOOTER_SLOTS[
				(idx + delta + VISIBLE_FOOTER_SLOTS.length) % VISIBLE_FOOTER_SLOTS.length
			];

		const buckets = this.buildSlotBuckets();
		const targetItems = buckets[nextSlot];
		const nextOrder =
			targetItems.length > 0 ? Math.max(...targetItems.map((entry) => entry.order)) + 10 : 10;

		if (row.kind === "builtin") {
			this.updateBuiltInOverride(row.tag, { slot: nextSlot, order: nextOrder });
		} else {
			this.updateItemOverride(row.key, { slot: nextSlot, order: nextOrder });
		}

		this.focusIdentity(id);
		this.commitPreview();
	}

	reorderCurrent(delta: number): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row || row.kind === "default-slot" || row.kind === "header") return;

		const id = rowIdentity(row)!;
		const buckets = this.buildSlotBuckets();
		const slotItems = buckets[row.slot];
		const pos = slotItems.findIndex((entry) => rowIdentity(entry) === id);
		const targetPos = pos + (delta < 0 ? -1 : 1);
		if (pos === -1 || targetPos < 0 || targetPos >= slotItems.length) {
			return;
		}

		const firstIdx = Math.min(pos, targetPos);
		const secondIdx = firstIdx + 1;
		const prev = slotItems[firstIdx - 1];
		const first = slotItems[firstIdx];
		const second = slotItems[secondIdx];
		const next = slotItems[secondIdx + 1];

		// Desired sequence: [..., prev, second, first, next, ...]
		const low = prev ? prev.order : Number.NEGATIVE_INFINITY;
		const high = next ? next.order : Number.POSITIVE_INFINITY;

		if (first.order > low && first.order < second.order && second.order < high) {
			// Exact swap touches only the two swapped items and keeps strict ordering.
			this.setRowOrder(second, first.order);
			this.setRowOrder(first, second.order);
		} else if (
			first.order > low &&
			next !== undefined &&
			second.order >= next.order &&
			Math.floor((first.order + next.order) / 2) > first.order
		) {
			const mid = Math.floor((first.order + next.order) / 2);
			this.setRowOrder(second, first.order);
			this.setRowOrder(first, mid);
		} else if (
			second.order < high &&
			prev !== undefined &&
			first.order <= prev.order &&
			Math.ceil((prev.order + second.order) / 2) < second.order
		) {
			const mid = Math.ceil((prev.order + second.order) / 2);
			this.setRowOrder(second, mid);
			this.setRowOrder(first, second.order);
		} else {
			// Fallback for tied/packed orders: re-space all items in this slot cleanly.
			const reordered = [...slotItems];
			[reordered[firstIdx], reordered[secondIdx]] = [reordered[secondIdx], reordered[firstIdx]];
			for (let i = 0; i < reordered.length; i++) {
				this.setRowOrder(reordered[i], (i + 1) * 10);
			}
		}

		this.focusIdentity(id);
		this.commitPreview();
	}

	resetDefaults(): void {
		this.working = cloneDefaultConfig();
		this.lastActiveDefaultSlot = "status";
		this.clampSelection(this.getRows());
		this.commitPreview();
	}

	save(): void {
		const saved = cloneFooterConfig(this.working);
		saved.builtIn = compactBuiltInConfig(saved.builtIn);
		this.done({ action: "save", config: saved });
	}

	cancel(): void {
		this.done({ action: "cancel" });
	}

	render(
		width: number,
		theme: FooterThemeLike,
		helpers: Pick<TuiTextHelpers, "truncateToWidth" | "visibleWidth">,
	): string[] {
		if (width <= 0) return [];
		const rows = this.getRows();
		this.clampSelection(rows);

		const lines: string[] = [];
		const header = theme.fg("accent", "Custom Footer Live Configurator");
		lines.push(helpers.truncateToWidth(header, width, "..."));

		const visibleSlice = rows.slice(this.scrollOffset, this.scrollOffset + MAX_VISIBLE_ROWS);
		for (let i = 0; i < visibleSlice.length; i++) {
			const rowIndex = this.scrollOffset + i;
			const row = visibleSlice[i];
			const selected = rowIndex === this.selectedIndex;

			if (row.kind === "header") {
				const title = row.count > 0 ? `── ${row.slot} ──` : `── ${row.slot} (empty) ──`;
				lines.push(helpers.truncateToWidth(theme.fg("dim", title), width, "..."));
				continue;
			}

			const cursor = selected ? theme.fg("accent", "> ") : "  ";
			let lineText = "";

			if (row.kind === "default-slot") {
				const val = this.working.defaultStatusSlot;
				const projNote =
					this.projectOverrides?.defaultStatusSlot !== undefined
						? theme.fg("warning", " [proj]")
						: "";
				lineText = `defaultStatusSlot: ${theme.fg("accent", val)}${projNote}`;
			} else if (row.kind === "builtin") {
				const badge = row.enabled ? theme.fg("success", "[ON] ") : theme.fg("muted", "[OFF]");
				const projNote =
					this.projectOverrides && Object.hasOwn(this.projectOverrides.builtIn, row.tag)
						? theme.fg("warning", " [proj]")
						: "";
				lineText = `${badge} ${TAG_LABELS[row.tag]}${projNote}`;
			} else {
				const badge = row.enabled ? theme.fg("success", "[ON] ") : theme.fg("muted", "[OFF]");
				const projNote = row.fromProject ? theme.fg("warning", " [proj]") : "";
				lineText = `${badge} ${row.label}${projNote}`;
			}

			lines.push(helpers.truncateToWidth(`${cursor}${lineText}`, width, "..."));
		}

		if (rows.length > MAX_VISIBLE_ROWS) {
			const selectableRows = rows.filter(isSelectableRow);
			const currentPos =
				rows.slice(0, this.selectedIndex + 1).filter(isSelectableRow).length;
			lines.push(
				helpers.truncateToWidth(
					theme.fg("dim", `(${currentPos}/${selectableRows.length})`),
					width,
					"...",
				),
			);
		}

		lines.push(helpers.truncateToWidth(theme.fg("dim", CONFIGURATOR_HELP_TEXT), width, "..."));

		return lines;
	}
}

export function createFooterConfiguratorComponent(deps: FooterConfiguratorDeps) {
	const controller = new FooterConfiguratorController(deps);

	return {
		capturesViewportInput: true,
		controller,
		render(width: number): string[] {
			return controller.render(width, deps.theme, deps.helpers);
		},
		invalidate(): void {},
		handleInput(data: string): void {
			// Decode Kitty CSI-u and xterm modifyOtherKeys sequences (Pi 1.8.0+) so
			// shifted/printable shortcuts such as `+`, `=`, `-`, `r`, `q`, `h/j/k/l`
			// work across modern terminal protocols as well as legacy input.
			const printable =
				deps.decodePrintableKey?.(data) ??
				(data.length === 1 && data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127
					? data
					: undefined);

			if (deps.keybindings.matches(data, "tui.select.up") || printable === "k") {
				controller.moveSelection(-1);
			} else if (deps.keybindings.matches(data, "tui.select.down") || printable === "j") {
				controller.moveSelection(1);
			} else if (deps.keybindings.matches(data, "tui.select.pageUp")) {
				controller.moveSelection(-MAX_VISIBLE_ROWS);
			} else if (deps.keybindings.matches(data, "tui.select.pageDown")) {
				controller.moveSelection(MAX_VISIBLE_ROWS);
			} else if (deps.keybindings.matches(data, "tui.select.confirm")) {
				controller.save();
			} else if (deps.keybindings.matches(data, "tui.select.cancel") || printable === "q") {
				controller.cancel();
			} else if (deps.matchesKey(data, "space") || printable === " ") {
				controller.toggleCurrent();
			} else if (deps.matchesKey(data, "left") || printable === "h") {
				if (controller.isDefaultSlotSelected()) controller.cycleSlot(-1);
				else controller.reorderCurrent(-1);
			} else if (deps.matchesKey(data, "right") || printable === "l") {
				if (controller.isDefaultSlotSelected()) controller.cycleSlot(1);
				else controller.reorderCurrent(1);
			} else if (deps.matchesKey(data, "shift+up")) {
				controller.reorderCurrent(-1);
			} else if (deps.matchesKey(data, "shift+down")) {
				controller.reorderCurrent(1);
			} else if (printable === "-" || printable === "[") {
				controller.cycleSlot(-1);
			} else if (printable === "+" || printable === "=" || printable === "]") {
				controller.cycleSlot(1);
			} else if (printable === "r") {
				controller.resetDefaults();
			}
		},
	};
}

export function applyConfiguratorToRawConfig(
	raw: Record<string, unknown>,
	saved: CustomFooterConfig,
	initial?: CustomFooterConfig,
): void {
	raw.defaultStatusSlot = saved.defaultStatusSlot;
	raw.builtIn = compactBuiltInConfig(saved.builtIn);

	const nextItems: Record<string, unknown> =
		typeof raw.items === "object" && raw.items !== null && !Array.isArray(raw.items)
			? { ...(raw.items as Record<string, unknown>) }
			: {};

	if (initial) {
		for (const key of Object.keys(initial.items)) {
			if (!Object.hasOwn(saved.items, key)) {
				delete nextItems[key];
			}
		}
	}

	for (const [key, item] of Object.entries(saved.items)) {
		const prev =
			typeof nextItems[key] === "object" && nextItems[key] !== null && !Array.isArray(nextItems[key])
				? { ...(nextItems[key] as Record<string, unknown>) }
				: {};
		if (item.enabled !== undefined) prev.enabled = item.enabled;
		if (item.slot !== undefined) prev.slot = item.slot;
		if (item.order !== undefined) prev.order = item.order;
		nextItems[key] = prev;
	}

	raw.items = nextItems;
}

export { BUILT_IN_TAGS };
