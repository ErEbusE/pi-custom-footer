/**
 * Cross-plugin footer registry and event-bus / globalThis bridge.
 *
 * Plugins can integrate in three ways without hard package coupling:
 * 1. Native `ctx.ui.setStatus(key, text)` routed via config or `routeStatus`.
 * 2. Pi's shared `pi.events` bus (`custom-footer:register`, `update`, `unregister`).
 * 3. Synchronous global registry via `Symbol.for("pi-custom-footer.api.v1")`.
 */

import type {
	CustomFooterApi,
	FooterColor,
	FooterItemRegistration,
	FooterItemUpdate,
	FooterSlot,
	ResolvedFooterItem,
	StatusRouteConfig,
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

const VALID_SLOTS = new Set<FooterSlot>(["stats", "right", "top", "status", "hidden"]);

export function normalizeSlot(slot: unknown, fallback: FooterSlot = "stats"): FooterSlot {
	if (typeof slot === "string" && VALID_SLOTS.has(slot as FooterSlot)) {
		return slot as FooterSlot;
	}
	return fallback;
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

type PendingQueue = {
	registrations: FooterItemRegistration[];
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
	private readonly items = new Map<string, ResolvedFooterItem>();
	private readonly listeners = new Set<() => void>();
	private nextSeq = 1;

	register(registration: FooterItemRegistration): () => void {
		if (!registration || typeof registration.id !== "string" || registration.id.trim().length === 0) {
			throw new Error("Footer item registration requires a non-empty string id");
		}
		const id = registration.id.trim();
		const existing = this.items.get(id);
		const seq = existing ? existing.seq : this.nextSeq++;

		const resolved: ResolvedFooterItem = {
			id,
			slot: normalizeSlot(registration.slot, "stats"),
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
			source:
				typeof registration.source === "string" && registration.source.trim().length > 0
					? registration.source.trim()
					: undefined,
		};

		this.items.set(id, resolved);
		this.notify();

		return () => {
			const current = this.items.get(id);
			if (current && current.seq === seq) {
				this.unregister(id);
			}
		};
	}

	update(
		idOrPatch: string | FooterItemUpdate,
		maybePatch?: Omit<FooterItemUpdate, "id">,
	): boolean {
		const patch: FooterItemUpdate =
			typeof idOrPatch === "string"
				? { ...(maybePatch ?? {}), id: idOrPatch }
				: idOrPatch;

		if (!patch || typeof patch.id !== "string" || patch.id.trim().length === 0) {
			return false;
		}
		const id = patch.id.trim();
		const existing = this.items.get(id);
		if (!existing) return false;

		const updated: ResolvedFooterItem = {
			...existing,
			slot: patch.slot !== undefined ? normalizeSlot(patch.slot, existing.slot) : existing.slot,
			statusKey:
				patch.statusKey !== undefined
					? patch.statusKey.trim() || undefined
					: existing.statusKey,
			order: patch.order !== undefined ? normalizeOrder(patch.order, existing.order) : existing.order,
			text: patch.text !== undefined ? patch.text : existing.text,
			render: patch.render !== undefined ? patch.render : existing.render,
			color: patch.color !== undefined ? normalizeColor(patch.color, existing.color) : existing.color,
			preserveAnsi:
				patch.preserveAnsi !== undefined ? Boolean(patch.preserveAnsi) : existing.preserveAnsi,
			prefix: patch.prefix !== undefined ? patch.prefix : existing.prefix,
			suffix: patch.suffix !== undefined ? patch.suffix : existing.suffix,
			visible: patch.visible !== undefined ? Boolean(patch.visible) : existing.visible,
			source:
				patch.source !== undefined ? patch.source.trim() || undefined : existing.source,
		};

		this.items.set(id, updated);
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
		for (const [id, item] of this.items.entries()) {
			if (item.source === target) {
				this.items.delete(id);
				removed++;
			}
		}
		if (removed > 0) this.notify();
		return removed;
	}

	routeStatus(statusKey: string, route: FooterSlot | StatusRouteConfig): () => void {
		const key = statusKey.trim();
		if (!key) {
			throw new Error("routeStatus requires a non-empty statusKey");
		}
		const options: StatusRouteConfig = typeof route === "string" ? { slot: route } : route;
		return this.register({
			id: `status:${key}`,
			statusKey: key,
			slot: normalizeSlot(options.slot, "stats"),
			order: options.order,
			color: options.color,
			preserveAnsi: options.preserveAnsi,
			prefix: options.prefix,
			suffix: options.suffix,
		});
	}

	getItems(): readonly ResolvedFooterItem[] {
		return Array.from(this.items.values()).sort((a, b) => a.order - b.order || a.seq - b.seq);
	}

	get(id: string): ResolvedFooterItem | undefined {
		return this.items.get(id);
	}

	clear(): void {
		if (this.items.size === 0) return;
		this.items.clear();
		this.notify();
	}

	drainPending(): number {
		const queue = getPendingQueue();
		if (queue.registrations.length === 0) return 0;
		const pending = queue.registrations.splice(0, queue.registrations.length);
		let count = 0;
		for (const entry of pending) {
			if (entry && typeof entry.id === "string" && entry.id.trim().length > 0) {
				this.register(entry);
				count++;
			}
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
	const api = getCustomFooterApi();
	if (api) {
		return api.register(registration);
	}
	const queue = getPendingQueue();
	const index = queue.registrations.findIndex((item) => item.id === registration.id);
	if (index >= 0) {
		queue.registrations[index] = registration;
	} else {
		queue.registrations.push(registration);
	}
	return () => {
		const active = getCustomFooterApi();
		if (active) {
			active.unregister(registration.id);
			return;
		}
		const pendingIndex = queue.registrations.indexOf(registration);
		if (pendingIndex >= 0) {
			queue.registrations.splice(pendingIndex, 1);
		}
	};
}
