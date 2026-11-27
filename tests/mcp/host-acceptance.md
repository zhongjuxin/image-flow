# ZCode 宿主与真实运行验收记录

状态：**历史验收清单**。第一轮真实验收已完成，第二轮、第三轮真实批次结果见 [README §10](../../README.md)；ZCode 图形界面与 Windows 重启验收仍未执行。本文保留当时的检查项和过程记录，不是当前状态的完整说明。

## A. 已完成的自动化前置条件

- 插件清单、MCP 配置和锁定依赖已由 `scripts/validate-project.mjs` 校验。
- 单元、离线集成、故障矩阵、Node 子进程及 MCP 内存传输测试：**133/133 通过，0 跳过**。默认测试并发下一个既有多批次停止用例超时；用 `node --test --test-concurrency=2` 降低测试盘 I/O 竞争后全量通过，该参数不改变插件真实运行并发。
- 第三轮前新增 fake 覆盖：混合 PNG/JPEG 原图按实际 MIME 传输、结果仍为 PNG、源文件哈希变更阻断、方孔锁无目标不生图且恢复不重复、明确无缺陷与不可辨分流、错位说明落盘。第三轮真实批次已完成，结果见 [README §10](../../README.md)；本文件保留第三轮前的 fake 覆盖记录。
- 九类规则、中文白名单、软超限完整执行、可辨性三态及两阶段 prepare/resume 已由 fake 自动化覆盖；这些结果不等同于真实缺陷质量。
- `node scripts/validate-project.mjs` 通过；`npm audit --omit=dev --registry=https://registry.npmjs.org` 报告 0 个漏洞。
- 多批次、独立 Worker、停止、崩溃恢复和控制父进程退出已用 fake 供应商验证。
- 上述结果均不等同于 ZCode 实机或真实 API 验收。

## A2. MCP 协议宿主与新分流 fake 冒烟（已完成）

- MCP 客户端实际调用 `run/status`，fake Worker 完成 1 个批次，规划/生图/审图 attempt 均为 1，进程正常退出。
- 受控场景验证：`pass → ai_pass`，有位置证据的 `WRONG_TARGET` 和 `CONFIRMED_NO_DEFECT → ai_fail`，`DEFECT_TOO_SUBTLE`、`INSTRUCTION_NOT_EXECUTED`、`BORDERLINE` 均进入 `human_review/human_pass`，非法 JSON 按技术失败进入人工复核。
- `ai_fail` 与 `human_review` 的 `_ai-review.md` 均生成，原因码和简短说明正确；`ai_pass` 不生成该文件；内部临时目录已清理。
- 以上结果证明 MCP 协议链路和分流行为，不等同于 ZCode 图形界面的实机验收，也不证明 DeepSeek 的真实判断质量。

## B. ZCode 实机验收（未执行）

| 项目 | 操作 | 通过标准 | 结果 |
| --- | --- | --- | --- |
| 插件加载 | 在 Plugin Management 添加本地插件目录 | 插件被发现且可启用 | 未执行 |
| MCP 发现 | 打开新会话查看 `image-flow` | 服务已连接，工具恰好为 run/status/resume/stop | 未执行 |
| 无密钥失败 | 在没有真实密钥的测试环境调用 run | 外部请求前返回 API_KEY_REQUIRED，无秘密泄漏 | 未执行 |
| fake 启动 | 使用 fake 配置调用 run | 立即返回 batch_id 和 provider_mode=fake | 未执行 |
| 对话框脱离 | 关闭原 Agent 对话框后用新会话查询 | Worker 继续，status 不依赖原会话 | 未执行 |
| 多批次 | 同时运行两个 fake 原图集 | PID、数据库、输出和状态互不影响 | 未执行 |
| 指定停止 | stop 其中一个批次 | 仅目标停止，无新增模型请求，另一批不受影响 | 未执行 |
| 跨会话恢复 | 停止或终止测试进程后 resume | 不重复已分类候选，不重置 attempt | 未执行 |
| 真实配置隔离 | 移除 fake 覆盖 | default 为 https，工具返回 provider_mode=https | 未执行 |

