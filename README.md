# pi-custom-footer

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-custom-footer?label=license&color=blue)](./LICENSE)

面向 Pi Coding Agent 的可扩展自定义页脚（Custom Footer）扩展。

`pi-custom-footer` 完整复刻并增强了 Pi 原生页脚布局（支持工作目录、Git 分支、会话名称、Token 与缓存统计、扩展 `pi.appendUsage()` 用量计入、缓存命中率 `CH`、费用及 `(sub)` 订阅标识、上下文占用百分比及模型/思考等级展示），同时将**内置字段、插件注册项与原生 `ctx.ui.setStatus` 状态项**统一纳入同一套插槽（Slot）与 `order` 排序管线，让所有页脚元素都能自由跨插槽移动、混排与按需开关，而无需争抢 `ctx.ui.setFooter()`。

---

## 核心特性

- **全要素统一插槽与排序模型**：13 个内置字段、第三方注册项（`registerFooterItem` / `pi.events`）与原生 `ctx.ui.setStatus()` 项共享同一套行、侧与 `order` 排序管线，兼容 `slot`（`top` / `stats` / `right` / `status`），支持任意跨插槽移动与同槽混排。
- **上下文自适应原生排版**：默认呈现与 Pi 原生页脚一致；内置项跨槽移动后自动适配同槽上下文（如 `thinking` 仅在同槽且位于 `model` 之后时添加 `• `，`sessionName` 仅在 `top` 且前面有内容时添加 `• `，`provider` 在任一行右侧动态避让，在左侧直接展示）。
- **所见即所得 TUI 配置面板**：通过 `/custom-footer ui` 按 `top` / `stats` / `right` / `status` 和自定义行的左右位置实时分组预览，支持 `←/→` 同槽混排调序、`+/-` 跨槽移动、`Space` 独立开关（保留槽位记忆）。
- **三种插件接入方式**：
  1. **原生 `ctx.ui.setStatus(key, text)`**：零代码耦合，通过 `/custom-footer ui` 或 `custom-footer.json` 的 `items` 自由配置槽位、顺序与样式。
  2. **零依赖事件总线**：通过 Pi 原生 `pi.events` 发送事件，无需在插件 `package.json` 中添加依赖。
  3. **进程内 SDK / 动态渲染**：通过 `registerFooterItem()` 或全局 Symbol API 注册基于 `FooterRenderContext` 的动态渲染函数（无视扩展加载顺序），并支持 `replaces` 原位跟随替换。
- **终端安全清洗**：默认保留合法的 SGR ANSI 颜色序列，自动过滤换行符及 OSC / 光标控制等非安全终端转义序列。

> **与其他页脚扩展共存说明：**
> Pi 的 `ctx.ui.setFooter()` 采用后调用覆盖策略。若同时安装了其他自行调用 `ctx.ui.setFooter()` 的扩展，后加载的一方会覆盖前者。建议在使用 `pi-custom-footer` 时关闭其他扩展自带的 `setFooter()`，改用 `ctx.ui.setStatus()` 或本扩展提供的接口接入。

---

## 布局与统一插槽模型

```text
[top 插槽: 默认 cwd(10) gitBranch(20) sessionName(30)]
[stats 插槽: 默认 input(10) output(20) cacheRead(30) cacheWrite(40) cacheHitRate(50) cost(60) context(70)]   [right 插槽: 默认 provider(10) model(20) thinking(30)]
[status 插槽: 默认承载未单独配置的 ctx.ui.setStatus 扩展状态项]
```

| 可见插槽 (`VisibleFooterSlot`) | 显示位置 | 默认内置项（及默认 `order`） | 纯文本默认配色 |
| :--- | :--- | :--- | :--- |
| `top` | 第一行（超出宽度自动截断） | `cwd`(10)、`gitBranch`(20)、`sessionName`(30) | `dim` |
| `stats` | 第二行左侧统计区（窄终端智能换行） | `input`(10)、`output`(20)、`cacheRead`(30)、`cacheWrite`(40)、`cacheHitRate`(50)、`cost`(60)、`context`(70) | `dim` |
| `right` | 统计区最后一行右侧（自适应避让） | `provider`(10)、`model`(20)、`thinking`(30) | `dim` |
| `status` | 最底部独立状态行（超出宽度自动截断） | 无（默认承接未单独配置的 `setStatus` 项） | `auto`（保持原样） |

