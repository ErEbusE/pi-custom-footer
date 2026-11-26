<!--
Reviewed Commit: 1744d39fa326f645e36d0f5b991fa04bd2506944 (1744d39)
Reviewer Model: opencode-go/deepseek-v4.1-flash (via pi --provider magpie --thinking high)
Reviewed Date: 2026-11-26
Status: Archived (baseline review; findings addressed in b3ff3eb)
-->

> **Reviewed Repository State:** `1744d39` (`1744d39fa326f645e36d0f5b991fa04bd2506944`)  
> **Model:** `opencode-go/deepseek-v4.1-flash (via pi --provider magpie --thinking high)`  
> **Status:** Archived (baseline findings addressed in `b3ff3eb`)

---
I reviewed every source/test file, the README, `pi-token-speed/token-speed.ts`, and the Pi 1.6.0 docs (`extensions.md`, `packages.md`, `rpc-extension-ui.md`, `tui.md`, `configuration.md`). Note: my toolset here is read-only file access (no shell), so everything below is static analysis; I could not execute `npm test`/`npm run check`.

---

# Executive verdict

**Overall: promising design, not yet release-ready — I'd call it "alpha quality with two real data/correctness bugs and no test coverage of the actual extension entry point."**

Strengths worth keeping:
- Clean layering: `types.ts` (zero runtime deps) → `registry.ts` (pure) → `layout.ts` (pure, host-agnostic) → `config.ts` (Node-only) → `index.ts` (host glue). This is the right shape and makes the pure parts unit-testable.
- The `stats/right/top/status/hidden` slot model plus the `<0 / >=0` built-in boundary is a genuinely useful, minimally-surprising contract for other plugins.
- Three integration paths (config routes → `pi.events` → `globalThis[Symbol.for(...)]` + pending queue) is a thoughtful answer to the "who wins `setFooter`" problem, and `registerFooterItem()` correctly handles both load orders.
- Defensive touches are better than the upstream (`pi-token-speed`) original: `Number.isFinite` guards in `addUsage`, `try/catch` around plugin `render()`, `Math.max(0, …)` padding guards, reserved-key filtering in config parsing, warnings instead of throws for bad config.
- The `buildStatsLines` width arithmetic is actually sound: every `" ".repeat(...)` is provably non-negative in all four branches (I traced each path), so no `RangeError` on narrow terminals.

Blocking concerns: the `/custom-footer route|unroute|promote` commands rewrite the user config from a *partial, lossy* parse (silent user-data loss), `computeSessionStats` uses `getEntries()` instead of `getBranch()` (wrong totals after `/tree`/`/fork`), the extension can clobber another extension's footer when disabled, and `src/index.ts` — where all the lifecycle/command logic lives — has zero tests and is never type-checked.

---

# Findings

## [CRITICAL]

### C1. `/custom-footer route|unroute|promote` silently overwrite the user config, permanently destroying settings
`src/index.ts:369-376`, `src/index.ts:389-391`, `src/index.ts:400-412`, with `src/config.ts:231-244` (`readJsonFile`), `src/config.ts:253-256` (`saveUserFooterConfig`).

Every mutating command does:

```ts
const userConfig = loadCustomFooterConfig({ configDirName: CONFIG_DIR_NAME }).config; // index.ts:369
… mutate one field …
saveUserFooterConfig(userConfig, { configDirName: CONFIG_DIR_NAME });                 // index.ts:376
```

Failure scenario A (no malice needed): the user has `~/.pi/agent/custom-footer.json` with a trailing comma, i.e. broken JSON. `readJsonFile` catches the parse error and returns `undefined` (`config.ts:236-244`), so `loadCustomFooterConfig` returns **pure defaults + warnings**, and the warnings are thrown away here (the returned `warnings` array is never inspected at `index.ts:369/389/400`). The command then writes that defaults object over the user's file: all `statusRoutes`, `builtIn` flags, and `enabled` are gone. `/custom-footer promote` (a "harmless toggle") is enough to do it.

