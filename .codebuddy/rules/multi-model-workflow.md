---
alwaysApply: true
---
# 多模型协作工作流（旗舰设计 → Flash 实现 → Flash 验证）

当用户提出设计想法、新功能或改版需求，或明确说「按工作流来」时，使用 CLI 流水线（主对话只做编排，不要自己代写整套设计/实现）：

脚本：`C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py`（在项目根目录执行；如从别处执行加 `--root <项目根>`）。

1. 设计：`python "C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py" design --idea "<用户想法原文>"`（`custom-local:qwen4-max`，只产出设计文档到 `docs/designs/`）。把结论摘要和待决问题转给用户确认；用户说「直接做」可跳过确认。
2. 实现：`python "C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py" build --design <设计文档路径>`（`custom-local:deepseek-v4.1-flash`）。
3. 验证：`python "C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py" verify --design <设计文档路径>`（同模型）。结论非 PASS / PASS WITH NOTES 时，把验证报告交回 build 重跑，最多 2 轮；仍失败或属设计缺陷则回 design 重新出设计。
4. 或一步闭环：`python "C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py" run --idea "<想法>" --yes`（不加 `--yes` 会在设计后停下等确认）。

模型与 key 统一走 `~/.workbuddy/models.json`（`custom-local:qwen4-max`、`custom-local:deepseek-v4.1-flash`），所有项目共用同一把 key；换模型用 `--model-*` 或环境变量 `MM_DESIGN_MODEL` / `MM_BUILD_MODEL` / `MM_VERIFY_MODEL`。阶段日志在 `.mm_runs/`。若报 `Authentication required` 说明模型 ID 不在自定义模型列表里或 key 失效。

## 本项目约定入口（各阶段先读再动手）
- `README.md`、`docs/项目运行与开发上手说明.md`、`docs/项目架构与实现逻辑分析_v2.36.1.md`
- `UI规范.md`（根目录）与 `docs/界面规范.md`、`docs/FoodIn开发经验总览.md`
- 测试：`docs/E2E测试手册.md` 与仓库根 `_e2e_*.js` / `tools/` 下测试脚本；按设计文档「测试计划」跑相关用例，不擅自跑全量

## 运行状态与卡住处理（2026-12-29 起）
- 实现/验证跑起来后不要干等：若 shell 支持后台运行，就后台跑并每 30～60 秒执行 `python "C:\Users\Administrator\.workbuddy\workflows\mm\mm_workflow.py" status --json`；前台跑也会每 15 秒打印心跳。把当前阶段、已运行时长、最近动作如实转述给用户。
- `status` 的 `state`：`running`（看 activity/recent 了解在干什么）、`stalled`（240s 无新事件被自动终止，退出码 125）、`timeout`（超过阶段总时限，退出码 124）、`done`/`error`。
- `run` 默认对 build/verify 的卡住/超时自动重试 1 次（`--retry-stuck N` 可调）；单跑 `build`/`verify` 遇到退出码 125/124 时，重跑同一命令一次，或加 `--model custom-local:deepseek-v4.1-flash-1214` 等换模型；仍失败把 status 的 activity/recent 与 `.mm_runs/.../*.stream.jsonl` 尾部反馈给用户。
- 状态文件：`.mm_runs/current.json` 指向最近阶段 `<run>/status.json`；原始事件流 `<run>/*.stream.jsonl`；可用环境变量 `MM_IDLE_TIMEOUT`（默认 240s，0 关闭）、`MM_HEARTBEAT`（默认 15s）调整。