- **可见性与槽位正交**：每个项通过 `enabled: boolean` 控制显示/隐藏，通过 `slot` 指定原有插槽或用 `place` 指定行及左右侧；临时关闭某项不会丢失它原本的槽位与顺序。
- **统一 `order` 混排**：同一插槽内的所有内置项与扩展项按 `order` 升序排列（数值越小越靠前）。例如将插件设为 `slot: "stats", order: 55` 即可精准插入 `cacheHitRate`(50) 与 `cost`(60) 之间；设为负数（如 `-10`）则排在所有默认内置项之前。
- **`defaultStatusSlot`**：除 4 个可见插槽外，还额外支持 `"hidden"`（默认隐藏未单独配置的 `setStatus` 状态项）。

---

### 命名行与左右侧

旧配置和 v1 注册接口可直接使用，无需重写文件。四个旧插槽分别是 `top.left`、`stats.left`、`stats.right`、`status.left` 的别名。三行默认顺序为 10、20、30；`stats` 默认允许左侧换行，另两行默认截断。每行的左右侧独立按 `order` 排序。

例如把一个插件的四个显示项放在同一行、分居两侧，并默认关闭平均 TTFT：

```json
{
  "rows": {
    "performance": { "order": 25, "overflow": "wrap" }
  },
  "items": {
    "pi-token-speed:rate.live": { "place": { "row": "performance", "side": "left" }, "order": 10 },
    "pi-token-speed:rate.avg": { "place": { "row": "performance", "side": "left" }, "order": 20 },
    "pi-token-speed:ttft": { "place": { "row": "performance", "side": "right" }, "order": 10 },
    "pi-token-speed:ttft.avg": { "place": { "row": "performance", "side": "right" }, "order": 20, "enabled": false }
  }
}
```

这些 ID 需由支持分项模式的 `pi-token-speed` 注册（`/token-speed split`）。配置本身不会创建数据或占用空行。其他插件可用同一方式分别注册多个 ID、共用一个 `source`，让每个 `render` 只读取一次采集得到的共享快照。不要返回四个字符串组成的数组来代替四个注册项：它仍是一个整体。若还需原生回退，保留一次 `setStatus`，只由一个注册项绑定该 `statusKey`。

- 行名由英文字母、数字、下划线、连字符组成，保留键除外。引用未声明的行会自动创建默认行（`order: 100`、`overflow: "clip"`）；同序行按名称排列，空行不输出。
- `clip` 将左侧截成一行，`wrap` 优先按完整项换行，只有自身比整行更宽的项才拆开。左右都有内容时至少留两列。右侧通常只用末行余量，空间不足先去掉内置 provider，再裁普通标签；显式 `truncate: false` 的项放不下就省略，不截掉数值单位。
- 对右侧内置 `model` / `thinking` 保底：`wrap` 行先尝试把末尾的完整左项移到下一行与模型并排，仍放不下时模型区单独右对齐，不拆碎左项；其他右侧项目不会自己触发换行。`clip` 行遇到长路径或分支会预算给模型区，尽量保留目录尾、分支前缀和思考等级。极窄下模型名可缩写。
- `place` 可用于 `builtIn`、`items`、注册、更新及 `routeStatus`；同一层指定两者时 `place` 优先。高优先级的 `slot` 或 `place` 会整体取代低优先级的位置；`enabled` 与位置独立。
- 在 JSON 中创建行、设置行序及溢出策略。运行 `/custom-footer reload` 后，`/custom-footer ui` 可在这些行的左右侧之间移动、调序、开关各项。要让空的 `top.right` 或 `status.right` 也参与切换，可声明 `"rows": { "top": {}, "status": {} }`。没有新配置时保留原来的四槽切换顺序。面板显示行序和溢出策略，重置仅清除用户文件里的位置、顺序和显示开关，不删除 JSON 声明的行或样式。项目固定的行、位置和排序在面板中不会写回全局；要改它们请编辑项目配置。

## 安装与快速开始

**环境要求：** Node.js `>= 22.19.0`

- **单次加载试用：**
  ```sh
  pi -e .
  ```
- **持久化安装：**
  ```sh
  pi install .
  ```

安装或更新后，可在 Pi 会话中执行 `/reload` 立即生效。

---

## 快速上手与 TUI 配置

运行 `/custom-footer ui` 打开交互式配置面板（实时预览页脚效果）：

```text
↑/↓ move • ←/→ reorder • +/- slot • Space toggle • r reset • Enter save • Esc cancel
```