Failure scenario B (lossy, not just broken): `applyPartialConfig`/`parseRouteConfig` (`config.ts:88-205`) drop anything they don't understand — unknown top-level keys, unknown `builtIn` keys, a route with `"color": 123`, a route with an invalid slot. A user's hand-written file that is *valid JSON* still gets silently rewritten without those keys after any of the three commands, and the file is fully materialised (all defaults pinned), so future default changes never reach that user.

Failure scenario C: the saved file is written with a single non-atomic `writeFileSync` (`config.ts:262`) — no temp+rename, no `.bak`. A crash/ENOSPC mid-write leaves an unparseable file, which then re-enters scenario A.

Fix: (a) abort the command with `ctx.ui.notify(..., "error")` when `loaded.warnings` contains a *parse* failure; (b) never round-trip a fully resolved config — read the raw JSON (`readJsonFile` exported, or a `patchUserConfig(fn)` helper that edits the raw object), mutate only the one key, and write that back; (c) write to `file.tmp` then `renameSync`; (d) keep a `.bak` copy; (e) surface `loaded.warnings` in `/custom-footer status`.

---

## [HIGH]

### H2. Session/cost totals double-count abandoned branches (`getEntries` instead of `getBranch`)
`src/index.ts:227-231` → `src/layout.ts:209-247`.

`computeSessionStats(sessionManager.getEntries(), …)` aggregates **every** entry in the session file. Pi's own docs are explicit: `getEntries()` = "All entries", `getBranch()` = "Current branch", and `extensions.md:2176` says *"Rebuild from `getBranch()`, not from every entry: abandoned branches represent alternative histories."* The official footer example (`examples/extensions/custom-footer.ts`) also uses `getBranch()`.

Failure scenario: user is in a long session, opens `/tree`, rewinds to an earlier node, and asks a different question. The footer keeps showing the token/`$` totals of the *abandoned* branch plus the new one; `statsVersion++` on `session_tree` (`index.ts:301-303`) forces a recompute that recomputes the same inflated number. `/fork` + `/resume` produce the same effect. Since this extension is the one place all plugins see `sessionStats`, any plugin `render(ctx)` that consumes `ctx.sessionStats` inherits the error.

Fix: `computeSessionStats(sessionManager.getBranch() as Iterable<SessionEntryLike>, …)` (keep the defensive `addUsage`), and add a regression test with a branched fixture.

### H3. A disabled footer can wipe another extension's footer
`src/index.ts:264-270` (`applyFooterState`) and `src/index.ts:306-314` (`session_shutdown`).

`applyFooterState` calls `ctx.ui.setFooter(undefined)` whenever `footerEnabled` is false — including on `session_start` where this extension never installed anything. If `pi-token-speed` (or any other footer-owning plugin) had its `session_start` handler run earlier in the same startup and installed its footer, `setFooter(undefined)` restores Pi's **built-in** footer and silently removes the other plugin's footer. Same on shutdown when extensions are torn down in an order where another footer was installed after ours.

Fix: track `let installedFooter = false` set in `installFooter`/cleared in `dispose`, and only call `setFooter(undefined)` if we actually installed one; otherwise leave the current footer alone.

### H4. `render()` has no error isolation, so one bad plugin value kills the whole footer
`src/index.ts:216-262` (render body) and `src/layout.ts:67` (`return theme.fg(resolvedColor, text)`).

`FooterColor` is deliberately open (`types.ts:8-15`: `| (string & {})`) and config route colors are accepted as *any* non-empty string (`config.ts:165-168`). Those strings go straight into `theme.fg(...)` (`layout.ts:67`, `291-292`, `400-401`), which only knows Pi's fixed role palette (`extensions.md:3213-3221`: `toolTitle`, `accent`, `success`, `error`, `warning`, `muted`, `dim`). A typo like `"color": "accent2"` (or a plugin passing `"#ff0"`) either renders bare text (fine) or throws, depending on the theme implementation — and because `render()` has no `try/catch`, the failure repeats on *every frame*, taking out the whole statusline including all well-behaved plugins. `ctx.getContextUsage()`, `footerData.*`, and `pi.getSettings()` inside the same body are equally unguarded.

