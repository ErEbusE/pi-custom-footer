/**
 * Cross-plugin footer registry and event-bus / globalThis bridge.
 *
 * Plugins can integrate in three ways without hard package coupling:
 * 1. Native `ctx.ui.setStatus(key, text)` configured via custom-footer.json or `routeStatus`.
 * 2. Pi's shared `pi.events` bus (`custom-footer:register`, `update`, `unregister`).
 * 3. Synchronous global registry via `Symbol.for("pi-custom-footer.api.v1")`.
 */

import type {
	BuiltInTag,
	CustomFooterApi,
	FooterColor,
	FooterItemRegistration,
	FooterItemUpdate,
	FooterPlace,
	FooterSlot,
	ResolvedFooterItem,
	StatusRouteConfig,
	VisibleFooterSlot,
} from "./types.ts";

export const CUSTOM_FOOTER_API_SYMBOL = Symbol.for("pi-custom-footer.api.v1");
export const CUSTOM_FOOTER_PENDING_SYMBOL = Symbol.for("pi-custom-footer.pending.v1");

export const CUSTOM_FOOTER_EVENTS = {
	register: "custom-footer:register",
	update: "custom-footer:update",
	unregister: "custom-footer:unregister",
	requestRender: "custom-footer:request-render",
	ready: "custom-footer:ready",
	discover: "custom-footer:discover",
} as const;

export const VISIBLE_FOOTER_SLOTS = [
	"top",
	"stats",
	"right",
	"status",
] as const satisfies readonly VisibleFooterSlot[];

export const FOOTER_SLOTS = [
	...VISIBLE_FOOTER_SLOTS,
	"hidden",
] as const satisfies readonly FooterSlot[];

export const BUILT_IN_TAGS = [
	"cwd",
	"gitBranch",
	"sessionName",
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"cacheHitRate",
	"cost",
	"context",
	"provider",
	"model",
	"thinking",
] as const satisfies readonly BuiltInTag[];

export const BUILT_IN_DEFAULTS: Record<BuiltInTag, { slot: VisibleFooterSlot; order: number }> = {
	cwd: { slot: "top", order: 10 },
	gitBranch: { slot: "top", order: 20 },
	sessionName: { slot: "top", order: 30 },
	input: { slot: "stats", order: 10 },
	output: { slot: "stats", order: 20 },
	cacheRead: { slot: "stats", order: 30 },
	cacheWrite: { slot: "stats", order: 40 },
	cacheHitRate: { slot: "stats", order: 50 },
	cost: { slot: "stats", order: 60 },
	context: { slot: "stats", order: 70 },
	provider: { slot: "right", order: 10 },
	model: { slot: "right", order: 20 },
	thinking: { slot: "right", order: 30 },
};

const VALID_VISIBLE_SLOTS = new Set<VisibleFooterSlot>(VISIBLE_FOOTER_SLOTS);
const VALID_SLOTS = new Set<FooterSlot>(FOOTER_SLOTS);
const VALID_BUILT_IN_TAGS = new Set<BuiltInTag>(BUILT_IN_TAGS);

export function isValidBuiltInTag(tag: unknown): tag is BuiltInTag {
	return typeof tag === "string" && VALID_BUILT_IN_TAGS.has(tag as BuiltInTag);
}

export function normalizeReplaces(value: unknown): BuiltInTag[] {
	const rawList = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
	const seen = new Set<BuiltInTag>();
	const result: BuiltInTag[] = [];
	for (const entry of rawList) {
		if (isValidBuiltInTag(entry) && !seen.has(entry)) {
			seen.add(entry);
			result.push(entry);
		}
	}
	return result;
}

export function defaultSlotForBuiltInTag(tag: BuiltInTag): VisibleFooterSlot {
	return BUILT_IN_DEFAULTS[tag].slot;
}

export function defaultOrderForBuiltInTag(tag: BuiltInTag): number {
	return BUILT_IN_DEFAULTS[tag].order;
}

export function isVisibleSlot(slot: unknown): slot is VisibleFooterSlot {
	return typeof slot === "string" && VALID_VISIBLE_SLOTS.has(slot as VisibleFooterSlot);
}

export function isValidSlot(slot: unknown): slot is FooterSlot {
	return typeof slot === "string" && VALID_SLOTS.has(slot as FooterSlot);
}

export function normalizeSlot(slot: unknown, fallback: FooterSlot = "stats"): FooterSlot {
	return isValidSlot(slot) ? slot : fallback;
}

function normalizeColor(color: unknown, fallback: FooterColor = "auto"): FooterColor {
	if (typeof color === "string" && color.trim().length > 0) {
		return color.trim();
	}
	return fallback;
}