- **↑ / ↓**（或 `k` / `j`、`PageUp` / `PageDown`）：在 4 个槽位分组间移动光标（自动跳过分组标题）。
- **← / →**（或 `h` / `l`、`Shift+↑/↓`）：在当前插槽内左移/右移选中项，内置项与扩展项可直接混排互换位置（选中 `defaultStatusSlot` 时也会顺手循环切换默认槽位）。
- **- / +**（也支持 `=`、`[` / `]`）：将当前选中的内置项或扩展项在可用的行与侧之间移动（光标自动跟随，并追加至目标槽末尾）；选中 `defaultStatusSlot` 时在 5 个值（含 `hidden`）间循环。
- **Space**：开关当前项的 `[ON]` / `[OFF]`（保留当前槽位与顺序）。
- **r**：恢复默认配置。
- **Enter / Esc**（或 `q`）：保存配置到用户全局 `custom-footer.json`，或取消并还原实时预览。

---

## 插件接入指南

如果你是 Pi 扩展开发者，可以通过以下三种方式之一与 `pi-custom-footer` 集成。

### 方式一：原生 `ctx.ui.setStatus`（零耦合，最高兼容性）

扩展仅需照常调用 Pi 原生 `ctx.ui.setStatus(key, text)`。用户可通过 `/custom-footer ui` 或 `custom-footer.json` 的 `items` 自行决定该状态显示在哪一行、哪一侧及具体顺序。

### 方式二：`pi.events` 事件总线（零依赖，推荐）

扩展无需在 `package.json` 中依赖 `pi-custom-footer`，直接通过 `pi.events` 声明插槽位置。建议同时搭配 `statusKey` 与原生 `ctx.ui.setStatus()` 使用——这样即使在未安装 `pi-custom-footer` 的环境中，也能自动回退到 Pi 原生底部状态行：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const registerWithFooter = () => {
    pi.events.emit("custom-footer:register", {
      id: "my-plugin:metrics",
      statusKey: "my-plugin", // 自动绑定 ctx.ui.setStatus("my-plugin", ...) 的内容
      slot: "stats",          // "top" | "stats" | "right" | "status" | "hidden"
      order: 100,             // 同槽内按 order 升序混排（内置默认 10..70）
      color: "auto",          // "auto" 保留已有 SGR ANSI 颜色，纯文本则回退为插槽默认色 (dim)
      source: "my-plugin",
    });
  };

  // 监听 ready 事件并发起 discover，兼容任意扩展加载顺序
  pi.events.on("custom-footer:ready", registerWithFooter);
  pi.events.emit("custom-footer:discover");
  pi.on("session_start", registerWithFooter);

  // 后续在业务逻辑中照常调用原生 setStatus 即可自动触发页脚更新：
  // ctx.ui.setStatus("my-plugin", "⚡ ready");
}
```

如果不使用 `ctx.ui.setStatus`，也可以直接通过事件推送和更新文本：

```ts
// 注册静态或推送式页脚项
pi.events.emit("custom-footer:register", {
  id: "git-sync",
  slot: "right",
  order: 5,
  text: "● syncing",
  color: "warning",
  source: "my-git-plugin",
});

// 动态更新字段并触发页脚重绘
pi.events.emit("custom-footer:update", {
  id: "git-sync",
  text: "✓ synced",
  color: "success",
});

// 按 id 注销
pi.events.emit("custom-footer:unregister", { id: "git-sync" });
// 或按 source 批量注销
pi.events.emit("custom-footer:unregister", { source: "my-git-plugin" });
```

**支持的事件列表 (`CUSTOM_FOOTER_EVENTS`)：**

| 事件名 | 负载 (Payload) | 说明 |
| :--- | :--- | :--- |
| `custom-footer:register` | `FooterItemRegistration` | 注册或覆盖更新（upsert）页脚项 |
| `custom-footer:update` | `FooterItemUpdate` | 局部更新已注册页脚项的字段并触发重绘 |
| `custom-footer:unregister` | `string \| { id: string } \| { source: string }` | 按 `id` 移除单个项，或按 `source` 批量移除 |
| `custom-footer:request-render` | `undefined` | 主动请求页脚重新渲染 |
| `custom-footer:discover` | `undefined` | 请求 `pi-custom-footer` 重新广播 `custom-footer:ready` |
| `custom-footer:ready` | `CustomFooterApi` | `pi-custom-footer` 就绪或响应 `discover` 时广播 |

### 方式三：进程内 SDK 与动态渲染回调 (`registerFooterItem`)

当扩展需要在每次渲染时根据实时上下文（如 `sessionStats`、`contextUsage`、`gitBranch`、`theme`、`width`）动态计算输出内容时，可使用 `registerFooterItem()`：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFooterItem } from "pi-custom-footer";

export default function (pi: ExtensionAPI) {
  // 无视扩展加载顺序：若 pi-custom-footer 尚未加载，会自动进入全局待处理队列并在加载后立即生效
  const dispose = registerFooterItem({
    id: "my-plugin:token-ratio",
    slot: "stats",
    order: 120,
    source: "my-plugin",
    render(ctx) {
      const { input, output } = ctx.sessionStats;
      if (!input || !output) return undefined;
      return ctx.theme.fg("accent", `ratio:${(output / input).toFixed(2)}`);
    },
  });

  pi.on("session_shutdown", () => {
    dispose();
  });
}
```