Fix: wrap the whole `render()` body in `try/catch` returning `[theme.fg("error", "footer error: …")]` (once), and wrap `theme.fg` in `applyColor` in its own `try/catch` falling back to the raw text. Optionally validate `color` against the documented palette and warn once.

### H5. The entire extension entry point is untested and never type-checked
`src/index.ts` (436 lines, all logic in closures), `package.json:26-29`, `tsconfig.json:2-15`.

- No test imports `src/index.ts` (only `layout`, `config`, `registry`). So lifecycle handling, `installFooter`/`dispose`, `requestFooterRender`, `statsVersion`, all six event-bus handlers, and all five command branches (`toggle/status/route/unroute/promote/reload`) have **zero** coverage. Every finding in this review that lives in `index.ts` would have been caught by a smoke test; compare `pi-codex-compact`, which exports `createCodexCompactExtension(...)` specifically so `test/extension-integration.test.ts` can drive a mock `pi`/`ctx` harness.
- `npm run check` is `node --check <file>` per file: syntax/type-strip validation only. It does not type-check, does not resolve imports, and cannot catch a mismatch with `@earendil-works/pi-coding-agent` / `pi-tui`. There is no `typescript`/`@types/node` devDependency and no `tsc --noEmit` script, despite `strict: true` and `"types": ["node"]` in `tsconfig.json` (which cannot even resolve without `node_modules`). So the `tsconfig.json` is decorative today — e.g. `pi.events` is accessed via an `as unknown as {…}` cast (`index.ts:133-137`), which `tsc` would never validate either.
- The `TuiTextHelpers` mock in `test/layout.test.ts:17-45` defines `visibleWidth` as `stripAnsi(text).length` and `wrapTextWithAnsi` as fixed-width slicing of the *plain* string. That makes every layout test blind to the exact things that break in production: CJK/emoji double-width, ANSI re-wrapping, and `truncateToWidth` ellipsis semantics. Passing tests here are not evidence the layout is correct.

Fix: extract `createCustomFooterExtension(pi, deps)` (deps: `loadConfig`, `saveConfig`, `sessionManager` accessors) with the same default export delegating to it; add a mock-`pi`/mock-`ctx` test that (1) fires `session_start` → asserts `setFooter` called once, (2) drives `render()` via the returned component with a fake `footerData`, (3) exercises each command and asserts the file written to a tmpdir, (4) fires `session_shutdown` and asserts `dispose`/`setFooter(undefined)`/global-API removal. Replace the width mock with real `@earendil-works/pi-tui` helpers (or a fixture table including `日本語`, `👨👩👧👦`, and mixed ANSI). Add `typescript` + `"typecheck": "tsc --noEmit"` and wire it into `check`.

---

## [MEDIUM]

### M1. `update()` throws `TypeError` on malformed event-bus payloads
`src/registry.ts:135` (`patch.statusKey.trim()`), `src/registry.ts:147` (`patch.source.trim()`), `src/registry.ts:177` (`statusKey.trim()`), reached from `src/index.ts:152-158`.

`index.ts` validates only `payload.id` and then blindly casts: `registry.update(payload as unknown as FooterItemUpdate)`. A plugin emitting `pi.events.emit("custom-footer:update", { id: "x", statusKey: 5 })` (JSON round-tripped, or simply buggy) hits `.trim()` on a number and throws. The throw happens inside the shared bus dispatcher, i.e. it surfaces in the *emitting* plugin or as an unhandled error, not at the call site of `pi-custom-footer` — hard to diagnose. `routeStatus("", …)`/`routeStatus(undefined as any, …)` (`registry.ts:177`, `183-185`) throws for the same reason, and `routeStatus(key, undefined)` dereferences `options.slot` on `undefined`.

Fix: coerce/validate in `registry.update` (`typeof patch.statusKey === "string" ? … : existing.statusKey`), guard `routeStatus`'s `route` argument, and wrap every bus handler body in `try/catch` that logs via `ctx.ui.notify` once.