记录验收时的 ZCode 版本、日期、失败现象和相关安全日志。不要记录密钥、完整图片 base64、无关环境变量或私人文件内容。

## C. Windows 重启验收（未执行）

1. 使用 fake 配置启动一个可持续运行的测试批次。
2. 与操作者协调后，由操作者自行重启电脑；不得由开发 Agent 擅自重启。
3. 重启后打开新会话并调用 `resume(batch_id)`。
4. 确认已分类候选没有重新规划、生图或审查，attempt 次数延续历史。
5. 确认停止/失败批次保留恢复文件，成功完成后才清理内部临时图片。

结果：未执行。

## D. 真实小样验收（第一阶段 27 张规划已完成，第二阶段未执行）

每类使用一张人工确认的原图，严格执行 AI 返回的全部 target/v。真实规划与生图/审查分两次授权，不能使用 fake 结果代替。

### D1. 仅规划阶段

- [ ] 输入目录恰好包含 9 个中文类别，每类一张已筛选的 PNG 或 JPEG。
- [ ] 输出为新位置，空间足够，NTFS 预检通过。
- [ ] 上传范围、供应商、模型 ID 和下载主机已确认。
- [ ] 两个密钥通过安全环境提供，不在对话或文件中。
- [ ] 默认 provider.mode=https，没有 fake 配置覆盖。
- [ ] 操作者明确授权本次 `prepare --confirm-real-planning true`。
- [ ] prepare 返回 planning_prepared，没有发起生图或审查。
- [ ] 已记录 target/v、候选数、后续基础调用数和 planning_warnings。

### D2. 单 target 连通性小样（诊断复验已通过）

- [ ] 仅执行 `group_000294 / 螺栓松动 / target01`，包含 2 次生图和 1 次 DeepSeek 组审图。
- [ ] 操作者单独授权本次 `smoke --confirm-real-smoke true`，未把 smoke 授权扩大到全量。
- [ ] 原供应商密钥仅用于 IMAGE_API_KEY/VISION_API_KEY，DeepSeek 密钥仅用于 REVIEW_API_KEY。
- [ ] 不重新规划、不启动其他候选，结束后批次回到 stopped。
- [ ] 若生图、DeepSeek 协议/JSON、审图质量或图片明显异常，停止后续执行并修复，不自动切换供应商。

### D3. 同规划剩余生图与审查阶段（已完成）

- [ ] 操作者检查 D2 结果后另行明确授权本次 `execute --confirm-real-run true`。
- [ ] 原供应商密钥仅用于 IMAGE_API_KEY/VISION_API_KEY，DeepSeek 密钥仅用于 REVIEW_API_KEY；三把钥匙均只在当次进程环境提供。
- [ ] 审图配置为 `https://api.deepseek.com/anthropic/v1/messages` + `deepseek-flash`，规划仍使用 `gpt-6.1-sol`，生图仍使用 `gpt-image-2.5-sunburst`。
- [ ] 恢复时未重新规划，规划 attempt 不因 execute 增加；smoke 成功的 2 次生图和 1 组审图不重复，剩余基础调用为 186 次生图和 93 组审图。
- [ ] 本次验收生图/审图并发为 4/4，正式默认配置仍为不限并发。
- [ ] 连续 3 组审图技术失败触发熔断并回到可恢复 stopped；有效 fail/uncertain 重置计数，在途请求完成必要收尾。
- [ ] 输出目录、中文类别、文件名、prompts、PNG 和哈希符合契约。
- [ ] uncertain 和审查技术失败均进入 human_review/human_pass。
- [ ] 规划、生图和 unknown 跳过项有明确 attempt 记录。
- [ ] 超限候选全部执行并有警告，没有截断、自动补齐或覆盖同名文件。
- [ ] AI 审查全部候选，操作者自行抽取部分 AI pass 检查并反馈；本阶段暂不额外进行人工错图复验或负例测试。
- [ ] 成功后内部临时图片按规则清理。
- [ ] 金额以供应商账单对账为准，未根据本地次数虚构。

