/**
 * pi-custom-footer — Extensible custom footer for Pi coding agent.
 *
 * Replicates Pi's native footer (and pi-token-speed's inline stats layout)
 * while providing a unified interface for other plugins to mount into the
 * native statusline (`stats`, `right`, `top`, `status`, or `hidden`).
 */

import { homedir } from "node:os";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	isReservedKey,
	loadCustomFooterConfig,
	patchUserFooterConfig,
	type LoadedConfigResult,
} from "./config.ts";
import {
	computeSessionStats,
	renderFooterLines,
	type SessionEntryLike,
} from "./layout.ts";
import {
	CUSTOM_FOOTER_EVENTS,
	FOOTER_SLOTS,
	FooterRegistry,
	installGlobalFooterApi,
	isValidSlot,
	uninstallGlobalFooterApi,
} from "./registry.ts";
import {
	applyConfiguratorToRawConfig,
	cloneFooterConfig,
	createFooterConfiguratorComponent,
	type ConfiguratorResult,
} from "./tui.ts";
import type {
	CachedSessionStats,
	CustomFooterConfig,
	FooterItemRegistration,
	FooterItemUpdate,
	TuiTextHelpers,
} from "./types.ts";

const COMMAND = "custom-footer";

const DEFAULT_TUI_HELPERS: TuiTextHelpers = {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
};

export interface CustomFooterExtensionDeps {
	agentDir?: string;
	configDirName?: string;
	homeDir?: string;
	helpers?: TuiTextHelpers;
}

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
	const slots = FOOTER_SLOTS.join("|");
	return [
		"Usage: /custom-footer [subcommand]",
		"",
		"Subcommands:",
		"  toggle                           Toggle custom footer on/off for this session (default)",
		"  ui (or config)                   Open interactive TUI editor with live footer preview",
		"  status                           Show active slots, routes, warnings, and observed status keys",
		`  route <key> <${slots}> [order]  Route a setStatus key in user config`,
		"  unroute <key>                    Remove a saved user status route",
		"  promote [on|off]                 Auto-inline unregistered setStatus keys into stats",
		"  reload                           Reload custom-footer.json config",
		"  help                             Show this help",
	].join("\n");
}

function formatStatusReport(
	enabled: boolean,
	loaded: LoadedConfigResult,
	registry: FooterRegistry,
	seenStatusKeys: ReadonlySet<string>,
): string {
	const { config } = loaded;
	const items = registry.getItems();
	const apiRoutes = Array.from(registry.getStatusRoutes().entries());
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
						(item.replaces.length > 0 ? `, replaces=${item.replaces.join("+")}` : "") +
						(item.source ? `, source=${item.source}` : "") +
						(item.visible ? "" : " [hidden]"),
				)),
		`Programmatic routeStatus entries (${apiRoutes.length}):`,
		...(apiRoutes.length === 0
			? ["  (none)"]
			: apiRoutes.map(
					([key, route]) =>
						`  - ${key} -> slot=${route.slot ?? "stats"}` +
						(route.order !== undefined ? `, order=${route.order}` : ""),
				)),
		`Configured statusRoutes (${routeEntries.length}):`,
		...(routeEntries.length === 0
			? ["  (none)"]
			: routeEntries.map(
					([key, route]) =>
						`  - ${key} -> slot=${route.slot ?? "(default)"}` +
						(route.order !== undefined ? `, order=${route.order}` : ""),
				)),
		`Active setStatus keys: ${
			seenStatusKeys.size > 0 ? Array.from(seenStatusKeys).sort().join(", ") : "(none yet)"
		}`,
		`User config: ${loaded.userConfigPath}${loaded.userConfigExists ? "" : " (not created)"}`,
	];
	if (loaded.projectConfigPath && loaded.projectConfigExists) {
		lines.push(`Project config: ${loaded.projectConfigPath}`);
	}
	if (loaded.warnings.length > 0) {
		lines.push("Config warnings:");
		for (const warning of loaded.warnings) {
			lines.push(`  - ${warning}`);
		}
	}
	return lines.join("\n");
}

