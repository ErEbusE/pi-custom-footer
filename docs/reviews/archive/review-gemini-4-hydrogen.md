<!--
Reviewed Commit: 1744d39fa326f645e36d0f5b991fa04bd2506944 (1744d39)
Reviewer Model: gemini-4-hydrogen-high (via antigravity-cli --effort high)
Reviewed Date: 2026-11-26
Status: Archived (baseline review; findings addressed in b3ff3eb)
-->

> **Reviewed Repository State:** `1744d39` (`1744d39fa326f645e36d0f5b991fa04bd2506944`)  
> **Model:** `gemini-4-hydrogen-high (via antigravity-cli --effort high)`  
> **Status:** Archived (baseline findings addressed in `b3ff3eb`)

---
### Executive Verdict

**Overall readiness:** **Not quite ready for multi-session / untrusted cross-plugin production use — solid core layout and config foundation, but has 1 critical lifecycle bug and several high/medium robustness gaps.**

**Key strengths:**
- **Clean modular decomposition:** Pure-Node modules ([types.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/types.ts), [registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts), [config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts), [layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts)) have zero Pi runtime dependencies, making them fast and easy to test under `node --test`.
- **Thoughtful 3-tier integration model:** Supports zero-code `ctx.ui.setStatus` routing, zero-dependency `pi.events` bus, and synchronous `globalThis[Symbol.for(...)]` + pending queue (`registerFooterItem`) for load-order independence.
- **Defensive config parsing:** [config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts) isolates user vs. project config merging, guards against `__proto__`/`constructor`/`prototype` keys on JSON load, and collects non-fatal warnings.
- **Faithful native layout + wrapping:** [layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts) preserves `pi-token-speed`'s smart stats-wrapping and right-aligned model label while generalizing ordering (`order < 0` before built-ins, `order >= 0` after).

> **Review Scope & Verification Note:**
> - Read in full: [package.json](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/package.json), [tsconfig.json](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/tsconfig.json), [src/types.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/types.ts), [src/registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts), [src/config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts), [src/api.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/api.ts), [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts), [README.md](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/README.md), and [token-speed.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-token-speed/token-speed.ts).
> - Executed `npm test` (12/12 passed) and `npm run check` (passed) on Node `v26.13.1`.
> - Individual `test/*.test.ts` file contents and `node_modules/@earendil-works/*` `.d.ts` definitions were **not** inspected because a directory-listing command triggered a pre-tool hook block stopping further tool calls; test coverage comments below are based on the 12 test titles output by `npm test`, and Pi host API observations are grounded strictly in [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts) and [token-speed.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-token-speed/token-speed.ts).

---

### Findings

#### `[CRITICAL]` `session_shutdown` permanently tears down `pi.events` listeners and `globalThis` API across session transitions
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L117-L178), [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L272-L279), [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L306-L315)
- **Failure scenario:** When Pi switches sessions (e.g. `/new` or `/resume`), `session_shutdown` fires for the outgoing session and `session_start` fires for the incoming session without re-running the extension's default export factory (compare [token-speed.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-token-speed/token-speed.ts#L614-L617), which only clears per-session timers and resets `setFooter(undefined)`). In `pi-custom-footer`:
  1. `session_shutdown` unsubscribes all `eventUnsubscribers` (`custom-footer:register`, `update`, `unregister`, `request-render`, `discover`) that were only registered once in the top-level factory.
  2. `session_shutdown` calls `uninstallGlobalFooterApi(registry)`, deleting `globalThis[CUSTOM_FOOTER_API_SYMBOL]`.
  3. Subsequent `session_start` calls `registry.drainPending()` and `emitReady()`, **without** re-installing the global API or re-subscribing to `pi.events`. All event-bus integrations silently stop working and `getCustomFooterApi()` returns `undefined` for the rest of the Pi process lifetime.
- **Recommended fix:** Either move `pi.events` subscription + `installGlobalFooterApi(registry)` into a helper invoked on `session_start` (paired with cleanup in `session_shutdown`), or keep the extension-scoped `pi.events` listeners and `globalThis` API registered for the lifetime of the extension instance (relying on `session_shutdown` only to clear `requestFooterRender` and detach `ctx.ui.setFooter(undefined)`).

---

