/**
 * Interactive TUI configurator for pi-custom-footer.
 *
 * Host-agnostic so it runs inside Pi's `ctx.ui.custom()` and can also be
 * unit-tested directly under Node.js.
 */

import {
	cloneDefaultConfig,
	compactBuiltInConfig,
	layoutRows,
	mergePlacement,
	isReservedKey,
	slotPlacement,
	type LayoutSlot,
	resolveBuiltInItem,
	resolveRegisteredItemState,
	resolveUnclaimedItemState,
	type ProjectConfigOverrides,
} from "./config.ts";
import {
	BUILT_IN_TAGS,
	FOOTER_SLOTS,
	isVisibleSlot,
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
	| { kind: "header"; slot: LayoutSlot; count: number; row: string; order: number; overflow: "clip" | "wrap" }
	| {
			kind: "builtin";
			tag: BuiltInTag;
			slot: LayoutSlot;
			order: number;
			enabled: boolean;
			seq: number;
			sortKey: string;
	  }
	| {
			kind: "item";
			key: string;
			statusKey?: string;
			native?: boolean;
			label: string;
			slot: LayoutSlot;
			order: number;
			enabled: boolean;
			seq: number;
			sortKey: string;
			fromProject: boolean;
	  };

type SlotItemRow = Extract<ConfiguratorRow, { kind: "builtin" | "item" }>;

export type ConfiguratorResult =
	| { action: "save"; config: CustomFooterConfig; reset?: boolean }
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
		...(config.rows ? { rows: structuredClone(config.rows) } : {}),
		builtIn,
		items,
	};
}