阶段结果：

- D1 已完成：`batch-f024fc41-6066-406e-8c93-e1fa4d5c03d0`，9 类 × 3 张，共 27 张；27 次规划调用、27 planned、0 重试、0 跳过。
- 共 94 个 target、188 个候选；上述 27 张采用原串行规划，耗时 1,759,349 ms（29 分 19.349 秒），无软超限警告。
- 新增 4 路并行规划已通过 fake 验证：峰值、完成补位、停止/恢复不重复、失败隔离、重试连续和产物完整；4 路并行规划随后已在第二轮、第三轮真实批次中使用，结果见 [README §10](../../README.md)，本文件保留当时的 fake 验证记录。
- 正确输出目录为 `G:\image-flow\Image生图数据\Image_data-origin-01`；`prompts.md` 与 `plan.jsonl` 已核对，中文正常、188 个输出名唯一。操作者手动改名后，`batch.json`、SQLite 与 `planning-summary.json` 已同步到该路径，27 次规划尝试及 188 个 pending 候选保持不变。
- 批次状态、日志和内部 tmp 已复制到 `G:\image-flow\生图记录\batches\batch-f024fc41-6066-406e-8c93-e1fa4d5c03d0`，SQLite 中候选临时路径已同步到 G 盘且哈希匹配；经完整性验证后，C 盘原批次、启动日志和 fake 测试残留已删除。后续默认真实/fake运行时及启动日志均写入 `G:\image-flow\生图记录`。
- D2 已执行但未通过：2 次生图完成，DeepSeek 审图调用 1 次并返回 `INVALID_RESPONSE`。两张图片已进入 `human_review/human_pass/螺栓松动`，其余 186 个候选仍 pending，批次回到 stopped。
- 已确认 Anthropic 官方允许 `thinking` 内容块，解析器已改为忽略 thinking、仅提取最终 text，并增加不含密钥/图片的结构诊断信息；当时 114 项自动化测试通过（当前为 133 项）。真实失败响应未保存，具体原因仍需诊断确认。
- `review-diagnostic` 首次执行时，DeepSeek 在 4096 token 内仅返回 `thinking` 并以 `max_tokens` 结束；固定 `thinking: {"type":"disabled"}` 后复验成功：HTTP 200、83 个输出 token，两个候选均为有效 `pass / MATCHES_INSTRUCTION`，无无效候选或警告。诊断不重新生图、不写 attempt、不移动图片或改变分类。
- D3 已完成：188 个候选全部分类，累计 189 次生图 attempt（含 1 次重试）和 94 组审图，未触发连续失败熔断，无生图跳过。
- 最终目录为 ai_pass 149 张、ai_fail 36 张、human_review/human_pass 3 张；3 张技术失败候选为两个首次 smoke 图片及 `group_000319_油漆剥落_target04_v01.png`。
- 全量阶段耗时 1,271,841 ms（约 21 分 12 秒）；188 张发布 PNG 哈希全部匹配，内部临时目录已清理，执行摘要保存为 `execution-summary.json`。
- AI 全审不等于人工验收，操作者将继续自行抽取部分 AI pass 检查并反馈；ZCode 实机与 Windows 重启验收仍未执行。
- 根据操作者对当前批次的完整复核，后续规则已调整为仅明显严重错误直接 ai_fail，轻微、无变化或模型拿不准的情况进入人工复核；`DEFECT_TOO_SUBTLE`、`INSTRUCTION_NOT_EXECUTED` 和 `BORDERLINE` 均可作为 uncertain 原因。新分流及分类别 `_ai-review.md` 从第二轮起使用；第一轮 188 张保持原分类且未补文档。

任一类别未通过时，修规则并重新验收；全部通过前不标记最终版完成。完整真实原图集不属于本次小样授权，仍需另行明确指令。
