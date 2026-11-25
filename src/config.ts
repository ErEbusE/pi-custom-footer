/**
 * Configuration loading, validation, and persistence for pi-custom-footer.
 *
 * Depends only on Node built-ins and ./types.ts so unit tests can execute it
 * directly without the Pi host runtime.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeSlot } from "./registry.ts";
import type {
	BuiltInFooterFlags,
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
};

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReservedKey(key: string): boolean {
	return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function cloneDefaultConfig(): CustomFooterConfig {
	return {
		enabled: DEFAULT_CUSTOM_FOOTER_CONFIG.enabled,
		defaultStatusSlot: DEFAULT_CUSTOM_FOOTER_CONFIG.defaultStatusSlot,
		statusRoutes: {},
		builtIn: { ...DEFAULT_BUILT_IN_FLAGS },
	};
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
		const normalized = normalizeSlot(raw.defaultStatusSlot, target.defaultStatusSlot);
		if (typeof raw.defaultStatusSlot === "string" && normalized === raw.defaultStatusSlot) {
			target.defaultStatusSlot = normalized;
		} else {
			warnings.push(
				`${sourceLabel}.defaultStatusSlot: expected one of stats, right, top, status, hidden`,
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
		const slot = normalizeSlot(value, "status");
		if (slot === value) return { slot };
		warnings.push(`${label}: invalid slot ${JSON.stringify(value)}`);
		return undefined;
	}
	if (!isRecord(value)) {
		warnings.push(`${label}: expected slot string or route config object`);
		return undefined;
	}

	const route: StatusRouteConfig = {};
	if ("slot" in value) {
		if (typeof value.slot === "string" && normalizeSlot(value.slot, "status") === value.slot) {
			route.slot = value.slot as FooterSlot;
		} else {
			warnings.push(`${label}.slot: expected one of stats, right, top, status, hidden`);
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

export interface LoadedConfigResult {
	config: CustomFooterConfig;
	warnings: string[];
	userConfigPath: string;
	projectConfigPath?: string;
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
	const projectConfigPath = options?.cwd
		? resolveProjectConfigPath(options.cwd, options.configDirName)
		: undefined;

	const userRaw = readJsonFile(userConfigPath, warnings);
	if (userRaw !== undefined) {
		applyPartialConfig(config, userRaw, userConfigPath, warnings);
	}

	if (projectConfigPath) {
		const projectRaw = readJsonFile(projectConfigPath, warnings);
		if (projectRaw !== undefined) {
			applyPartialConfig(config, projectRaw, projectConfigPath, warnings);
		}
	}

	return {
		config,
		warnings,
		userConfigPath,
		projectConfigPath,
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
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	return filePath;
}
