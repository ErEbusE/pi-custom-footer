/**
 * Configuration loading, validation, and atomic persistence for pi-custom-footer.
 *
 * Depends only on Node built-ins and ./types.ts so unit tests can execute it
 * directly without the Pi host runtime.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	BUILT_IN_DEFAULTS,
	BUILT_IN_TAGS,
	FOOTER_SLOTS,
	VISIBLE_FOOTER_SLOTS,
	isValidBuiltInTag,
	isValidSlot,
	isVisibleSlot,
	normalizePlace,
	normalizeReplaces,
	validRowName,
} from "./registry.ts";
import type {
	BuiltInTag,
	CustomFooterConfig,
	FooterItemConfig,
	FooterPlace,
	FooterRowConfig,
	FooterSlot,
	ResolvedFooterItem,
	SlotItemConfig,
	StatusRouteConfig,
	VisibleFooterSlot,
} from "./types.ts";

export const CONFIG_FILE_NAME = "custom-footer.json";

export const DEFAULT_CUSTOM_FOOTER_CONFIG: CustomFooterConfig = {
	enabled: true,
	defaultStatusSlot: "status",
	builtIn: {},
	items: {},
};

// Keep the four v1 identifiers as canonical keys for their original locations.
// Additional locations have unambiguous row.side keys (row names exclude ".").
export type LayoutSlot = VisibleFooterSlot | `${string}.${FooterPlace["side"]}`;

export function layoutSlot({ row, side }: FooterPlace): LayoutSlot {
	if (row === "stats") return side === "left" ? "stats" : "right";
	if (side === "left" && (row === "top" || row === "status")) return row;
	return `${row}.${side}`;
}

export function slotPlacement(slot: LayoutSlot): SlotItemConfig {
	if (isVisibleSlot(slot)) return { slot };
	const [row, side] = slot.split(".");
	return { place: { row, side: side === "right" ? "right" : "left" } };
}

const DEFAULT_ROWS: Record<string, Required<FooterRowConfig>> = {
	top: { order: 10, overflow: "clip" },
	stats: { order: 20, overflow: "wrap" },
	status: { order: 30, overflow: "clip" },
};

export function layoutRows(config: CustomFooterConfig, slots: Iterable<LayoutSlot>) {
	const names = new Set([...Object.keys(DEFAULT_ROWS), ...Object.keys(config.rows ?? {})]);
	for (const slot of slots) {
		if (!isVisibleSlot(slot)) names.add(slot.split(".")[0]);
	}
	return Array.from(names, (row) => {
		const defaults = Object.hasOwn(DEFAULT_ROWS, row) ? DEFAULT_ROWS[row] : undefined;
		const options = config.rows && Object.hasOwn(config.rows, row) ? config.rows[row] : undefined;
		return {
			row,
			left: layoutSlot({ row, side: "left" }),
			right: layoutSlot({ row, side: "right" }),
			order: options?.order ?? defaults?.order ?? 100,
			overflow: options?.overflow ?? defaults?.overflow ?? "clip",
		};
	}).sort((a, b) => a.order - b.order || a.row.localeCompare(b.row));
}

/** A position is atomic: an overriding slot must also clear an inherited place. */
export function mergePlacement<T extends StatusRouteConfig>(base: T | undefined, patch: T): T {
	const merged = { ...base, ...patch };
	if (patch.place) delete merged.slot;
	else if (patch.slot !== undefined) delete merged.place;
	return merged;
}

export interface ResolvedBuiltInSpec {
	tag: BuiltInTag;
	enabled: boolean;
	slot: LayoutSlot;
	order: number;
}

export interface ResolvedExtensionItemState {
	enabled: boolean;
	slot: LayoutSlot;
	order: number;
	replaces: readonly BuiltInTag[];
	override: StatusRouteConfig | undefined;
	followsAnchorOrder: boolean;
}

