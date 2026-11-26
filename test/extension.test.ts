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
				source: `export const CONFIG_DIR_NAME = ".pi";`,
			};
		}
		if (url === "mock:@earendil-works/pi-tui") {
			return {
				shortCircuit: true,
				format: "module",
				source: `
					const ANSI = /\\x1b\\[[0-9;]*m/g;
					export function matchesKey(data, key) { return data === key; }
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

function createMockHarness(options: { cwd: string; mode?: string; customInputScript?: string[] }) {
	const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
	const bus = new Map<string, Set<(data: unknown) => void>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();

	const setFooterCalls: Array<unknown> = [];
	const notifications: Array<{ text: string; level: string }> = [];
	let currentFactory: ((tui: any, theme: any, footerData: any) => any) | undefined;
	let renderRequests = 0;

	const statuses = new Map<string, string>();
	const branchListeners = new Set<() => void>();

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
		getContextUsage: () => ({ tokens: 10000, contextWindow: 100000, percent: 10 }),
		sessionManager: {
			getSessionId: () => "sess-1",
			getLeafId: () => "leaf-1",
			getSessionName: () => "demo",
			getEntries: () => [
				{
					type: "message",
					message: { role: "assistant", usage: { input: 500, output: 100, cost: { total: 0.01 } } },
				},
			],
		},
		ui: {
			setFooter(factory: any) {
				setFooterCalls.push(factory);
				currentFactory = factory;
			},
			notify(text: string, level = "info") {
				notifications.push({ text, level });
			},
			async custom(factory: any) {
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
		registerCommand(name: string, spec: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands.set(name, spec);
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
		statuses,
		notifications,
		setFooterCalls,
		getRenderRequests: () => renderRequests,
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
