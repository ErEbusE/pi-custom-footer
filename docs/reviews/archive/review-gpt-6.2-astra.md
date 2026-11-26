<!--
Reviewed Commit: 1744d39fa326f645e36d0f5b991fa04bd2506944 (1744d39)
Reviewer Model: d1api/gpt-6.2-astra (via pi --provider magpie --thinking high)
Reviewed Date: 2026-11-26
Status: Archived (baseline review; findings addressed in b3ff3eb)
-->

> **Reviewed Repository State:** `1744d39` (`1744d39fa326f645e36d0f5b991fa04bd2506944`)  
> **Model:** `d1api/gpt-6.2-astra (via pi --provider magpie --thinking high)`  
> **Status:** Archived (baseline findings addressed in `b3ff3eb`)

---
## Executive verdict

**Promising, but not quite ready for dependable cross-plugin use.** The project has a sensible separation between configuration, registry/API, and layout; the layout tests cover several important cases, and the stats wrapping is closely adapted from `pi-token-speed/token-speed.ts`. No critical issue stood out in this static review.

The main risks are in the integration edges: commands can appear to succeed while project config overrides them, a queued registration’s disposer can remove a later replacement, and malformed update events can throw. I reviewed files read-only; I did not run the test suite or modify files.

## Findings

### [CRITICAL]

None identified.

### [HIGH]

None identified.

### [MEDIUM]

- **Project config can silently override `/custom-footer route`, `/unroute`, and `/promote`.**  
  `src/config.ts:233-242` loads user config first and then merges project config over it. But the route and promote commands load and save only user config: `src/index.ts:369-377`, `src/index.ts:389-392`, and `src/index.ts:399-413`.  
  **Scenario:** A project config routes `output-speed` to `status`. Running `/custom-footer route output-speed stats 100` writes the user config, then reloads the project config, which restores the project’s `status` slot. The command reports success although the route remains unchanged. Similarly, `/unroute` cannot remove a project-defined route, and `/promote` can be overridden by a project `defaultStatusSlot`.  
  **Recommendation:** Make command scope explicit and consistent with precedence: either edit the current project config when an overriding project value exists, provide a project-scoped command, or warn that the project config controls the effective value.

- **A disposer for a pre-load registration can unregister a later replacement with the same ID.**  
  `src/registry.ts:281-289` returns a pending-registration disposer that calls `active.unregister(registration.id)` once the API exists. By contrast, the normal registry disposer checks the registration sequence before unregistering (`src/registry.ts:106-110`).  
  **Scenario:** Plugin A queues ID `x` before the footer loads. After it is drained, another registration upserts ID `x`. If A then runs its old disposer, it removes the replacement. This is especially surprising because upsert-by-ID is supported.  
  **Recommendation:** Preserve registration identity across draining, or otherwise make the queued disposer remove only the registration it created—not whichever item currently has that ID.

- **Malformed update events can throw out of the event handler.**  
  `src/index.ts:152-156` validates only the payload ID before passing the payload to `registry.update`. In `src/registry.ts:134-135` and `src/registry.ts:147`, `statusKey` and `source` are used with `.trim()` without runtime type checks.  
  **Scenario:** An event such as `custom-footer:update` with `{ id: "x", statusKey: 7 }` reaches `.trim()` and throws. A bad plugin payload can therefore escape the listener and disrupt event emission.  
  **Recommendation:** Validate update fields at the event boundary or in `FooterRegistry.update`, and isolate listener failures so malformed plugin payloads cannot propagate into the host.

### [LOW]

- **A failing renderer can silently hide its bound native status.**  
  `src/layout.ts:263-273` catches renderer exceptions and omits the item. However, `src/layout.ts:360-368` adds its `statusKey` to `claimedStatusKeys` before evaluating the renderer, so the native status is also excluded from the unclaimed-status path.  
  **Scenario:** A registration binds to a status key and supplies a renderer that throws; the footer remains operational, but the current `ctx.ui.setStatus` text for that key disappears without a diagnostic.  
  **Recommendation:** On renderer failure, fall back to the bound status text when available, or provide a diagnostic while retaining the current safe behavior of isolating the exception.

- **The route command does not reject the reserved key `__proto__`.**  
  The config loader skips reserved keys at `src/config.ts:50-51` and `src/config.ts:129-130`, but `/custom-footer route` assigns directly into `statusRoutes` at `src/index.ts:369-376`.  
  **Scenario:** Routing a `__proto__` status key changes the object’s prototype rather than creating a normal own property, so the route will not persist as expected.  
  **Recommendation:** Reuse the reserved-key validation for command arguments, and reject empty or reserved keys with a clear message.

- **`npm run check` does not perform a TypeScript type check.**  
  `package.json:29-31` defines `check` using `node --check`, while `tsconfig.json` enables strict type checking.  
  **Scenario:** A type error that does not prevent parsing can pass the documented check.  
  **Recommendation:** Add a `tsc --noEmit` check to CI or the package scripts, with the required compiler and type dependencies available in the development environment.

## Missing tests / verification recommendations

The existing tests cover pure config, registry, formatting, and rendering helpers, but I found no tests for `src/index.ts` lifecycle or event wiring. Consider adding tests for:

- Footer installation and cleanup across session start/shutdown, `/new`, `/resume`, `/tree`, `/compact`, and `/reload`.
- Effective command behavior when user and project configs disagree.
- Malformed event payloads, duplicate IDs, and disposal after a queued registration is drained and replaced.
- A renderer exception when the item is bound to a live `statusKey`.
- Cache invalidation across changing session IDs, leaf IDs, compaction, and tree navigation.
- Layout using Pi’s actual TUI width helpers with narrow widths, wide Unicode characters, and varied ANSI sequences. The current layout tests use simplified mock width helpers (`test/layout.test.ts:17-36`).
- Type checking and compatibility against the supported Pi agent and TUI peer package versions.