export interface ProjectConfigOverrides {
	rows?: Record<string, FooterRowConfig>;
	defaultStatusSlot?: FooterSlot;
	builtIn: Partial<Record<BuiltInTag, SlotItemConfig>>;
	items: Record<string, FooterItemConfig>;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReservedKey(key: string): boolean {
	return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function cloneDefaultConfig(): CustomFooterConfig {
	return {
		enabled: DEFAULT_CUSTOM_FOOTER_CONFIG.enabled,
		defaultStatusSlot: DEFAULT_CUSTOM_FOOTER_CONFIG.defaultStatusSlot,
		builtIn: {},
		items: {},
	};
}

export function resolveBuiltInItem(
	tag: BuiltInTag,
	config: Pick<CustomFooterConfig, "builtIn">,
): ResolvedBuiltInSpec {
	const def = BUILT_IN_DEFAULTS[tag];
	const override = config.builtIn[tag];
	return {
		tag,
		enabled: override?.enabled ?? true,
		slot: override?.place ? layoutSlot(override.place) : override?.slot ?? def.slot,
		order: override?.order ?? def.order,
	};
}

/**
 * Merge programmatic `routeStatus` and config `items` overrides for a footer item.
 * Precedence (lowest -> highest): apiStatusRoutes[statusKey] < config.items[statusKey] < config.items[id].
 */
export function mergeItemOverride(
	config: Pick<CustomFooterConfig, "items">,
	apiStatusRoutes: ReadonlyMap<string, StatusRouteConfig> | undefined,
	id: string | undefined,
	statusKey: string | undefined,
): StatusRouteConfig | undefined {
	const apiRoute = statusKey ? apiStatusRoutes?.get(statusKey) : undefined;
	const cfgByStatus =
		statusKey && Object.hasOwn(config.items, statusKey) ? config.items[statusKey] : undefined;
	const cfgById = id && Object.hasOwn(config.items, id) ? config.items[id] : undefined;
	if (!apiRoute && !cfgByStatus && !cfgById) return undefined;
	return mergePlacement<StatusRouteConfig>(
		mergePlacement<StatusRouteConfig>(apiRoute, cfgByStatus ?? {}), cfgById ?? {},
	);
}

/**
 * Resolve effective visibility, slot, and order for a registered footer item.
 * Shared by both layout rendering and TUI configurator for exact WYSIWYG parity.
 */
export function resolveRegisteredItemState(
	item: ResolvedFooterItem,
	config: Pick<CustomFooterConfig, "builtIn" | "items">,
	apiStatusRoutes?: ReadonlyMap<string, StatusRouteConfig>,
): ResolvedExtensionItemState {
	const override = mergeItemOverride(config, apiStatusRoutes, item.id, item.statusKey);
	const replaces =
		override && "replaces" in override ? normalizeReplaces(override.replaces) : item.replaces;

	let enabled: boolean;
	if (override?.enabled !== undefined) {
		enabled = override.enabled;
	} else if (override?.slot === "hidden") {
		enabled = false;
	} else if (!item.visible) {
		enabled = false;
	} else if (item.slot === "hidden" && !item.place && !override?.slot && !override?.place) {
		enabled = false;
	} else {
		enabled = true;
	}

	const anchorSpec = replaces.length > 0 ? resolveBuiltInItem(replaces[0], config) : undefined;

	let slot: LayoutSlot;
	if (override?.place) {
		slot = layoutSlot(override.place);
	} else if (override?.slot && isVisibleSlot(override.slot)) {
		slot = override.slot;
	} else if (item.place) {
		slot = layoutSlot(item.place);
	} else if (item.slotExplicit && isVisibleSlot(item.slot)) {
		slot = item.slot;
	} else if (anchorSpec) {
		slot = anchorSpec.slot;
	} else if (isVisibleSlot(item.slot)) {
		slot = item.slot;
	} else {
		slot = "status";
	}

	const followsAnchorOrder =
		Boolean(anchorSpec) && slot === anchorSpec!.slot && override?.order === undefined;
	const order = override?.order ?? (followsAnchorOrder ? anchorSpec!.order : item.order);

	return {
		enabled,
		slot,
		order,
		replaces,
		override,
		followsAnchorOrder,
	};
}

/**
 * Resolve effective visibility, slot, and order for an unclaimed native
 * `ctx.ui.setStatus(key, text)` or config-only `items[key]` entry.
 */
export function resolveUnclaimedItemState(
	key: string,
	config: Pick<CustomFooterConfig, "builtIn" | "items" | "defaultStatusSlot">,
	apiStatusRoutes?: ReadonlyMap<string, StatusRouteConfig>,
): ResolvedExtensionItemState {
	const override = mergeItemOverride(config, apiStatusRoutes, key, key);
	const replaces =
		override && "replaces" in override ? normalizeReplaces(override.replaces) : [];

	let enabled: boolean;
	if (override?.enabled !== undefined) {
		enabled = override.enabled;
	} else if (override?.slot === "hidden") {
		enabled = false;
	} else if (override?.slot !== undefined || override?.place) {
		enabled = true;
	} else if (replaces.length > 0) {
		enabled = true;
	} else {
		enabled = config.defaultStatusSlot !== "hidden";
	}

	const anchorSpec = replaces.length > 0 ? resolveBuiltInItem(replaces[0], config) : undefined;

	let slot: LayoutSlot;
	if (override?.place) {
		slot = layoutSlot(override.place);
	} else if (override?.slot && isVisibleSlot(override.slot)) {
		slot = override.slot;
	} else if (anchorSpec) {
		slot = anchorSpec.slot;
	} else if (isVisibleSlot(config.defaultStatusSlot)) {
		slot = config.defaultStatusSlot;
	} else {
		slot = "status";
	}

	const followsAnchorOrder =
		Boolean(anchorSpec) && slot === anchorSpec!.slot && override?.order === undefined;
	const defaultOrder = slot === "status" ? 100 : 200;
	const order = override?.order ?? (followsAnchorOrder ? anchorSpec!.order : defaultOrder);

	return {
		enabled,
		slot,
		order,
		replaces,
		override,
		followsAnchorOrder,
	};
}

/**
 * Strip built-in override fields that match defaults so persisted JSON stays
 * minimal and easy to inspect.
 */
export function compactBuiltInConfig(
	builtIn: Partial<Record<BuiltInTag, SlotItemConfig>>,
): Partial<Record<BuiltInTag, SlotItemConfig>> {
	const compacted: Partial<Record<BuiltInTag, SlotItemConfig>> = {};
	for (const tag of BUILT_IN_TAGS) {
		const raw = builtIn[tag];
		if (!raw) continue;
		const def = BUILT_IN_DEFAULTS[tag];
		const entry: SlotItemConfig = {};
		if (raw.enabled !== undefined && raw.enabled !== true) {
			entry.enabled = raw.enabled;
		}
		if (raw.place) {
			if (layoutSlot(raw.place) !== def.slot) entry.place = raw.place;
		}
		else if (raw.slot !== undefined && raw.slot !== def.slot) {
			entry.slot = raw.slot;
		}
		if (raw.order !== undefined && raw.order !== def.order) {
			entry.order = raw.order;
		}
		if (Object.keys(entry).length > 0) {
			compacted[tag] = entry;
		}
	}
	return compacted;
}

function expandTildeDir(dirPath: string, homeDir?: string): string {
	const trimmed = dirPath.trim();
	const home = homeDir ?? homedir();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(home, trimmed.slice(2));
	}
	return trimmed;
}

export function resolveUserConfigPath(options?: {
	agentDir?: string;
	configDirName?: string;
	homeDir?: string;
}): string {
	const envAgentDir = options?.agentDir ?? process.env.PI_CODING_AGENT_DIR;
	if (envAgentDir && envAgentDir.trim().length > 0) {
		return join(expandTildeDir(envAgentDir, options?.homeDir), CONFIG_FILE_NAME);
	}
	const home = options?.homeDir ?? homedir();
	const configDirName = options?.configDirName ?? ".pi";
	return join(home, configDirName, "agent", CONFIG_FILE_NAME);
}

export function resolveProjectConfigPath(
	cwd: string,
	configDirName = ".pi",
): string {
	return join(cwd, configDirName, CONFIG_FILE_NAME);
}

function parseSlotItemFields(
	value: RawRecord,
	label: string,
	warnings: string[],
): SlotItemConfig {
	const parsed: SlotItemConfig = {};
	if ("enabled" in value) {
		if (typeof value.enabled === "boolean") parsed.enabled = value.enabled;
		else warnings.push(`${label}.enabled: expected boolean`);
	}
	if ("slot" in value) {
		if (isVisibleSlot(value.slot)) {
			parsed.slot = value.slot;
		} else {
			warnings.push(`${label}.slot: expected one of ${VISIBLE_FOOTER_SLOTS.join(", ")}`);
		}
	}
	if ("place" in value) {
		const place = normalizePlace(value.place);
		if (place) {
			parsed.place = place;
			delete parsed.slot;
		} else {
			warnings.push(`${label}.place: expected { row: name, side: "left" | "right" }`);
		}
	}
	if ("order" in value) {
		if (typeof value.order === "number" && Number.isFinite(value.order)) {
			parsed.order = value.order;
		} else {
			warnings.push(`${label}.order: expected finite number`);
		}
	}
	return parsed;
}

function parseBuiltInEntry(
	value: unknown,
	label: string,
	warnings: string[],
): SlotItemConfig | undefined {
	if (!isRecord(value)) {
		warnings.push(`${label}: expected object { enabled?, slot?, place?, order? }`);
		return undefined;
	}
	return parseSlotItemFields(value, label, warnings);
}

function parseItemConfig(
	value: unknown,
	label: string,
	warnings: string[],
): FooterItemConfig | undefined {
	if (!isRecord(value)) {
		warnings.push(`${label}: expected object`);
		return undefined;
	}

	const item: FooterItemConfig = parseSlotItemFields(value, label, warnings);
	if ("truncate" in value) {
		if (typeof value.truncate === "boolean") item.truncate = value.truncate;
		else warnings.push(`${label}.truncate: expected boolean`);
	}

	if ("color" in value) {
		if (typeof value.color === "string" && value.color.trim().length > 0) {
			item.color = value.color.trim();
		} else {
			warnings.push(`${label}.color: expected non-empty string`);
		}
	}
	if ("preserveAnsi" in value) {
		if (typeof value.preserveAnsi === "boolean") item.preserveAnsi = value.preserveAnsi;
		else warnings.push(`${label}.preserveAnsi: expected boolean`);
	}
	if ("prefix" in value) {
		if (typeof value.prefix === "string") item.prefix = value.prefix;
		else warnings.push(`${label}.prefix: expected string`);
	}
	if ("suffix" in value) {
		if (typeof value.suffix === "string") item.suffix = value.suffix;
		else warnings.push(`${label}.suffix: expected string`);
	}
	if ("replaces" in value) {
		const rawTags = Array.isArray(value.replaces)
			? value.replaces
			: typeof value.replaces === "string"
				? [value.replaces]
				: null;
		if (!rawTags) {
			warnings.push(`${label}.replaces: expected BuiltInTag string or array`);
		} else {
			const valid: BuiltInTag[] = [];
			for (const entry of rawTags) {
				if (isValidBuiltInTag(entry)) {
					if (!valid.includes(entry)) valid.push(entry);
				} else {
					warnings.push(
						`${label}.replaces: invalid tag ${JSON.stringify(entry)} (expected one of ${BUILT_IN_TAGS.join(", ")})`,
					);
				}
			}
			item.replaces = valid;
		}
	}
	return item;
}

function applyPartialConfig(
	target: CustomFooterConfig,
	raw: unknown,
	sourceLabel: string,
	warnings: string[],
	overridesOut?: ProjectConfigOverrides,
): void {
	if (!isRecord(raw)) {
		warnings.push(`${sourceLabel}: expected a JSON object at top level`);
		return;
	}

	if ("enabled" in raw) {
		if (typeof raw.enabled === "boolean") target.enabled = raw.enabled;
		else warnings.push(`${sourceLabel}.enabled: expected boolean`);
	}

	if ("defaultStatusSlot" in raw) {
		if (isValidSlot(raw.defaultStatusSlot)) {
			target.defaultStatusSlot = raw.defaultStatusSlot;
			if (overridesOut) overridesOut.defaultStatusSlot = raw.defaultStatusSlot;
		} else {
			warnings.push(
				`${sourceLabel}.defaultStatusSlot: expected one of ${FOOTER_SLOTS.join(", ")}`,
			);
		}
	}

	if ("rows" in raw) {
		if (!isRecord(raw.rows)) {
			warnings.push(`${sourceLabel}.rows: expected object`);
		} else {
			for (const [name, row] of Object.entries(raw.rows)) {
				const label = `${sourceLabel}.rows.${name}`;
				if (!validRowName(name) || !isRecord(row)) {
					warnings.push(`${label}: expected a valid row name and object`);
					continue;
				}
				const rows = target.rows ??= {};
				const options: FooterRowConfig = Object.hasOwn(rows, name) ? rows[name] : {};
				if ("order" in row) {
					if (typeof row.order === "number" && Number.isFinite(row.order)) options.order = row.order;
					else warnings.push(`${label}.order: expected finite number`);
				}
				if ("overflow" in row) {
					if (row.overflow === "clip" || row.overflow === "wrap") options.overflow = row.overflow;
					else warnings.push(`${label}.overflow: expected clip or wrap`);
				}
				rows[name] = options;
				if (overridesOut) (overridesOut.rows ??= {})[name] = { ...options };
			}
		}
	}

	if ("builtIn" in raw) {
		if (isRecord(raw.builtIn)) {
			for (const [key, entryValue] of Object.entries(raw.builtIn)) {
				if (isReservedKey(key)) continue;
				if (!isValidBuiltInTag(key)) {
					warnings.push(
						`${sourceLabel}.builtIn: unknown tag ${JSON.stringify(key)} (expected one of ${BUILT_IN_TAGS.join(", ")})`,
					);
					continue;
				}
				const parsed = parseBuiltInEntry(entryValue, `${sourceLabel}.builtIn.${key}`, warnings);
				if (parsed) {
					target.builtIn[key] = mergePlacement(target.builtIn[key], parsed);
					if (overridesOut) {
						overridesOut.builtIn[key] = { ...parsed };
					}
				}
			}
		} else {
			warnings.push(`${sourceLabel}.builtIn: expected object`);
		}
	}

	if ("items" in raw) {
		if (isRecord(raw.items)) {
			for (const [itemKey, itemValue] of Object.entries(raw.items)) {
				if (isReservedKey(itemKey) || itemKey.trim().length === 0) continue;
				const parsed = parseItemConfig(itemValue, `${sourceLabel}.items.${itemKey}`, warnings);
				if (parsed) {
					target.items[itemKey] = mergePlacement(target.items[itemKey], parsed);
					if (overridesOut) {
						overridesOut.items[itemKey] = { ...parsed };
					}
				}
			}
		} else {
			warnings.push(`${sourceLabel}.items: expected object`);
		}
	}
}

function readJsonFile(
	filePath: string,
	warnings: string[],
): unknown | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const rawText = readFileSync(filePath, "utf8");
		return JSON.parse(rawText) as unknown;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`${filePath}: failed to parse JSON (${message})`);
		return undefined;
	}
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = join(
		dir,
		`.${CONFIG_FILE_NAME}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
	);
	try {
		writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failures
		}
		throw error;
	}
}

export interface LoadedConfigResult {
	config: CustomFooterConfig;
	warnings: string[];
	userConfigPath: string;
	userConfigExists: boolean;
	projectConfigPath?: string;
	projectConfigExists: boolean;
	projectConfigIgnored?: boolean;
	projectOverrides?: ProjectConfigOverrides;
}

export function loadCustomFooterConfig(options?: {
	cwd?: string;
	agentDir?: string;
	configDirName?: string;
	homeDir?: string;
	projectTrusted?: boolean;
}): LoadedConfigResult {
	const config = cloneDefaultConfig();
	const warnings: string[] = [];
	const userConfigPath = resolveUserConfigPath(options);
	const userConfigExists = existsSync(userConfigPath);
	const projectConfigPath = options?.cwd
		? resolveProjectConfigPath(options.cwd, options.configDirName)
		: undefined;
	const projectConfigExists = Boolean(projectConfigPath && existsSync(projectConfigPath));
	const projectTrusted = options?.projectTrusted !== false;
	const projectConfigIgnored = projectConfigExists && !projectTrusted;

	const userRaw = readJsonFile(userConfigPath, warnings);
	if (userRaw !== undefined) {
		applyPartialConfig(config, userRaw, userConfigPath, warnings);
	}

	let projectOverrides: ProjectConfigOverrides | undefined;
	if (projectConfigPath && projectTrusted) {
		const projectRaw = readJsonFile(projectConfigPath, warnings);
		if (projectRaw !== undefined) {
			projectOverrides = { builtIn: {}, items: {} };
			applyPartialConfig(config, projectRaw, projectConfigPath, warnings, projectOverrides);
		}
	}

	return {
		config,
		warnings,
		userConfigPath,
		userConfigExists,
		projectConfigPath,
		projectConfigExists,
		...(projectConfigIgnored ? { projectConfigIgnored: true } : {}),
		projectOverrides,
	};
}

export function saveUserFooterConfig(
	config: CustomFooterConfig,
	options?: {
		agentDir?: string;
		configDirName?: string;
		homeDir?: string;
	},
): string {
	const filePath = resolveUserConfigPath(options);
	const sanitized: CustomFooterConfig = {
		enabled: config.enabled,
		defaultStatusSlot: config.defaultStatusSlot,
		...(config.rows ? { rows: config.rows } : {}),
		builtIn: compactBuiltInConfig(config.builtIn),
		items: config.items,
	};
	writeJsonAtomic(filePath, sanitized);
	return filePath;
}

export type PatchUserConfigResult =
	| { ok: true; filePath: string; changed: boolean }
	| { ok: false; filePath: string; error: string };

/**
 * Safely patch the user's raw custom-footer.json without stripping unknown keys
 * or overwriting an existing invalid-JSON file with defaults.
 */
export function patchUserFooterConfig(
	mutator: (raw: RawRecord) => boolean | void,
	options?: {
		agentDir?: string;
		configDirName?: string;
		homeDir?: string;
	},
): PatchUserConfigResult {
	const filePath = resolveUserConfigPath(options);
	let rawObj: RawRecord = {};

	if (existsSync(filePath)) {
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
			if (!isRecord(parsed)) {
				return {
					ok: false,
					filePath,
					error: `${filePath}: expected a top-level JSON object; refusing to overwrite`,
				};
			}
			rawObj = parsed;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				filePath,
				error: `${filePath}: failed to parse existing JSON (${message}); refusing to overwrite`,
			};
		}
	}

	const mutated = mutator(rawObj);
	if (mutated === false) {
		return { ok: true, filePath, changed: false };
	}

	writeJsonAtomic(filePath, rawObj);
	return { ok: true, filePath, changed: true };
}