#### `[HIGH]` `FooterRegistry.update()` lacks runtime type guards and crashes on `null`/non-string `pi.events` payloads
- **Location:** [src/registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts#L114-L153), [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L152-L157)
- **Failure scenario:** While `register()` validates field types (`typeof ... === "string"`, `typeof ... === "function"`), `update()` directly calls `patch.statusKey.trim()` (`L135`) and `patch.source.trim()` (`L147`), and blindly copies `patch.render`, `patch.text`, `patch.prefix`, `patch.suffix`. Since `CUSTOM_FOOTER_EVENTS.update` in [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L152-L157) only checks `isRecord(payload)` and `payload.id`, any plugin emitting `{ id: "x", statusKey: null }` or `{ id: "x", source: 123 }` throws an unhandled `TypeError` inside the event bus handler. Passing non-string `prefix`/`suffix` renders `"null"`/`"[object Object]"` into the footer.
- **Recommended fix:** Add the same `typeof` guards in `FooterRegistry.update()` as in `register()` (explicitly treating `null` or `""` for `statusKey`/`source` consistently, validating `typeof patch.render === "function"`, and checking `typeof` for `text`/`prefix`/`suffix`).

---

#### `[HIGH]` `registerFooterItem()` queued disposer can unregister a newer item with the same `id`
- **Location:** [src/registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts#L269-L292)
- **Failure scenario:** `FooterRegistry.register()` (`L106-L111`) captures `seq` so calling an older disposer never deletes a newer upserted item with the same `id`. However, when `registerFooterItem()` queues an item before `pi-custom-footer` loads, its returned disposer calls `active.unregister(registration.id)` unconditionally (`L284`) once `pi-custom-footer` is active. If the item was overwritten in the pending queue or re-registered later with a new `seq`, disposing the stale handle deletes the active registration. Additionally, the queued path skips validating/trimming `registration.id` (`item.id === registration.id` at `L275`), allowing `" foo "` and `"foo"` to collide only after `drainPending()`.
- **Recommended fix:** Validate and trim `registration.id` upfront in `registerFooterItem()`, attach a per-registration token (or `Symbol`) checked during `drainPending()`, or delegate through a wrapper tracked in `FooterRegistry` so disposers remain `seq`-safe across the queue-to-active handoff.

---

#### `[HIGH]` `requestFooterRender` race in `installFooter()` dispose vs. re-install
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L202-L214)
- **Failure scenario:** `installFooter()` sets `requestFooterRender = () => tui.requestRender()`, and `dispose()` unconditionally sets `requestFooterRender = undefined`. If `ctx.ui.setFooter(newFactory)` invokes `newFactory` before calling `dispose()` on the previous footer component (e.g., during `/custom-footer reload` or `session_start`), the outgoing component's `dispose()` overwrites `requestFooterRender` with `undefined`, breaking subsequent `model_select`, `thinking_level_select`, `session_info_changed`, `session_compact`, and `session_tree` re-renders.
- **Recommended fix:** Keep a reference to the specific closure created in that `installFooter` call:
  ```ts
  const renderFn = () => tui.requestRender();
  requestFooterRender = renderFn;
  // in dispose:
  if (requestFooterRender === renderFn) requestFooterRender = undefined;
  ```

---

#### `[MEDIUM]` Duplicate rendering & ID collisions between `routeStatus()` and `statusKey` registrations
- **Location:** [src/registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts#L176-L192), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L362-L376)
- **Failure scenario:**
  1. If Plugin A calls `api.register({ id: "my-plugin", statusKey: "foo", slot: "stats" })` and another caller calls `api.routeStatus("foo", "right")`, `routeStatus` registers a second item with `id: "status:foo"` and `statusKey: "foo"`. Both items evaluate in `renderFooterLines()`, rendering `"foo"`'s text twice in the footer.
  2. Conversely, if a plugin registers `{ id: "status:foo", ... }` without `statusKey`, `api.routeStatus("foo", ...)` silently overwrites it because of the fixed `status:${key}` ID prefix.
- **Recommended fix:** Either have `routeStatus()` update any existing item(s) matching `statusKey` instead of creating a duplicate `status:${key}` entry, or track status routes separately from plugin items in `FooterRegistry`.

---

#### `[MEDIUM]` Unsanitized `prefix`/`suffix`/`sessionName`/`gitBranch` can inject newlines into single-line TUI output
- **Location:** [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L282-L294), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L388-L408), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L420-L433)
- **Failure scenario:** `sanitizeSingleLine()` is applied to `rawText`, but **not** to `prefix`, `suffix`, `sessionName`, or `gitBranch`. A plugin or `custom-footer.json` setting `prefix: "|\n"` or a multi-line `sessionName` embeds `\n` inside a single string element of the returned `string[]` from `render(width)`, corrupting Pi TUI's line-based layout.
- **Recommended fix:** Sanitize `\r`/`\n`/`\t` out of `prefix`/`suffix` (without trimming intentional surrounding spaces in affixes!) and pass `sessionName` and `gitBranch` through `sanitizeSingleLine()`.

