/**
 * Interactive TUI configurator for pi-custom-footer.
 *
 * Host-agnostic so it runs inside Pi's `ctx.ui.custom()` and can also be
 * unit-tested directly under Node.js.
 */

import { cloneDefaultConfig, normalizeBuiltInOrder } from "./config.ts";
import { BUILT_IN_TAGS, FOOTER_SLOTS, defaultSlotForBuiltInTag } from "./registry.ts";
import type {
	BuiltInTag,
	CustomFooterConfig,
	FooterSlot,
	FooterThemeLike,
	ResolvedFooterItem,
	StatusRouteConfig,
	TuiTextHelpers,
} from "./types.ts";

export type ConfiguratorRow =
	| { kind: "default-slot" }
	| { kind: "builtin"; tag: BuiltInTag; zone: "top" | "stats" | "right" }
	| { kind: "status-route"; key: string };

export type ConfiguratorResult =
	| { action: "save"; config: CustomFooterConfig }
	| { action: "cancel" };

export interface FooterConfiguratorDeps {
	initialConfig: CustomFooterConfig;
	projectConfig?: CustomFooterConfig;
	seenStatusKeys: ReadonlySet<string>;
	registeredItems: readonly ResolvedFooterItem[];
	apiStatusRoutes: ReadonlyMap<string, StatusRouteConfig>;
	tui: { requestRender(): void };
	theme: FooterThemeLike;
	keybindings: { matches(data: string, action: string): boolean };
	helpers: Pick<TuiTextHelpers, "truncateToWidth" | "visibleWidth">;
	matchesKey(data: string, key: string): boolean;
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

const MAX_VISIBLE_ROWS = 14;

export function cloneFooterConfig(config: CustomFooterConfig): CustomFooterConfig {
	const statusRoutes: Record<string, StatusRouteConfig> = {};
	for (const [key, route] of Object.entries(config.statusRoutes)) {
		statusRoutes[key] = {
			...route,
			...(route.replaces ? { replaces: [...route.replaces] } : {}),
		};
	}
	return {
		enabled: config.enabled,
		defaultStatusSlot: config.defaultStatusSlot,
		statusRoutes,
		builtIn: { ...config.builtIn },
		builtInOrder: normalizeBuiltInOrder(config.builtInOrder),
	};
}

export class FooterConfiguratorController {
	private working: CustomFooterConfig;
	private readonly projectConfig?: CustomFooterConfig;
	private readonly extensionKeys: string[];
	private readonly registeredByStatusKey = new Map<string, ResolvedFooterItem>();
	private readonly apiStatusRoutes: ReadonlyMap<string, StatusRouteConfig>;
	private readonly onPreviewChange: (config: CustomFooterConfig) => void;
	private readonly requestRender: () => void;
	private readonly done: (result: ConfiguratorResult) => void;
	private readonly lastActiveSlots = new Map<string, FooterSlot>();

	selectedIndex = 0;
	scrollOffset = 0;

	constructor(deps: FooterConfiguratorDeps) {
		this.working = cloneFooterConfig(deps.initialConfig);
		this.projectConfig = deps.projectConfig;
		this.apiStatusRoutes = deps.apiStatusRoutes;
		this.onPreviewChange = deps.onPreviewChange;
		this.requestRender = () => deps.tui.requestRender();
		this.done = deps.done;

		const keySet = new Set<string>();
		for (const key of deps.seenStatusKeys) keySet.add(key);
		for (const key of Object.keys(this.working.statusRoutes)) keySet.add(key);
		for (const key of deps.apiStatusRoutes.keys()) keySet.add(key);
		for (const item of deps.registeredItems) {
			if (item.statusKey) {
				keySet.add(item.statusKey);
				if (!this.registeredByStatusKey.has(item.statusKey)) {
					this.registeredByStatusKey.set(item.statusKey, item);
				}
			}
		}
		this.extensionKeys = Array.from(keySet).sort((a, b) => a.localeCompare(b));
	}

	getWorkingConfig(): CustomFooterConfig {
		return this.working;
	}

	getRows(): ConfiguratorRow[] {
		const rows: ConfiguratorRow[] = [{ kind: "default-slot" }];
		const order = normalizeBuiltInOrder(this.working.builtInOrder);

		for (const zone of ["top", "stats", "right"] as const) {
			for (const tag of order) {
				if (defaultSlotForBuiltInTag(tag) === zone) {
					rows.push({ kind: "builtin", tag, zone });
				}
			}
		}
		for (const key of this.extensionKeys) {
			rows.push({ kind: "status-route", key });
		}
		return rows;
	}

	private clampSelection(rows: readonly ConfiguratorRow[]): void {
		if (rows.length === 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			return;
		}
		if (this.selectedIndex < 0) this.selectedIndex = 0;
		if (this.selectedIndex >= rows.length) this.selectedIndex = rows.length - 1;
		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollOffset + MAX_VISIBLE_ROWS) {
			this.scrollOffset = this.selectedIndex - MAX_VISIBLE_ROWS + 1;
		}
	}

