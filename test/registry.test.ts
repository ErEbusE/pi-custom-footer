import assert from "node:assert/strict";
import test from "node:test";
import {
	CUSTOM_FOOTER_API_SYMBOL,
	CUSTOM_FOOTER_PENDING_SYMBOL,
	FooterRegistry,
	getCustomFooterApi,
	installGlobalFooterApi,
	registerFooterItem,
	uninstallGlobalFooterApi,
} from "../src/registry.ts";

function resetGlobals() {
	const holder = globalThis as Record<PropertyKey, unknown>;
	delete holder[CUSTOM_FOOTER_API_SYMBOL];
	delete holder[CUSTOM_FOOTER_PENDING_SYMBOL];
}

test("FooterRegistry orders items, isolates colliding disposers by generation, and freezes snapshots", () => {
	const registry = new FooterRegistry();
	const events: number[] = [];
	registry.onChange(() => events.push(events.length + 1));

	const disposeA = registry.register({ id: "a", text: "A", order: 20, source: "plugin-1" });
	registry.register({ id: "b", text: "B", order: 10, source: "plugin-2" });
	registry.register({ id: "c", text: "C", order: 20, source: "plugin-1" });

	assert.deepEqual(
		registry.getItems().map((item) => item.id),
		["b", "a", "c"],
	);

	// Upsert keeps seq ordering, bumps generation so older disposer cannot remove replacement
	const disposeA2 = registry.register({ id: "a", text: "A2", order: 20, source: "plugin-3" });
	disposeA();
	assert.equal(registry.get("a")?.text, "A2");

	// Returned item snapshots are frozen and public API omits internal clear()
	const snapshot = registry.get("a");
	assert.ok(snapshot);
	assert.throws(() => {
		(snapshot as { text?: string }).text = "mutated";
	});
	const publicApi = registry.getPublicApi() as unknown as Record<string, unknown>;
	assert.equal("clear" in publicApi, false);

	assert.equal(registry.unregisterSource("plugin-1"), 1); // only "c" remains on plugin-1
	disposeA2();
	assert.equal(registry.get("a"), undefined);
	assert.deepEqual(
		registry.getItems().map((item) => item.id),
		["b"],
	);
	assert.ok(events.length >= 4);
});

test("FooterRegistry.update ignores malformed payloads and can clear render/text", () => {
	const registry = new FooterRegistry();
	const renderer = () => "dyn";
	registry.register({
		id: "item",
		statusKey: "k1",
		source: "src1",
		text: "fallback",
		render: renderer,
	});

	assert.equal(
		registry.update({
			id: "item",
			statusKey: 123 as unknown as string,
			source: null as unknown as string,
			prefix: 42 as unknown as string,
			render: "not-a-fn" as unknown as () => string,
		}),
		true,
	);
	const afterBad = registry.get("item");
	assert.equal(afterBad?.statusKey, "k1");
	assert.equal(afterBad?.source, "src1");
	assert.equal(afterBad?.prefix, "");
	assert.equal(afterBad?.render, renderer);

	registry.update({ id: "item", render: undefined, text: undefined });
	const afterClear = registry.get("item");
	assert.equal(afterClear?.render, undefined);
	assert.equal(afterClear?.text, undefined);
	assert.equal(registry.update("missing", { text: "nope" }), false);
});

test("FooterRegistry.routeStatus stores routes separately without colliding with items", () => {
	const registry = new FooterRegistry();
	registry.register({ id: "status:foo", text: "unrelated-item", slot: "top" });
	const unroute = registry.routeStatus("foo", { slot: "right", order: 5 });

	assert.equal(registry.get("status:foo")?.text, "unrelated-item");
	assert.equal(registry.getStatusRoutes().get("foo")?.slot, "right");

	unroute();
	assert.equal(registry.getStatusRoutes().get("foo"), undefined);
	assert.equal(registry.get("status:foo")?.text, "unrelated-item");
});

test("registerFooterItem queues before load and stale queued disposer cannot remove later replacement", () => {
	resetGlobals();
	try {
		const cancelEarly = registerFooterItem({
			id: " early-plugin ",
			statusKey: "early-key",
			slot: "stats",
			order: 50,
		});
		assert.equal(getCustomFooterApi(), undefined);

		const registry = new FooterRegistry();
		installGlobalFooterApi(registry.getPublicApi());
		assert.equal(registry.drainPending(), 1);
		assert.equal(registry.get("early-plugin")?.statusKey, "early-key");

		// Simulate another plugin replacing the same ID after drain
		registry.register({ id: "early-plugin", text: "replaced" });
		cancelEarly();
		assert.equal(registry.get("early-plugin")?.text, "replaced");

		uninstallGlobalFooterApi();
		assert.equal(getCustomFooterApi(), undefined);
	} finally {
		resetGlobals();
	}
});

test("FooterRegistry normalizes replaces tags, tracks slotExplicit, and infers default slot when omitted", () => {
	const registry = new FooterRegistry();
	registry.register({ id: "git-pill", replaces: "gitBranch", text: "[main*]" });
	registry.register({
		id: "model-pill",
		replaces: ["model", "thinking", "invalid" as any],
		text: "Sonnet",
	});
	registry.register({ id: "explicit-slot", slot: "stats", replaces: "cost", text: "$0" });

	assert.equal(registry.get("git-pill")?.slot, "top");
	assert.equal(registry.get("git-pill")?.slotExplicit, false);
	assert.deepEqual(registry.get("git-pill")?.replaces, ["gitBranch"]);
	assert.equal(registry.get("model-pill")?.slot, "right");
	assert.equal(registry.get("model-pill")?.slotExplicit, false);
	assert.deepEqual(registry.get("model-pill")?.replaces, ["model", "thinking"]);
	assert.equal(registry.get("explicit-slot")?.slotExplicit, true);

	registry.update({ id: "model-pill", replaces: undefined });
	assert.deepEqual(registry.get("model-pill")?.replaces, []);
	assert.equal(registry.get("model-pill")?.slot, "stats");

	registry.routeStatus("replaces-only", { replaces: "cost" });
	assert.equal(registry.getStatusRoutes().get("replaces-only")?.slot, undefined);
	assert.deepEqual(registry.getStatusRoutes().get("replaces-only")?.replaces, ["cost"]);
});
