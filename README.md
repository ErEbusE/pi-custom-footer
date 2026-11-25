# pi-custom-footer

一个通用的 Pi 自定义页脚（Custom Footer）扩展，复现并增强了 Pi 原生页脚布局（参考 `pi-token-speed` 的内联统计行设计），同时提供标准接口，让其他 Pi 插件能够直接挂载到原生的状态栏 / 统计行（`stats`、`right`、`top`、`status`），而无需互相覆盖 `ctx.ui.setFooter()`。

## 为什么需要它

Pi 的 `ctx.ui.setFooter()` 是独占的，后调用的插件会覆盖前一个插件；而原生 `ctx.ui.setStatus(key, text)` 默认只会把所有插件状态堆在页脚最底部的额外一行。

`pi-custom-footer` 统一接管 `setFooter`，复现完整的 Pi 原生页脚（工作目录、Git 分支、会话名称、Token 用量、`CH` 缓存命中率、费用、上下文占比、模型与思考等级、智能换行与右侧模型对齐），并提供**三种零冲突接入方式**给其他插件使用。

## 安装

- **单次试用：**
  ```sh
  pi -e .
  ```
- **持久化安装：**
  ```sh
  pi install .
  ```

安装或更新后可在 Pi 中执行 `/reload` 生效。

---

## 其他插件如何接入原生 statusline

### 方式一：零代码接入（兼容所有已使用 `ctx.ui.setStatus(key, text)` 的插件）

任何已经调用 `ctx.ui.setStatus("your-key", "...")` 的插件无需修改代码，即可通过配置文件或命令直接内联到统计行：

- 在 Pi 中运行命令：
  ```text
  /custom-footer route output-speed stats 100
  /custom-footer route codex-compact stats 90
  ```
- 或一键将所有未单独配置的 `setStatus` 状态自动内联到统计行：
  ```text
  /custom-footer promote on
  ```

### 方式二：零依赖事件总线接口（推荐，`pi.events`）

插件无需把 `pi-custom-footer` 写进 `package.json` 依赖，直接通过 Pi 原生 `pi.events` 注册即可。插件依然使用 `ctx.ui.setStatus(key, text)` 更新内容——这样在未安装 `pi-custom-footer` 时也能自动回退到 Pi 原生底部状态行，并在 RPC 模式下正常工作：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const registerWithFooter = () => {
    pi.events.emit("custom-footer:register", {
      id: "output-speed",
      statusKey: "output-speed", // 自动读取 ctx.ui.setStatus("output-speed", ...)
      slot: "stats",             // "stats" | "right" | "top" | "status" | "hidden"
      order: 100,                // 排序权重：< 0 放在内置统计前，>= 0 放在内置统计后
      color: "auto",             // "auto" 会保留已有 ANSI 样式，纯文本则使用该区域默认颜色 (dim)
      source: "pi-token-speed",
    });
  };

  // 无论扩展加载顺序如何，都能可靠注册
  pi.events.on("custom-footer:ready", registerWithFooter);
  pi.on("session_start", registerWithFooter);

  // 后续照常使用原生 API 更新内容，Pi 会自动触发重绘
  // ctx.ui.setStatus("output-speed", "⚡42.3tok/s TTFT180ms");
}
```

如果不使用 `ctx.ui.setStatus`，也可以直接推送文本或更新状态：

```ts
// 静态/推送文本方式
pi.events.emit("custom-footer:register", {
  id: "my-badge",
  slot: "right",
  order: 10,
  text: "● sync",
  color: "success",
});

// 后续更新文本并触发页脚重绘
pi.events.emit("custom-footer:update", {
  id: "my-badge",
  text: "✓ synced",
});

// 注销
pi.events.emit("custom-footer:unregister", { id: "my-badge" });
```

### 方式三：进程内全局 API 与动态渲染回调

对于需要在渲染时实时读取上下文数据（如 `gitBranch`、`sessionStats`、`contextUsage`、`theme`）的插件，可以通过共享 Symbol 或包导出访问同步 API：

```ts
// 零依赖获取全局 API（或 import { registerFooterItem } from "pi-custom-footer"）
const api = (globalThis as any)[Symbol.for("pi-custom-footer.api.v1")];
api?.register({
  id: "my-dynamic-item",
  slot: "stats",
  order: 120,
  render(ctx) {
    if (!ctx.sessionStats.output) return undefined;
    return ctx.theme.fg("accent", `out:${ctx.sessionStats.output}`);
  },
});
```

---

## 插槽（Slot）说明

| Slot | 显示位置 | 默认配色（纯文本时） |
|---|---|---|
| `stats` | 第二行统计信息中（随内置统计智能换行） | `dim` |
| `right` | 统计行最后一行右侧（模型名称与思考等级旁） | `dim` |
| `top` | 第一行（`cwd (branch) • sessionName` 后） | `dim` |
| `status` | 最底部独立扩展状态行（Pi 原生默认行为） | 保留原样 |
| `hidden` | 隐藏该状态项 | — |

> 注：如果插件传入的字符串本身已包含 ANSI 颜色代码（且未设置 `preserveAnsi: false`），`color: "auto"` 会完整保留插件自带的主题色。

---

## 命令

- `/custom-footer` 或 `/custom-footer toggle` — 切换启用自定义页脚或恢复 Pi 内置页脚
- `/custom-footer status` — 查看当前已注册项、路由规则及已检测到的 `setStatus` keys
- `/custom-footer route <key> <stats|right|top|status|hidden> [order]` — 将指定 `setStatus` key 路由到目标插槽并持久化保存
- `/custom-footer unroute <key>` — 删除已保存的路由规则
- `/custom-footer promote [on|off]` — 开启或关闭“自动将未注册的 `setStatus` 状态内联到统计行”
- `/custom-footer reload` — 重新加载配置文件
- `/custom-footer help` — 显示命令帮助

---

## 配置文件

支持全局配置与项目级覆盖：
- 全局：`~/.pi/agent/custom-footer.json`（或 `$PI_CODING_AGENT_DIR/custom-footer.json`）
- 项目：`<cwd>/.pi/custom-footer.json`

配置示例：

```json
{
  "enabled": true,
  "defaultStatusSlot": "status",
  "statusRoutes": {
    "output-speed": { "slot": "stats", "order": 100 },
    "codex-compact": { "slot": "stats", "order": 90 }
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
  }
}
```

## 测试与检查

```sh
npm test
npm run check
```