export function createCustomFooterExtension(
	pi: ExtensionAPI,
	deps?: CustomFooterExtensionDeps,
): void {
	const configDirName = deps?.configDirName ?? CONFIG_DIR_NAME;
	const agentDir = deps?.agentDir;
	const helpers = deps?.helpers ?? DEFAULT_TUI_HELPERS;
	const resolveHomeDir = () => deps?.homeDir ?? homedir();

	const registry = new FooterRegistry();
	const publicApi = registry.getPublicApi();

	let loaded = loadCustomFooterConfig({
		agentDir,
		configDirName,
		homeDir: deps?.homeDir,
	});
	let config: CustomFooterConfig = loaded.config;
	let footerEnabled = config.enabled;
	let sessionOverrideEnabled: boolean | undefined;
	let installedFooter = false;

	let activeModel: ExtensionContext["model"];
	let activeThinkingLevel: ExtensionContext["thinkingLevel"];
	let requestFooterRender: (() => void) | undefined;
	let statsVersion = 0;
	let busAttached = false;
	const seenStatusKeys = new Set<string>();
	const eventUnsubscribers: Array<() => void> = [];

	const subscribeEvent = (eventName: string, handler: (data: unknown) => void) => {
		const maybeUnsub = (pi.events as unknown as {
			on(event: string, cb: (data: unknown) => void): unknown;
		}).on(eventName, (payload) => {
			try {
				handler(payload);
			} catch {
				// Isolate malformed third-party event payloads from the shared bus.
			}
		});
		if (typeof maybeUnsub === "function") {
			eventUnsubscribers.push(maybeUnsub as () => void);
		}
	};

	const emitReady = () => {
		pi.events.emit(CUSTOM_FOOTER_EVENTS.ready, publicApi);
	};

	const ensureRuntimeActive = () => {
		installGlobalFooterApi(publicApi);
		registry.drainPending();
		if (busAttached) return;
		busAttached = true;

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
	};

	ensureRuntimeActive();

	const reloadConfig = (ctx?: ExtensionContext) => {
		loaded = loadCustomFooterConfig({
			cwd: ctx?.cwd,
			agentDir,
			configDirName,
			homeDir: deps?.homeDir,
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
		installedFooter = true;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const triggerRender = () => tui.requestRender();
			requestFooterRender = triggerRender;
			const unsubBranch = footerData.onBranchChange(triggerRender);
			const unsubRegistry = registry.onChange(triggerRender);
			let cachedStats: CachedSessionStats | undefined;
			let cachedStatsVersion = -1;

			return {
				dispose: () => {
					unsubBranch();
					unsubRegistry();
					if (requestFooterRender === triggerRender) {
						requestFooterRender = undefined;
					}
				},
				invalidate() {},
				render(width: number): string[] {
					try {
						const sessionManager = ctx.sessionManager;
						const sessionId = sessionManager.getSessionId();
						const leafId = sessionManager.getLeafId();

						if (
							!cachedStats ||
							cachedStatsVersion !== statsVersion ||
							cachedStats.sessionId !== sessionId ||
							cachedStats.leafId !== leafId
						) {
							// Match Pi's built-in footer and pi-token-speed by summing
							// usage across session entries so session cost stays accurate.
							cachedStats = computeSessionStats(
								sessionManager.getEntries() as Iterable<SessionEntryLike>,
								sessionId,
								leafId,
							);
							cachedStatsVersion = statsVersion;
						}

						const extensionStatuses = footerData.getExtensionStatuses();
						seenStatusKeys.clear();
						for (const key of extensionStatuses.keys()) {
							seenStatusKeys.add(key);
						}

						return renderFooterLines({
							width,
							theme,
							helpers,
							cwd: ctx.cwd,
							homeDir: resolveHomeDir(),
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
							apiStatusRoutes: registry.getStatusRoutes(),
							config,
						});
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						try {
							return [helpers.truncateToWidth(theme.fg("error", `footer error: ${msg}`), width, "")];
						} catch {
							return [helpers.truncateToWidth(`footer error: ${msg}`, width, "")];
						}
					}
				},
			};
		});
	};

	const applyFooterState = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		if (footerEnabled) {
			installFooter(ctx);
		} else if (installedFooter) {
			installedFooter = false;
			requestFooterRender = undefined;
			ctx.ui.setFooter(undefined);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		ensureRuntimeActive();
		reloadConfig(ctx);
		activeModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		statsVersion++;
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
		busAttached = false;
		uninstallGlobalFooterApi(publicApi);
		requestFooterRender = undefined;
		seenStatusKeys.clear();
		if (ctx.mode === "tui" && installedFooter) {
			installedFooter = false;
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
					footerEnabled
						? "Custom footer enabled (session)"
						: "Pi's built-in footer restored (session)",
					"info",
				);
				return;
			}

			if (sub === "status") {
				ctx.ui.notify(
					formatStatusReport(footerEnabled, loaded, registry, seenStatusKeys),
					"info",
				);
				return;
			}

			if (sub === "route") {
				const statusKey = tokens[1];
				const slotArg = tokens[2];
				const orderArg = tokens[3];
				if (!statusKey || !slotArg) {
					ctx.ui.notify(
						`Usage: /custom-footer route <key> <${FOOTER_SLOTS.join("|")}> [order]`,
						"warning",
					);
					return;
				}
				if (isReservedKey(statusKey)) {
					ctx.ui.notify(`Invalid status key '${statusKey}'`, "warning");
					return;
				}
				if (!isValidSlot(slotArg)) {
					ctx.ui.notify(
						`Invalid slot '${slotArg}'. Use: ${FOOTER_SLOTS.join(", ")}`,
						"warning",
					);
					return;
				}
				const parsedOrder = orderArg !== undefined ? Number(orderArg) : undefined;
				if (orderArg !== undefined && !Number.isFinite(parsedOrder)) {
					ctx.ui.notify(`Invalid order '${orderArg}'. Expected a number.`, "warning");
					return;
				}

				const patched = patchUserFooterConfig(
					(raw) => {
						const routes = isRecord(raw.statusRoutes) ? { ...raw.statusRoutes } : {};
						const prev = isRecord(routes[statusKey])
							? { ...routes[statusKey] }
							: typeof routes[statusKey] === "string"
								? { slot: routes[statusKey] }
								: {};
						prev.slot = slotArg;
						if (parsedOrder !== undefined) prev.order = parsedOrder;
						routes[statusKey] = prev;
						raw.statusRoutes = routes;
					},
					{ agentDir, configDirName, homeDir: deps?.homeDir },
				);

				if (!patched.ok) {
					ctx.ui.notify(patched.error, "error");
					return;
				}

				reloadConfig(ctx);
				requestFooterRender?.();
				const projectOverride = loaded.projectConfig?.statusRoutes[statusKey];
				if (projectOverride && projectOverride.slot !== slotArg) {
					ctx.ui.notify(
						`Saved '${statusKey}' -> ${slotArg} to user config, but project config (${loaded.projectConfigPath}) overrides it with '${projectOverride.slot ?? config.defaultStatusSlot}'`,
						"warning",
					);
				} else {
					ctx.ui.notify(`Routed '${statusKey}' -> ${slotArg}`, "info");
				}
				return;
			}

			if (sub === "unroute") {
				const statusKey = tokens[1];
				if (!statusKey) {
					ctx.ui.notify("Usage: /custom-footer unroute <key>", "warning");
					return;
				}
				if (isReservedKey(statusKey)) {
					ctx.ui.notify(`Invalid status key '${statusKey}'`, "warning");
					return;
				}

				let removedFromUser = false;
				const patched = patchUserFooterConfig(
					(raw) => {
						if (!isRecord(raw.statusRoutes) || !Object.hasOwn(raw.statusRoutes, statusKey)) {
							return false;
						}
						delete raw.statusRoutes[statusKey];
						removedFromUser = true;
						return true;
					},
					{ agentDir, configDirName, homeDir: deps?.homeDir },
				);

				if (!patched.ok) {
					ctx.ui.notify(patched.error, "error");
					return;
				}

				reloadConfig(ctx);
				requestFooterRender?.();

				const stillInProject = Boolean(
					loaded.projectConfig && Object.hasOwn(loaded.projectConfig.statusRoutes, statusKey),
				);
				if (!removedFromUser) {
					ctx.ui.notify(
						stillInProject
							? `No user route for '${statusKey}' (still defined in project config: ${loaded.projectConfigPath})`
							: `No saved user route found for '${statusKey}'`,
						"warning",
					);
				} else if (stillInProject) {
					ctx.ui.notify(
						`Removed user route for '${statusKey}', but project config (${loaded.projectConfigPath}) still routes it`,
						"warning",
					);
				} else {
					ctx.ui.notify(`Removed route for '${statusKey}'`, "info");
				}
				return;
			}

			if (sub === "promote") {
				const mode = tokens[1]?.toLowerCase();
				if (mode !== undefined && mode !== "on" && mode !== "off" && mode !== "toggle") {
					ctx.ui.notify("Usage: /custom-footer promote [on|off]", "warning");
					return;
				}

				let nextSlot: "stats" | "status" = "stats";
				const patched = patchUserFooterConfig(
					(raw) => {
						const current = raw.defaultStatusSlot === "stats" ? "stats" : "status";
						nextSlot =
							mode === "on"
								? "stats"
								: mode === "off"
									? "status"
									: current === "stats"
										? "status"
										: "stats";
						raw.defaultStatusSlot = nextSlot;
					},
					{ agentDir, configDirName, homeDir: deps?.homeDir },
				);

				if (!patched.ok) {
					ctx.ui.notify(patched.error, "error");
					return;
				}

				reloadConfig(ctx);
				requestFooterRender?.();
				if (config.defaultStatusSlot !== nextSlot) {
					ctx.ui.notify(
						`Saved promote=${nextSlot === "stats" ? "on" : "off"} in user config, but project config (${loaded.projectConfigPath}) overrides defaultStatusSlot='${config.defaultStatusSlot}'`,
						"warning",
					);
				} else {
					ctx.ui.notify(
						`Auto-inline unregistered statuses: ${config.defaultStatusSlot === "stats" ? "on" : "off"}`,
						"info",
					);
				}
				return;
			}

			if (sub === "ui" || sub === "config") {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/custom-footer ui requires TUI mode", "error");
					return;
				}
				const snapshot = cloneFooterConfig(config);
				const result = await ctx.ui.custom<ConfiguratorResult>((tui, theme, keybindings, done) =>
					createFooterConfiguratorComponent({
						initialConfig: snapshot,
						projectConfig: loaded.projectConfig,
						seenStatusKeys,
						registeredItems: registry.getItems(),
						apiStatusRoutes: registry.getStatusRoutes(),
						tui,
						theme,
						keybindings,
						helpers,
						matchesKey,
						onPreviewChange: (previewConfig) => {
							config = previewConfig;
							requestFooterRender?.();
						},
						done,
					}),
				);

				if (!result || result.action === "cancel") {
					config = snapshot;
					requestFooterRender?.();
					ctx.ui.notify("Footer configuration cancelled", "info");
					return;
				}

				const patched = patchUserFooterConfig(
					(raw) => applyConfiguratorToRawConfig(raw, result.config, snapshot),
					{ agentDir, configDirName, homeDir: deps?.homeDir },
				);

				if (!patched.ok) {
					config = snapshot;
					requestFooterRender?.();
					ctx.ui.notify(patched.error, "error");
					return;
				}

				reloadConfig(ctx);
				requestFooterRender?.();
				ctx.ui.notify(
					loaded.projectConfigExists
						? `Saved footer config to user file (note: project config ${loaded.projectConfigPath} may override matching keys)`
						: "Saved footer configuration",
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

export default function (pi: ExtensionAPI) {
	createCustomFooterExtension(pi);
}