function rowIdentity(row: ConfiguratorRow): string | undefined {
	if (row.kind === "default-slot") return "default-slot";
	if (row.kind === "builtin") return `builtin:${row.tag}`;
	if (row.kind === "item") return `${row.native ? "native" : "item"}:${row.key}`;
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
	private resetRequested = false;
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
		const registeredIds = new Set<string>();
		for (const item of this.registeredItems) {
			registeredIds.add(item.id);
			if (item.statusKey) claimedKeys.add(item.statusKey);
		}

		const unclaimedSet = new Set<string>();
		for (const key of deps.seenStatusKeys) {
			if (!claimedKeys.has(key)) unclaimedSet.add(key);
		}
		for (const key of Object.keys(this.working.items)) {
			if (!claimedKeys.has(key) && (!registeredIds.has(key) || deps.seenStatusKeys.has(key))) unclaimedSet.add(key);
		}
		for (const key of deps.apiStatusRoutes.keys()) {
			if (!claimedKeys.has(key) && (!registeredIds.has(key) || deps.seenStatusKeys.has(key))) unclaimedSet.add(key);
		}
		if (deps.projectOverrides) {
			for (const key of Object.keys(deps.projectOverrides.items)) {
				if (!claimedKeys.has(key) && (!registeredIds.has(key) || deps.seenStatusKeys.has(key))) unclaimedSet.add(key);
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

	private buildSlotBuckets(): Map<LayoutSlot, SlotItemRow[]> {
		const buckets = new Map<LayoutSlot, SlotItemRow[]>();
		const bucket = (slot: LayoutSlot) => {
			let items = buckets.get(slot);
			if (!items) {
				items = [];
				buckets.set(slot, items);
			}
			return items;
		};

		for (let i = 0; i < BUILT_IN_TAGS.length; i++) {
			const tag = BUILT_IN_TAGS[i];
			const spec = resolveBuiltInItem(tag, this.working);
			bucket(spec.slot).push({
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
			bucket(state.slot).push({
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
			bucket(state.slot).push({
				kind: "item",
				key,
				statusKey: key,
				native: true,
				label: this.registeredItems.some((item) => item.id === key) ? `native:${key}` : `ext:${key}`,
				slot: state.slot,
				order: state.order,
				enabled: state.enabled,
				seq: unclaimedSeq++,
				sortKey: key,
				fromProject,
			});
		}

		for (const items of buckets.values()) {
			items.sort(
				(a, b) => a.order - b.order || a.seq - b.seq || a.sortKey.localeCompare(b.sortKey),
			);
		}

		return buckets;
	}

	private positions(buckets: Map<LayoutSlot, SlotItemRow[]>): LayoutSlot[] {
		// Preserve v1 +/- cycling on unconfigured installations. Declaring a
		// row in JSON exposes both sides, even when they are empty.
		return layoutRows(this.working, buckets.keys()).flatMap(({ row, left, right }) =>
			[left, right].filter((slot) =>
				isVisibleSlot(slot) || (this.working.rows && Object.hasOwn(this.working.rows, row)) ||
				buckets.has(slot) || !["top", "status"].includes(row),
			),
		);
	}

	getRows(): ConfiguratorRow[] {
		const buckets = this.buildSlotBuckets();
		const rows: ConfiguratorRow[] = [{ kind: "default-slot" }];
		const plan = layoutRows(this.working, buckets.keys());
		const positions = new Set(this.positions(buckets));
		for (const row of plan) {
			for (const slot of [row.left, row.right]) {
				if (!positions.has(slot)) continue;
				const entries = buckets.get(slot) ?? [];
				rows.push({ kind: "header", slot, count: entries.length, row: row.row, order: row.order, overflow: row.overflow });
				rows.push(...entries);
			}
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
		const next = mergePlacement(this.working.builtIn[tag], patch);
		const compact = compactBuiltInConfig({ [tag]: next })[tag];
		if (compact) this.working.builtIn[tag] = compact;
		else delete this.working.builtIn[tag];
	}

	private updateItemOverride(key: string, patch: Partial<FooterItemConfig>): void {
		const prev = this.working.items[key] ?? {};
		this.working.items[key] = mergePlacement(prev, patch);
	}

	private projectPlacement(slot: LayoutSlot): boolean {
		const rows = this.projectOverrides?.rows;
		return Boolean(rows && layoutRows(this.working, [slot]).some((row) =>
			(row.left === slot || row.right === slot) && Object.hasOwn(rows, row.row),
		));
	}

	private projectConfig(row: SlotItemRow): SlotItemConfig | undefined {
		const project = this.projectOverrides;
		if (!project) return undefined;
		const get = (key: string) => Object.hasOwn(project.items, key) ? project.items[key] : undefined;
		return row.kind === "builtin" ? project.builtIn[row.tag] :
			mergePlacement(row.statusKey ? get(row.statusKey) : undefined, get(row.key) ?? {});
	}

	private projectFixed(row: SlotItemRow): boolean {
		const cfg = this.projectConfig(row);
		return Boolean(cfg?.place || cfg?.slot || cfg?.order !== undefined || this.projectPlacement(row.slot));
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
			if (this.projectOverrides?.defaultStatusSlot !== undefined) return;
			if (this.working.defaultStatusSlot === "hidden") {
				this.working.defaultStatusSlot = this.lastActiveDefaultSlot;
			} else {
				this.lastActiveDefaultSlot = this.working.defaultStatusSlot;
				this.working.defaultStatusSlot = "hidden";
			}
			this.commitPreview();
			return;
		}

		if (this.projectConfig(row)?.enabled !== undefined) return;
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
			if (this.projectOverrides?.defaultStatusSlot !== undefined) return;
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
		const buckets = this.buildSlotBuckets();
		if (this.projectFixed(row)) return;
		const positions = this.positions(buckets).filter((slot) => !this.projectPlacement(slot));
		const idx = positions.indexOf(row.slot);
		if (idx === -1 || positions.length < 2) return;
		const nextSlot = positions[(idx + delta + positions.length) % positions.length];
		const targetItems = buckets.get(nextSlot) ?? [];
		const nextOrder =
			targetItems.length > 0 ? Math.max(...targetItems.map((entry) => entry.order)) + 10 : 10;

		if (row.kind === "builtin") {
			this.updateBuiltInOverride(row.tag, { ...slotPlacement(nextSlot), order: nextOrder });
		} else {
			this.updateItemOverride(row.key, { ...slotPlacement(nextSlot), order: nextOrder });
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
		const slotItems = buckets.get(row.slot) ?? [];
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
		if (this.projectFixed(first) || this.projectFixed(second)) return;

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
			if (slotItems.some((entry) => this.projectFixed(entry))) return;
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
		// Rows are authored in JSON, not edited by this controller.
		this.resetRequested = true;
		this.working = resetLayout(this.working, this.projectOverrides);
		this.lastActiveDefaultSlot = this.working.defaultStatusSlot === "hidden" ? "status" : this.working.defaultStatusSlot;
		this.clampSelection(this.getRows());
		this.commitPreview();
	}

	save(): void {
		const saved = cloneFooterConfig(this.working);
		saved.builtIn = compactBuiltInConfig(saved.builtIn);
		this.done({ action: "save", config: saved, ...(this.resetRequested ? { reset: true } : {}) });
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
				const title = `── ${row.slot} (order=${row.order}, ${row.overflow}${row.count ? "" : ", empty"}) ──`;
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

function resetLayout(config: CustomFooterConfig, project?: ProjectConfigOverrides): CustomFooterConfig {
	return cloneFooterConfig({
		...cloneDefaultConfig(),
		enabled: config.enabled,
		rows: config.rows, // Row definitions are JSON-only and never reset here.
		defaultStatusSlot: project?.defaultStatusSlot ?? "status",
		builtIn: project?.builtIn ?? {},
		items: project?.items ?? {},
	});
}

export function applyConfiguratorToRawConfig(
	raw: Record<string, unknown>,
	saved: CustomFooterConfig,
	initial?: CustomFooterConfig,
	options?: { reset?: boolean; project?: ProjectConfigOverrides },
): void {
	if (options?.reset) {
		delete raw.defaultStatusSlot;
		// Clear layout keys even when a project had masked them in the preview.
		for (const name of ["builtIn", "items"] as const) {
			const group = raw[name];
			if (!group || typeof group !== "object" || Array.isArray(group)) continue;
			const entries: Record<string, unknown> = { ...group };
			for (const [key, value] of Object.entries(entries)) {
				if (isReservedKey(key) || !value || typeof value !== "object" || Array.isArray(value)) continue;
				const rest = { ...value } as Record<string, unknown>;
				for (const field of ["enabled", "slot", "place", "order"]) delete rest[field];
				if (Object.keys(rest).length) entries[key] = rest;
				else delete entries[key];
			}
			raw[name] = entries;
		}
		initial = resetLayout(saved, options.project);
	}
	// The preview is a merged user + project snapshot. Persist only fields
	// actually edited here, never a project's implicit position or row policy.
	if (saved.defaultStatusSlot !== initial?.defaultStatusSlot) raw.defaultStatusSlot = saved.defaultStatusSlot;

	function patchGroup(
		name: "items" | "builtIn",
		before: Record<string, SlotItemConfig>,
		after: Record<string, SlotItemConfig>,
	) {
		const group = raw[name];
		const next: Record<string, unknown> = typeof group === "object" && group && !Array.isArray(group)
			? { ...group } : {};
		for (const key of Object.keys(before)) {
			if (!options?.reset && !Object.hasOwn(after, key)) delete next[key];
		}
		for (const [key, item] of Object.entries(after)) {
			if (isReservedKey(key)) continue;
			const prev = before[key];
			const current = next[key];
			const patch: Record<string, unknown> = typeof current === "object" && current && !Array.isArray(current)
				? { ...current } : {};
			let changed = false;
			for (const field of ["enabled", "order"] as const) {
				if (prev?.[field] === item[field]) continue;
				changed = true;
				if (item[field] === undefined) delete patch[field];
				else patch[field] = item[field];
			}
			if (prev?.slot !== item.slot || prev?.place?.row !== item.place?.row || prev?.place?.side !== item.place?.side) {
				changed = true;
				delete patch.slot;
				delete patch.place;
				if (item.place) patch.place = item.place;
				else if (item.slot) patch.slot = item.slot;
			}
			if (changed) next[key] = patch;
		}
		raw[name] = next;
	}

	patchGroup("builtIn", compactBuiltInConfig(initial?.builtIn ?? {}), compactBuiltInConfig(saved.builtIn));
	patchGroup("items", initial?.items ?? {}, saved.items);
}

export { BUILT_IN_TAGS };