---

#### `[MEDIUM]` `/custom-footer route` and `unroute` lack prototype-pollution guards and silently rewrite user config
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L349-L396)
- **Failure scenario:**
  1. [src/config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts#L50-L52) filters `__proto__`, `constructor`, and `prototype` when loading JSON, because `statusRoutes` is a normal `{}` object. However, `/custom-footer route <key>` (`L350-L375`) and `unroute <key>` (`L384-L390`) pass `tokens[1]` directly into `userConfig.statusRoutes[statusKey]`. Running `/custom-footer route __proto__ stats` or `/custom-footer route toString stats` reads/mutates `Object.prototype` keys.
  2. `unroute <nonexistent-key>` still calls `saveUserFooterConfig(...)` even if the key wasn't present (creating a full `~/.pi/agent/custom-footer.json` if none existed) and reports `"Removed route for ..."`.
- **Recommended fix:** Validate `statusKey` against reserved prototype keys (or store `statusRoutes` safely / use `Object.hasOwn`), and in `unroute`, check `Object.hasOwn(userConfig.statusRoutes, statusKey)` before saving and notifying.

---

#### `[MEDIUM]` `(provider)` width check underestimates spacing when both `rightBefore` and `rightAfter` items exist
- **Location:** [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L497-L505)
- **Failure scenario:** To decide whether `(provider)` fits next to `statsParts`, `L500-L501` computes `extraRightWidth = helpers.visibleWidth([...rightBefore, ...rightAfter].join(" "))` and `rightPrefixPadding = extraRightWidth > 0 ? extraRightWidth + 1 : 0`. When **both** `rightBefore` and `rightAfter` are non-empty, `[...rightBefore, ...rightAfter].join(" ")` only has 1 join space, whereas `rightParts` (`[...rightBefore, withProvider, ...rightAfter].join(" ")`) has **2** spaces around `withProvider`. This underestimates the required width by 1 column, potentially allowing `(provider)` when total width is `width + 1` and forcing truncation.
- **Recommended fix:** Compute the exact candidate right width directly:
  ```ts
  const candidateRight = [...rightBefore, withProvider, ...rightAfter].join(" ");
  const leftReserve = leftEstimate > 0 ? leftEstimate + 2 : 0;
  if (leftReserve + helpers.visibleWidth(candidateRight) <= width) { ... }
  ```

---

#### `[MEDIUM]` `computeSessionStats` does not guard `latestCacheHitRate` against `Infinity`/`NaN`
- **Location:** [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L227-L235), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L453-L459)
- **Failure scenario:** `addUsage` (`L200-L207`) checks `Number.isFinite(...)` on all fields, but `L231-L234` computes `promptTokens` and `latestCacheHitRate` without `Number.isFinite`. If a malformed/mocked entry has `Infinity` in `cacheRead`, `Infinity / Infinity` produces `NaN`, rendering `CHNaN%` in the footer (`L458`).
- **Recommended fix:** Use finite-sanitized numbers in `L231-L234` and check `Number.isFinite(sessionStats.latestCacheHitRate)` in `L456`.

---

