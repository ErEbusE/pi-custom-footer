# pi-custom-footer

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-custom-footer?label=license&color=blue)](./LICENSE)

面向 Pi Coding Agent 的可扩展自定义页脚（Custom Footer）扩展。

完整复刻并增强 Pi 原生页脚（工作目录、Git 分支、会话名称、Token 与缓存统计、扩展 `pi.appendUsage()` 用量、缓存命中率 `CH`、费用与 `(sub)` 订阅标识、上下文占用、模型与思考等级），并将**内置字段、插件注册项与原生 `ctx.ui.setStatus()`** 统一纳入同一套「行 + 左右侧 + `order`」管线，无需多个扩展争抢 `ctx.ui.setFooter()`。

```text
~/vibe-coding/pi-custom-footer (main) • design-review
↑12.4k ↓3.8k R9.2k CH74.2% $0.042 18.5%/200k (auto)           (anthropic) claude-sonnet-4 • high
⚡64.2tok/s Avg58.0tok/s                                                     TTFT320ms AvgTTFT410ms
```

> 默认呈现与 Pi 原生两行页脚一致；上述第三行为自定义命名行（如配合 [pi-token-speed](https://github.com/ErEbusE/pi-token-speed) 分项模式）的示例。

---

## 核心特性

- **统一排版管线**：13 个内置项、第三方注册项与原生 `setStatus` 共享同一套命名行、左右侧与 `order` 排序模型，完全向后兼容原有四槽（`top` / `stats` / `right` / `status`）。
- **窄屏自适应保护**：优先保持左侧统计项完整不拆碎；窄屏下对内置 `model` / `thinking` 自动保底（必要时单独右对齐），对 `cwd` / `gitBranch` 智能压缩，并支持 `truncate: false` 原子项（不截断数值与单位）。
- **所见即所得 TUI 配置**：`/custom-footer ui` 实时预览，支持同侧混排调序、跨行/侧移动、独立开关（保留原位置记忆）以及项目级配置保护。
- **三种插件接入方式**：原生 `ctx.ui.setStatus`（零耦合）、`pi.events` 事件总线（零依赖，推荐）、进程内 SDK（动态渲染与原位 `replaces` 替换）。
- **终端安全清洗**：默认保留合法 SGR ANSI 颜色，自动剥离换行符及 OSC / 光标控制等非安全转义序列。

> **与其他页脚扩展共存：** Pi 的 `ctx.ui.setFooter()` 采用后调用覆盖策略。使用本扩展时，建议关闭其他扩展自带的 `setFooter()`，改通过 `setStatus()` 或本扩展接口接入。

---

## 安装与快速开始

**环境要求：** Node.js `>= 22.19.0`，Pi Coding Agent（推荐 `>= 1.8.0`；实时模型/思考等级同步适配 `1.10.0+`）

```sh
# 从 GitHub 安装（推荐）
pi install https://github.com/ErEbusE/pi-custom-footer

# 或在本地克隆后试用 / 安装
pi -e .
pi install .
```

安装或更新后，在运行中的 Pi 会话执行 `/reload` 即可生效。运行 `/custom-footer ui` 可立即打开交互式布局面板。

---

## 布局模型：默认四槽与命名行

每个页脚项由「所在行 `row` + 左右侧 `side` + 排序权重 `order`（升序）」决定，显示开关 `enabled` 与位置相互独立。原有 4 个插槽名称作为别名直接生效，旧配置与 v1 插件无需改动：

| 默认行 | 默认 `order` | 默认 `overflow` | 左侧别名 (`slot`) | 右侧别名 (`slot`) | 默认内置项（`order`） |
| :--- | :---: | :---: | :--- | :--- | :--- |
| `top` | `10` | `clip` | `top` | `top.right` | 左：`cwd`(10)、`gitBranch`(20)、`sessionName`(30) |
| `stats` | `20` | `wrap` | `stats` | `right` | 左：`input`(10)、`output`(20)、`cacheRead`(30)、`cacheWrite`(40)、`cacheHitRate`(50)、`cost`(60)、`context`(70)<br>右：`provider`(10)、`model`(20)、`thinking`(30) |
| `status` | `30` | `clip` | `status` | `status.right` | 无（默认承接未单独配置的 `setStatus` 项，默认色 `auto`，其余槽默认色 `dim`） |

### 命名行与窄屏规则

- **行声明与顺序**：行名支持字母、数字、`_`、`-`（保留键除外）。在 `rows` 中配置 `{ order?, overflow?: "clip" | "wrap" }`；引用未声明的行自动创建默认行（`order: 100, overflow: "clip"`）。同 `order` 按行名排序，空行不占高度。
- **位置优先级**：`place: { row, side }` 可用于 `builtIn`、`items`、注册、更新与 `routeStatus`。同一层同时给出 `slot` 和 `place` 时 `place` 优先；跨层覆盖（如项目配置覆盖全局配置）时位置整体替换，不会残留旧别名。
- **上下文自适应**：`thinking` 仅在同侧且位于 `model` 后时加 `• `；`sessionName` 仅在 `top` 且前面有内容时加 `• `；`provider` 在任一行右侧空间不足时优先隐藏，在左侧直接展示。
- **窄屏排版策略**：
  - 左右均有内容时至少保留 2 列间距；右侧放不下时先省略 `provider`，再裁切普通标签；`truncate: false` 的项放不下则整体省略，不拆断单位。
  - `wrap` 行按完整项换行，仅单项超出整宽时才折行；当右侧包含内置 `model` / `thinking` 且末行余量不足时，先尝试将末尾完整左项移至下一行与模型并排，仍不足时模型区单独右对齐。
  - `clip` 行将左侧裁为单行；遇到 `cwd` / `gitBranch` 且右侧有 `model` / `thinking` 时会为模型区预留预算，优先保留目录尾（`…/dir`）与分支前缀（`(feat/…)`）。

---

## 命令与 TUI 配置

所有命令均通过 `/custom-footer` 触发，并支持子命令自动补全：

| 命令 | 说明 |
| :--- | :--- |
| `/custom-footer` 或 `toggle` | 当前会话临时开关自定义页脚（关闭后恢复 Pi 原生页脚；持久化请改配置 `enabled`） |
| `/custom-footer ui`（或 `config`） | 打开交互式 TUI 面板，实时预览并调整布局 |
| `/custom-footer status` | 查看开关状态、默认槽位、生效行（`Effective rows`）、各项覆盖、活跃 `setStatus` 键及配置警告 |
| `/custom-footer reload` | 重新加载全局与项目级 `custom-footer.json` 并刷新页脚 |
| `/custom-footer help` | 显示帮助信息 |

### TUI 面板快捷键（`/custom-footer ui`）

```text
↑/↓ move • ←/→ reorder • +/- slot • Space toggle • r reset • Enter save • Esc cancel
```

- **`↑ / ↓`**（`k` / `j`、`PageUp` / `PageDown`）：在所有可见行/侧分组间移动（分组标题显示行 `order` 与 `overflow`）。
- **`← / →`**（`h` / `l`、`Shift+↑/↓`）：在当前侧内调序，内置项与扩展项可直接混排（选中 `defaultStatusSlot` 时循环切换默认值）。
- **`- / +`**（`=`、`[` / `]`）：在可用行与侧之间移动选中项；在 `defaultStatusSlot` 上可在 4 槽与 `hidden` 间循环。
- **`Space`**：开关 `[ON]` / `[OFF]`（保留当前位置与顺序）。
- **`r`**：重置用户层的布局字段（`enabled` / `slot` / `place` / `order`），保留 JSON 声明的 `rows`、样式字段（如 `color`、`truncate`）及受信任项目配置。
- **`Enter` / `Esc`**（`q`）：保存改动到用户全局配置，或取消并还原预览。

> **提示：** 面板本身不创建行，新增行请在 JSON 中声明并 `/custom-footer reload`。若希望空的 `top.right` / `status.right` 也出现在切换列表中，可声明 `"rows": { "top": {}, "status": {} }`；项目配置固定的行、位置与排序不会在保存时写回用户全局文件。

---

## 配置文件参考

配置文件按以下优先级合并（`rows` 按行名合并，项位置 `slot`/`place` 原子替换，其余字段按项合并）：

1. **用户全局**：`~/.pi/agent/custom-footer.json`（优先遵循 `--agent-dir` 与 `$PI_CODING_AGENT_DIR`，支持 `~`）
2. **项目局部**：`<cwd>/.pi/custom-footer.json`（仅在受信任项目 `ctx.isProjectTrusted()` 下加载）

### 示例：自定义命名行 + 内置/扩展项调整

只需写入偏离默认值的配置（下方 `performance` 行示例配合 [pi-token-speed](https://github.com/ErEbusE/pi-token-speed) 的 `/token-speed split` 使用）：

```json
{
  "enabled": true,
  "defaultStatusSlot": "status",
  "rows": {
    "performance": { "order": 25, "overflow": "wrap" }
  },
  "builtIn": {
    "cost": { "slot": "top", "order": 40 },
    "cacheWrite": { "enabled": false }
  },
  "items": {
    "pi-token-speed:rate.live": { "place": { "row": "performance", "side": "left" }, "order": 10 },
    "pi-token-speed:rate.avg": { "place": { "row": "performance", "side": "left" }, "order": 20 },
    "pi-token-speed:ttft": { "place": { "row": "performance", "side": "right" }, "order": 10 },
    "pi-token-speed:ttft.avg": { "place": { "row": "performance", "side": "right" }, "order": 20, "enabled": false },
    "build-status": { "slot": "stats", "order": 55, "truncate": false, "prefix": "[", "suffix": "]" }
  }
}
```

### 顶层配置项

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否默认启用自定义页脚 |
| `defaultStatusSlot` | `FooterSlot` | `"status"` | 未被认领的 `setStatus` 默认槽位（`"top" \| "stats" \| "right" \| "status" \| "hidden"`） |
| `rows` | `Record<string, FooterRowConfig>` | `{}` | 自定义或覆写行属性 `{ order?: number, overflow?: "clip" \| "wrap" }` |
| `builtIn` | `Partial<Record<BuiltInTag, SlotItemConfig>>` | `{}` | 按内置项 tag 覆盖 `{ enabled?, slot?, place?, order? }` |
| `items` | `Record<string, FooterItemConfig>` | `{}` | 按注册项 `id` 或原生 `statusKey` 覆盖 `{ enabled?, slot?, place?, order?, truncate?, color?, preserveAnsi?, prefix?, suffix?, replaces? }` |

---

## 插件接入指南

### 方式一：原生 `ctx.ui.setStatus`（零耦合）

扩展照常调用 `ctx.ui.setStatus(key, text)` 即可，用户可通过 `/custom-footer ui` 或 `custom-footer.json` 的 `items` 自由安排位置与样式。

### 方式二：`pi.events` 事件总线（零依赖，推荐）

无需在 `package.json` 添加依赖；搭配 `statusKey` 使用时，未安装 `pi-custom-footer` 的环境会自动回退到 Pi 原生状态行：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const registerWithFooter = () => {
    pi.events.emit("custom-footer:register", {
      id: "my-plugin:metrics",
      statusKey: "my-plugin", // 自动绑定 ctx.ui.setStatus("my-plugin", ...)
      slot: "stats",          // 或 place: { row: "performance", side: "left" }
      order: 100,             // 同侧升序混排（内置 stats 为 10..70）
      color: "auto",
      source: "my-plugin",
    });
  };

  pi.events.on("custom-footer:ready", registerWithFooter);
  pi.events.emit("custom-footer:discover", undefined);
  pi.on("session_start", registerWithFooter);

  // 后续直接调用 ctx.ui.setStatus("my-plugin", "⚡ ready") 即可触发更新
}
```

也可直接推送静态/动态文本并更新或注销：

```ts
pi.events.emit("custom-footer:register", {
  id: "git-sync",
  slot: "right",
  order: 5,
  text: "● syncing",
  color: "warning",
  source: "my-git-plugin",
});
pi.events.emit("custom-footer:update", { id: "git-sync", text: "✓ synced", color: "success" });
pi.events.emit("custom-footer:unregister", { id: "git-sync" });       // 按 id 注销
pi.events.emit("custom-footer:unregister", { source: "my-git-plugin" }); // 按 source 批量注销
```

| 事件 (`CUSTOM_FOOTER_EVENTS`) | 负载 | 说明 |
| :--- | :--- | :--- |
| `custom-footer:register` | `FooterItemRegistration` | 注册或覆盖更新（upsert）页脚项 |
| `custom-footer:update` | `FooterItemUpdate` | 局部更新已注册项并触发重绘 |
| `custom-footer:unregister` | `string \| { id } \| { source }` | 按 `id` 或 `source` 注销 |
| `custom-footer:request-render` | `undefined` | 主动请求重绘（适合共享快照的 `render` 项） |
| `custom-footer:discover` | `undefined` | 请求重新广播 `custom-footer:ready` |
| `custom-footer:ready` | `CustomFooterApi` | 页脚就绪或响应 `discover` 时广播 |

> **多指标插件建议：** 若插件需提供多个可独立布局/开关的指标，请分别注册独立 `id`、共用同一个 `source`，在各自 `render()` 中读取同一份采集快照（不要用单个项返回数组来代替多项）；如需保留原生回退，只调用一次 `setStatus` 并仅由其中一个项绑定 `statusKey`。

### 方式三：进程内 SDK 与动态渲染（`registerFooterItem` / Symbol API）

需要读取 `FooterRenderContext`（`sessionStats`、`contextUsage`、`gitBranch`、`theme`、`width` 等）实时计算时使用，无视扩展加载顺序：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFooterItem } from "pi-custom-footer";

export default function (pi: ExtensionAPI) {
  const dispose = registerFooterItem({
    id: "my-plugin:token-ratio",
    slot: "stats",
    order: 120,
    source: "my-plugin",
    render(ctx) {
      const { input, output } = ctx.sessionStats;
      return input && output ? ctx.theme.fg("accent", `ratio:${(output / input).toFixed(2)}`) : undefined;
    },
  });
  pi.on("session_shutdown", () => dispose());
}
```

若不希望引入包依赖，可在 `session_start` 或 `custom-footer:ready` 后读取 `globalThis[Symbol.for("pi-custom-footer.api.v1")]` 获取 `CustomFooterApi`（含 `routeStatus(statusKey, route)` 等方法）。

### `FooterItemRegistration` 字段速查

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | **必填** | 唯一标识（重复注册执行 upsert 并保留原序号） |
| `slot` | `FooterSlot` | 锚点槽或 `"stats"` | `"top" \| "stats" \| "right" \| "status" \| "hidden"` |
| `place` | `FooterPlace` | `undefined` | `{ row: string, side: "left" \| "right" }`，优先于 `slot` |
| `order` | `number` | `100` | 同侧排序权重（越小越靠前） |
| `statusKey` | `string` | `undefined` | 绑定的 `ctx.ui.setStatus(key, text)` 键名 |
| `truncate` | `boolean` | `true` | 右侧空间不足时是否允许裁切；数值+单位不可分时设 `false` |
| `text` | `string` | `undefined` | 静态文本，或 `statusKey` 无值时的回退文本 |
| `render` | `(ctx: FooterRenderContext) => string \| string[] \| undefined \| null` | `undefined` | 每帧调用一次的动态渲染回调 |
| `color` | `FooterColor` | `"auto"` | 主题前景色（`"auto" \| "dim" \| "muted" \| "text" \| "accent" \| "success" \| "warning" \| "error"` 或任意主题色名） |
| `preserveAnsi` | `boolean` | `true` | 保留已有 SGR ANSI 样式，不重复包裹 `color` |
| `prefix` / `suffix` | `string` | `""` | 仅在内容非空时附加的前/后缀 |
| `visible` | `boolean` | `true` | 临时开关显示而不注销 |
| `replaces` | `BuiltInTag \| BuiltInTag[]` | `undefined` | 非空时原位替换内置项（未指定位置时自动跟随首个锚点），为空时回退原生项 |
| `source` | `string` | `undefined` | 所属插件标识，用于诊断及 `unregisterSource` 批量清理 |

---

## 开发与测试

纯逻辑模块与 Pi 运行时解耦，无需安装第三方依赖，直接用 Node.js 内置测试运行器验证：

```sh
npm test       # 运行单元测试
npm run check  # 检查 TypeScript 语法与模块结构
```

```text
src/
├── types.ts     # 零运行时依赖的 TypeScript 类型契约
├── api.ts       # 公共 SDK 导出入口
├── registry.ts  # 跨插件注册表、默认表、待处理队列与 globalThis Symbol 桥接
├── config.ts    # 全局/项目配置加载、行/位合并、校验与原子持久化
├── layout.ts    # 用量聚合、ANSI 清洗、命名行排版与窄屏保底引擎
├── tui.ts       # 按行与左右侧分组的所见即所得 TUI 配置面板
└── index.ts     # Pi 扩展主入口（事件总线、setFooter 生命周期与 /custom-footer 命令）
```
