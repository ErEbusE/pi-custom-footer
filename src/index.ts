/**
 * pi-custom-footer — Extensible custom footer for Pi coding agent.
 *
 * Replicates Pi's native footer while unifying built-in items, registered
 * plugin items, and native `ctx.ui.setStatus` entries into a single
 * row + side + order pipeline (compatible with all four legacy slots).
 */

import { homedir } from "node:os";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import {
	compactBuiltInConfig,
	layoutSlot,
	layoutRows,
	resolveBuiltInItem,
	resolveRegisteredItemState,
	resolveUnclaimedItemState,
	type LayoutSlot,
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
	BUILT_IN_TAGS,
	CUSTOM_FOOTER_EVENTS,
	FooterRegistry,
	installGlobalFooterApi,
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

const { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } = piTui;

// Pi 1.8.0 exports decodePrintableKey() for both Kitty CSI-u and xterm modifyOtherKeys;
// fall back to decodeKittyPrintable() if running on an older @earendil-works/pi-tui.
const decodePrintableKey = (data: string): string | undefined => {
	const mod = piTui as unknown as {
		decodePrintableKey?: (input: string) => string | undefined;
		decodeKittyPrintable?: (input: string) => string | undefined;
	};
	if (typeof mod.decodePrintableKey === "function") return mod.decodePrintableKey(data);
	if (typeof mod.decodeKittyPrintable === "function") return mod.decodeKittyPrintable(data);
	return undefined;
};

const DEFAULT_TUI_HELPERS: TuiTextHelpers = {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
};

function isUsingSubscription(
	ctx: ExtensionContext,
	model: ExtensionContext["model"],
): boolean {
	if (!model) return false;
	// Matches Pi's native FooterComponent: Kimi Coding is subscription-backed despite API-key auth.
	if (model.provider === "kimi-coding") return true;
	const registry = ctx.modelRegistry;
	if (!registry) return false;
	try {
		if (typeof registry.isUsingOAuth !== "function" || !registry.isUsingOAuth(model)) {
			return false;
		}
		const provider =
			typeof registry.getProvider === "function"
				? (registry.getProvider(model.provider) as
						| { auth?: { oauth?: { isSubscription?: boolean } } }
						| undefined)
				: undefined;
		return provider?.auth?.oauth?.isSubscription === true;
	} catch {
		return false;
	}
}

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
	return [
		"Usage: /custom-footer [subcommand]",
		"",
		"Subcommands:",
		"  toggle          Toggle custom footer on/off for this session (default)",
		"  ui (or config)  Open interactive TUI editor with live footer preview",
		"  status          Show active slots, overrides, warnings, and observed status keys",
		"  reload          Reload custom-footer.json config",
		"  help            Show this help",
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
	const statusRoutes = registry.getStatusRoutes();
	const apiRoutes = Array.from(statusRoutes.entries());
	const locations: LayoutSlot[] = [
		...BUILT_IN_TAGS.map((tag) => resolveBuiltInItem(tag, config).slot),
		...items.map((item) => resolveRegisteredItemState(item, config, statusRoutes).slot),
	];
	const claimedKeys = new Set(items.flatMap((item) => item.statusKey ? [item.statusKey] : []));
	const itemIds = new Set(items.map((item) => item.id));
	for (const key of new Set([...seenStatusKeys, ...Object.keys(config.items), ...statusRoutes.keys()])) {
		if (claimedKeys.has(key) || (itemIds.has(key) && !seenStatusKeys.has(key))) continue;
		locations.push(resolveUnclaimedItemState(key, config, statusRoutes).slot);
	}
	const builtInEntries = Object.entries(compactBuiltInConfig(config.builtIn));
	const itemEntries = Object.entries(config.items);
	const lines: string[] = [
		`Custom footer: ${enabled ? "enabled" : "disabled"}`,
		`Default slot for unregistered setStatus keys: ${config.defaultStatusSlot}`,
		"Effective rows:",
		...layoutRows(config, locations).map(({ row, order, overflow }) => `  - ${row}: order=${order}, overflow=${overflow}`),
		`Built-in overrides (${builtInEntries.length}):`,
		...(builtInEntries.length === 0
			? ["  (all default)"]
			: builtInEntries.map(([tag, cfg]) => {
					const parts: string[] = [];
					if (cfg.enabled !== undefined) parts.push(`enabled=${cfg.enabled}`);
					if (cfg.place) parts.push(`place=${layoutSlot(cfg.place)}`);
					else if (cfg.slot !== undefined) parts.push(`slot=${cfg.slot}`);
					if (cfg.order !== undefined) parts.push(`order=${cfg.order}`);
					return `  - ${tag}: ${parts.join(", ")}`;
				})),
		`Registered items (${items.length}):`,
		...(items.length === 0
			? ["  (none)"]
			: items.map(
					(item) =>
						`  - ${item.id}: ${item.place ? `place=${layoutSlot(item.place)}` : `slot=${item.slot}`}, order=${item.order}` +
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
						`  - ${key}: ` +
						[
							route.enabled !== undefined ? `enabled=${route.enabled}` : undefined,
							route.place ? `place=${layoutSlot(route.place)}` : route.slot !== undefined ? `slot=${route.slot}` : undefined,
							route.order !== undefined ? `order=${route.order}` : undefined,
						]
							.filter(Boolean)
							.join(", "),
				)),
		`Configured item overrides (${itemEntries.length}):`,
		...(itemEntries.length === 0
			? ["  (none)"]
			: itemEntries.map(([key, cfg]) => {
					const parts: string[] = [];
					if (cfg.enabled !== undefined) parts.push(`enabled=${cfg.enabled}`);
					if (cfg.place) parts.push(`place=${layoutSlot(cfg.place)}`);
					else if (cfg.slot !== undefined) parts.push(`slot=${cfg.slot}`);
					if (cfg.order !== undefined) parts.push(`order=${cfg.order}`);
					if (cfg.replaces !== undefined) {
						const rep = Array.isArray(cfg.replaces) ? cfg.replaces.join("+") : cfg.replaces;
						parts.push(`replaces=${rep}`);
					}
					return `  - ${key}: ${parts.length > 0 ? parts.join(", ") : "(empty)"}`;
				})),
		`Active setStatus keys: ${
			seenStatusKeys.size > 0 ? Array.from(seenStatusKeys).sort().join(", ") : "(none yet)"
		}`,
		`User config: ${loaded.userConfigPath}${loaded.userConfigExists ? "" : " (not created)"}`,
	];
	if (loaded.projectConfigPath && loaded.projectConfigExists) {
		lines.push(
			loaded.projectConfigIgnored
				? `Project config: ${loaded.projectConfigPath} (ignored: project not trusted)`
				: `Project config: ${loaded.projectConfigPath}`,
		);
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
	const helpers = deps?.helpers ?? DEFAULT_TUI_HELPERS;
	const resolveHomeDir = () => deps?.homeDir ?? homedir();
	// Resolve lazily per call rather than caching at load time so Pi's `--agent-dir`
	// / PI_CODING_AGENT_DIR (applied after module load) is always respected.
	const resolveAgentDir = (): string | undefined => {
		if (deps?.agentDir !== undefined) return deps.agentDir;
		if (deps?.homeDir !== undefined) return undefined;
		return typeof getAgentDir === "function" ? getAgentDir() : undefined;
	};

	const registry = new FooterRegistry();
	const publicApi = registry.getPublicApi();

	let loaded = loadCustomFooterConfig({
		agentDir: resolveAgentDir(),
		configDirName,
		homeDir: deps?.homeDir,
	});
	let config: CustomFooterConfig = loaded.config;
	let footerEnabled = config.enabled;
	let sessionOverrideEnabled: boolean | undefined;
	let installedFooter = false;

	let activeModel: ExtensionContext["model"];
	let lastObservedCtxModel: ExtensionContext["model"];
	let activeThinkingLevel: ExtensionContext["thinkingLevel"];
	let lastObservedCtxThinkingLevel: ExtensionContext["thinkingLevel"];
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
		if (!busAttached) return;
		try {
			pi.events.emit(CUSTOM_FOOTER_EVENTS.ready, publicApi);
		} catch {
			// Ignore if runtime was deactivated before a queued microtask ran.
		}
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
		const projectTrusted =
			typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
		loaded = loadCustomFooterConfig({
			cwd: ctx?.cwd,
			agentDir: resolveAgentDir(),
			configDirName,
			homeDir: deps?.homeDir,
			projectTrusted,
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
		lastObservedCtxModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		lastObservedCtxThinkingLevel = ctx.thinkingLevel;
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
						const entryCount = (sessionManager as { getEntryCount?: () => number }).getEntryCount?.();

						if (
							!cachedStats ||
							cachedStatsVersion !== statsVersion ||
							cachedStats.sessionId !== sessionId ||
							cachedStats.leafId !== leafId ||
							cachedStats.entryCount !== entryCount
						) {
							cachedStats = computeSessionStats(
								sessionManager.getEntries() as Iterable<SessionEntryLike>,
								sessionId,
								leafId,
								entryCount,
							);
							cachedStatsVersion = statsVersion;
						}

						const extensionStatuses = footerData.getExtensionStatuses();
						seenStatusKeys.clear();
						for (const key of extensionStatuses.keys()) {
							seenStatusKeys.add(key);
						}

						const effectiveCwd =
							typeof sessionManager.getCwd === "function" ? sessionManager.getCwd() : ctx.cwd;

						const liveModel = ctx.model;
						if (liveModel !== lastObservedCtxModel) {
							lastObservedCtxModel = liveModel;
							activeModel = liveModel;
						}
						const liveThinkingLevel = ctx.thinkingLevel;
						if (liveThinkingLevel !== lastObservedCtxThinkingLevel) {
							lastObservedCtxThinkingLevel = liveThinkingLevel;
							activeThinkingLevel = liveThinkingLevel;
						}

						return renderFooterLines({
							width,
							theme,
							helpers,
							cwd: effectiveCwd,
							homeDir: resolveHomeDir(),
							gitBranch: footerData.getGitBranch(),
							sessionName: sessionManager.getSessionName(),
							model: activeModel,
							thinkingLevel: activeThinkingLevel,
							availableProviderCount: footerData.getAvailableProviderCount(),
							contextUsage: ctx.getContextUsage(),
							autoCompactEnabled: pi.getSettings().compaction?.enabled !== false,
							usingSubscription: isUsingSubscription(ctx, activeModel),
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
		lastObservedCtxModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		lastObservedCtxThinkingLevel = ctx.thinkingLevel;
		statsVersion++;
		emitReady();
		applyFooterState(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		activeModel = event.model;
		lastObservedCtxModel = ctx.model;
		activeThinkingLevel = ctx.thinkingLevel;
		lastObservedCtxThinkingLevel = ctx.thinkingLevel;
		requestFooterRender?.();
	});

	pi.on("thinking_level_select", (event, ctx) => {
		activeThinkingLevel = event.level;
		lastObservedCtxThinkingLevel = ctx.thinkingLevel;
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
		getArgumentCompletions: (prefix) => ["toggle", "ui", "config", "status", "reload", "help"]
			.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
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

			if (sub === "ui" || sub === "config") {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/custom-footer ui requires TUI mode", "error");
					return;
				}
				const snapshot = cloneFooterConfig(config);
				const result = await ctx.ui.custom<ConfiguratorResult>(
					(tui, theme, keybindings, done) =>
						createFooterConfiguratorComponent({
							initialConfig: snapshot,
							projectOverrides: loaded.projectOverrides,
							seenStatusKeys,
							registeredItems: registry.getItems(),
							apiStatusRoutes: registry.getStatusRoutes(),
							tui,
							theme,
							keybindings,
							helpers,
							matchesKey,
							decodePrintableKey,
							onPreviewChange: (previewConfig) => {
								config = previewConfig;
								requestFooterRender?.();
							},
							done,
						}),
					{
						blocked: {
							kind: "question",
							message: "Custom Footer Configurator",
						},
					},
				);

				if (!result || result.action === "cancel") {
					config = snapshot;
					requestFooterRender?.();
					ctx.ui.notify("Footer configuration cancelled", "info");
					return;
				}

				const patched = patchUserFooterConfig(
					(raw) => applyConfiguratorToRawConfig(raw, result.config, snapshot, { reset: result.reset, project: loaded.projectOverrides }),
					{ agentDir: resolveAgentDir(), configDirName, homeDir: deps?.homeDir },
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
					loaded.projectConfigExists && !loaded.projectConfigIgnored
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
