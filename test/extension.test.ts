import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CUSTOM_FOOTER_EVENTS, getCustomFooterApi } from "../src/registry.ts";

// Register lightweight in-process stubs for Pi host peer dependencies so we can
// test src/index.ts end-to-end without installing Pi into node_modules.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === "@earendil-works/pi-coding-agent" ||
			specifier === "@earendil-works/pi-tui"
		) {
			return { shortCircuit: true, url: `mock:${specifier}` };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === "mock:@earendil-works/pi-coding-agent") {
			return {
				shortCircuit: true,
				format: "module",
				source: `
					import { homedir } from "node:os";
					import { join } from "node:path";
					export const CONFIG_DIR_NAME = ".pi";
					export function getAgentDir() {
						const env = process.env.PI_CODING_AGENT_DIR;
						if (env) return env;
						return join(homedir(), CONFIG_DIR_NAME, "agent");
					}
				`,
			};
		}
		if (url === "mock:@earendil-works/pi-tui") {
			return {
				shortCircuit: true,
				format: "module",
				source: `
					const ANSI = /\\x1b\\[[0-9;]*m/g;
					export function matchesKey(data, key) { return data === key; }
					export function decodePrintableKey(data) {
						const mok = /^\\x1b\\[27;(\\d+);(\\d+)~$/.exec(data);
						if (mok) {
							const mod = Number(mok[1]) - 1;
							const cp = Number(mok[2]);
							if ((mod & ~1) !== 0 || cp < 32 || cp === 127) return undefined;
							return String.fromCodePoint(cp);
						}
						const csi = /^\\x1b\\[(\\d+)(?::(\\d+))?(?:;(\\d+))?u$/.exec(data);
						if (csi) {
							const cp = Number(csi[1]);
							const shifted = csi[2] ? Number(csi[2]) : undefined;
							const mod = csi[3] ? Number(csi[3]) - 1 : 0;
							if ((mod & ~1) !== 0) return undefined;
							const eff = (mod & 1) && shifted !== undefined ? shifted : cp;
							if (eff < 32 || eff === 127) return undefined;
							return String.fromCodePoint(eff);
						}
						return undefined;
					}
					export function visibleWidth(t) { return t.replace(ANSI, "").length; }
					export function truncateToWidth(t, w, ell = "") {
						if (w <= 0) return "";
						const p = t.replace(ANSI, "");
						if (p.length <= w) return t;
						return p.slice(0, Math.max(0, w - ell.length)) + ell;
					}
					export function wrapTextWithAnsi(t, w) {
						if (w <= 0) return [];
						const p = t.replace(ANSI, "");
						if (p.length <= w) return [t];
						const out = [];
						for (let i = 0; i < p.length; i += w) out.push(p.slice(i, i + w));
						return out;
					}
				`,
			};
		}
		return nextLoad(url, context);
	},
});

const { createCustomFooterExtension } = await import("../src/index.ts");