### M2. Id collision + preserved `seq` lets a stale disposer remove *another* plugin's item
`src/registry.ts:78-79` and `src/registry.ts:110-115`.

`register()` upserts by id and keeps the original `seq`; the disposer unregisters when `current.seq === seq`. So: plugin A registers `{id:"speed", …}`; plugin B registers `{id:"speed", …}` (upsert, same `seq`); later A unmounts/refreshes and calls its old disposer → `current.seq === seq` is true → **B's registration is deleted**. Ids are a single global namespace (`registry.ts:68`) with no namespacing requirement anywhere in `README.md`, so collisions are likely (`"speed"`, `"status"`, `"ctx"`).

Fix: bump a monotonic `generation` on every `register` and compare that in the disposer; additionally namespace ids (`owner:id`) or reject a re-register from a different `source` with a warning.

### M3. `custom-footer:ready` hands out the live `FooterRegistry`, including `clear()`
`src/index.ts:141-143` (`pi.events.emit(CUSTOM_FOOTER_EVENTS.ready, registry)`), `src/registry.ts:201-206` (`clear()`), `src/registry.ts:194-198` (`getItems()`/`get(id)` return internal object references).

Any listener can call `payload.clear()` and wipe every other plugin's items, or mutate a returned `ResolvedFooterItem` (`item.visible = false`, `item.render = …`) — mutation changes rendered output without `notify()`, so the footer won't even repaint until the next unrelated render. Neither behaviour is in the interface contract.

Fix: emit `getCustomFooterApi()` (the `CustomFooterApi` interface, which has no `clear`), and return frozen copies (`Object.freeze({...item})`) from `getItems()`/`get`.

### M4. Third-party text can inject non-SGR terminal control sequences into a shared line
`src/layout.ts:24-32` (`ANSI_CSI_PATTERN`, `sanitizeSingleLine`).

`sanitizeSingleLine` only replaces `\r`, `\n`, `\t`. Everything else from `ctx.ui.setStatus()` / `render()` / `text` is emitted verbatim, and `hasAnsi` only recognises SGR (`ESC[…m`), so OSC sequences are invisible to the "preserve ANSI" logic yet still reach the terminal. Concrete failure: a plugin status containing `\x1b]0;pwned\x07` (sets the window title) or `\x1b]52;c;<base64>\x07` (writes the clipboard) or `\x1b[?25l` (hides the cursor) corrupts the shared TUI. It's the same exposure native Pi has for its own statuses, but this extension is by design a *multiplexer* for arbitrary third-party strings, and a single item's unterminated SGR also bleeds colour into the neighbouring items and into Pi's reset boundary (`tui.md:28`).

Fix: strip everything except SGR in `sanitizeSingleLine` (e.g. `text.replace(/\x1b\](?:[^\x07\x1b]*)(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, "")`), or at minimum document the trust boundary in the README.

### M5. `~` abbreviation is broken on Windows when `HOME` is POSIX-style
`src/index.ts:254` (`homeDir: process.env.HOME || process.env.USERPROFILE`) and `src/layout.ts:42-50`.

Under Git Bash/MSYS, `HOME=/c/Users/alice` while `ctx.cwd` is `C:\…`. `formatCwd` does `relative(resolve("/c/Users/alice"), resolve("C:\\repo"))`, gets an absolute path back, and therefore never abbreviates — the top line always shows the full path. Note `config.ts:10` already imports `homedir` from `node:os`, so the codebase is inconsistent about this. (The sibling-prefix guard at `layout.ts:45-47` is otherwise correct, and the test at `test/layout.test.ts:68-75` only covers `sep`-native paths.)

Fix: `homeDir: homedir()` (Node returns the correct native home on all platforms), optionally falling back to the env vars for containers where `HOME` is intentionally remapped.

### M6. `/custom-footer unroute` cannot remove project-level routes but reports success
`src/index.ts:383-396`.