如果不希望导入 `pi-custom-footer` 包，也可以在 `session_start` 或 `custom-footer:ready` 之后通过全局 Symbol 获取 `CustomFooterApi` 实例：

```ts
import type { CustomFooterApi } from "pi-custom-footer";

const api = (globalThis as Record<PropertyKey, unknown>)[
  Symbol.for("pi-custom-footer.api.v1")
] as CustomFooterApi | undefined;

const unroute = api?.routeStatus("my-status-key", {
  slot: "stats",
  order: 55,
  prefix: "[",
  suffix: "]",
});
```

#### `FooterItemRegistration` 字段参考

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | **必填** | 页脚项唯一标识（重复注册同 `id` 会执行 upsert 并保留原顺序序号） |
| `slot` | `FooterSlot` | `replaces` 锚点生效槽或 `"stats"` | 目标插槽：`"top" \| "stats" \| "right" \| "status" \| "hidden"` |
| `statusKey` | `string` | `undefined` | 绑定的 `ctx.ui.setStatus(key, text)` 键名 |
| `place` | `FooterPlace` | `undefined` | 命名位置，例：`{ row: "performance", side: "right" }`，优先于 `slot` |
| `truncate` | `boolean` | `true` | 右侧空间不足时是否允许裁切；数值和单位不可分时设为 `false` |
| `order` | `number` | `100` | 插槽内排序权重（数值越小越靠前） |
| `text` | `string` | `undefined` | 静态文本或回退文本（当未提供 `render` 且 `statusKey` 无值时使用） |
| `render` | `(ctx: FooterRenderContext) => string \| string[] \| undefined \| null` | `undefined` | 每次页脚渲染时调用的动态渲染函数 |
| `color` | `FooterColor` | `"auto"` | 主题前景色（`"auto" \| "dim" \| "muted" \| "text" \| "accent" \| "success" \| "warning" \| "error"`） |
| `preserveAnsi` | `boolean` | `true` | 当文本已含 SGR ANSI 样式时是否保留原样式而不重新包裹 `color` |
| `prefix` | `string` | `""` | 仅在内容非空时附加在前面的前缀 |
| `suffix` | `string` | `""` | 仅在内容非空时附加在后面的后缀 |
| `visible` | `boolean` | `true` | 是否显示（设为 `false` 可在不注销的情况下临时隐藏） |
| `replaces` | `BuiltInTag \| BuiltInTag[]` | `undefined` | 在输出非空时原位替换内置项；未显式指定 `slot` 或 `place` 时自动**跟随**首个被替换 tag 当前生效的插槽与位置；输出为空时自动回退显示原生项 |
| `source` | `string` | `undefined` | 所属插件标识，便于诊断及通过 `unregisterSource(source)` 批量清理 |

**内置页脚 Tag (`BuiltInTag` / `BUILT_IN_TAGS`)：**
- 默认 `top`：`cwd`(10)、`gitBranch`(20)、`sessionName`(30)
- 默认 `stats`：`input`(10)、`output`(20)、`cacheRead`(30)、`cacheWrite`(40)、`cacheHitRate`(50)、`cost`(60)、`context`(70)
- 默认 `right`：`provider`(10)、`model`(20)、`thinking`(30)

```ts
// 示例：同时替换原生输入/输出用量，在原位（并跟随 input 跨槽移动）渲染自定义摘要
pi.events.emit("custom-footer:register", {
  id: "my-plugin:io",
  statusKey: "my-io",
  replaces: ["input", "output"],
});
```