	moveSelection(delta: number): void {
		const rows = this.getRows();
		if (rows.length === 0) return;
		this.selectedIndex = Math.max(0, Math.min(rows.length - 1, this.selectedIndex + delta));
		this.clampSelection(rows);
		this.requestRender();
	}

	private commitPreview(): void {
		this.onPreviewChange(cloneFooterConfig(this.working));
		this.requestRender();
	}

	private getEffectiveRoute(key: string): {
		slot: FooterSlot;
		order: number;
		fromProject: boolean;
	} {
		const reg = this.registeredByStatusKey.get(key);
		const apiRoute = this.apiStatusRoutes.get(key);
		const workingRoute = Object.hasOwn(this.working.statusRoutes, key)
			? this.working.statusRoutes[key]
			: undefined;
		const projectRoute =
			this.projectConfig && Object.hasOwn(this.projectConfig.statusRoutes, key)
				? this.projectConfig.statusRoutes[key]
				: undefined;

		const slot =
			workingRoute?.slot ??
			apiRoute?.slot ??
			reg?.slot ??
			this.working.defaultStatusSlot;
		const order =
			workingRoute?.order ??
			apiRoute?.order ??
			reg?.order ??
			(slot === "status" ? 100 : 200);

		return {
			slot,
			order,
			fromProject: Boolean(projectRoute),
		};
	}