`unroute` loads **only** the user config (`loadCustomFooterConfig({ configDirName })`, no `cwd` — so `projectConfigPath` is `undefined`, `config.ts:225-228`), deletes the key, saves the user file, then calls `reloadConfig(ctx)` which *does* read the project file. If the route came from `<cwd>/.pi/custom-footer.json`, the user sees `Removed route for 'X'` and the route is still active. Same asymmetry for `route`: it can only persist user-level routes, yet the message doesn't say so (README:130 claims it "持久化保存" without qualification).

Fix: after saving, re-check the effective config and report `removed from user config; still set in <project path>`; or support a `--project` scope flag / edit the project file when the route is defined there.

### M7. Event-bus registrations emitted before `pi-custom-footer` loads are silently dropped; the discovery protocol is undocumented
`src/index.ts:145-178`, `src/registry.ts:12-20`, README:60-113.

Only `registerFooterItem()` (mode 3) queues pre-load registrations (`registry.ts:264-290`). A plugin using mode 2 and emitting `custom-footer:register` from its own factory (exactly the shape of the README:73-86 "static/pushed text" example) loses the registration whenever Pi loads `pi-custom-footer` after that plugin — no error, no retry. `CUSTOM_FOOTER_EVENTS.discover`/`requestRender` exist for exactly this but appear nowhere in `README.md`, and mode 3's example (README:99-107) discards the disposer returned by `api.register(...)`, so nothing ever unregisters on shutdown.

Fix: document `discover` (emit it once from a plugin factory; answer = `ready`) and the "always register from `ready` **or** `session_start`" rule at the top of the integration section; update the mode-3 snippet to keep and call the disposer.

### M8. `enabled` is never persisted, and a `toggle` is silently lost on `/new`, `/resume`, `/reload`
`src/index.ts:120-122`, `src/index.ts:323-333`, `src/index.ts:422-428`.

`footerEnabled` starts from config on every *new extension instance*, and `sessionOverrideEnabled` is in-memory only. `/new`, `/resume`, `/fork` and `/reload` all create a new instance (docs `extensions.md:512, 529, 1565`), so a user who ran `/custom-footer toggle` (off) gets the custom footer back after any of these. `/custom-footer reload` deliberately resets the override (`index.ts:423`), which is at least consistent — but none of this is stated in the README, and there is no `/custom-footer off|on` that writes `enabled` to disk.

Fix: either persist `enabled` on toggle (and say so), or document the session-scoped behaviour explicitly and add `toggle --persist`.

### M9. `dispose()` unconditionally clears the shared render handle
`src/index.ts:213` (`requestFooterRender = undefined;` inside `dispose`), set at `src/index.ts:203`.

If a new footer component is created (e.g. `applyFooterState` from a command, or Pi recreating the component) before the old component's `dispose()` runs, the old `dispose` nulls the handle that the *new* footer installed, after which `model_select`/`session_compact`/`registry.onChange` render requests are no-ops until the next full re-render. No leak, but a "footer stops updating" symptom that is very hard to diagnose.

Fix: capture the handle (`const handle = () => tui.requestRender(); requestFooterRender = handle;`) and only clear it in `dispose` when `requestFooterRender === handle`.

---

## [LOW]