#### `[MEDIUM]` `FooterRenderContext` exposes mutable `sessionStats` and `FooterRegistry.getItems()` exposes mutable internal items
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L253), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L349), [src/registry.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/registry.ts#L194-L196)
- **Failure scenario:** `renderCtx.sessionStats` points directly to the cached `cachedStats` instance, and `registry.getItems()` returns references to the internal `ResolvedFooterItem` objects stored in `this.items`. A plugin mutating `ctx.sessionStats` inside `render()` or mutating objects from `getItems()` corrupts cached/registry state silently across renders.
- **Recommended fix:** Pass `{ ...sessionStats }` into `renderCtx` in `renderFooterLines()` and return shallow copies (`item => ({ ...item })`) from `FooterRegistry.getItems()`.

---

#### `[LOW]` Windows `HOME` env var vs. `os.homedir()` inconsistency
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L245) vs. [src/config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts#L9), [src/config.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/config.ts#L72)
- **Failure scenario:** `config.ts` uses `os.homedir()`, whereas `index.ts` passes `homeDir: process.env.HOME || process.env.USERPROFILE`. On Windows under shells like Git Bash/MSYS2 where `HOME` is set to a POSIX path (e.g. `/c/Users/name`) while `ctx.cwd` is a Win32 path (`C:\Users\name\...`), `resolve(home)` in `formatCwd()` resolves `/c/Users/name` against the current drive, preventing `~` abbreviation.
- **Recommended fix:** Use `homedir()` from `node:os` in `src/index.ts` for consistency with `src/config.ts`.

---

#### `[LOW]` `enabled: false` in config actively clears any existing footer on `session_start`
- **Location:** [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L263-L270), [src/index.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/index.ts#L278)
- **Failure scenario:** When `config.enabled` is `false` at `session_start`, `applyFooterState(ctx)` calls `ctx.ui.setFooter(undefined)`, which would clobber another plugin's footer even though `pi-custom-footer` is configured as disabled.
- **Recommended fix:** Track whether `pi-custom-footer` currently owns an installed footer (`let footerInstalled = false`) and only call `ctx.ui.setFooter(undefined)` when transitioning from installed to disabled.

---

#### `[LOW]` Minor documentation & ergonomics discrepancies in `README.md` and `buildStatsLines`
- **Location:** [README.md](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/README.md#L61-L63), [README.md](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/README.md#L97-L107), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L125-L134), [src/layout.ts](file:///D:/MyProgram/vibe-coding/pi-coding/pi-custom-footer/src/layout.ts#L155-L156)
- **Details:**
  1. `README.md:62-63` recommends subscribing to **both** `custom-footer:ready` and `session_start`. Since `src/index.ts:277` emits `custom-footer:ready` inside `session_start`, plugins following this recipe execute `registerWithFooter` twice per session start (plus once on initial microtask).
  2. `README.md:98-99` shows `globalThis[Symbol.for("pi-custom-footer.api.v1")]?.register(...)` directly, which silently no-ops if `pi-custom-footer` loads after the caller (unlike `registerFooterItem` or `custom-footer:ready`).
  3. In `buildStatsLines` (`src/layout.ts:156`), if `parts` ends with an empty string `""` (`!last`), it returns `wrapStatsParts(...)` and drops `right` completely. And in `L125-L134`, when `statsWidth` is `width - 1` or `width`, `right` is truncated to `""` on the same row rather than wrapping, which matches `token-speed.ts:108-115` but can surprise users placing non-model items in the `right` slot.
  4. `package.json` `check` script only runs `node --check` (syntax), not `tsc --noEmit`, so TypeScript type compatibility with `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` is unverified by CI/scripts.

---

### Missing Tests & Verification Recommendations

Based on the 12 existing unit test names observed from `npm test`, add coverage and checks for:
1. **TypeScript type-checking:** Add `"typecheck": "tsc --noEmit"` (with `typescript` in `devDependencies`) and run it against `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` to verify `ExtensionAPI`, `ExtensionContext`, `FooterData`, and `TUI` signatures without relying on `as unknown as` casts.
2. **`src/index.ts` lifecycle & integration tests (mocked `ExtensionAPI` + `ExtensionContext`):**
   - `session_shutdown` followed by `session_start` (`/new`, `/resume` simulation) verifying `pi.events` handlers and `globalThis[CUSTOM_FOOTER_API_SYMBOL]` still work.
   - `installFooter` re-install where old component `dispose()` runs after new component creation.
   - All `/custom-footer` subcommands (`toggle`, `status`, `route`, `unroute`, `promote`, `reload`, invalid/reserved keys like `__proto__`).
   - `ctx.mode !== "tui"` (RPC/print mode) ensuring no `ctx.ui.setFooter` / `ctx.ui.notify` calls.
   - `session_compact`, `session_tree`, `model_select`, `thinking_level_select`, `session_info_changed` invalidating stats/rendering as expected.
3. **Edge-case unit tests:**
   - `FooterRegistry.update()` with malformed payloads (`null` `statusKey`/`source`, non-function `render`, non-string `prefix`/`suffix`).
   - `registerFooterItem()` disposer called after an item with the same `id` was overwritten in the pending queue or re-registered post-drain.
   - `buildStatsLines()` at extreme widths (`width = 0, 1, 2, 5`), `right` wider than `width`, `parts = []` with `right`, and `(provider)` width calculation when both `rightBefore` and `rightAfter` items are present.
   - `renderFooterLines()` with `prefix`/`suffix`/`sessionName` containing `\n`/`\r`/`\t` and `computeSessionStats()` with `NaN`/`Infinity` usage fields.