function normalizeOrder(order: unknown, fallback = 100): number {
	return typeof order === "number" && Number.isFinite(order) ? order : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validRowName(name: unknown): name is string {
	return typeof name === "string" && /^[a-zA-Z0-9_-]+$/.test(name) &&
		name !== "__proto__" && name !== "constructor" && name !== "prototype";
}

export function normalizePlace(value: unknown): FooterPlace | undefined {
	if (!isRecord(value) || !validRowName(value.row)) return undefined;
	if (value.side !== "left" && value.side !== "right") return undefined;
	return Object.freeze({ row: value.row, side: value.side });
}

type StoredItem = {
	item: ResolvedFooterItem;
	generation: number;
};

type StoredRoute = {
	route: StatusRouteConfig;
	generation: number;
};

type PendingRegistration = {
	registration: FooterItemRegistration;
	token: symbol;
	disposed: boolean;
	liveDispose?: () => void;
};

type PendingQueue = {
	registrations: PendingRegistration[];
};

function getPendingQueue(): PendingQueue {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[CUSTOM_FOOTER_PENDING_SYMBOL] as Partial<PendingQueue> | undefined;
	if (existing && Array.isArray(existing.registrations)) {
		return existing as PendingQueue;
	}
	const created: PendingQueue = { registrations: [] };
	holder[CUSTOM_FOOTER_PENDING_SYMBOL] = created;
	return created;
}

export class FooterRegistry implements CustomFooterApi {
	readonly version = 1 as const;
	private readonly items = new Map<string, StoredItem>();
	private readonly statusRoutes = new Map<string, StoredRoute>();
	private readonly listeners = new Set<() => void>();
	private nextSeq = 1;
	private nextGeneration = 1;

	register(registration: FooterItemRegistration): () => void {
		if (!registration || typeof registration.id !== "string" || registration.id.trim().length === 0) {
			throw new Error("Footer item registration requires a non-empty string id");
		}
		const id = registration.id.trim();
		const existing = this.items.get(id);
		const seq = existing ? existing.item.seq : this.nextSeq++;
		const generation = this.nextGeneration++;
		const replaces = Object.freeze(normalizeReplaces(registration.replaces));
		const slotExplicit = isValidSlot(registration.slot);
		const defaultSlot: FooterSlot =
			replaces.length > 0 ? defaultSlotForBuiltInTag(replaces[0]) : "stats";

		const place = normalizePlace(registration.place);
		const resolved: ResolvedFooterItem = {
			...(place ? { place } : {}),
			...(typeof registration.truncate === "boolean" ? { truncate: registration.truncate } : {}),
			id,
			slot: slotExplicit ? registration.slot! : defaultSlot,
			slotExplicit,
			statusKey:
				typeof registration.statusKey === "string" && registration.statusKey.trim().length > 0
					? registration.statusKey.trim()
					: undefined,
			order: normalizeOrder(registration.order, 100),
			seq,
			text: typeof registration.text === "string" ? registration.text : undefined,
			render: typeof registration.render === "function" ? registration.render : undefined,
			color: normalizeColor(registration.color, "auto"),
			preserveAnsi: registration.preserveAnsi !== false,
			prefix: typeof registration.prefix === "string" ? registration.prefix : "",
			suffix: typeof registration.suffix === "string" ? registration.suffix : "",
			visible: registration.visible !== false,
			replaces,
			source:
				typeof registration.source === "string" && registration.source.trim().length > 0
					? registration.source.trim()
					: undefined,
		};

		this.items.set(id, { item: resolved, generation });
		this.notify();

		return () => {
			const current = this.items.get(id);
			if (current && current.generation === generation) {
				this.unregister(id);
			}
		};
	}

	update(
		idOrPatch: string | FooterItemUpdate,
		maybePatch?: Omit<FooterItemUpdate, "id">,
	): boolean {
		const rawPatch: unknown =
			typeof idOrPatch === "string"
				? { ...(isRecord(maybePatch) ? maybePatch : {}), id: idOrPatch }
				: idOrPatch;

		if (!isRecord(rawPatch) || typeof rawPatch.id !== "string" || rawPatch.id.trim().length === 0) {
			return false;
		}
		const patch = rawPatch as FooterItemUpdate & Record<string, unknown>;
		const id = patch.id.trim();
		const stored = this.items.get(id);
		if (!stored) return false;

		const existing = stored.item;

		let statusKey = existing.statusKey;
		if ("statusKey" in patch) {
			if (patch.statusKey === undefined) statusKey = undefined;
			else if (typeof patch.statusKey === "string") statusKey = patch.statusKey.trim() || undefined;
		}

		let text = existing.text;
		if ("text" in patch) {
			if (patch.text === undefined) text = undefined;
			else if (typeof patch.text === "string") text = patch.text;
		}

		let render = existing.render;
		if ("render" in patch) {
			if (patch.render === undefined) render = undefined;
			else if (typeof patch.render === "function") render = patch.render;
		}

		let source = existing.source;
		if ("source" in patch) {
			if (patch.source === undefined) source = undefined;
			else if (typeof patch.source === "string") source = patch.source.trim() || undefined;
		}

		let replaces = existing.replaces;
		if ("replaces" in patch) {
			replaces =
				patch.replaces === undefined
					? Object.freeze([])
					: Object.freeze(normalizeReplaces(patch.replaces));
		}

		let slot = existing.slot;
		let slotExplicit = existing.slotExplicit;
		if (patch.slot !== undefined && isValidSlot(patch.slot)) {
			slot = patch.slot;
			slotExplicit = true;
		} else if ("replaces" in patch && !slotExplicit) {
			slot = replaces.length > 0 ? defaultSlotForBuiltInTag(replaces[0]) : "stats";
		}

		// Legacy slot updates replace a named location; unrelated patches retain it.
		let place = isValidSlot(patch.slot) ? undefined : existing.place;
		if (patch.place === undefined && "place" in patch) place = undefined;
		else place = normalizePlace(patch.place) ?? place;

		const updated: ResolvedFooterItem = {
			...existing,
			...(typeof patch.truncate === "boolean" ? { truncate: patch.truncate } : {}),
			place,
			slot,
			slotExplicit,
			statusKey,
			order: patch.order !== undefined ? normalizeOrder(patch.order, existing.order) : existing.order,
			text,
			render,
			color: patch.color !== undefined ? normalizeColor(patch.color, existing.color) : existing.color,
			preserveAnsi:
				typeof patch.preserveAnsi === "boolean" ? patch.preserveAnsi : existing.preserveAnsi,
			prefix: typeof patch.prefix === "string" ? patch.prefix : existing.prefix,
			suffix: typeof patch.suffix === "string" ? patch.suffix : existing.suffix,
			visible: typeof patch.visible === "boolean" ? patch.visible : existing.visible,
			replaces,
			source,
		};

		this.items.set(id, { item: updated, generation: stored.generation });
		this.notify();
		return true;
	}

	unregister(id: string): boolean {
		if (typeof id !== "string" || id.trim().length === 0) return false;
		const deleted = this.items.delete(id.trim());
		if (deleted) this.notify();
		return deleted;
	}

	unregisterSource(source: string): number {
		if (typeof source !== "string" || source.trim().length === 0) return 0;
		const target = source.trim();
		let removed = 0;
		for (const [id, stored] of Array.from(this.items.entries())) {
			if (stored.item.source === target) {
				this.items.delete(id);
				removed++;
			}
		}
		if (removed > 0) this.notify();
		return removed;
	}

	routeStatus(statusKey: string, route: FooterSlot | StatusRouteConfig): () => void {
		if (typeof statusKey !== "string" || statusKey.trim().length === 0) {
			throw new Error("routeStatus requires a non-empty statusKey");
		}
		const key = statusKey.trim();
		const normalizedReplaces =
			isRecord(route) && "replaces" in route ? normalizeReplaces(route.replaces) : [];

		const place = isRecord(route) ? normalizePlace(route.place) : undefined;
		const options: StatusRouteConfig =
			typeof route === "string"
				? { slot: normalizeSlot(route, "stats") }
				: isRecord(route)
					? {
							...(typeof route.enabled === "boolean" ? { enabled: route.enabled } : {}),
							...(typeof route.truncate === "boolean" ? { truncate: route.truncate } : {}),
							...(place ? { place } : {}),
							...(!place && isValidSlot(route.slot) ? { slot: route.slot } : {}),
							...(typeof route.order === "number" && Number.isFinite(route.order)
								? { order: route.order }
								: {}),
							...(typeof route.color === "string" && route.color.trim().length > 0
								? { color: route.color.trim() }
								: {}),
							...(typeof route.preserveAnsi === "boolean"
								? { preserveAnsi: route.preserveAnsi }
								: {}),
							...(typeof route.prefix === "string" ? { prefix: route.prefix } : {}),
							...(typeof route.suffix === "string" ? { suffix: route.suffix } : {}),
							...(normalizedReplaces.length > 0 ? { replaces: normalizedReplaces } : {}),
						}
					: { slot: "stats" };

		const generation = this.nextGeneration++;
		this.statusRoutes.set(key, { route: options, generation });
		this.notify();

		return () => {
			const current = this.statusRoutes.get(key);
			if (current && current.generation === generation) {
				this.statusRoutes.delete(key);
				this.notify();
			}
		};
	}

	getStatusRoutes(): ReadonlyMap<string, StatusRouteConfig> {
		const copy = new Map<string, StatusRouteConfig>();
		for (const [key, stored] of this.statusRoutes.entries()) {
			copy.set(key, { ...stored.route });
		}
		return copy;
	}

	getItems(): readonly ResolvedFooterItem[] {
		return Array.from(this.items.values())
			.map((stored) => stored.item)
			.sort((a, b) => a.order - b.order || a.seq - b.seq)
			.map((item) => Object.freeze({ ...item }));
	}

	get(id: string): ResolvedFooterItem | undefined {
		const stored = this.items.get(id);
		return stored ? Object.freeze({ ...stored.item }) : undefined;
	}

	clear(): void {
		if (this.items.size === 0 && this.statusRoutes.size === 0) return;
		this.items.clear();
		this.statusRoutes.clear();
		this.notify();
	}

	drainPending(): number {
		const queue = getPendingQueue();
		if (queue.registrations.length === 0) return 0;
		const pending = queue.registrations.splice(0, queue.registrations.length);
		let count = 0;
		for (const entry of pending) {
			if (!entry || entry.disposed) continue;
			const reg = entry.registration;
			if (!reg || typeof reg.id !== "string" || reg.id.trim().length === 0) continue;
			entry.liveDispose = this.register(reg);
			count++;
		}
		return count;
	}

	requestRender(): void {
		this.notify();
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Return a restricted public API surface that excludes internal mutation
	 * methods such as `clear()` and `drainPending()`.
	 */
	getPublicApi(): CustomFooterApi {
		return {
			version: this.version,
			register: (item) => this.register(item),
			update: (idOrPatch, patch) => this.update(idOrPatch, patch),
			unregister: (id) => this.unregister(id),
			unregisterSource: (source) => this.unregisterSource(source),
			routeStatus: (statusKey, route) => this.routeStatus(statusKey, route),
			getItems: () => this.getItems(),
			requestRender: () => this.requestRender(),
		};
	}

	private notify(): void {
		for (const listener of this.listeners) {
			listener();
		}
	}
}

export function installGlobalFooterApi(api: CustomFooterApi): void {
	const holder = globalThis as Record<PropertyKey, unknown>;
	holder[CUSTOM_FOOTER_API_SYMBOL] = api;
}

export function uninstallGlobalFooterApi(expectedApi?: CustomFooterApi): void {
	const holder = globalThis as Record<PropertyKey, unknown>;
	if (!expectedApi || holder[CUSTOM_FOOTER_API_SYMBOL] === expectedApi) {
		delete holder[CUSTOM_FOOTER_API_SYMBOL];
	}
}

/**
 * Retrieve the active pi-custom-footer API if loaded in the current Pi runtime.
 */
export function getCustomFooterApi(): CustomFooterApi | undefined {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const api = holder[CUSTOM_FOOTER_API_SYMBOL] as Partial<CustomFooterApi> | undefined;
	if (api && api.version === 1 && typeof api.register === "function") {
		return api as CustomFooterApi;
	}
	return undefined;
}

/**
 * Register a footer item safely regardless of extension load order.
 * If pi-custom-footer is already active, registers immediately; otherwise
 * queues into the shared pending queue drained when pi-custom-footer loads.
 */
export function registerFooterItem(registration: FooterItemRegistration): () => void {
	if (!registration || typeof registration.id !== "string" || registration.id.trim().length === 0) {
		throw new Error("Footer item registration requires a non-empty string id");
	}
	const normalized: FooterItemRegistration = {
		...registration,
		id: registration.id.trim(),
	};

	const api = getCustomFooterApi();
	if (api) {
		return api.register(normalized);
	}

	const queue = getPendingQueue();
	const entry: PendingRegistration = {
		registration: normalized,
		token: Symbol(normalized.id),
		disposed: false,
	};

	const index = queue.registrations.findIndex(
		(item) => item.registration?.id === normalized.id,
	);
	if (index >= 0) {
		queue.registrations[index].disposed = true;
		queue.registrations[index] = entry;
	} else {
		queue.registrations.push(entry);
	}

	return () => {
		entry.disposed = true;
		if (entry.liveDispose) {
			entry.liveDispose();
			entry.liveDispose = undefined;
			return;
		}
		const pendingIndex = queue.registrations.findIndex((item) => item.token === entry.token);
		if (pendingIndex >= 0) {
			queue.registrations.splice(pendingIndex, 1);
		}
	};
}
