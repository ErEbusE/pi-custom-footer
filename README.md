# pi-custom-footer

面向 Pi Coding Agent 的可扩展自定义页脚（Custom Footer）扩展。

`pi-custom-footer` 完整复刻并增强了 Pi 原生页脚布局（支持工作目录、Git 分支、会话名称、Token 与缓存统计、缓存命中率 `CH`、费用、上下文占用百分比及模型/思考等级展示），同时提供统一的插槽（Slot）与跨插件挂载机制，让任意 Pi 扩展都能将状态信息直接内联到页脚的指定区域，而无需争抢 `ctx.ui.setFooter()`。

---

## 核心特性

- **原生布局复刻与增强**：保留 Pi 原生两行/三行页脚体验，支持窄终端下的统计项智能换行与右侧模型信息自适应避让。
- **多插槽挂载模型**：支持将状态项挂载到 `stats`（统计行内联）、`right`（统计行右侧）、`top`（顶部路径行）、`status`（底部独立扩展状态行）或 `hidden`（隐藏）。
- **三种插件接入方式**：
  1. **零代码路由**：直接通过命令或配置文件，将任意现有插件的 `ctx.ui.setStatus(key, text)` 路由到内联插槽。
  2. **零依赖事件总线**：通过 Pi 原生 `pi.events` 发送事件，无需在插件 `package.json` 中添加依赖。
  3. **进程内 SDK / 动态渲染**：通过 `registerFooterItem()` 或全局 Symbol API 注册基于 `FooterRenderContext` 的动态渲染函数（无视扩展加载顺序）。
- **细粒度显示控制**：支持通过全局与项目级 `custom-footer.json` 按需开关任意内置字段（如 `cacheHitRate`、`cost`、`provider`、`thinking` 等）。
- **终端安全清洗**：默认保留合法的 SGR ANSI 颜色序列，自动过滤换行符及 OSC / 光标控制等非安全终端转义序列。

> **与其他页脚扩展共存说明：**
> Pi 的 `ctx.ui.setFooter()` 采用后调用覆盖策略。若同时安装了其他自行调用 `ctx.ui.setFooter()` 的扩展，后加载的一方会覆盖前者。建议在使用 `pi-custom-footer` 时关闭其他扩展自带的 `setFooter()`，改用 `ctx.ui.setStatus()` 或本扩展提供的接口接入。

---

## 布局与插槽模型

```text
~/project (main) • my-session [top 插槽]
[stats 插槽 (<0)] ↑12.4k ↓3.1k R45k W8.2k CH84.6% $0.042 28.5%/200k (auto) [stats 插槽 (>=0)]   [right 插槽 (<0)] (anthropic) claude-sonnet-4 • high [right 插槽 (>=0)]
[status 插槽 / 默认未路由的 ctx.ui.setStatus 扩展状态项]
```

| 插槽 (`FooterSlot`) | 显示位置 | 排序基准 | 纯文本默认配色 |
| :--- | :--- | :--- | :--- |
| `top` | 第一行（`cwd (branch) • sessionName` 右侧） | 按 `order` 升序排列 | `dim` |
| `stats` | 第二行左侧统计区（随内置统计项自动换行） | `order < 0` 在内置统计前，`order >= 0` 在内置统计后 | `dim` |
| `right` | 统计区最后一行右侧（模型名称与思考等级旁） | `order < 0` 在模型信息前，`order >= 0` 在模型信息后 | `dim` |
| `status` | 最底部独立扩展状态行（Pi 原生默认行为） | 按 `order` 升序排列 | `auto`（保持原样） |
| `hidden` | 不渲染该状态项 | — | — |

---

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

## 快速上手：管理现有插件状态

任何已经调用 Pi 原生 `ctx.ui.setStatus(key, text)` 的扩展，无需修改任何代码即可通过斜杠命令内联到统计行：

```text
# 打开交互式 TUI 配置面板（实时预览：开关内置项、调整顺序、切换插件插槽）
/custom-footer ui

# 查看当前所有已注册项、路由规则与活跃的 setStatus key
/custom-footer status

# 将指定 setStatus key 路由到 stats 统计行（可选指定排序权重 order）
/custom-footer route build-status stats 100
/custom-footer route git-sync right -10

# 一键将所有未单独配置路由的 setStatus 状态自动内联到 stats 行
/custom-footer promote on

# 取消指定 key 的自定义路由
/custom-footer unroute build-status

# 查看全部子命令与用法
/custom-footer help
```

---

## 插件接入指南

如果你是 Pi 扩展开发者，可以通过以下三种方式之一与 `pi-custom-footer` 集成。