- **`seenStatusKeys` grows forever** — `src/index.ts:129, 236-238`: every key ever observed (across sessions/plugins, including plugins that have since cleared their status) accumulates and is printed by `/custom-footer status` (`index.ts:104-106`), so the report lists keys that no longer exist. Prune keys absent from the current map, or snapshot only the current keys.
- **`update()` cannot clear `text` or `render`** — `src/registry.ts:138-139`: `patch.text !== undefined` / `patch.render !== undefined` means `update({id, render: undefined})` is a no-op, so switching an item from dynamic to static (or vice-versa) requires unregister+register. This also loses `seq` and `order`. Use `"render" in patch` / `"text" in patch`.
- **Slot list duplicated 3×** — `src/registry.ts:32` (`VALID_SLOTS`), `src/index.ts:357` (`const validSlots = new Set([...])`), plus the warning strings at `index.ts:65, 354` and `config.ts:110-113`. Export one `FOOTER_SLOTS` and build the help text from it.
- **`applyColor` + `defaultColor` duplicated** — `src/layout.ts:291-292` vs `src/layout.ts:400-401`; extracting `resolveSlotText(item, slot, …)` would keep ANSI/sanitize semantics in one place (they already differ subtly: the registered path sanitizes before colouring, the unclaimed path does the same but defaults `preserveAnsi` to `true` (`layout.ts:398`) vs `item.preserveAnsi` default `true` in the registry (`registry.ts:93`) — fine today, easy to drift).
- **`builtIn.thinking` is ignored when `builtIn.model` is false** — `src/layout.ts:498-507`: thinking is nested inside `if (config.builtIn.model)`, so `{model:false, thinking:true}` yields nothing, unlike `cwd`/`gitBranch`, which are handled independently at `layout.ts:424-433`. Document or decouple.
- **Visible-but-hidden items still claim their status key** — `src/layout.ts:360-366`: `claimedStatusKeys` is populated before the visibility/hidden check at `layout.ts:368`, so `register({id, statusKey:"k", visible:false})` removes `k` from the bottom status line instead of falling back to unmanaged rendering. Intentional? Document it.
- **Config path ignores the SDK's `agentDir`** — `src/config.ts:70-84` only honours `PI_CODING_AGENT_DIR` or `~/.pi/agent`, but `configuration.md:9` says the agent dir can also be set via the SDK's `agentDir` option. An embedder using the SDK writes its footer config into the wrong place (and `ctx` exposes no agent dir, so at minimum this needs a documented limitation / env fallback).
- **Project config is read without a trust check** — `src/config.ts:220-251` reads `<cwd>/.pi/custom-footer.json` regardless of project trust, whereas `extensions.md:1199-1203` recommends `ctx.isProjectTrusted()` before honouring project-local config. Impact is cosmetic today (slot/route choices), but it's a policy inconsistency and cheap to fix in `reloadConfig`.
- **`/custom-footer route` param validation is partial** — `src/index.ts:345-366`: only `slot` and `order` are settable, while the config loader supports `color`/`prefix`/`suffix`/`preserveAnsi` (`config.ts:157-186`). Fine, but the help text (`index.ts:65`) implies the full route model.
- **Status-report inaccuracy** — `src/index.ts:92-98`: `route.slot ?? config.defaultStatusSlot` prints the *default* slot for a route that only sets `order`, which reads as if the slot were explicitly configured; and `index.ts:107-109` always prints `Project config: <path>` even when the file does not exist (`config.ts:225-228` sets it whenever `cwd` is known).
- **`main`/`exports` point at `.ts` sources with no `types` conditions** — `package.json:7-14`: fine for Pi (jiti), but a plain `npm`/`tsc` consumer importing `pi-custom-footer` needs `allowImportingTsExtensions` in *their* tsconfig. Also missing `license`, `repository`, `devDependencies`, and the `files`/`exports` pair would ship nothing if a `dist` build were ever added.
- **Duplication with `pi-token-speed`** — `formatTokens`/`formatCwd`/`wrapStatsParts`/`buildStatsLines`/`computeSessionStats` are near-verbatim copies of `token-speed.ts:62-193`. That's the point of the extraction, but nothing keeps them in sync; if token-speed keeps its own footer (it calls `ctx.ui.setFooter()` from `session_start`, `token-speed.ts:473`), **co-installing both is still last-writer-wins and is not documented anywhere in the README** — the README's premise ("无需互相覆盖 setFooter", README:3-9) is only true for plugins that *drop* their own footer. Add an explicit "do not run pi-token-speed's footer alongside this" note (or detect `output-speed` and warn).
- **`splitCommandArgs` cannot handle quoted keys** — `src/index.ts:52-58`: `route "my key" stats` splits into 3 tokens. Minor, but status keys with spaces exist in the wild.
- **`sanitizeSingleLine` collapses intentional spacing and trims** — `src/layout.ts:30-32`: a plugin rendering `"  ●  "` loses its padding; `\t` becomes a space rather than 4 columns. Document the normalization so plugins don't format for spacing.

---

# Missing tests / verification recommendations

