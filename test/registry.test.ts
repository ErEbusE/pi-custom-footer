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

test("FooterRegistry orders items by order then insertion sequence and supports upsert/unregister", () => {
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

	// Upsert keeps original seq
	registry.register({ id: "a", text: "A2", order: 20, source: "plugin-1" });
	assert.equal(registry.get("a")?.text, "A2");
	assert.deepEqual(
		registry.getItems().map((item) => item.id),
		["b", "a", "c"],
	);

	assert.equal(registry.update("b", { text: "B2", visible: false }), true);
	assert.equal(registry.get("b")?.visible, false);
	assert.equal(registry.update("missing", { text: "nope" }), false);

	assert.equal(registry.unregisterSource("plugin-1"), 2);
	assert.deepEqual(
		registry.getItems().map((item) => item.id),
		["b"],
	);

	// Stale disposer from replaced/removed registration does not crash
	disposeA();
	assert.equal(registry.getItems().length, 1);
	assert.ok(events.length >= 4);
});

test("registerFooterItem queues before custom-footer loads and drains cleanly once installed", () => {
	resetGlobals();
	try {
		const cancel = registerFooterItem({
			id: "early-plugin",
			statusKey: "early-key",
			slot: "stats",
			order: 50,
		});
		assert.equal(getCustomFooterApi(), undefined);

		const registry = new FooterRegistry();
		installGlobalFooterApi(registry);
		const drained = registry.drainPending();
		assert.equal(drained, 1);
		assert.equal(getCustomFooterApi(), registry);
		assert.equal(registry.get("early-plugin")?.statusKey, "early-key");

		// Disposer obtained before load still unregisters from live registry
		cancel();
		assert.equal(registry.get("early-plugin"), undefined);

		uninstallGlobalFooterApi(registry);
		assert.equal(getCustomFooterApi(), undefined);
	} finally {
		resetGlobals();
	}
});