### 方式一：原生 `ctx.ui.setStatus`（零耦合，最高兼容性）

扩展仅需照常调用 Pi 原生 `ctx.ui.setStatus(key, text)`。用户可通过 `/custom-footer route <key> <slot>` 或 `custom-footer.json` 的 `statusRoutes` 自行决定该状态显示在 `stats`、`right`、`top` 还是 `status`。

### 方式二：`pi.events` 事件总线（零依赖，推荐）

扩展无需在 `package.json` 中依赖 `pi-custom-footer`，直接通过 `pi.events` 声明插槽位置。建议同时搭配 `statusKey` 与原生 `ctx.ui.setStatus()` 使用——这样即使在未安装 `pi-custom-footer` 的环境中，也能自动回退到 Pi 原生底部状态行：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const registerWithFooter = () => {
    pi.events.emit("custom-footer:register", {
      id: "my-plugin:metrics",
      statusKey: "my-plugin", // 自动绑定 ctx.ui.setStatus("my-plugin", ...) 的内容
      slot: "stats",          // "stats" | "right" | "top" | "status" | "hidden"
      order: 100,             // < 0 排在内置统计前，>= 0 排在内置统计后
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
  order: 10,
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
  order: 80,
  prefix: "[",
  suffix: "]",
});
```

#### `FooterItemRegistration` 字段参考

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `string` | **必填** | 页脚项唯一标识（重复注册同 `id` 会执行 upsert 并保留原顺序序号） |
| `slot` | `FooterSlot` | `"stats"` | 目标插槽：`"stats" \| "right" \| "top" \| "status" \| "hidden"` |
| `statusKey` | `string` | `undefined` | 绑定的 `ctx.ui.setStatus(key, text)` 键名 |
| `order` | `number` | `100` | 插槽内排序权重（数值越小越靠前） |
| `text` | `string` | `undefined` | 静态文本或回退文本（当未提供 `render` 且 `statusKey` 无值时使用） |
| `render` | `(ctx: FooterRenderContext) => string \| string[] \| undefined \| null` | `undefined` | 每次页脚渲染时调用的动态渲染函数 |
| `color` | `FooterColor` | `"auto"` | 主题前景色（`"auto" \| "dim" \| "muted" \| "text" \| "accent" \| "success" \| "warning" \| "error"`） |
| `preserveAnsi` | `boolean` | `true` | 当文本已含 SGR ANSI 样式时是否保留原样式而不重新包裹 `color` |
| `prefix` | `string` | `""` | 仅在内容非空时附加在前面的前缀 |
| `suffix` | `string` | `""` | 仅在内容非空时附加在后面的后缀 |
| `visible` | `boolean` | `true` | 是否显示（设为 `false` 可在不注销的情况下临时隐藏） |
| `replaces` | `BuiltInTag \| BuiltInTag[]` | `undefined` | 声明在输出非空时原位替换内置页脚项（未显式指定 `slot` 时自动继承首个被替换 tag 所在插槽；输出为空时自动回退显示原生项） |
| `source` | `string` | `undefined` | 所属插件标识，便于诊断及通过 `unregisterSource(source)` 批量清理 |

**内置页脚 Tag (`BuiltInTag` / `BUILT_IN_TAGS`)：**
- 顶部行（`top`）：`cwd`、`gitBranch`、`sessionName`
- 统计区（`stats`）：`input`、`output`、`cacheRead`、`cacheWrite`、`cacheHitRate`、`cost`、`context`
- 右侧区（`right`）：`provider`、`model`、`thinking`

```ts
// 示例：同时替换原生输入/输出用量，在原位渲染自定义摘要
pi.events.emit("custom-footer:register", {
  id: "my-plugin:io",
  statusKey: "my-io",
  replaces: ["input", "output"],
});
```

---

## 命令参考

所有命令均通过 `/custom-footer` 触发：

| 命令 | 说明 |
| :--- | :--- |
| `/custom-footer` 或 `/custom-footer toggle` | 在当前会话内临时开启/关闭自定义页脚（关闭后恢复 Pi 内置页脚；持久化开关请修改配置文件的 `enabled`） |
| `/custom-footer ui`（或 `config`） | 打开交互式 TUI 配置面板：实时预览并开关内置项、调整 `builtInOrder` 顺序、切换插件插槽与 `order`，`Enter` 保存、`Esc` 取消还原 |
| `/custom-footer status` | 显示当前启用状态、默认插槽、已注册页脚项、编程式路由、配置文件路由、当前观察到的 `setStatus` keys 及配置路径/警告 |
| `/custom-footer route <key> <stats\|right\|top\|status\|hidden> [order]` | 将指定的 `setStatus` key 路由到目标插槽，并持久化保存到**用户全局配置** |
| `/custom-footer unroute <key>` | 从用户全局配置中移除指定 `setStatus` key 的路由规则 |
| `/custom-footer promote [on\|off]` | 开启或关闭“将所有未配置路由的 `setStatus` 状态自动内联到 `stats` 统计行”（持久化修改用户全局配置的 `defaultStatusSlot`） |
| `/custom-footer reload` | 重新加载全局与项目级 `custom-footer.json` 配置文件并刷新页脚 |
| `/custom-footer help` | 显示命令帮助信息 |

---

## 配置文件参考

`pi-custom-footer` 支持**用户全局配置**与**项目级配置**。项目级配置会按字段合并并覆盖全局配置：

1. **用户全局配置**：`~/.pi/agent/custom-footer.json`（若设置了环境变量 `$PI_CODING_AGENT_DIR`，则为 `$PI_CODING_AGENT_DIR/custom-footer.json`）
2. **项目级配置**：`<cwd>/.pi/custom-footer.json`

### 完整配置示例

```json
{
  "enabled": true,
  "defaultStatusSlot": "status",
  "statusRoutes": {
    "build-status": {
      "slot": "stats",
      "order": 100,
      "color": "auto",
      "preserveAnsi": true
    },
    "git-sync": {
      "slot": "right",
      "order": -10,
      "prefix": "[",
      "suffix": "]"
    },
    "noisy-plugin": "hidden"
  },
  "builtIn": {
    "cwd": true,
    "gitBranch": true,
    "sessionName": true,
    "input": true,
    "output": true,
    "cacheRead": true,
    "cacheWrite": true,
    "cacheHitRate": true,
    "cost": true,
    "context": true,
    "model": true,
    "provider": true,
    "thinking": true
  },
  "builtInOrder": [
    "cwd", "gitBranch", "sessionName",
    "input", "output", "cacheRead", "cacheWrite", "cacheHitRate", "cost", "context",
    "provider", "model", "thinking"
  ]
}
```

### 配置项说明

- `enabled` (`boolean`, 默认 `true`)：是否默认启用自定义页脚。
- `defaultStatusSlot` (`FooterSlot`, 默认 `"status"`)：未被任何注册项或路由规则认领的 `ctx.ui.setStatus(key, text)` 默认放入哪个插槽（执行 `/custom-footer promote on` 会将其设为 `"stats"`）。
- `statusRoutes` (`Record<string, FooterSlot | StatusRouteConfig>`)：按 `setStatus` 的 `key` 配置目标插槽与样式覆盖（支持简写字符串如 `"stats"`，或包含 `slot`、`order`、`color`、`preserveAnsi`、`prefix`、`suffix` 的对象）。
- `builtIn` (`BuiltInFooterFlags`)：控制内置页脚元素是否显示：
  - 顶部行：`cwd`（工作目录）、`gitBranch`（Git 分支）、`sessionName`（会话名称）
  - 统计区：`input`（`↑` 输入 Token）、`output`（`↓` 输出 Token）、`cacheRead`（`R` 缓存读取）、`cacheWrite`（`W` 缓存写入）、`cacheHitRate`（`CH` 最新一轮助手响应缓存命中率）、`cost`（`$` 会话累计费用）、`context`（上下文窗口占用比例与 `(auto)` 标记）
  - 右侧区：`model`（模型 ID）、`provider`（存在多个可用 Provider 且宽度足够时显示 `(<provider>)`）、`thinking`（推理模型的思考等级）
- `builtInOrder` (`BuiltInTag[]`)：自定义内置项在各自区域（`top` / `stats` / `right`）内的显示顺序，也可通过 `/custom-footer ui` 交互调整。

---

## 开发与测试

本仓库将纯逻辑模块（类型契约、注册表、配置解析、布局计算）与 Pi 运行时解耦，可直接使用 Node.js 内置测试运行器执行单元测试与语法检查：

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
├── registry.ts  # 跨插件注册表、待处理队列与 globalThis Symbol 桥接
├── config.ts    # 全局/项目配置加载、校验与原子化持久化写入
├── layout.ts    # 会话统计聚合、ANSI 清洗、智能换行与插槽排版引擎
├── tui.ts       # 交互式 TUI 配置面板与实时预览控制器
└── index.ts     # Pi 扩展主入口（事件监听、setFooter 生命周期与 /custom-footer 命令）
```
