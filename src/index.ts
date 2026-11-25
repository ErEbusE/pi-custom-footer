/**
 * pi-custom-footer — Extensible custom footer for Pi coding agent.
 *
 * Replicates Pi's native footer (and pi-token-speed's inline stats layout)
 * while providing a unified interface for other plugins to mount into the
 * native statusline (`stats`, `right`, `top`, `status`, or `hidden`).
 */

import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	loadCustomFooterConfig,
	saveUserFooterConfig,
} from "./config.ts";
import {
	computeSessionStats,
	renderFooterLines,
	type SessionEntryLike,
} from "./layout.ts";
import {
	CUSTOM_FOOTER_EVENTS,
	FooterRegistry,
	installGlobalFooterApi,
	normalizeSlot,
	uninstallGlobalFooterApi,
} from "./registry.ts";
import type {
	CachedSessionStats,
	CustomFooterConfig,
	FooterItemRegistration,
	FooterItemUpdate,
	TuiTextHelpers,
} from "./types.ts";

const COMMAND = "custom-footer";

const TUI_HELPERS: TuiTextHelpers = {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitCommandArgs(args: string): string[] {
	return args
		.trim()
		.split(/\s+/)
		.filter((part) => part.length > 0);
}

function formatHelpText(): string {
	return [
		"Usage: /custom-footer [subcommand]",
		"",
		"Subcommands:",
		"  toggle                           Toggle custom footer on/off (default)",
		"  status                           Show active slots, routes, and detected status keys",
		"  route <key> <slot> [order]       Route a setStatus key to stats|right|top|status|hidden",
		"  unroute <key>                    Remove a saved status route",
		"  promote [on|off]                 Auto-inline unregistered setStatus keys into stats",
		"  reload                           Reload custom-footer.json config",
		"  help                             Show this help",
	].join("\n");
}

function formatStatusReport(
	enabled: boolean,
	config: CustomFooterConfig,
	registry: FooterRegistry,
	seenStatusKeys: ReadonlySet<string>,
	userConfigPath: string,
	projectConfigPath: string | undefined,
): string {
	const items = registry.getItems();
	const routeEntries = Object.entries(config.statusRoutes);
	const lines: string[] = [
		`Custom footer: ${enabled ? "enabled" : "disabled"}`,
		`Default slot for unregistered setStatus keys: ${config.defaultStatusSlot}`,
		`Registered items (${items.length}):`,
		...(items.length === 0
			? ["  (none)"]
			: items.map(
					(item) =>
						`  - ${item.id}: slot=${item.slot}, order=${item.order}` +
						(item.statusKey ? `, statusKey=${item.statusKey}` : "") +
						(item.source ? `, source=${item.source}` : "") +
						(item.visible ? "" : " [hidden]"),
				)),
		`Configured statusRoutes (${routeEntries.length}):`,
		...(routeEntries.length === 0
			? ["  (none)"]
			: routeEntries.map(
					([key, route]) =>
						`  - ${key} -> slot=${route.slot ?? config.defaultStatusSlot}` +
						(route.order !== undefined ? `, order=${route.order}` : ""),
				)),
		`Observed setStatus keys: ${
			seenStatusKeys.size > 0 ? Array.from(seenStatusKeys).sort().join(", ") : "(none yet)"
		}`,
		`User config: ${userConfigPath}`,
	];
	if (projectConfigPath) {
		lines.push(`Project config: ${projectConfigPath}`);
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	const registry = new FooterRegistry();
	installGlobalFooterApi(registry);
	registry.drainPending();

	let loaded = loadCustomFooterConfig({ configDirName: CONFIG_DIR_NAME });
	let config: CustomFooterConfig = loaded.config;
	let footerEnabled = config.enabled;
	let sessionOverrideEnabled: boolean | undefined;

	let activeModel: ExtensionContext["model"];
	let activeThinkingLevel: ExtensionContext["thinkingLevel"];
	let requestFooterRender: (() => void) | undefined;
	let statsVersion = 0;
	const seenStatusKeys = new Set<string>();
	const eventUnsubscribers: Array<() => void> = [];

	const subscribeEvent = (eventName: string, handler: (data: unknown) => void) => {
		const maybeUnsub = (pi.events as unknown as {
			on(event: string, cb: (data: unknown) => void): unknown;
		}).on(eventName, handler);
		if (typeof maybeUnsub === "function") {
			eventUnsubscribers.push(maybeUnsub as () => void);
		}
	};

	const emitReady = () => {
		pi.events.emit(CUSTOM_FOOTER_EVENTS.ready, registry);
	};

	subscribeEvent(CUSTOM_FOOTER_EVENTS.register, (payload) => {
		if (!isRecord(payload) || typeof payload.id !== "string" || payload.id.trim().length === 0) {
			return;
		}
		registry.register(payload as unknown as FooterItemRegistration);
	});

	subscribeEvent(CUSTOM_FOOTER_EVENTS.update, (payload) => {
		if (!isRecord(payload) || typeof payload.id !== "string" || payload.id.trim().length === 0) {
			return;
		}
		registry.update(payload as unknown as FooterItemUpdate);
	});

	subscribeEvent(CUSTOM_FOOTER_EVENTS.unregister, (payload) => {
		if (typeof payload === "string") {
			registry.unregister(payload);
			return;
		}
		if (!isRecord(payload)) return;
		if (typeof payload.id === "string") {
			registry.unregister(payload.id);
		} else if (typeof payload.source === "string") {
			registry.unregisterSource(payload.source);
		}
	});

	subscribeEvent(CUSTOM_FOOTER_EVENTS.requestRender, () => {
		registry.requestRender();
	});

	subscribeEvent(CUSTOM_FOOTER_EVENTS.discover, () => {
		emitReady();
	});

	const reloadConfig = (ctx?: ExtensionContext) => {
		loaded = loadCustomFooterConfig({
			cwd: ctx?.cwd,
			configDirName: CONFIG_DIR_NAME,
		});
		config = loaded.config;
		if (sessionOverrideEnabled === undefined) {
			footerEnabled = config.enabled;
		}
		if (ctx && ctx.mode === "tui" && loaded.warnings.length > 0) {
			ctx.ui.notify(
				`custom-footer config warnings:\n${loaded.warnings.join("\n")}`,
				"warning",
			);
		}
	};

	const installFooter = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		activeModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;

		ctx.ui.setFooter((tui, theme, footerData) => {
			requestFooterRender = () => tui.requestRender();
			const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
			const unsubRegistry = registry.onChange(() => tui.requestRender());
			let cachedStats: CachedSessionStats | undefined;
			let cachedStatsVersion = -1;

			return {
				dispose: () => {
					unsubBranch();
					unsubRegistry();
					requestFooterRender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					const sessionManager = ctx.sessionManager;
					const sessionId = sessionManager.getSessionId();
					const leafId = sessionManager.getLeafId();

					if (
						!cachedStats ||
						cachedStatsVersion !== statsVersion ||
						cachedStats.sessionId !== sessionId ||
						cachedStats.leafId !== leafId
					) {
						cachedStats = computeSessionStats(
							sessionManager.getEntries() as Iterable<SessionEntryLike>,
							sessionId,
							leafId,
						);
						cachedStatsVersion = statsVersion;
					}

					const extensionStatuses = footerData.getExtensionStatuses();
					for (const key of extensionStatuses.keys()) {
						seenStatusKeys.add(key);
					}

					return renderFooterLines({
						width,
						theme,
						helpers: TUI_HELPERS,
						cwd: ctx.cwd,
						homeDir: process.env.HOME || process.env.USERPROFILE,
						gitBranch: footerData.getGitBranch(),
						sessionName: sessionManager.getSessionName(),
						model: activeModel,
						thinkingLevel: activeThinkingLevel,
						availableProviderCount: footerData.getAvailableProviderCount(),
						contextUsage: ctx.getContextUsage(),
						autoCompactEnabled: pi.getSettings().compaction?.enabled !== false,
						sessionStats: cachedStats,
						extensionStatuses,
						registeredItems: registry.getItems(),
						config,
					});
				},
			};
		});
	};

	const applyFooterState = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		if (footerEnabled) {
			installFooter(ctx);
		} else {
			ctx.ui.setFooter(undefined);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		reloadConfig(ctx);
		activeModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		registry.drainPending();
		emitReady();
		applyFooterState(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		activeModel = event.model;
		activeThinkingLevel = ctx.thinkingLevel;
		requestFooterRender?.();
	});

	pi.on("thinking_level_select", (event, _ctx) => {
		activeThinkingLevel = event.level;
		requestFooterRender?.();
	});

	pi.on("session_info_changed", () => {
		requestFooterRender?.();
	});

	pi.on("session_compact", () => {
		statsVersion++;
		requestFooterRender?.();
	});

	pi.on("session_tree", () => {
		statsVersion++;
		requestFooterRender?.();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		for (const unsub of eventUnsubscribers.splice(0, eventUnsubscribers.length)) {
			unsub();
		}
		uninstallGlobalFooterApi(registry);
		requestFooterRender = undefined;
		if (ctx.mode === "tui") {
			ctx.ui.setFooter(undefined);
		}
	});

	pi.registerCommand(COMMAND, {
		description: "Configure and toggle the extensible custom footer",
		handler: async (args, ctx) => {
			const tokens = splitCommandArgs(args);
			const sub = (tokens[0] ?? "toggle").toLowerCase();

			if (sub === "toggle") {
				footerEnabled = !footerEnabled;
				sessionOverrideEnabled = footerEnabled;
				applyFooterState(ctx);
				ctx.ui.notify(
					footerEnabled ? "Custom footer enabled" : "Pi's built-in footer restored",
					"info",
				);
				return;
			}

			if (sub === "status") {
				ctx.ui.notify(
					formatStatusReport(
						footerEnabled,
						config,
						registry,
						seenStatusKeys,
						loaded.userConfigPath,
						loaded.projectConfigPath,
					),
					"info",
				);
				return;
			}

			if (sub === "route") {
				const statusKey = tokens[1];
				const slotArg = tokens[2];
				const orderArg = tokens[3];
				if (!statusKey || !slotArg) {
					ctx.ui.notify("Usage: /custom-footer route <key> <stats|right|top|status|hidden> [order]", "warning");
					return;
				}
				const validSlots = new Set(["stats", "right", "top", "status", "hidden"]);
				if (!validSlots.has(slotArg)) {
					ctx.ui.notify(`Invalid slot '${slotArg}'. Use: stats, right, top, status, hidden`, "warning");
					return;
				}
				const slot = normalizeSlot(slotArg, "stats");
				const parsedOrder = orderArg !== undefined ? Number(orderArg) : undefined;
				if (orderArg !== undefined && (!Number.isFinite(parsedOrder))) {
					ctx.ui.notify(`Invalid order '${orderArg}'. Expected a number.`, "warning");
					return;
				}

				const userConfig = loadCustomFooterConfig({ configDirName: CONFIG_DIR_NAME }).config;
				const nextRoute = {
					...userConfig.statusRoutes[statusKey],
					slot,
					...(parsedOrder !== undefined ? { order: parsedOrder } : {}),
				};
				userConfig.statusRoutes[statusKey] = nextRoute;
				saveUserFooterConfig(userConfig, { configDirName: CONFIG_DIR_NAME });
				reloadConfig(ctx);
				requestFooterRender?.();
				ctx.ui.notify(`Routed '${statusKey}' -> ${slot}`, "info");
				return;
			}

			if (sub === "unroute") {
				const statusKey = tokens[1];
				if (!statusKey) {
					ctx.ui.notify("Usage: /custom-footer unroute <key>", "warning");
					return;
				}
				const userConfig = loadCustomFooterConfig({ configDirName: CONFIG_DIR_NAME }).config;
				delete userConfig.statusRoutes[statusKey];
				saveUserFooterConfig(userConfig, { configDirName: CONFIG_DIR_NAME });
				reloadConfig(ctx);
				requestFooterRender?.();
				ctx.ui.notify(`Removed route for '${statusKey}'`, "info");
				return;
			}

			if (sub === "promote") {
				const mode = tokens[1]?.toLowerCase();
				const userConfig = loadCustomFooterConfig({ configDirName: CONFIG_DIR_NAME }).config;
				if (mode === "on") {
					userConfig.defaultStatusSlot = "stats";
				} else if (mode === "off") {
					userConfig.defaultStatusSlot = "status";
				} else if (mode === undefined || mode === "toggle") {
					userConfig.defaultStatusSlot =
						userConfig.defaultStatusSlot === "stats" ? "status" : "stats";
				} else {
					ctx.ui.notify("Usage: /custom-footer promote [on|off]", "warning");
					return;
				}
				saveUserFooterConfig(userConfig, { configDirName: CONFIG_DIR_NAME });
				reloadConfig(ctx);
				requestFooterRender?.();
				ctx.ui.notify(
					`Auto-inline unregistered statuses: ${config.defaultStatusSlot === "stats" ? "on" : "off"}`,
					"info",
				);
				return;
			}

			if (sub === "reload") {
				sessionOverrideEnabled = undefined;
				reloadConfig(ctx);
				applyFooterState(ctx);
				requestFooterRender?.();
				ctx.ui.notify("Custom footer config reloaded", "info");
				return;
			}

			ctx.ui.notify(formatHelpText(), "info");
		},
	});

	queueMicrotask(emitReady);
}
