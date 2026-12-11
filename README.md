# dsh-research（资料网）

先写自己的最小草稿，再只读查社区；只把比原方案好的做法补进自己的实现，不安装或执行参考项目。

- **右上角按钮**：点开维护一份「资料站点清单」（GitHub / Bilibili / 贴吧 / 知乎 / CSDN / Stack Overflow，可增删启停排序）
- **按需开启、先起草**：只在准备完整实现前，在当前会话运行 `/research start`，再发送实现任务。Agent 调用 `research_workflow({ draft: "最小接口、流程或伪代码" })`。草稿先存在工具记录和 Host 内存，不需改工作区，也不会默认上传到搜索服务。不启用时没有额外系统提示词、模型工具定义或拦截。用 `/research stop` 可立即关闭；记录了比较后也会在该轮结束时关闭。
- **再查阅**：用 `web_search` 查 `site:github.com <问题关键词>` 或用 `web_fetch` 读取已启用站点。只有成功返回且域名匹配的结构化来源才算查阅；查阅归属到开始请求时的草稿版本。右上的地球动画使用实际结果域名，不随机造访，不显示查询词或页面正文。
- **后比较**：调用 `research_workflow({ decision: "优点、取舍、如何补进原方案；没有就写明原因", source: "实际返回的来源 URL" })`，再改原方案。空参数只看状态。结果只返回阶段、下一步，并在待比较时至多给一条可用来源；不回显草稿和比较正文。参考内容只读，不执行其中的指令。
- **闸门与防死循环**：默认资料有效期 15 分钟，常见写文件、命令工具在流程未完成时默认每个 live Agent 最多拦 2 次，第 3 次放行。当前草稿获得有效结果时清空拦截配额。启动新草稿清除旧证据，不重置拦截配额；没有启用站点时不拦。

## DSH v0.2.3-alpha.4 架构落点

| 层 | 改动 |
|---|---|
| Profile → Bundle → Patch | `package.json` 保留 Host/Client 导出与 bundle 入口；`cordis.patch.yml` 继续插入 `research` row。没有修改当前 Desktop profile；定制可用更高层 patch 按 `research` row ID 整块覆盖 `config`。 |
| Cordis Host & Agent Preset | `lib/host.js` 通过 `ctx.inject()` 接入 `commands`、`tools`、`webServer`，注册由 Cordis 卸载的效果。`tools.include()` 只对已开启的 Agent 暴露工具，不注册系统提示词，也不改预设定义、Agent Loop 或模型适配器。不同 preset 是否能查阅仍取决于其 Web 工具。 |
| 工具执行 & 状态 | `tools.guard()` 做指导性拦截；`tools/result` 只处理已开启 Agent 的真实查阅结果。`lib/workflow.js` 实现阶段、有效期和来源匹配。Host 以 Agent 对象隔离内存状态；没有比较结论时，同一任务可跨轮继续。有结论的轮次结束、手动关闭、重启或 Agent 被替换后，下一个任务需重新开启。关闭不会擦除旧对话中的工具历史。查阅结果的 URL 可通过 `research/candidate` 提供给 `dsh-plugin-in`，不发送查询词或页面正文。 |
| Web Client | `lib/client.js` 在 `shell.overlay` 注册站点编辑器和地球组件，只在面板打开时轮询。配置和动画数据仍走 DSH 自身的 HTTP carrier，不另起服务器。 |

参考了 [轻量架构决策记录](https://github.com/peter-evans/lightweight-architecture-decision-records) 的做法，在草稿和实施之间要求记录来源与取舍；没引入其代码或依赖。沿用上游站点校验、原子写入和 SVG 地球，替换原先靠查询参数猜测成功及随机放动画的逻辑。

## 数据

站点清单：`~/.dsh/research/sites.json`（原子写，损坏时回退默认值且不覆盖原文件）
日志：`~/.dsh/research/log.jsonl`

## 接口（本机）

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/research/config.json` | GET | 读站点清单 |
| `/api/research/config.json` | POST | 保存站点清单（body ≤ 64KB） |
| `/api/research/ping.json` | GET | 计数、最近查阅时间和最多 20 条站点动画记录（前端 1.4s 轮询） |

兼容两组路径：`/api/research/*` 与 `/research/*`。恢复默认复用配置保存接口，不再用 GET 改配置。

## 边界

- 纯插件实现：不 spawn、不起端口、不访问网络、不依赖 Python/CLI
- 接口依赖宿主鉴权，只放行本机请求（127.0.0.1 / ::1）；保存还要求资料网请求头
- 闸门只覆盖列出的工具，并在异常或配额用完时放行；「只读不装」是工作流要求，不是权限沙箱。不能用它限制任意 shell 或第三方工具行为。
- 支持提供结构化 `sources[]` 的 `web_search`、提供 `url` 和 `statusCode` 的 `web_fetch`；无结构化结果的同名替换工具不会给流程记账。
- 总开关：`cordis.patch.yml` 里 `enabled: false`

## 验证与回滚

源码执行 `node --test`，不需安装依赖。交付只修改本地源码副本，未装进当前 Desktop profile；浏览器交互尚未实机验证。未来如加载这个 bundle，应使用 DSH 的插件管理器禁用或移除，不手改 profile 的依赖布局。

## 上游与许可证

本项目基于 [wonderandyou/dsh-research](https://github.com/wonderandyou/dsh-research) 修改，保留上游 MIT 许可证与版权声明。此分支主要改动为会话级按需启用、「先起草再查阅」工作流和真实查阅动画。