function createMockHarness(options: {
	cwd: string;
	sessionCwd?: string;
	mode?: string;
	customInputScript?: string[];
	projectTrusted?: boolean;
	usingOAuth?: boolean;
	isSubscription?: boolean;
}) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
	const bus = new Map<string, Set<(data: unknown) => void>>();
	const commands = new Map<string, {
		handler: (args: string, ctx: any) => Promise<void>;
		getArgumentCompletions?: (prefix: string) => { value: string; label: string }[];
	}>();

	const setFooterCalls: Array<unknown> = [];
	const customOptionsCalls: Array<unknown> = [];
	const notifications: Array<{ text: string; level: string }> = [];
	let currentFactory: ((tui: any, theme: any, footerData: any) => any) | undefined;
	let renderRequests = 0;

	const statuses = new Map<string, string>();
	const branchListeners = new Set<() => void>();
	const entries: Array<any> = [
		{
			type: "message",
			id: "leaf-1",
			message: { role: "assistant", usage: { input: 500, output: 100, cost: { total: 0.01 } } },
		},
	];
	let leafId = "leaf-1";

	const footerData = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => statuses,
		getAvailableProviderCount: () => 1,
		onBranchChange: (cb: () => void) => {
			branchListeners.add(cb);
			return () => branchListeners.delete(cb);
		},
	};

	const theme = { fg: (_color: string, text: string) => text };
	const tui = { requestRender: () => { renderRequests++; } };
	const keybindings = {
		matches(data: string, action: string) {
			const map: Record<string, string> = {
				up: "tui.select.up",
				down: "tui.select.down",
				enter: "tui.select.confirm",
				escape: "tui.select.cancel",
			};
			return map[data] === action;
		},
	};

	const ctx = {
		mode: options.mode ?? "tui",
		cwd: options.cwd,
		model: { id: "gpt-5", provider: "openai", reasoning: true, contextWindow: 100000 },
		thinkingLevel: "high",
		isProjectTrusted: () => options.projectTrusted ?? true,
		modelRegistry: {
			isUsingOAuth: () => options.usingOAuth ?? false,
			getProvider: () => ({ auth: { oauth: { isSubscription: options.isSubscription ?? false } } }),
		},
		getContextUsage: () => ({ tokens: 10000, contextWindow: 100000, percent: 10 }),
		sessionManager: {
			getCwd: () => options.sessionCwd ?? options.cwd,
			getSessionId: () => "sess-1",
			getLeafId: () => leafId,
			getEntryCount: () => entries.length,
			getSessionName: () => "demo",
			getEntries: () => entries,
		},
		ui: {
			setFooter(factory: any) {
				setFooterCalls.push(factory);
				currentFactory = factory;
			},
			notify(text: string, level = "info") {
				notifications.push({ text, level });
			},
			async custom(factory: any, customOpts?: any) {
				customOptionsCalls.push(customOpts);
				let resolved: any;
				const comp = factory(tui, theme, keybindings, (val: any) => {
					resolved = val;
				});
				for (const key of options.customInputScript ?? []) {
					comp.handleInput(key);
				}
				return resolved;
			},
		},
	};

	const pi = {
		on(event: string, cb: (event: any, ctx: any) => void) {
			const list = handlers.get(event) ?? [];
			list.push(cb);
			handlers.set(event, list);
		},
		registerCommand(name: string, spec: NonNullable<ReturnType<typeof commands.get>>) {
			commands.set(name, spec);
		},
		appendUsage(record: { kind: string; provider: string; model: string; usage: any; note?: string }) {
			const id = `usage-${entries.length + 1}`;
			entries.push({ type: "usage", id, parentId: leafId, ...record });
			leafId = id;
		},
		getSettings: () => ({ compaction: { enabled: true } }),
		events: {
			on(event: string, cb: (data: unknown) => void) {
				const set = bus.get(event) ?? new Set();
				set.add(cb);
				bus.set(event, set);
				return () => set.delete(cb);
			},
			emit(event: string, data?: unknown) {
				for (const cb of bus.get(event) ?? []) cb(data);
			},
		},
	};

	return {
		pi: pi as any,
		ctx: ctx as any,
		entries,
		statuses,
		notifications,
		setFooterCalls,
		customOptionsCalls,
		getRenderRequests: () => renderRequests,
		getCompletions: (prefix: string) => commands.get("custom-footer")?.getArgumentCompletions?.(prefix),
		emitLifecycle(event: string, payload: any = {}) {
			for (const cb of handlers.get(event) ?? []) cb(payload, ctx);
		},
		async runCommand(name: string, args = "") {
			const cmd = commands.get(name);
			assert.ok(cmd, `missing command ${name}`);
			await cmd.handler(args, ctx);
		},
		mountFooter() {
			assert.ok(currentFactory, "expected setFooter factory");
			return currentFactory(tui, theme, footerData);
		},
	};
}

