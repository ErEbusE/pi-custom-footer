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
	BUILT_IN_TAGS,
	FOOTER_SLOTS,
	isValidBuiltInTag,
	isValidSlot,
} from "./registry.ts";
import type {
	BuiltInFooterFlags,
	BuiltInTag,
	CustomFooterConfig,
	FooterSlot,
	StatusRouteConfig,
} from "./types.ts";

export const CONFIG_FILE_NAME = "custom-footer.json";

export const DEFAULT_BUILT_IN_FLAGS: BuiltInFooterFlags = {
	cwd: true,
	gitBranch: true,
	sessionName: true,
	input: true,
	output: true,
	cacheRead: true,
	cacheWrite: true,
	cacheHitRate: true,
	cost: true,
	context: true,
	model: true,
	provider: true,
	thinking: true,
};

export const DEFAULT_CUSTOM_FOOTER_CONFIG: CustomFooterConfig = {
	enabled: true,
	defaultStatusSlot: "status",
	statusRoutes: {},
	builtIn: { ...DEFAULT_BUILT_IN_FLAGS },
	builtInOrder: [...BUILT_IN_TAGS],
};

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
		statusRoutes: {},
		builtIn: { ...DEFAULT_BUILT_IN_FLAGS },
		builtInOrder: [...BUILT_IN_TAGS],
	};
}

export function normalizeBuiltInOrder(rawOrder: readonly unknown[]): BuiltInTag[] {
	const result: BuiltInTag[] = [];
	const seen = new Set<BuiltInTag>();
	for (const entry of rawOrder) {
		if (isValidBuiltInTag(entry) && !seen.has(entry)) {
			seen.add(entry);
			result.push(entry);
		}
	}
	for (const tag of BUILT_IN_TAGS) {
		if (!seen.has(tag)) {
			result.push(tag);
		}
	}
	return result;
}

export function resolveUserConfigPath(options?: {
	agentDir?: string;
	configDirName?: string;
	homeDir?: string;
}): string {
	const envAgentDir = options?.agentDir ?? process.env.PI_CODING_AGENT_DIR;
	if (envAgentDir && envAgentDir.trim().length > 0) {
		return join(envAgentDir.trim(), CONFIG_FILE_NAME);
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

function applyPartialConfig(
	target: CustomFooterConfig,
	raw: unknown,
	sourceLabel: string,
	warnings: string[],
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
		} else {
			warnings.push(
				`${sourceLabel}.defaultStatusSlot: expected one of ${FOOTER_SLOTS.join(", ")}`,
			);
		}
	}

	if ("builtIn" in raw) {
		if (isRecord(raw.builtIn)) {
			for (const key of Object.keys(DEFAULT_BUILT_IN_FLAGS) as Array<keyof BuiltInFooterFlags>) {
				if (key in raw.builtIn) {
					if (typeof raw.builtIn[key] === "boolean") {
						target.builtIn[key] = raw.builtIn[key] as boolean;
					} else {
						warnings.push(`${sourceLabel}.builtIn.${key}: expected boolean`);
					}
				}
			}
		} else {
			warnings.push(`${sourceLabel}.builtIn: expected object`);
		}
	}

	if ("builtInOrder" in raw) {
		if (Array.isArray(raw.builtInOrder)) {
			for (const entry of raw.builtInOrder) {
				if (!isValidBuiltInTag(entry)) {
					warnings.push(
						`${sourceLabel}.builtInOrder: invalid tag ${JSON.stringify(entry)} (expected one of ${BUILT_IN_TAGS.join(", ")})`,
					);
				}
			}
			target.builtInOrder = normalizeBuiltInOrder(raw.builtInOrder);
		} else {
			warnings.push(`${sourceLabel}.builtInOrder: expected array of BuiltInTag`);
		}
	}

	if ("statusRoutes" in raw) {
		if (isRecord(raw.statusRoutes)) {
			for (const [statusKey, routeValue] of Object.entries(raw.statusRoutes)) {
				if (isReservedKey(statusKey) || statusKey.trim().length === 0) continue;
				const parsed = parseRouteConfig(routeValue, `${sourceLabel}.statusRoutes.${statusKey}`, warnings);
				if (parsed) {
					target.statusRoutes[statusKey] = {
						...target.statusRoutes[statusKey],
						...parsed,
					};
				}
			}
		} else {
			warnings.push(`${sourceLabel}.statusRoutes: expected object`);
		}
	}
}

function parseRouteConfig(
	value: unknown,
	label: string,
	warnings: string[],
): StatusRouteConfig | undefined {
	if (typeof value === "string") {
		if (isValidSlot(value)) return { slot: value };
		warnings.push(`${label}: invalid slot ${JSON.stringify(value)}`);
		return undefined;
	}
	if (!isRecord(value)) {
		warnings.push(`${label}: expected slot string or route config object`);
		return undefined;
	}

	const route: StatusRouteConfig = {};
	if ("slot" in value) {
		if (isValidSlot(value.slot)) {
			route.slot = value.slot as FooterSlot;
		} else {
			warnings.push(`${label}.slot: expected one of ${FOOTER_SLOTS.join(", ")}`);
		}
	}
	if ("order" in value) {
		if (typeof value.order === "number" && Number.isFinite(value.order)) {
			route.order = value.order;
		} else {
			warnings.push(`${label}.order: expected finite number`);
		}
	}
	if ("color" in value) {
		if (typeof value.color === "string" && value.color.trim().length > 0) {
			route.color = value.color.trim();
		} else {
			warnings.push(`${label}.color: expected non-empty string`);
		}
	}
	if ("preserveAnsi" in value) {
		if (typeof value.preserveAnsi === "boolean") route.preserveAnsi = value.preserveAnsi;
		else warnings.push(`${label}.preserveAnsi: expected boolean`);
	}
	if ("prefix" in value) {
		if (typeof value.prefix === "string") route.prefix = value.prefix;
		else warnings.push(`${label}.prefix: expected string`);
	}
	if ("suffix" in value) {
		if (typeof value.suffix === "string") route.suffix = value.suffix;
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
			route.replaces = valid;
		}
	}
	return route;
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
	projectConfig?: CustomFooterConfig;
}

export function loadCustomFooterConfig(options?: {
	cwd?: string;
	agentDir?: string;
	configDirName?: string;
	homeDir?: string;
}): LoadedConfigResult {
	const config = cloneDefaultConfig();
	const warnings: string[] = [];
	const userConfigPath = resolveUserConfigPath(options);
	const userConfigExists = existsSync(userConfigPath);
	const projectConfigPath = options?.cwd
		? resolveProjectConfigPath(options.cwd, options.configDirName)
		: undefined;
	const projectConfigExists = Boolean(projectConfigPath && existsSync(projectConfigPath));

	const userRaw = readJsonFile(userConfigPath, warnings);
	if (userRaw !== undefined) {
		applyPartialConfig(config, userRaw, userConfigPath, warnings);
	}

	let projectConfig: CustomFooterConfig | undefined;
	if (projectConfigPath) {
		const projectRaw = readJsonFile(projectConfigPath, warnings);
		if (projectRaw !== undefined) {
			projectConfig = cloneDefaultConfig();
			applyPartialConfig(projectConfig, projectRaw, projectConfigPath, []);
			applyPartialConfig(config, projectRaw, projectConfigPath, warnings);
		}
	}

	return {
		config,
		warnings,
		userConfigPath,
		userConfigExists,
		projectConfigPath,
		projectConfigExists,
		projectConfig,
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
	writeJsonAtomic(filePath, config);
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