---

## 命令参考

所有命令均通过 `/custom-footer` 触发（布局、插槽与排序修改统一收口到交互式 TUI 面板和 `custom-footer.json`）：

| 命令 | 说明 |
| :--- | :--- |
| `/custom-footer` 或 `/custom-footer toggle` | 在当前会话内临时开启/关闭自定义页脚（关闭后恢复 Pi 内置页脚；持久化开关请修改配置文件的 `enabled`） |
| `/custom-footer ui`（或 `config`） | 打开交互式 TUI 配置面板：实时预览并跨槽移动内置项与扩展项、同槽混排调序、开关显示，`Enter` 保存、`Esc` 取消还原 |
| `/custom-footer status` | 显示当前启用状态、默认插槽、内置项覆盖、已注册页脚项、编程式路由、配置文件覆盖、当前观察到的 `setStatus` keys 及配置路径/警告 |
| `/custom-footer reload` | 重新加载全局与项目级 `custom-footer.json` 配置文件并刷新页脚 |
| `/custom-footer help` | 显示命令帮助信息 |

---

## 配置文件参考

`pi-custom-footer` 支持**用户全局配置**与**项目级配置**。项目级配置会按字段浅合并并覆盖全局配置：

1. **用户全局配置**：`~/.pi/agent/custom-footer.json`（优先遵循 Pi 的 `--agent-dir` 与 `$PI_CODING_AGENT_DIR`，并支持 `~` 路径展开）
2. **项目级配置**：`<cwd>/.pi/custom-footer.json`（仅在受信任项目 `ctx.isProjectTrusted()` 下加载）

### 配置示例

只需记录偏离默认值的项，配置文件保持极简：

```json
{
  "enabled": true,
  "defaultStatusSlot": "status",
  "builtIn": {
    "cost": {
      "slot": "top",
      "order": 40
    },
    "cacheWrite": {
      "enabled": false
    }
  },
  "items": {
    "build-status": {
      "slot": "stats",
      "order": 55,
      "color": "auto",
      "preserveAnsi": true
    },
    "git-sync": {
      "slot": "right",
      "order": 5,
      "prefix": "[",
      "suffix": "]"
    },
    "noisy-plugin": {
      "enabled": false
    }
  }
}
```

### 配置项说明

- `enabled` (`boolean`, 默认 `true`)：是否默认启用自定义页脚。
- `defaultStatusSlot` (`FooterSlot`, 默认 `"status"`)：未被任何注册项或 `items` 覆盖认领的 `ctx.ui.setStatus(key, text)` 默认放入哪个插槽（支持 `"top" | "stats" | "right" | "status" | "hidden"`）。
- `rows` (`Record<string, FooterRowConfig>`)：按行名覆盖 `{ order?, overflow? }`，详见上方“命名行与左右侧”。
- `builtIn` (`Partial<Record<BuiltInTag, SlotItemConfig>>`)：按内置项 tag 覆盖 `{ enabled?, slot?, place?, order? }`，其中 `slot` 为可见插槽（`"top" | "stats" | "right" | "status"`）。
- `items` (`Record<string, FooterItemConfig>`)：按注册项 `id` 或原生 `setStatus` 的 `key` 覆盖 `{ enabled?, slot?, place?, order?, truncate?, color?, preserveAnsi?, prefix?, suffix?, replaces? }`。

---

## 开发与测试

本仓库将纯逻辑模块（类型契约、注册表、配置解析、布局计算、TUI 控制器）与 Pi 运行时解耦，可直接使用 Node.js 内置测试运行器执行单元测试与语法检查：

```sh
# 运行单元测试
npm test

# 运行 TypeScript 语法与模块检查
npm run check
```

### 目录结构

```text
src/
├── types.ts     # 零运行时依赖的 TypeScript 类型定义与接口契约
├── api.ts       # 面向外部插件导出的公共 SDK 入口
├── registry.ts  # 跨插件注册表、内置默认表、待处理队列与 globalThis Symbol 桥接
├── config.ts    # 全局/项目配置加载、共享状态解析、校验与原子化持久化写入
├── layout.ts    # 会话统计聚合、ANSI 清洗、统一插槽渲染与智能换行引擎
├── tui.ts       # 按 4 个槽位所见即所得分组的交互式 TUI 配置面板
└── index.ts     # Pi 扩展主入口（事件监听、setFooter 生命周期与 /custom-footer 命令）
```