test("extension lifecycle installs footer, handles events, and survives shutdown -> restart reuse", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-ext-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });

		const h = createMockHarness({ cwd: projectDir });
		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });

		h.emitLifecycle("session_start");
		assert.equal(h.setFooterCalls.length, 1);
		assert.ok(getCustomFooterApi());

		h.pi.events.emit(CUSTOM_FOOTER_EVENTS.register, {
			id: "spd",
			statusKey: "output-speed",
			slot: "stats",
			order: 100,
		});
		h.statuses.set("output-speed", "⚡55tok/s");

		const comp1 = h.mountFooter();
		const rendered = comp1.render(100);
		assert.ok(rendered[1].includes("⚡55tok/s"));

		// Malformed event payload must not crash the bus
		h.pi.events.emit(CUSTOM_FOOTER_EVENTS.update, { id: "spd", statusKey: 42 });

		// Simulate installFooter replacing an older component whose dispose runs after
		await h.runCommand("custom-footer", "reload");
		const comp2 = h.mountFooter();
		comp1.dispose();
		h.emitLifecycle("model_select", { model: h.ctx.model });
		assert.ok(h.getRenderRequests() >= 1);
		comp2.dispose();

		// Shutdown cleans up, then new session_start re-attaches cleanly
		h.emitLifecycle("session_shutdown");
		assert.equal(getCustomFooterApi(), undefined);
		assert.equal(h.setFooterCalls[h.setFooterCalls.length - 1], undefined);

		h.emitLifecycle("session_start");
		assert.ok(getCustomFooterApi());
		h.pi.events.emit(CUSTOM_FOOTER_EVENTS.register, {
			id: "after-restart",
			text: "ok",
			slot: "stats",
		});
		assert.ok(getCustomFooterApi()?.getItems().some((item) => item.id === "after-restart"));

		h.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("disabled custom footer does not clobber another plugin's footer", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-disabled-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(agentDir, "custom-footer.json"), JSON.stringify({ enabled: false }));

		const h = createMockHarness({ cwd: projectDir });
		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });
		h.emitLifecycle("session_start");
		assert.equal(h.setFooterCalls.length, 0);

		h.emitLifecycle("session_shutdown");
		assert.equal(h.setFooterCalls.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("/custom-footer supports toggle, status, reload, and help with clean CLI surface", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-cmd-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pi", "custom-footer.json"),
			JSON.stringify({
				builtIn: { cost: { slot: "top", order: 40 } },
				items: { "output-speed": { slot: "stats", order: 55 } },
			}),
		);

		const h = createMockHarness({ cwd: projectDir });
		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });
		h.emitLifecycle("session_start");

		// status reports builtIn overrides & configured item overrides
		await h.runCommand("custom-footer", "status");
		const statusText = h.notifications.at(-1)?.text ?? "";
		assert.ok(statusText.includes("cost: slot=top, order=40"));
		assert.ok(statusText.includes("stats: order=20, overflow=wrap"));
		assert.deepEqual(h.getCompletions("re"), [{ value: "reload", label: "reload" }]);
		assert.ok(statusText.includes("output-speed: slot=stats, order=55"));

		// help lists only the streamlined commands
		await h.runCommand("custom-footer", "help");
		const helpText = h.notifications.at(-1)?.text ?? "";
		assert.ok(helpText.includes("toggle"));
		assert.ok(helpText.includes("ui (or config)"));
		assert.ok(helpText.includes("status"));
		assert.ok(helpText.includes("reload"));
		assert.ok(!helpText.includes("unroute"));
		assert.ok(!helpText.includes("promote"));

		// toggle disables then re-enables footer for the session
		await h.runCommand("custom-footer", "");
		assert.equal(h.setFooterCalls.at(-1), undefined);
		await h.runCommand("custom-footer", "toggle");
		assert.equal(typeof h.setFooterCalls.at(-1), "function");

		h.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("/custom-footer ui applies live preview, moves built-ins across slots, reverts on cancel, and guards broken JSON", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-ui-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });

		// First: toggle cwd off, then cancel -> footer reverts and no config written
		const cancelHarness = createMockHarness({
			cwd: projectDir,
			customInputScript: ["down", "space", "escape"],
		});
		createCustomFooterExtension(cancelHarness.pi, { agentDir, homeDir: root });
		cancelHarness.emitLifecycle("session_start");
		const comp = cancelHarness.mountFooter();
		await cancelHarness.runCommand("custom-footer", "ui");
		assert.ok(cancelHarness.getRenderRequests() >= 2);
		assert.ok(comp.render(100)[0].includes("proj"));
		cancelHarness.emitLifecycle("session_shutdown");

		// Second: move cwd from top -> stats with `+` and save -> persisted & reflected in live footer
		const saveHarness = createMockHarness({
			cwd: projectDir,
			customInputScript: ["down", "+", "enter"],
		});
		createCustomFooterExtension(saveHarness.pi, { agentDir, homeDir: root });
		saveHarness.emitLifecycle("session_start");
		const comp2 = saveHarness.mountFooter();
		await saveHarness.runCommand("custom-footer", "ui");
		const saved = JSON.parse(readFileSync(join(agentDir, "custom-footer.json"), "utf8"));
		assert.equal(saved.builtIn.cwd.slot, "stats");
		const linesAfterSave = comp2.render(120);
		assert.ok(!linesAfterSave[0].includes("proj"));
		assert.ok(linesAfterSave[1].includes("proj"));
		saveHarness.emitLifecycle("session_shutdown");

		// Third: broken JSON refuses to overwrite and reverts live config
		const brokenRaw = "{ broken";
		writeFileSync(join(agentDir, "custom-footer.json"), brokenRaw);
		const brokenHarness = createMockHarness({
			cwd: projectDir,
			customInputScript: ["down", "space", "enter"],
		});
		createCustomFooterExtension(brokenHarness.pi, { agentDir, homeDir: root });
		brokenHarness.emitLifecycle("session_start");
		await brokenHarness.runCommand("custom-footer", "ui");
		assert.equal(brokenHarness.notifications.at(-1)?.level, "error");
		assert.equal(readFileSync(join(agentDir, "custom-footer.json"), "utf8"), brokenRaw);
		brokenHarness.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Pi 1.8.0 integration: appendUsage cache invalidation, modifyOtherKeys UI input, blocked status, subscription cost, and project trust", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-180-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pi", "custom-footer.json"),
			JSON.stringify({ builtIn: { cost: { enabled: false } } }),
		);

		// Untrusted project ignores project config and reports subscription cost + appendUsage totals
		const h = createMockHarness({
			cwd: projectDir,
			projectTrusted: false,
			usingOAuth: true,
			isSubscription: true,
			customInputScript: ["down", "\x1b[27;2;43~", "enter"], // xterm modifyOtherKeys Shift+= (+)
		});
		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });
		h.emitLifecycle("session_start");

		const comp = h.mountFooter();
		const beforeLines = comp.render(120);
		assert.ok(beforeLines[1].includes("↑500 ↓100 $0.010 (sub)"));

		// Simulate Pi 1.8.0 pi.appendUsage() from a subagent extension
		h.pi.appendUsage({
			kind: "subagent",
			provider: "openai",
			model: "gpt-5",
			usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.025 } },
			note: "explorer",
		});
		const afterLines = comp.render(120);
		assert.ok(afterLines[1].includes("↑1.5k ↓300 $0.035 (sub)"));

		// /custom-footer status notes ignored untrusted project config
		await h.runCommand("custom-footer", "status");
		assert.ok((h.notifications.at(-1)?.text ?? "").includes("ignored: project not trusted"));

		// /custom-footer ui reports OSC 7501 blocked status and handles modifyOtherKeys `+`
		await h.runCommand("custom-footer", "ui");
		assert.deepEqual(h.customOptionsCalls.at(-1), {
			blocked: { kind: "question", message: "Custom Footer Configurator" },
		});
		const saved = JSON.parse(readFileSync(join(agentDir, "custom-footer.json"), "utf8"));
		assert.equal(saved.builtIn.cwd.slot, "stats");

		comp.dispose();
		h.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconciles live ctx.model and ctx.thinkingLevel refreshes without model_select while preserving event-only updates", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-live-model-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });

		const h = createMockHarness({ cwd: projectDir });
		h.ctx.model = { id: "qwen3.8", provider: "llama.cpp", reasoning: false, contextWindow: 64000 };
		h.ctx.thinkingLevel = "off";
		h.ctx.getContextUsage = () => ({
			tokens: 6400,
			contextWindow: h.ctx.model.contextWindow,
			percent: 10,
		});

		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });
		h.emitLifecycle("session_start");

		const comp = h.mountFooter();
		const initialLines = comp.render(120);
		assert.ok(initialLines[1].includes("qwen3.8"));
		assert.ok(initialLines[1].includes("10.0%/64k"));
		assert.ok(!initialLines[1].includes("•"));

		// Simulate Pi's _refreshCurrentModelFromRegistry() replacing ctx.model in place without model_select
		h.ctx.model = { id: "qwen3.8", provider: "llama.cpp", reasoning: true, contextWindow: 128000 };
		h.ctx.thinkingLevel = "xhigh";
		const refreshedLines = comp.render(120);
		assert.ok(refreshedLines[1].includes("10.0%/128k"));
		assert.ok(refreshedLines[1].includes("qwen3.8 • xhigh"));

		// Event-only model_select / thinking_level_select without mutating ctx.model still takes effect
		h.emitLifecycle("model_select", {
			model: { id: "gpt-6.3-astra", provider: "openai-codex", reasoning: true, contextWindow: 272000 },
		});
		h.emitLifecycle("thinking_level_select", { level: "high" });
		const eventOnlyLines = comp.render(120);
		assert.ok(eventOnlyLines[1].includes("gpt-6.3-astra • high"));

		comp.dispose();
		h.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("/custom-footer ui reset drops user overrides hidden by trusted project rules", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-cf-reset-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "proj");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const target = join(agentDir, "custom-footer.json");
		const project = join(cwd, ".pi", "custom-footer.json");
		const row = { performance: { order: 25, overflow: "wrap" } };
		writeFileSync(target, JSON.stringify({
			defaultStatusSlot: "right",
			builtIn: { cost: { slot: "top" } },
			rows: row,
			items: { old: { enabled: false, color: "accent" } },
		}));
		const source = JSON.stringify({ defaultStatusSlot: "status", builtIn: { cost: { slot: "stats" } } });
		writeFileSync(project, source);
		const h = createMockHarness({ cwd, customInputScript: ["r", "enter"] });
		createCustomFooterExtension(h.pi, { agentDir, homeDir: root });
		h.emitLifecycle("session_start");
		await h.runCommand("custom-footer", "ui");
		assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
			builtIn: {}, rows: row, items: { old: { color: "accent" } },
		});
		assert.equal(readFileSync(project, "utf8"), source);
		h.emitLifecycle("session_shutdown");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
