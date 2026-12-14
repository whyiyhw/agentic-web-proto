# OPC Fleet Studio · agentic-web 最小合规原型

一人公司（OPC）的 agent 舰队控制台：排队任务 → 推进状态 → 提交演示派工，全程在**访客浏览器里**由 agent 网络完成，无后端。这是 [Cognizant Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/) 的参赛原型与测试田。

## 运行

```bash
node /path/to/agentify-website/scripts/serve_site.mjs . --port 8080
# 打开 http://127.0.0.1:8080/ ，在 AI model settings 里填入你的 BYOK key，即可对话
```

## 合规要点（MVP Profile 0.3）

- `agent-manifest.json` + `opc_fleet_console.network.json` + `links.json`（源文件 `opc_fleet_console.hocon`，用官方 build_network.mjs 构建）
- runtime/ 为官方指定的 nsdeploy 浏览器运行时改版（ES modules，复制不改）
- 4 个网站动作：`get_fleet_state`（读）/ `queue_task`（写）/ `set_task_status`（写，带版本检查）/ `submit_demo_job`（不可逆，浏览器先确认）
- LLM：默认由站点付费（`publisher_funded`）：代理 `fleet-llm.whyiyhw.com`（`proxy/worker.js`）转发到 DeepSeek `deepseek-flash`，有全局每日上限；访客自带 key 时走 BYOK（Otari 托管路由）
- 无跨站伙伴（peer_policy: closed），prompts 全公开（规范要求网络文件可公开读）

## 结构

官方 [agentify-website skill](https://github.com/cognizant-ai-labs/agentic-web/tree/main/skills/agentify-website) 与 [pizza 示例](https://github.com/cognizant-ai-labs/agentic-web/tree/main/examples/marrow_point_pizza_agentified) 的等价改造：pizza 的「菜单/购物车/下单」→ OPC 的「舰队花名册/任务队列/演示派工」。