	toggleCurrent(): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row) return;

		if (row.kind === "default-slot") {
			this.working.defaultStatusSlot =
				this.working.defaultStatusSlot === "stats" ? "status" : "stats";
			this.commitPreview();
			return;
		}

		if (row.kind === "builtin") {
			this.working.builtIn[row.tag] = !this.working.builtIn[row.tag];
			this.commitPreview();
			return;
		}

		const current = this.getEffectiveRoute(row.key);
		const nextSlot: FooterSlot =
			current.slot === "hidden"
				? this.lastActiveSlots.get(row.key) ?? "stats"
				: (this.lastActiveSlots.set(row.key, current.slot), "hidden");

		const prev = this.working.statusRoutes[row.key] ?? {};
		this.working.statusRoutes[row.key] = { ...prev, slot: nextSlot };
		this.commitPreview();
	}

	cycleSlot(delta: number): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row) return;

		if (row.kind === "builtin") {
			this.working.builtIn[row.tag] = !this.working.builtIn[row.tag];
			this.commitPreview();
			return;
		}

		if (row.kind === "default-slot") {
			const idx = FOOTER_SLOTS.indexOf(this.working.defaultStatusSlot);
			const next = FOOTER_SLOTS[(idx + delta + FOOTER_SLOTS.length) % FOOTER_SLOTS.length];
			this.working.defaultStatusSlot = next;
			this.commitPreview();
			return;
		}

		const current = this.getEffectiveRoute(row.key);
		const idx = FOOTER_SLOTS.indexOf(current.slot);
		const next = FOOTER_SLOTS[(idx + delta + FOOTER_SLOTS.length) % FOOTER_SLOTS.length];
		const prev = this.working.statusRoutes[row.key] ?? {};
		this.working.statusRoutes[row.key] = { ...prev, slot: next };
		this.commitPreview();
	}

	reorderCurrent(delta: number): void {
		const rows = this.getRows();
		const row = rows[this.selectedIndex];
		if (!row || row.kind === "default-slot") return;

		if (row.kind === "builtin") {
			const order = normalizeBuiltInOrder(this.working.builtInOrder);
			const zoneIndices: number[] = [];
			for (let i = 0; i < order.length; i++) {
				if (defaultSlotForBuiltInTag(order[i]) === row.zone) {
					zoneIndices.push(i);
				}
			}
			const currentPosInZone = zoneIndices.findIndex((idx) => order[idx] === row.tag);
			const targetPosInZone = currentPosInZone + (delta < 0 ? -1 : 1);
			if (currentPosInZone === -1 || targetPosInZone < 0 || targetPosInZone >= zoneIndices.length) {
				return;
			}
			const a = zoneIndices[currentPosInZone];
			const b = zoneIndices[targetPosInZone];
			[order[a], order[b]] = [order[b], order[a]];
			this.working.builtInOrder = order;
			this.selectedIndex = Math.max(0, this.selectedIndex + (delta < 0 ? -1 : 1));
			this.clampSelection(this.getRows());
			this.commitPreview();
			return;
		}

		const current = this.getEffectiveRoute(row.key);
		const step = delta < 0 ? -10 : 10;
		const prev = this.working.statusRoutes[row.key] ?? {};
		this.working.statusRoutes[row.key] = {
			...prev,
			slot: prev.slot ?? current.slot,
			order: current.order + step,
		};
		this.commitPreview();
	}

	resetDefaults(): void {
		this.working = cloneDefaultConfig();
		this.clampSelection(this.getRows());
		this.commitPreview();
	}

	save(): void {
		this.done({ action: "save", config: cloneFooterConfig(this.working) });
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
			const cursor = selected ? theme.fg("accent", "> ") : "  ";

			let lineText = "";
			if (row.kind === "default-slot") {
				const val = this.working.defaultStatusSlot;
				const projNote =
					this.projectConfig && this.projectConfig.defaultStatusSlot !== val
						? " [proj]"
						: "";
				lineText = `defaultStatusSlot: ${theme.fg("accent", val)}${projNote}`;
			} else if (row.kind === "builtin") {
				const enabled = this.working.builtIn[row.tag];
				const badge = enabled ? theme.fg("success", "[ON] ") : theme.fg("muted", "[OFF]");
				const projNote =
					this.projectConfig && this.projectConfig.builtIn[row.tag] !== enabled
						? theme.fg("warning", " [proj]")
						: "";
				lineText = `${badge} ${TAG_LABELS[row.tag]} ${theme.fg("dim", `(${row.zone})`)}${projNote}`;
			} else {
				const route = this.getEffectiveRoute(row.key);
				const slotBadge =
					route.slot === "hidden"
						? theme.fg("muted", `[${route.slot}]`)
						: theme.fg("accent", `[${route.slot}]`);
				const projNote = route.fromProject ? theme.fg("warning", " [proj]") : "";
				lineText = `ext:${row.key} ${slotBadge} ${theme.fg("dim", `order=${route.order}`)}${projNote}`;
			}

			lines.push(helpers.truncateToWidth(`${cursor}${lineText}`, width, "..."));
		}

		if (rows.length > MAX_VISIBLE_ROWS) {
			lines.push(
				helpers.truncateToWidth(
					theme.fg("dim", `(${this.selectedIndex + 1}/${rows.length})`),
					width,
					"...",
				),
			);
		}

		lines.push(
			helpers.truncateToWidth(
				theme.fg(
					"dim",
					"↑/↓ move • Space toggle • ←/→ slot • [/] or +/- reorder • r reset • Enter save • Esc cancel",
				),
				width,
				"...",
			),
		);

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
			if (deps.keybindings.matches(data, "tui.select.up") || data === "k") {
				controller.moveSelection(-1);
			} else if (deps.keybindings.matches(data, "tui.select.down") || data === "j") {
				controller.moveSelection(1);
			} else if (deps.keybindings.matches(data, "tui.select.pageUp")) {
				controller.moveSelection(-MAX_VISIBLE_ROWS);
			} else if (deps.keybindings.matches(data, "tui.select.pageDown")) {
				controller.moveSelection(MAX_VISIBLE_ROWS);
			} else if (deps.keybindings.matches(data, "tui.select.confirm")) {
				controller.save();
			} else if (deps.keybindings.matches(data, "tui.select.cancel") || data === "q") {
				controller.cancel();
			} else if (deps.matchesKey(data, "space") || data === " ") {
				controller.toggleCurrent();
			} else if (deps.matchesKey(data, "left") || data === "h") {
				controller.cycleSlot(-1);
			} else if (deps.matchesKey(data, "right") || data === "l") {
				controller.cycleSlot(1);
			} else if (
				deps.matchesKey(data, "shift+up") ||
				data === "[" ||
				data === "-"
			) {
				controller.reorderCurrent(-1);
			} else if (
				deps.matchesKey(data, "shift+down") ||
				data === "]" ||
				data === "+" ||
				data === "="
			) {
				controller.reorderCurrent(1);
			} else if (data === "r") {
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
	raw.builtIn = { ...saved.builtIn };
	raw.builtInOrder = [...saved.builtInOrder];
	const nextRoutes: Record<string, unknown> =
		typeof raw.statusRoutes === "object" && raw.statusRoutes !== null && !Array.isArray(raw.statusRoutes)
			? { ...(raw.statusRoutes as Record<string, unknown>) }
			: {};
	if (initial) {
		for (const key of Object.keys(initial.statusRoutes)) {
			if (!Object.hasOwn(saved.statusRoutes, key)) {
				delete nextRoutes[key];
			}
		}
	}
	for (const [key, route] of Object.entries(saved.statusRoutes)) {
		const prev =
			typeof nextRoutes[key] === "object" && nextRoutes[key] !== null && !Array.isArray(nextRoutes[key])
				? { ...(nextRoutes[key] as Record<string, unknown>) }
				: typeof nextRoutes[key] === "string"
					? { slot: nextRoutes[key] }
					: {};
		if (route.slot !== undefined) prev.slot = route.slot;
		if (route.order !== undefined) prev.order = route.order;
		nextRoutes[key] = prev;
	}
	raw.statusRoutes = nextRoutes;
}

export { BUILT_IN_TAGS };