**Unit (pure modules — cheapest, highest value):**
1. `layout.ts`: `wrapStatsParts` directly (empty parts, part == width, part == width+1, part containing ANSI, CJK/emoji via real `visibleWidth`), `buildStatsLines` at widths `0,1,2,3,5,10,20` with `right` longer than width and `parts=[]`, and a `visibleWidth(line) <= width` invariant assertion for every produced line in every test.
2. `layout.ts`: `sanitizeSingleLine` (CR/LF/TAB, OSC, unterminated SGR), `hasAnsi` (SGR vs OSC vs `\x1b[1;38;5;208m`), `applyColor` (auto + plain → slot default, auto + ANSI → preserved, `preserveAnsi:false` → re-wrapped, unknown color token → no throw).
3. `layout.ts`: `computeSessionStats` with a **branched** fixture and with `getBranch()`-style input once H2 is fixed; also entries with `usage: undefined`, non-finite/string numbers, and empty `cost`.
4. `layout.ts`: `renderFooterLines` with `visible:false`, `slot:"hidden"` (registered and configured), two items claiming the same `statusKey`, `prefix`/`suffix` only, `builtIn` all-false, `width: 0`, `homeDir: undefined`, and `model: undefined`.
5. `registry.ts`: `update` with non-string `statusKey`/`source`/`order` (should not throw — M1), `update` clearing `render` (L2), disposer/`seq` collision between two plugins (M2), `unregisterSource` during iteration, `routeStatus` with a string/object/`undefined` route, `drainPending` with `{id:""}`/`null`/`42` entries, and `getItems()` immutability (M3).
6. `config.ts`: invalid JSON → warnings + **no** destructive save (C1), `PI_CODING_AGENT_DIR` and `homeDir`/`configDirName` resolution (`resolveUserConfigPath`/`resolveProjectConfigPath` are currently untested), `enabled:false` from project only, `statusRoutes` with `__proto__`/`constructor`, non-object `statusRoutes`/`builtIn`, unknown `builtIn` key, and route-object-shallow-merge semantics (project `{slot}` over user `{order,color}`).

**Integration (the gap that matters most):**
7. Build a `createMockPiHarness` like `pi-codex-compact/test/extension-integration.test.ts:64-100` (handlers map, commands map, `footerData` stub with `getGitBranch/getExtensionStatuses/getAvailableProviderCount/onBranchChange`, fake `ctx.sessionManager/models`). Then assert: `session_start` installs exactly one footer; `render(width)` output for a known status map; `model_select`/`thinking_level_select`/`session_info_changed` call `tui.requestRender`; `session_compact`/`session_tree` invalidate the stats cache; `session_shutdown` calls `dispose`, restores `setFooter(undefined)`, removes the global symbol, and unsubscribes the bus; toggling off does **not** call `setFooter(undefined)` when we never installed (H3); each command's file I/O against a tmpdir `PI_CODING_AGENT_DIR` (C1, M6).
8. Load-order matrix: (a) plugin-registers-then-footer-loads via `registerFooterItem`, (b) plugin emits `custom-footer:register` before the footer loads (document the expected loss — M7), (c) `custom-footer:discover` handshake, (d) `/reload` twice — verifies that `pi.events` listeners and the pending queue do not accumulate stale handlers (the code defensively checks whether `pi.events.on` returns an unsubscriber at `index.ts:133-139`; that contract should be verified against the real host and pinned by a test).
9. Terminal smoke test in a real TUI at widths 40/60/80/120/200, in a CJK-containing session, with `HOME` set to a POSIX path on Windows (M5), and with a plugin that throws inside `render()` and one that returns a bad color (H4) — the footer must survive all three.

**Tooling:**
10. Add `typescript` + `@types/node` as devDependencies, a `typecheck: tsc --noEmit` script, and make `check` run both; keep `node --check` only as a fast syntax pre-pass.
11. Add a `CODEOWNERS`-style note (or at least a comment) that `layout.ts` mirrors `pi-token-speed`, plus a golden-output fixture shared with it so drift shows up as a test failure.
