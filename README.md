# ImageFlow

**工业缺陷图像批量生成与 AI 初筛系统（MCP 插件形态）**

> 人工整理原图集，本地 Worker 自动规划、生图、下载、AI 审查和分类落盘；Agent 只负责启动、查询、停止和恢复批次。

| 运行环境 | 接口形式 | 批次控制 | 当前验证状态 |
| --- | --- | --- | --- |
| Windows + Node.js 24 | 标准 MCP stdio | `run` / `status` / `resume` / `stop` | **七轮真实数据集、累计 4,787 张候选**；最新一轮 263 张原图 / 1,633 张候选；**137 项自动化测试通过**；ZCode 图形界面实机验收与 Windows 重启验收仍未执行 |

![Image Flow 端到端业务流程](docs/images/image-flow-overview.svg)

---

## 0. 项目定位、命名与结论速览

### 0.1 它是什么

**ImageFlow 是一个以 MCP 插件形态交付的本地小系统，不是纯 Agent 工作流。**

- **系统部分**：扫描、规划、生图、下载、哈希校验、审图、分类、重试、恢复和发布都由本地代码、SQLite 和独立后台 Worker 完成；
- **插件部分**：只暴露 `run/status/resume/stop` 四个 MCP 工具，宿主不需要额外服务、端口或常驻进程；
- **Agent 部分**：只做遥控器，不逐张分析、不保存密钥、不参与图片搬运。

因此它的准确定位是「插件形态的本地小系统」：Agent 可以换、宿主可以换，批次状态和执行逻辑不依赖聊天上下文。仓库名 `image-flow`，产品名 ImageFlow。

### 0.2 七轮真实数据集结果

| 轮次 | 原图 | 候选 | AI 通过 | AI 不通过 | 转人工 | 耗时（口径见 §10.1） | 吞吐 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一轮 2026-11-25 | 27 张 PNG | 188 | 149（79.3%） | 36（19.1%） | 3（1.6%） | 规划 29m19s + 生图审图 21m12s | 约 223 张/小时 |
| 第二轮 2026-11-25~26 | 55 张 PNG | 332 | 264（79.5%） | 1（0.3%） | 67（20.2%） | 活动时长 40m14s | 约 495 张/小时（不限并发） |
| 第三轮 2026-11-26~27 | 120 张 JPEG | 708 | 665（93.9%） | 19（2.7%） | 24（3.4%） | 2h35m36s | 约 273 张/小时（生图/审图 4/4 限流） |
| 第四轮 2026-11-30 | 118 | 664 | 607（91.4%） | 54（8.1%） | 3（0.5%） | 38m22s | 约 1,039 张/小时（生图 8） |
| 第五轮 2026-11-30~12-01 | 69（3 张无目标） | 336 | 321（95.5%） | 8（2.4%） | 7（2.1%） | 1h13m52s | 约 273 张/小时（生图 8） |
| 第六轮 2026-12-01 | 154 | 926 | 875（94.5%） | 28（3.0%） | 23（2.5%） | 1h04m40s | 约 859 张/小时（生图 8） |
| 第七轮 2026-12-01~02 | 263（2 无目标、2 跳过） | 1,633 | 1,513（92.7%） | 62（3.8%） | 58（3.6%） | 2h06m16s | 约 776 张/小时（生图 8） |

**先看结论：**

1. **吞吐**：规划/生图/审图 4 路时约 270 张/小时；把生图提到 8 路（规划/审图仍 4）后，第四、六、七轮约 **1,039 / 859 / 776 张/小时**。第五轮同样配置只有约 273 张/小时——**吞吐高度依赖供应商状态，8 路不构成承诺**。
2. **AI 分流**：七轮累计 4,787 张，91.8% AI 通过，4.3% 有可指认问题退入 `ai_fail`，3.9% 因轻微或不确定转人工。`ai_fail` 不是错误率，而是「AI 能指出具体问题」的比例。
3. **可解释性**：退图原因码全程可追踪——第三轮 19 张退图里 15 张错位，第四轮 54 张里 33 错位、12 文字被改，第七轮 62 张里 45 错位。原因码和中文说明随图落盘。
4. **稳定性**：七轮累计 4,787 张发布 PNG 全部哈希匹配；第四轮 664 次生图、294 组审图一次成功；第七轮 43 次 unknown 全部重试成功，没有候选因技术失败进入 `ai_fail`。
5. **已知局限**：第五~七轮人工抽查发现**方孔锁在 `ai_pass` 里仍有不少问题图**（AI 审图把部分不合格的转动判为通过）；`config/defect-rules.json` 已按第五~七轮反馈把螺栓松动和方孔锁规则升级到 v2，但 **v2 尚未用真实批次验证效果**；方孔锁在第三、五、七轮共 11 张被判「无可辨目标」。通过率跨轮不可直接比较（见 §10.9）。

> 第一次在自己电脑上跑，直接看 §5.6「同学接手：必须修改的配置」。

---

## 1. 为什么做这个插件

这个插件要解决的不是“能不能调用一次生图 API”，而是**如何让完整原图集长期、稳定、少操作地跑完，并且结果能直接交给人工复核**。

### 1.1 减少操作负担

逐张上传、逐张写提示词、逐张下载和命名，既慢，也容易把图片、提示词和结果错配。插件把这些重复动作交给本地程序：

- 每张原图只规划一次；
- AI 自主决定不同部位和不同变化数量；
- 程序在生图前确定性生成文件名；
- 下载、哈希校验、审查和初始分类自动完成；
- 人只整理输入、控制批次和复核输出。

### 1.2 不让 Agent 成为长批次的单点

Agent 不适合在对话中逐张协调成百上千次请求。对话一关闭，逐张流程就容易失去上下文。

本插件把职责拆开：

- **Agent 是遥控器**：只调用四个批次工具；
- **后台 Worker 是执行者**：独立处理规划、生图、下载和审查；
- **SQLite 是事实来源**：状态不依赖聊天历史；
- **resume 是恢复入口**：停止、崩溃或电脑重启后继续未完成步骤。

### 1.3 保留 AI 审查，但不冒充人工结论

AI 可以快速做第一轮分类，但 `AI pass` 不等于人一定满意。插件因此采用目录而不是“自动批准”：

- AI 明确通过：`ai_pass`；
- AI 明确不通过：`ai_fail`；
- AI 不确定或审查技术失败：`human_review/human_pass`；
- 人可自由查看和移动任何图片，系统不回滚、不统计分歧。

### 1.4 让费用、恢复和文件安全有技术证据

每次规划、生图和审查都留下 attempt 记录；生图 `unknown` 也按既定策略重试。记录包括阶段、次数、模型、时间、HTTP 状态、错误码、哈希和供应商 usage，便于后续与供应商请求和账单核对。

文件发布坚持：**同名旧文件绝不覆盖，意外冲突只报告，不自动改名。**

---

## 2. 插件做什么、不做什么

| 做 | 不做 |
| --- | --- |
| 读取人工整理好的 PNG、JPG、JPEG 原图集 | 不替人工重新分图或修改原图 |
| 一张原图规划一次，AI 自主决定 target/v | 不固定 2×2 或 4 个候选 |
| 薄适配器直接请求 Images API | 不操作 Playground，不使用浏览器自动化 |
| 每批次一个按需后台 Worker | 不运行常驻 worker、n8n 或工作台 |
| target 组审查并做初始目录分类 | 不把 AI 结论当作人工最终结论 |
| 停止、崩溃恢复、多批次和技术记录 | 不设置总调用预算或全局并发上限 |
| 人工自由复核和移动图片 | 不做人工审核确认、通过率统计或分歧报表 |
| 技术失败后的有限重试 | 不因人工不满意而修改提示词或重新生成 |
| 保存 prompts 和技术日志 | 不制作训练集、训练授权或训练导出包 |

### 为什么有了直接 API，还需要 MCP

两者职责不同：

- **Images API / 视觉 API**：真正执行模型推理；
- **MCP 插件**：让 Agent 能启动、查询、停止和恢复本地批次；
- **Worker**：在后台实际调用 API 和处理文件。

因此，MCP 是批次控制入口，不是另一个模型供应商，也不是模型调用通道。

---

## 3. 架构：轻量控制面 + 独立执行面

![Image Flow 插件组件架构](docs/images/plugin-architecture.svg)

### 3.1 角色分工

| 角色 | 负责 | 不负责 |
| --- | --- | --- |
| 人 | 整理原图、提供目录、启动/停止批次、复核图片 | 逐张上传、下载、命名 |
| Agent | 调用四个 MCP 工具，转述技术状态 | 逐张分析、保存密钥、自由改变流程 |
| MCP 插件 | 校验参数、创建和定位批次、启动 Worker | 直接承担模型推理 |
| 后台 Worker | 扫描、规划、生图、下载、审查、发布、恢复 | 监视人工后续移动 |
| 规划视觉模型 | 一次读取一张原图，返回全部 target/v | 操作文件、决定预算 |
| 生图模型 | 根据原图和完整提示词生成候选 | 审查自己、操作目录 |
| 审查视觉模型 | 按 target 比较原图、提示词和结果 | 直接移动文件、触发重生 |

### 3.2 多批次方式

每个活动批次都有：

```text
唯一 batch_id
独立后台 PID
独立 state.sqlite
独立 attempts / plan / logs
独立内部临时图片目录
独立最终输出目录记录
```

不设置跨批次全局并发上限。一个批次停止或失败，不会改变其他批次状态。

### 3.3 内部状态位置

作者本机默认把所有运行记录放在 G 盘（仓库里的 `config/default.json` 也是这个值）：

```text
G:\image-flow\生图记录\
├─ batches\<batch_id>\        # 真实批次
│  ├─ batch.json
│  ├─ state.sqlite
│  ├─ plan.jsonl
│  ├─ planning-summary.json
│  ├─ logs.jsonl
│  ├─ worker.log
│  └─ tmp/
├─ fake-batches\<batch_id>\   # fake 批次
└─ 启动日志\<时间-批次模式-ID>\
   ├─ console.log
   └─ completed.json
```

真实批次、fake 批次、PowerShell 启动日志和内部临时图片都写在这个根目录下，不使用 `%LOCALAPPDATA%` 作为默认值。**这是作者本机的路径；你克隆后必须改成自己的盘符或 `%LOCALAPPDATA%\image-flow\batches`，见 §5.6。** 作者本机已完成从 C 盘到 G 盘的历史数据迁移，这不影响代码行为。

交付目录和内部状态分离。成功后清理 `tmp` 中的内部图片；停止、失败或未完成时保留恢复文件。

---

## 4. 核心业务流程

### 第一步：人工分图

第一级目录名就是“情况”，原图文件名去掉最后一个 `.png` 就是原图组 ID：

```text
原图集01/
├─ 漏油/
│  ├─ group_000207.png
│  └─ group_000208.png
├─ 螺栓松动/
│  └─ group_000219.png
└─ 裂纹/
   └─ group_000300.png
```

只允许以下 9 个中文类别目录；英文 ID 是 `config/defect-rules.json` 中的内部规则标识，不是可接受的目录别名：

| 中文类别 | 内部规则 ID | 中文类别 | 内部规则 ID |
| --- | --- | --- | --- |
| 螺栓松动 | `boltloose` | 螺栓缺失 | `boltmissing` |
| 方孔锁未锁紧 | `squarelockunlocked` | 线缆风管松动 | `cablehoseloose` |
| 部件形变 | `deformation` | 漏油 | `oilleak` |
| 异物 | `foreignobject` | 油漆剥落 | `paintpeeling` |
| 裂纹 | `crack` |  |  |

输入规则：

- 人工预先剔除低识别度图片，并保证每张原图都有可辨识、可编辑的目标；
- 类别目录必须严格等于上述 9 个中文名；英文 ID、`部件变形` 等别名和其他类别会在创建输出及模型调用前返回 `UNSUPPORTED_CATEGORY`，不会跳过或走通用兜底；
- 原图接受 `.png`、`.jpg`、`.jpeg`（后缀不区分大小写），以实际格式上传，不转码；生成、下载和发布的候选图仍只允许 PNG；
- 只读取情况目录中的直接图片文件；同一类别中不同后缀也不能使用相同文件名主体；
- 不读取更深层嵌套目录；
- 原图只读，不移动、重命名或修改；
- 中文目录和文件名按 Windows 路径正常处理；
- 链接、内容和扩展名不符、损坏图片、路径异常或哈希异常会在对应模型调用前报告。

### 第二步：一张原图一次 AI 规划

规划图片使用 `detail=high`，不携带 Agent 聊天历史。规划请求最多 4 路在途，任意一张完成后立即补下一张；规划与生图、审图使用独立计数器。已经 planned 的原图不重复调用，停止时不启动排队中的新规划，在途请求按现有规则收尾，单张失败仍按原重试和跳过规则隔离处理。方孔锁只编辑中央内方孔：绕自身中心做可辨的逆时针转动，保持外圆盘和周边不变；整张无可辨目标记为 `planning_no_target`，不重试、不生成，并写入 `prompts.md` 的未生成小节。其他可规划原图由 AI 返回全部适用的 target/v：

```text
group_000207 / 漏油
├─ target01：中央液位观察区域
│  ├─ v01：局部少量渗油
│  └─ v02：油污扩大并向下流淌
└─ target02：左侧油管接头
   ├─ v01：接头处轻微渗油
   └─ v02：漏油沿管路扩散
```

- **target**：一个实际物理缺陷部位；
- **v**：同一部位的不同程度、范围或形态；
- 每张原图的 target 数可以不同；
- 每个 target 的 v 数也可以不同；
- 规划提示词以每图 5 个 target、每 target 10 个 v 为上限，实际数量由 AI 按图像和类别变体轴决定；
- **5/10 是软上限**：超限时不拒绝、不截断、不额外重试，全部候选继续执行，`status.planning_warnings` 和 `prompts.md` 会标明超限位置；
- 不补齐数量，不用相同提示词随机重复冒充不同 v；螺栓缺失等离散状态不强行制造严重程度。

`config/defect-rules.json` 是九类规划与审查的唯一规则源，分别定义适用部位、允许变化、变体轴、禁止假象和审查重点。规划只做可执行性校验：JSON、必填字段、原图身份、候选唯一、无完全重复提示词、可生成合法文件名；软超限不属于结构失败。

### 第三步：程序命名并批量生图

规划通过后、请求发出前，本地程序按数组顺序分配编号：

```text
group_000207_漏油_target01_v01.png
group_000207_漏油_target01_v02.png
group_000207_漏油_target02_v01.png
```

生图通过薄适配器直接请求：

```text
POST <baseUrl>/images/edits
```

主要字段：

```text
model          = 配置的图像模型
prompt         = 当前候选完整提示词
image[]        = 当前原图原始字节（image/png 或 image/jpeg）
size           = auto
quality        = auto
output_format  = png
moderation     = auto
```

### 第四步：先下载到内部临时区

结果支持 base64 和 URL 两种形式。无论哪种形式，都先进入内部临时区：

```text
接收结果
→ PNG 结构检查
→ 文件大小和像素边界检查
→ SHA-256
→ 与候选绑定
→ 提交审查
```

URL 下载失败时优先恢复同一下载地址，不立即重新生图。

### 第五步：按 target 组进行 AI 审查

审查不是「再问一次模型像不像」，而是按固定契约做**逐候选判定**，输出代码可校验的结构化结论。

#### 请求怎么组

```text
原图 group_000207
├─ target01：一次审查请求
│  ├─ 原图 × 1（实际 MIME：PNG 或 JPEG）
│  ├─ v01 结果 + 完整提示词
│  └─ v02 结果 + 完整提示词
└─ target02：另一次审查请求
   ├─ 原图 × 1
   ├─ v01 结果 + 完整提示词
   └─ v02 结果 + 完整提示词
```

- 同一原图、同一 target 的全部成功候选一次输入，不拆组、不逐张审；
- 审查模型与规划模型、生图模型完全分离：规划用 `VISION_API_KEY`，生图用 `IMAGE_API_KEY`，审图用 `REVIEW_API_KEY`；
- 审查图片 `detail=auto`、`temperature=0`，只要求短 JSON；
- DeepSeek 走 Anthropic Messages 协议，固定 `thinking: {"type":"disabled"}`，避免内部思考吃满输出 token；
- 每个候选带 `output_name`、完整提示词和原图，模型逐张返回判定。

#### 判定契约

模型只能从下表选择组合，代码会逐条校验；不合法、缺字段、重复或漏项都按技术失败处理。

| verdict | reason_code | defect_visibility | 含义 |
| --- | --- | --- | --- |
| pass | MATCHES_INSTRUCTION | visible | 缺陷可辨，类别、位置、程度和保留项都符合 |
| fail | CATEGORY_MISMATCH | visible | 缺陷类别错误 |
| fail | WRONG_TARGET | visible | 缺陷出现在错误部位（必须附 observed_location） |
| fail | VARIANT_MISMATCH | visible | 程度、范围或形态与指定变体不符 |
| fail | SUBJECT_CHANGED | visible | 非目标主体、视角或结构被改变 |
| fail | TEXT_CHANGED | visible | 原有文字、标识被改动 |
| fail | ARTIFACTS | visible | 明显伪影、乱码或局部损坏 |
| fail | EXTRA_OBJECTS | visible | 出现非目标多余物体 |
| fail | CONFIRMED_NO_DEFECT | absent | 目标区看得清，确认没有生成要求的缺陷 |
| uncertain | DEFECT_TOO_SUBTLE | subtle | 有变化但太轻微，不能算明确通过或不通过 |
| uncertain | INSTRUCTION_NOT_EXECUTED | 任意 | 看不出指令被执行 |
| uncertain | BORDERLINE | 任意 | 处于通过/不通过边界 |
| uncertain | NOT_VISIBLE | not_visible | 目标区看不清，无法判断 |
| uncertain | UNCERTAIN | 任意 | 其他无法确认的情况 |

关键边界：

- **`absent` 与 `not_visible` 不是一回事**：`CONFIRMED_NO_DEFECT` 要求目标区看得清且确认没生成；看不清只能 `NOT_VISIBLE`。
- **`WRONG_TARGET` 必须给证据**：模型要用不超过 160 字的纯文本写 `observed_location`。缺失、超长或含 URL/base64/密钥样式的内容时，代码把它降级为 `uncertain/BORDERLINE`，不直接退图。
- **同一目标区内轻微偏移不算错位**：只有实质偏离指定子区域、错部件或错类别才退 `ai_fail`。
- **螺栓缺失和目标异物保留原有例外**：离散状态不强行制造严重程度。

#### 审查结果怎么分流

| 审查结果 | 去向 | 说明 |
| --- | --- | --- |
| `pass` | `ai_pass/<类别>/` | AI 明确通过 |
| 严重 `fail` | `ai_fail/<类别>/` | 有可指认的具体问题，附原因码和说明 |
| `uncertain` | `human_review/human_pass/<类别>/` | 有效结论，但需要人看 |
| 技术失败（HTTP、JSON、字段非法） | `human_review/human_pass/<类别>/` | 不自动重审，内部记录区分技术失败 |
| 审查部分有效 | 有效候选正常分流，无效候选转人工 | 不因一张坏结果丢掉整组 |

#### 技术失败与熔断

- 审查请求失败或 JSON 非法：不自动重试，相关候选转人工；
- 连续 3 组技术失败（HTTP 错误、`INVALID_RESPONSE`、非法结构）：触发熔断，停止后续新生图和新审图，在途请求完成收尾，批次回到可恢复的 `stopped`；
- 有效的 `fail` 或 `uncertain` 会重置连续失败计数——它们不是技术故障；
- 已发布结果、attempt 和哈希全部保留。

#### 复核说明

`ai_fail/<类别>/_ai-review.md` 和 `human_review/human_pass/<类别>/_ai-review.md` 会记录每张图的文件名、target/v、原因码和一句简短中文说明；错位图同时保留「要求位置」和「审图观察位置」。说明由结构化记录生成，不冒充额外视觉推理；文件带批次所有权标记，不覆盖人工或其他批次的文档。第三轮起已生成，第一、二轮历史批次不回填。

### 第六步：发布结果，人工自由复核

通过校验的结果按初始结论发布到对应目录。系统完成初始分类即完成执行，**不等待人工审核完成确认**。

---

## 5. 安装与配置

### 5.1 环境要求

- Windows 10/11；
- Node.js `>=24 <25`；
- 输出位置为支持排他创建、文件同步和硬链接的本地 NTFS 卷；
- 运行时目录必须可写。仓库默认值是作者本机的 `G:\image-flow\生图记录`；你克隆后改成自己的路径或 `%LOCALAPPDATA%\image-flow\batches`（见 §5.6）；
- 真实运行时，在安全进程环境中提供 `IMAGE_API_KEY`、`VISION_API_KEY` 和审图专用的 `REVIEW_API_KEY`。

密钥不得写入插件配置、MCP 配置、Markdown、数据库或日志，也不要粘贴到 Agent 对话中。

### 5.2 安装依赖

Git Bash：

```bash
git clone https://github.com/zhongjuxin/image-flow.git
cd image-flow
npm ci
```

唯一直接运行依赖：

```text
@modelcontextprotocol/sdk@1.32.2
```

SQLite、PNG 校验、HTTPS、哈希和测试使用 Node.js 内置能力。

### 5.3 在 ZCode 中添加插件

此步骤需要人工在宿主中操作：

1. 打开「设置 → Plugin Management」。
2. 添加本地插件目录（你克隆后的绝对路径）：

   ```text
   D:\code\image-flow
   ```

3. 启用插件并打开新会话。
4. 确认 MCP 服务 `image-flow` 已连接。
5. 确认工具列表只有 `run/status/resume/stop`。

插件使用 stdio，不开放 HTTP 端口。实机验收清单见 [tests/mcp/host-acceptance.md](tests/mcp/host-acceptance.md)。

### 5.4 默认模型和连接配置

`config/default.json` 保存非秘密值。下表是作者本机的内部供应商配置；换成你的供应商时，至少同时修改 `baseUrl`、`allowedHosts`、`downloadAllowedHosts` 和模型 ID（三者不一致会报 `INVALID_API_BASE`），完整清单见 §5.6：

| 配置 | 当前值 |
| --- | --- |
| `provider.mode` | `https` |
| `provider.baseUrl` | `https://api.zhongjx.xyz/v1` |
| `provider.imageModel` | `gpt-image-2.5-sunburst` |
| `provider.visionModel` | `gpt-6.1-sol`，仅用于规划 |
| `reviewProvider.model` | `deepseek-flash`，仅用于 AI 审图 |
| `reviewProvider.baseUrl` | `https://api.deepseek.com/anthropic`，Anthropic Messages `/v1/messages` |
| 审图思考模式 | `thinking: {"type":"disabled"}`，要求短 JSON，避免 token 全部用于内部思考 |
| 审图密钥 | 仅从 `REVIEW_API_KEY` 环境变量读取，不写入配置 |
| 规划输出 | `maxTokens=16384`，与审查输出分开；供应商支持情况仍需真实验收 |
| 规划软上限 | `maxTargetsPerSource=5`、`maxVariantsPerTarget=10` |
| `planning.concurrency` | `4`，每张原图独立规划，完成一张补下一张 |
| 九类规则 | `config/defect-rules.json`，内容哈希参与审查缓存 |
| 规划图片 | `detail=high` |
| 审查图片 | `detail=auto` |
| 规划/生图重试 | 首次 + 最多 5 次 |
| 生图/审图并发 | 默认 `0`（不设软件上限）；第三轮验收用环境变量限流为 4/4 |
| 跨批次并发 | 不设置全局上限 |
| `runtime.runtimeDir` | `G:\image-flow\生图记录\batches` |
| fake 运行记录 | `G:\image-flow\生图记录\fake-batches` |
| PowerShell 启动日志 | `G:\image-flow\生图记录\启动日志\<时间-批次模式-ID>`，每次启动独立目录 |

如果结果 URL 使用其他下载主机，必须显式加入 `provider.downloadAllowedHosts`，不能关闭 HTTPS、DNS 或重定向校验。

### 5.5 fake 离线模式

仅用于测试，不生成真实供应商结果。把路径换成你克隆后的位置，并把 `config/fake.json` 的 `runtime.runtimeDir` 也改成你自己的目录：

```text
IMAGE_FLOW_CONFIG=D:\code\image-flow\config\fake.json
IMAGE_FLOW_ALLOW_FAKE=1
```

真实运行前必须移除 fake 覆盖，并确认工具返回：

```json
{ "provider_mode": "https" }
```

`IMAGE_FLOW_FAKE_DELAY_MS` 只用于延长 fake 请求，以测试停止和恢复。

### 5.6 同学接手：必须修改的配置

**运行代码不需要改。** 你至少要改下面这些本机路径和供应商参数；仓库里保留的是作者本机的可用值，直接跑会在错误盘符或错误供应商上失败。

| # | 位置 | 作者本机值 | 你要改成 |
| --- | --- | --- | --- |
| 1 | `config/default.json` → `runtime.runtimeDir` | `G:\image-flow\生图记录\batches` | 你有写权限的绝对路径，例如 `D:\image-flow\runtime\batches` 或 `%LOCALAPPDATA%\image-flow\batches` |
| 2 | `config/fake.json` → `runtime.runtimeDir` | `G:\image-flow\生图记录\fake-batches` | fake 测试记录目录，建议和真实批次分开 |
| 3 | `config/default.json` → `provider.baseUrl` | `https://api.zhongjx.xyz/v1` | 你的 Images API 根地址；`allowedHosts` 和 `downloadAllowedHosts` 必须同时改成它的主机名 |
| 4 | `config/default.json` → `provider.imageModel` / `visionModel` | `gpt-image-2.5-sunburst` / `gpt-6.1-sol` | 你的生图模型和规划视觉模型 ID |
| 5 | `config/default.json` → `reviewProvider.baseUrl` / `model` | DeepSeek Anthropic Messages / `deepseek-flash` | 你的审图供应商地址和模型；协议必须是 Anthropic Messages |
| 6 | `scripts/image-flow-credentials.ps1` 第 1 行 | `G:\image-flow\凭据\image-flow\providers.dpapi.json` | 你的 DPAPI 凭据文件路径（只用 PowerShell 启动器时才需要） |
| 7 | `scripts/image-flow-credentials.ps1` 第 6 行 | 固定校验 `api.zhongjx.xyz` + `api.deepseek.com` | 换成你的两个供应商主机名；不改会被启动器拒绝 |
| 8 | 测试临时目录（可选） | `G:\image-flow\生图记录\test-tmp` | 设置环境变量 `IMAGE_FLOW_TEST_TEMP_ROOT` 到你的测试盘 |

> 第 6、7 项只影响 `real-execute-secure.ps1` / `real-planning-secure.ps1` 这条 PowerShell 便捷路径。你如果直接用环境变量提供密钥，可以完全不改这两个脚本。

**不需要改的**：`src/`、`prompts/`、`tests/`、`package.json`、`.mcp.json`、`.zcode-plugin/`。

**不要提交**：你自己的 `config/default.json` 改动、任何密钥文件、批次运行记录。`.gitignore` 已排除运行目录、数据库、日志和 `config/local.json`。想把手改配置和仓库分开，可以复制 `config/default.json` 为 `config/local.json`，再用 `IMAGE_FLOW_CONFIG` 指向它。

### 5.7 三把密钥怎么设置

真实运行需要三个环境变量，缺一不可：

| 变量 | 用途 | 对应配置 |
| --- | --- | --- |
| `IMAGE_API_KEY` | 调用 Images API 生图 | `provider.baseUrl` |
| `VISION_API_KEY` | 调用规划视觉模型 | `provider.baseUrl` + `visionModel` |
| `REVIEW_API_KEY` | 调用审图模型 | `reviewProvider.baseUrl` + `model` |

`IMAGE_API_KEY` 和 `VISION_API_KEY` 如果是同一个供应商的同一把钥匙，可以填相同值（作者的 DPAPI 启动器就是这么做的）；审图钥匙单独。

**三个变量不等于三把钥匙。** 如果生图和规划使用同一个供应商的同一把 key，`IMAGE_API_KEY` 和 `VISION_API_KEY` 填同一个值即可；此时你实际只需要准备**两把钥匙**：原供应商一把、DeepSeek 一把。只有生图和规划分属不同供应商或不同 key 时，才需要第三把。

两种提供方式：

1. **MCP / ZCode 方式**：在启动 ZCode 之前，把三个变量设到当前 Windows 用户的环境变量里（系统属性 → 环境变量，或登录时设置的用户级变量）。ZCode 启动 MCP stdio 子进程时会继承它们。不要把密钥写进 `.mcp.json`、`config/*.json` 或仓库文件。
2. **PowerShell 安全启动器**：先按 §5.6 改好脚本里的凭据路径和供应商校验，再运行 `real-execute-secure.ps1 -SaveCredentials`。密钥用 Windows DPAPI 加密保存，只有当前 Windows 用户在本机可解密；后续启动自动复用。不加 `-SaveCredentials` 时只在本次进程内使用，不落盘。

无论哪种方式，密钥都不会进入配置、SQLite、日志、`prompts.md` 或 `_ai-review.md`；测试里也有针对性断言。

### 5.8 第一次运行：先用 fake 冒烟

在花真实费用之前，先用 fake 适配器验证宿主、目录和分类链路：

1. 跑一遍 `npm test` 和 `node scripts/validate-project.mjs`，确认 Node 24 和依赖正常；
2. 准备一个原图目录，只放一个合法类别，例如 `D:\image-test\漏油\group_000001.png`；
3. 设置宿主进程环境：

   ```text
   IMAGE_FLOW_CONFIG=D:\code\image-flow\config\fake.json
   IMAGE_FLOW_ALLOW_FAKE=1
   ```

4. 在 ZCode 中启用插件，新建会话，确认 `image-flow` 已连接且工具只有 4 个；
5. 让 Agent 调用 `run`，输入原图目录和一个新的输出父目录；
6. 用 `status` 确认 `provider_mode=fake`，等批次完成；
7. 检查输出目录是否出现 `ai_pass`、`ai_fail`、`human_review` 和 `prompts.md`。

fake 只验证链路，不验证真实画质和审图判断。移除 `IMAGE_FLOW_CONFIG` 和 `IMAGE_FLOW_ALLOW_FAKE` 后，`status` 必须显示 `provider_mode=https` 才能跑真实批次。

### 5.9 常见配置错误

| 现象/错误码 | 原因 | 处理 |
| --- | --- | --- |
| `API_KEY_REQUIRED` | 三个密钥没进进程环境 | 见 §5.7；确认启动 ZCode 的进程能读到 |
| `FAKE_MODE_DISABLED` | 用了 fake 配置但没设 `IMAGE_FLOW_ALLOW_FAKE=1` | 加上，或换回 `default.json` |
| `INVALID_API_BASE` | `baseUrl` 主机不在 `allowedHosts`，或用了 http、端口、账号密码 | 三处改成同一个 https 主机 |
| `INVALID_RUNTIME_DIR` | `runtimeDir` 不是绝对路径，或 `%LOCALAPPDATA%` 展开后仍不绝对 | 改成绝对路径 |
| `SOURCE_NOT_FOUND` / `OUTPUT_PARENT_NOT_FOUND` | 目录不存在或不是目录 | 先创建 |
| `UNSUPPORTED_CATEGORY` | 一级目录不是 9 个中文类别之一 | 用精确中文名；英文 ID 和别名不接受 |
| `SOURCE_FORMAT_MISMATCH` | 后缀与实际内容不符 | 改成正确后缀，或重新导出 |
| `DUPLICATE_SOURCE_GROUP` | 同类别下有同名不同后缀的图 | 保证文件名主体唯一 |
| `OUTPUT_NAME_CONFLICT` | 输出目录已有同名但不是同一张图 | 换新的输出父目录；不要删旧图绕过 |
| `BATCH_STATE_CONFLICT` | `state.sqlite` 损坏或被占用 | 确认没有第二个进程；保留目录排查，不要手改数据库 |
| `EACCES` / `EPERM` | 运行时目录或输出目录无写权限 | 换有权限的本地 NTFS 路径 |

---

## 6. 使用指导

### 6.1 准备输入和输出

每次由操作者提供两个本地绝对路径：

```json
{
  "source_dir": "G:\\原图数据\\原图集01",
  "output_parent_dir": "G:\\Image生图数据"
}
```

实际输出根目录自动成为：

```text
G:\Image生图数据\Image_原图集01\
```

建议使用新的输出位置，避免同名文件冲突。

### 6.2 启动批次：`run`

可以对 Agent 表达：

> 使用 image-flow 启动批次，原图目录是 G:\原图数据\原图集01，下载父目录是 G:\Image生图数据。

工具收到：

```json
{
  "source_dir": "G:\\原图数据\\原图集01",
  "output_parent_dir": "G:\\Image生图数据"
}
```

插件完成本地预检并启动 Worker 后立即返回，不等待全批完成：

```json
{
  "batch_id": "batch-<uuid>",
  "status": "running",
  "output_dir": "G:\\Image生图数据\\Image_原图集01",
  "provider_mode": "https"
}
```

请保存 `batch_id`，后续查询、停止和恢复都使用它。

### 6.3 查询进度：`status`

查询指定批次：

```json
{ "batch_id": "batch-<uuid>" }
```

不传参数时列出当前活动批次：

```json
{}
```

返回内容包括：

- 批次状态和当前阶段；
- 输入、输出目录；
- 来源、候选和 attempt 技术计数；
- 进程是否存活；
- 最近技术错误；
- `planning_warnings`：超过 target/v 软上限的原图、target 和实际数量；
- 是否可以 `resume`。

`status` 只读取本地 SQLite，不调用模型，也不返回人工通过率或 AI/人工分歧。

### 6.4 停止批次：`stop`

```json
{ "batch_id": "batch-<uuid>" }
```

`stop` 会：

1. 标记 `stopping`；
2. 停止新的规划、生图和审查请求；
3. 让在途请求完成必要响应记录、下载和校验；
4. 保存状态并退出 Worker；
5. 最终标记 `stopped`。

它不强杀进程、不删除图片、不撤销已经产生的费用。

### 6.5 恢复批次：`resume`

```json
{ "batch_id": "batch-<uuid>" }
```

适用于：

- 主动停止后的继续执行；
- Worker 异常退出；
- 关闭并重新打开 Agent；
- 电脑重启后恢复未完成批次。

恢复规则：

- 已分类候选不重新规划、生图或审查；
- 已保存的 base64/URL 响应优先恢复下载；
- 审查技术失败已转人工的候选不自动重审；
- 规划和生图重试次数延续历史，不重新获得 5 次；
- 已完成批次直接返回当前状态；
- 不扫描人工移动来推断新的质量结论。

---

## 7. 输出目录与人工复核

```text
Image_原图集01/
├─ ai_pass/
│  ├─ 漏油/
│  │  └─ group_000207_漏油_target01_v01.png
│  └─ 螺栓松动/
├─ ai_fail/
│  └─ 漏油/
│     ├─ group_000207_漏油_target01_v02.png
│     └─ _ai-review.md
├─ human_review/
│  ├─ human_pass/
│  │  └─ 漏油/
│  │     ├─ group_000207_漏油_target02_v01.png
│  │     └─ _ai-review.md
│  └─ human_fail/
│     └─ 漏油/
└─ prompts.md
```

| 结果 | 初始去向 |
| --- | --- |
| AI 明确 pass | `ai_pass/<情况>/` |
|  AI 明确 fail | `ai_fail/<情况>/` |
| AI 有效 uncertain | `human_review/human_pass/<情况>/` |
| AI 审查技术失败 | `human_review/human_pass/<情况>/` |
| 规划/生图/下载最终跳过 | 没有结果图片，仅保留技术记录 |

人工接管后：

- 在 `human_review/human_pass` 查看图片；
- 将不通过图片移动到 `human_review/human_fail`；
- 留下的就是人工复核通过；
- 对 `ai_pass` 或 `ai_fail` 有异议，也可自行移动；
- 系统不监视、不回滚、不统计这些操作。

`prompts.md` 是阅读视图；内部 `plan.jsonl` 是程序执行记录，两者来自同一份有效规划。

后续批次会在 `ai_fail/<情况>/_ai-review.md` 和 `human_review/human_pass/<情况>/_ai-review.md` 保存逐图原因码、target/v 和简短中文说明，便于人工复核及后续调整审查规则。说明由结构化记录生成，不冒充额外视觉推理；文件带批次所有权标记，不覆盖人工或其他批次文档。第三轮起已生成；第一、二轮历史批次保持原分类，不补建这些文件。

---

## 8. 批次生命周期

![批次生命周期与恢复出口](docs/images/batch-lifecycle.svg)

| 状态 | 含义 |
| --- | --- |
| `running` | Worker 正在执行 |
| `stopping` | 已请求停止，等待在途请求收尾 |
| `stopped` | 已停止，可恢复 |
| `completed` | 全部未跳过候选完成，无技术跳过 |
| `completed_with_skips` | 执行结束，但存在规划、生图、下载或 unknown 跳过 |
| `failed` | 本地状态、磁盘、路径或哈希等致命故障导致无法继续 |

`human_review/human_pass` 中仍有图片，不影响批次执行完成。

---

## 9. 重试、故障与费用边界

| 情况 | 系统行为 |
| --- | --- |
| 规划请求/解析/结构校验失败 | 同一张原图最多首次 + 5 次重试，仍失败则跳过原图 |
| 生图明确失败 | 同一原图和提示词最多首次 + 5 次重试，仍失败则跳过候选 |
| 生图 unknown | 同样自动重试；可能重复生成和重复收费 |
| URL 下载失败 | 同一 URL 最多首次 + 5 次下载重试，不新增生图调用 |
| 审查请求失败或 JSON 非法 | 不自动重审，相关候选转人工 |
| 审查只有部分有效结论 | 有效候选正常分类，无效候选转人工 |
| 同名输出冲突 | 报告错误，不覆盖、不删除、不自动改名 |
| 临时文件哈希不匹配 | 停止新增模型调用，批次进入 `failed` |
| 输出磁盘不可写 | 停止新增模型调用，修复后 `resume` |
| 成功完成 | 清理内部临时图片，保留 SQLite、plan、attempt 和日志 |
| 停止或失败 | 保留恢复图片和状态，不执行成功清理 |

### 调用量如何估算

设一张原图有 `T` 个 target，第 `t` 个 target 有 `V_t` 个 v：

```text
规划基础调用 = 1 次 / 原图
生图基础调用 = Σ V_t 次 / 原图
审查基础调用 = T 次 / 原图
```

此外还可能有技术重试。由于 AI 自主决定数量、不限并发且 unknown 也重试，无法在运行前保证精确总调用量、总耗时或费用。

---

## 10. 七轮真实数据集验证

七轮都使用人工分好类的工业设备缺陷原图，执行 AI 返回的全部 target/v，分类结果由审图模型给出。真实请求均按当次目录和当次阶段单独授权；以下数字一律取自批次执行摘要 `execution-summary.json`。

### 10.1 统计口径

- **候选**：一次成功生图并完成分类的 PNG；
- **AI 通过**：`verdict=pass`，进入 `ai_pass`；
- **AI 不通过**：有可指认问题的 `fail`，进入 `ai_fail`；
- **转人工**：有效 `uncertain` + 审查技术失败，进入 `human_review/human_pass`；
- **耗时**：第一轮把规划和执行分开授权，表中分别列出；第二轮是累计活动时长（中途停止后续跑）；第三~七轮是端到端墙钟时长，取自执行摘要 `elapsedMs`；
- **吞吐**：候选数 ÷ 端到端耗时，第三~七轮与执行摘要的 `imagesPerHour` 一致。不同轮次的并发和数据集不同，**吞吐和通过率都不能直接横比**。

### 10.2 第一轮：27 张 PNG，验证九类能否跑通

- 输入：9 类 × 3 张，共 27 张 PNG；
- 规划：串行 1 路，27 次调用，耗时 29 分 19 秒，94 个 target、188 个候选；
- 生图/审图：4/4 并发，188 次生图（189 次 attempt，含 1 次重试）、94 组审图；
- 结果：`ai_pass` 149（79.3%）、`ai_fail` 36（19.1%）、`human_review/human_pass` 3（1.6%）；
- 退图原因：31 张 `DEFECT_TOO_SUBTLE`、4 张 `WRONG_TARGET`、1 张 `VARIANT_MISMATCH`；
- 规划与执行合计约 50 分 31 秒（两阶段分开授权，实际墙钟跨度更长），折合 **223 张/小时**；
- 结论：链路跑通，但审查过严——36 张退图里 31 张是「缺陷太轻微」，人工复核压力大。

### 10.3 第二轮：55 张 PNG，校准分流

- 输入：55 张 PNG；规划 4 路，生图/审图不限并发；
- 结果：`ai_pass` 264（79.5%）、`ai_fail` 1（0.3%）、`human_review/human_pass` 67（20.2%）；
- 人工原因：55 张 `BORDERLINE`、8 张 `DEFECT_TOO_SUBTLE`、4 张审查技术失败；
- 活动时长 40 分 14 秒（中途停止后续跑，55 张规划中 47 张在续跑阶段完成），折合 **495 张/小时**；
- 结论：退图几乎归零，但 `ai_fail` 只剩 1 张，说明分流从「过严」滑到「过松」；大量边界情况被推给人工。

### 10.4 第三轮：120 张 JPEG，校准后的完整批次

- 输入：120 张 JPEG，9 类分布为螺栓缺失 21、油漆剥落 19、线缆风管松动 17、部件形变 17、螺栓松动 16、异物 10、裂纹 9、方孔锁未锁紧 6、漏油 5；
- 规划：4 路，120 次成功调用（另有 4 次失败重试），114 张 planned，6 张方孔锁 `planning_no_target`；
- 生图：4 路，708 张成功；7 次失败尝试（1 次 DNS、1 次 HTTP 400、5 次 unknown）全部重试成功，无候选因技术失败跳过；
- 审图：4 路，338 组全部成功，未触发熔断；
- 并发口径：第三轮只对生图和审图加验收限流（`IMAGE_FLOW_GENERATION_CONCURRENCY=4`、`IMAGE_FLOW_REVIEW_CONCURRENCY=4`）；规划从第二轮起就是默认 4 路，第三轮没有改动；
- 结果：`ai_pass` 665（93.9%）、`ai_fail` 19（2.7%）、`human_review/human_pass` 24（3.4%）；
- 退图原因：15 张 `WRONG_TARGET`、3 张 `VARIANT_MISMATCH`、1 张 `ARTIFACTS`；人工原因：21 张 `DEFECT_TOO_SUBTLE`、3 张 `BORDERLINE`；
- 端到端 2 小时 35 分 36 秒，折合 **273 张/小时**、**46 张原图/小时**；
- 哈希：708 张发布 PNG 全部匹配；`_ai-review.md` 7 份；批次记录 `issues: []`；
- 结论：`ai_fail` 回到可解释的 2.7%，且退图原因具体（错位、变体、伪影），不是笼统的「太轻微」。

### 10.5 第四轮：118 张，验证生图并发 8

- 输入：118 张（8 类，无方孔锁）；
- 本轮前先修复了限流器的槽位交接问题：旧实现在槽位释放瞬间，新任务可能抢在排队任务前进入，低概率导致实际在途超过上限；修复后释放的槽位直接交给排队任务，新增两组测试覆盖峰值等于上限；
- 并发：规划 4 / 生图 8 / 审图 4（`IMAGE_FLOW_GENERATION_CONCURRENCY=8`，规划与审图保持默认 4）；
- 规划：118 次成功（另有 1 次 HTTP 502、2 次 503 重试成功）；生图：664 张一次成功；审图：294 组全部成功，未触发熔断；
- 结果：`ai_pass` 607（91.4%）、`ai_fail` 54（8.1%）、`human_review/human_pass` 3（0.5%）；
- 退图原因：33 张 `WRONG_TARGET`、12 张 `TEXT_CHANGED`、8 张 `VARIANT_MISMATCH`、1 张 `ARTIFACTS`；人工原因：2 张 `BORDERLINE`、1 张 `DEFECT_TOO_SUBTLE`；
- 端到端 38 分 22 秒，折合 **1,039 张/小时**，是第三轮 4/4 口径的约 3.8 倍；
- 哈希：664 张全部匹配；`_ai-review.md` 9 份；批次记录 `issues: []`；
- 结论：提高生图并发显著提速且不影响一次性成功率；但 `ai_fail` 升到 8.1%，新增 12 张「文字被改」，说明更快生成没有自带质量变化，退图率主要由数据集和规则决定。

### 10.6 第五轮：69 张，方孔锁专项核对

- 输入：69 张（66 planned + 3 张方孔锁 `planning_no_target`）；
- 并发：规划 4 / 生图 8 / 审图 4；
- 规划：69 次成功（另有 3 次超时、1 次 `INVALID_PLAN_STRUCTURE` 重试成功）；生图：336 张成功（另有 2 次 unknown 重试成功）；审图：182 组全部成功；
- 结果：`ai_pass` 321（95.5%）、`ai_fail` 8（2.4%）、`human_review/human_pass` 7（2.1%）；
- 退图原因：3 张 `WRONG_TARGET`、2 张 `TEXT_CHANGED`、2 张 `CONFIRMED_NO_DEFECT`、1 张 `VARIANT_MISMATCH`；人工原因：7 张 `DEFECT_TOO_SUBTLE`；
- 方孔锁专项：29 张原图中 26 张 planned、3 张无可辨目标；89 张候选里 82 张 AI 通过、2 张退图（`TEXT_CHANGED`）、5 张转人工（缺陷过轻）；
- 端到端 1 小时 13 分 52 秒，折合 **273 张/小时**——同样 4/8/4 配置却和第三轮持平，说明吞吐高度依赖供应商状态，8 路不构成承诺；
- 哈希：336 张全部匹配；`_ai-review.md` 6 份；批次记录 `issues: []`；
- 结论：AI 分类表面很好（方孔锁 92% 通过），但**人工抽查发现部分通过图的转动实际不合格**，暴露了审图模型对「小目标转动幅度」的误判，这直接推动了规则 v2 的方孔锁条款。

### 10.7 第六轮：154 张，审图技术失败路由验证

- 输入：154 张 JPEG，覆盖全部 9 类（方孔锁 6 张）；
- 并发：规划 4 / 生图 8 / 审图 4；
- 规划：154 次全部成功；生图：926 张成功（另有 1 次 HTTP 400、1 次 unknown 重试成功）；审图：476 组成功，另有 2 次超时、1 次 503 按技术失败转人工；
- 结果：`ai_pass` 875（94.5%）、`ai_fail` 28（3.0%）、`human_review/human_pass` 23（2.5%）；
- 退图原因：25 张 `WRONG_TARGET`、2 张 `CONFIRMED_NO_DEFECT`、1 张 `SUBJECT_CHANGED`；人工原因：11 张 `DEFECT_TOO_SUBTLE`、3 张 `NOT_VISIBLE`、9 组审查技术失败（6 次超时、3 次 503）；
- 端到端 1 小时 4 分 40 秒，折合 **859 张/小时**；
- 哈希：926 张全部匹配；`_ai-review.md` 14 份；批次记录 `issues: []`；
- 结论：审图侧偶发超时和 503 被正确路由到人工复核，没有误进 `ai_fail`；人工抽查再次确认方孔锁是主要短板，螺栓松动「做的其实还不错」。

### 10.8 第七轮：263 张，最大规模批次与规则 v2 的动因

- 输入：263 张 JPEG（259 planned、2 张方孔锁无可辨目标、2 张螺栓松动规划重试耗尽跳过）；
- 并发：规划 4 / 生图 8 / 审图 4；
- 规划：261 次成功（另有 12 次 `INVALID_PLAN_STRUCTURE`、4 次 502/503、1 次超时重试成功）；生图：1,633 张成功（另有 4 次 400、2 次 500、12 次 503、44 次 unknown/超时全部重试成功）；审图：756 组全部成功；
- 结果：`ai_pass` 1,513（92.7%）、`ai_fail` 62（3.8%）、`human_review/human_pass` 58（3.6%）；
- 退图原因：45 张 `WRONG_TARGET`、8 张 `VARIANT_MISMATCH`、4 张 `ARTIFACTS`、3 张 `TEXT_CHANGED`、2 张 `CONFIRMED_NO_DEFECT`；人工原因：56 张 `DEFECT_TOO_SUBTLE`、2 张 `BORDERLINE`；
- 端到端 2 小时 6 分 16 秒，折合 **776 张/小时**；
- 哈希：1,633 张全部匹配；`_ai-review.md` 13 份；批次记录 `issues: []`；
- 人工复核结论：**方孔锁在 `ai_pass` 里问题特别大**（AI 审图把大量不合格转动判为通过），螺栓松动「做的其实还不错」；据此 `config/defect-rules.json` 升级 v2：螺栓松动要求每条提示词写固定参照且退出量与间隙/螺纹联动，方孔锁按占比区分「轻转」和「更明显的转角」并保留参照和编辑边界。**v2 尚未用真实批次验证效果。**

### 10.9 七轮对比：哪些能说明问题，哪些不能

**能说明的：**

1. **分流从「过严」到「过松」再到「可解释」**：第一轮 31/36 退图是「太轻微」，第二轮只剩 1 张退图、67 张人工，第三轮起退图率稳定在 2.4~8.1% 的可解释区间且全部有具体原因码。校准动作包括：区分「确认无缺陷」与「看不清」、要求错位必须给观察位置、同区域轻微偏移不退图、九类规则细化变体轴。
2. **吞吐主要由供应商状态决定，其次才是本地并发**：规划串行 223 张/小时 → 生图/审图 4/4 时 273 → 不限并发 495 → 生图 8 路时 776~1,039；同样 4/8/4 配置的第五轮却只有 273。继续加并发不会线性增长，瓶颈在供应商限流、网络和单张生成时间。
3. **文件安全**：七轮累计 4,787 张发布 PNG 全部哈希匹配，没有覆盖、没有临时残留；第三轮 7 次、第七轮 44 次生图失败/unknown 尝试全部重试成功，没有把技术失败混进 `ai_fail`。

**不能说明的：**

- **通过率不能跨轮比较**：数据集从 27 张 PNG 换到最多 263 张 JPEG，并发从 4/4/4 换到 4/8/4，审查规则也在变；任何单轮的通过率只代表当轮规则和样本下的结果。
- **AI 通过不等于人工通过**：`ai_pass` 是第一轮分类，人工仍可自由移动；第五~七轮的人工抽查证实方孔锁在 `ai_pass` 里仍有不少问题图，规则 v2 正是为此调整，但**尚未用真实批次验证效果**。
- **吞吐不是承诺值**：供应商限流、网络、图片大小、候选数量和机器资源都会变化。正式默认生图/审图不限并发；长时间全量批次建议用 `IMAGE_FLOW_GENERATION_CONCURRENCY` / `IMAGE_FLOW_REVIEW_CONCURRENCY` 限流，稳定性和供应商友好度更好。
- **方孔锁门槛待确认**：第三、五、七轮共 11 张方孔锁 `planning_no_target`，没有生成；这是规划模型判断「没有可辨目标」，不等于图片一定不可用，需要人工抽查。

### 10.10 如何复现一次真实验收

真实调用会产生费用，每一步都需要操作者单独授权。命令里的路径换成你自己的。

#### 只规划

```bash
node scripts/real-acceptance.mjs prepare \
  --config 'D:\code\image-flow\config\default.json' \
  --source-dir 'D:\image-test\九类验收原图' \
  --output-parent-dir 'D:\image-test\九类验收输出' \
  --confirm-real-planning true
```

`prepare` 只规划，不生图、不审图；返回 target/v、候选数和后续基础调用数。需要每类多张时加 `--images-per-category 3`，每类数量必须一致。

#### 单 target 连通性小样

```bash
node scripts/real-acceptance.mjs smoke \
  --config 'D:\code\image-flow\config\default.json' \
  --batch-id '<prepare 返回的 batch_id>' \
  --source-group '<原图组 ID>' \
  --category '<中文类别>' \
  --target-id target01 \
  --confirm-real-smoke true
```

只执行一个 target 的候选和一组审图，验证生图、DeepSeek 协议和 JSON 是否正常；完成后批次回到 `stopped`。

#### 执行剩余候选

```bash
node scripts/real-acceptance.mjs execute \
  --config 'D:\code\image-flow\config\default.json' \
  --batch-id '<batch_id>' \
  --confirm-real-run true
```

已完成工作和已分类候选不会重复调用。`smoke` / `execute` 默认用 4/4 限流，可用 `--generation-concurrency` 和 `--review-concurrency` 调整。

#### 完整批次

完整原图集走 MCP `run`，需要操作者明确给出本次目录和真实运行授权。`run` 立即返回 `batch_id`，之后用 `status` / `resume` / `stop` 控制。

> 七轮的真实批次记录都在作者本机的 `G:\image-flow\生图记录\batches\<batch_id>\execution-summary.json`，不随仓库分发。

---

## 11. 开发与验证

### 11.1 项目校验

```bash
cd /d/code/image-flow   # 换成你克隆的位置
node --test
node scripts/validate-project.mjs
npm ls --depth=0
```

测试临时目录默认为 `G:\image-flow\生图记录\test-tmp`，可用 `IMAGE_FLOW_TEST_TEMP_ROOT` 覆盖；测试创建的子目录由框架自动清理。

当前结果：

```text
137/137 tests passed
0 skipped
Validation passed
@modelcontextprotocol/sdk@1.32.2
```

G 盘负载较高时，可用 `node --test --test-concurrency=2` 跑全量测试，降低测试盘 I/O 竞争；该参数不改变插件的运行并发。

依赖安全审计：

```bash
npm audit --omit=dev --registry=https://registry.npmjs.org
```

当前官方 registry 审计结果为 0 个漏洞。

七轮真实批次（见 §10）不属于自动化测试，测试过程不调用真实供应商；测试通过数不包含真实生图和审图结果。

### 11.2 自动化覆盖范围

- 九类规则完整性、精确中文白名单、未知类别/英文 ID/别名拒绝；
- 中文路径、PNG 结构、CRC、尺寸和确定性命名；
- AI 自主数量规划、5/10 边界、6/11 超限全候选执行及 status/prompts 警告；
- 规划峰值 4、完成补位、停止/恢复不重复、失败隔离、重试连续及并发产物完整；
- 限流器槽位交接：释放的槽位直接交给排队任务，容量 1 和 8 下实测峰值不超过上限；
- 九类 fake 全流程、规划上下文、逐图标签、可辨性三态和规则缓存指纹；
- 两阶段验收 prepare/resume 不重复规划，且 prepare 不提前生图或审查；
- 单 target smoke 回到 stopped、全量不重复生图/审图，生图与审图 4/4 并发上限；
- DeepSeek Anthropic 请求/图片格式、规划与审图独立客户端及模型路由；
- 明确缺陷缺失与不可辨分别分流、错位位置证据和 `_ai-review.md` 防覆盖；混合 PNG/JPEG 输入、PNG 输出及方孔锁无目标时不生图、不重试；
- base64/URL、明确失败、unknown 和下载恢复；
- 最多 6 次规划/生图调用及跨恢复累计；
- target 组审查、部分有效结论和技术失败转人工；
- NTFS 不覆盖发布、并发 prompts 创建、junction 拒绝和哈希异常；
- 多批次、独立 Worker、停止、崩溃恢复、控制父进程退出；
- MCP 四工具、结构化错误及密钥/Authorization/base64 否定检查；
- MCP 客户端实际启动 fake Worker，以及 pass、严重 fail、轻微 uncertain、无变化 uncertain、边界 uncertain 和技术失败的分类与说明文档。

这些结果不等于 ZCode 实机验收，也不等于真实供应商兼容性证明。

人工验收记录：[tests/mcp/host-acceptance.md](tests/mcp/host-acceptance.md)。

---

## 12. 常见问题 FAQ

### 关闭 Agent 对话框后，批次会停止吗？

设计上不会。`run` 启动的是 detached 独立 Worker，不依赖持续打开的 MCP 工具调用。可以用新会话中的 `status` 查询。

该能力已通过真实 Node 子进程测试；ZCode 宿主中的对话框场景仍列在人工验收清单中。

### 电脑重启后会继续吗？

电脑关闭时本地 Worker 必然停止，它不是云端任务。重启后对未完成批次调用 `resume`，插件根据 SQLite 和内部恢复文件继续。

### `stop` 是立即强制结束吗？

不是。它停止新增模型请求，让在途请求完成必要收尾后退出。需要强制结束时不应通过删除输出目录来代替批次控制。

### `unknown` 为什么也可能重试？

这是明确选择的风险策略：请求已经发出，但本地无法确认供应商是否受理。自动重试可能重复生成和重复收费，attempt 记录用于后续对账。

### 失败候选会进入 `ai_fail` 吗？

不会。`ai_fail` 只表示 AI 成功审查并明确判断质量不通过。规划、生图、下载最终跳过没有结果图片，只保留技术记录；审查技术失败则进入人工复核目录。

### AI 返回 `uncertain` 会重试吗？

不会。有效 `uncertain` 是正常审查结论，直接进入 `human_review/human_pass`。技术失败也进入同一目录，但内部记录会区分二者。

### 同 target 图片很多时会拆成小组吗？

不会。契约是同一原图、同一 target 的全部成功下载 v 一次输入。如果供应商无法处理该请求，按审查技术失败转人工，不擅自改变分组。

### 会不会覆盖旧图片？

不会。发布使用目标目录内临时写入、重新哈希和硬链接不覆盖创建。若文件已存在，只有路径、候选身份和哈希一致才收养，否则报 `OUTPUT_NAME_CONFLICT`。

### 能否保证不限并发下速度最快？

不能。不限并发只是插件不额外设置软件上限，供应商限流、网络、候选数量、重试和机器资源都会影响吞吐。

### AI pass 可以作为最终质量保证吗？

不能。AI 审查是第一轮分类，人工仍可自由复核和移动图片。

### 我没有 G 盘，能跑吗？

能。改 `config/default.json`（以及 `config/fake.json`）的 `runtime.runtimeDir`，用你已有的盘符或 `%LOCALAPPDATA%\image-flow\batches`。代码不需要改，见 §5.6。

### 能换供应商或换模型吗？

能，但要同时改 `baseUrl`、`allowedHosts`、`downloadAllowedHosts` 和模型 ID；审图端还必须兼容 Anthropic Messages 协议。协议不兼容时需要改审图客户端，这不在当前支持范围内。

### 为什么第三轮 `ai_fail` 只有 2.7%？

`ai_fail` 只统计 AI 能指出具体问题的图，不是错误率。轻微、看不清或拿不准的情况按契约进入 `human_review`，所以 2.7% 不代表 97.3% 都完美。人工仍应抽查。

### 七轮通过率能直接比较吗？

不能。七轮的数据集、输入格式、并发和审查规则都变过；第七轮后升级的规则 v2 也未经真实批次验证。通过率变化主要反映规则校准和数据集构成，不单是模型能力。可比的是同一规则、同一数据集、同一并发下的重复运行。

### 第一次跑真实批次前应该做什么？

先跑 `npm test` 和 `node scripts/validate-project.mjs`，再用 fake 配置走一遍 `run/status`，确认 `provider_mode=fake`；最后移除 fake 覆盖，确认 `status` 显示 `provider_mode=https`，再小批量授权真实调用。见 §5.8。

---

## 13. 相关文档

- [需求与实施设计](docs/design.md)（实施阶段设计记录，当前行为以本 README 为准）
- [ZCode 宿主与真实运行验收清单](tests/mcp/host-acceptance.md)（作者本机历史清单，部分状态早于第三轮）
- [默认配置](config/default.json)
- [九类缺陷规则](config/defect-rules.json)
- [真实九类两阶段验收入口](scripts/real-acceptance.mjs)
- [第二阶段双供应商安全启动入口](scripts/real-execute-secure.ps1)
- [fake 配置](config/fake.json)

---

## 14. 附录：给同学 Agent 的配置提示词

把下面整段复制到同学的 ZCode 对话框。它会约束 Agent 只改配置、不碰运行代码、不发起真实模型调用，并以 fake 冒烟通过作为完成标准。

```text
你是我的 Windows 本机配置助手。我要在这台电脑上配置 ImageFlow——一个以 MCP 插件形态运行的本地批量生图与 AI 审图系统。仓库地址：https://github.com/zhongjuxin/image-flow

你的任务：带我完成仓库准备、依赖安装、本机路径与供应商配置、ZCode 插件加载、自动化测试和 fake 冒烟。不要发起任何真实模型请求。

====================
一、硬性边界（任何情况下都不能违反）
====================
1. 只允许修改这些文件：
   - config/default.json
   - config/fake.json
   - 只有我明确选择 PowerShell DPAPI 启动器时，才允许修改 scripts/image-flow-credentials.ps1 的第 1 行和第 6 行。
   禁止修改 src/、prompts/、tests/、package.json、package-lock.json、.mcp.json、.zcode-plugin/ 下的任何内容。
2. 禁止执行 git commit、git push、git reset --hard、git clean、删除文件或目录。配置改动用 git diff 给我看即可。
3. 禁止读取、回显、复制或写入任何 API 密钥、Authorization、DPAPI 凭据文件或图片 base64。不要执行 env、set、export -p 或任何列出全部环境变量的命令。检查密钥只能用“是否存在”的布尔判断。
4. 禁止发起真实生图或真实审图请求。fake 模式除外。任何真实调用都必须等我明确说“授权真实运行”，并给出当次目录。
5. 每次修改文件前，先用一句话说明：改哪个文件、哪个字段、旧值 → 新值、为什么；等我确认后再改。
6. 不要安装或升级 Node、npm，也不要新增或升级依赖包；允许执行 npm ci 按 lockfile 安装。不要执行 npm audit fix、npm update。Node 版本不对就停下来告诉我，由我自己安装。
7. 遇到错误先读错误码和 README §5.9，先报告原因和方案；不要为了绕过错误去改运行代码。
8. 如果我不小心把密钥粘贴到聊天里，立即停止，提醒我作废并轮换该密钥，不要把它写进任何文件。
9. 不要猜配置字段。README 和 config 里没有的字段，先问我。

====================
二、开始前：只读检查
====================
先不要改任何文件，按顺序检查并汇报：
1. 操作系统是不是 Windows 10/11；
2. node --version 是不是 24.x；npm --version 是否可用；
3. git --version 是否可用；
4. 仓库克隆在哪个绝对路径；如果还没有克隆，先告诉我，让我自己完成克隆或确认我有仓库访问权限；不要尝试绕过权限；
5. git status 是否干净；如果不干净，先列出已有改动，不要覆盖我的修改；
6. 读取 README 的 §5.6、§5.7、§5.8、§5.9；
7. 读取 config/default.json 和 config/fake.json，列出 runtime.runtimeDir、provider、reviewProvider 的当前值；
8. 检查 node_modules 是否存在。

汇报格式：本机现状 / 缺失项 / 建议修改项。不要先动手。

====================
三、逐项收集我的配置
====================
一次只问一组，不要一次问完。每问一组，等我回答后再问下一组。
1. 仓库的绝对路径是什么？
2. 运行时记录目录用哪个盘？建议 D:\image-flow\runtime\batches 或 %LOCALAPPDATA%\image-flow\batches。不要用只读目录、网络盘或仓库内部目录。
3. 你是否使用 README 里的同一个内部供应商？
   - 是：provider.baseUrl、allowedHosts、downloadAllowedHosts、imageModel、visionModel 全部保留默认，只改 runtimeDir。
   - 否：请提供 Images API 的 baseUrl、主机名、生图模型 ID、规划视觉模型 ID。提醒我：baseUrl 的主机名必须同时出现在 allowedHosts 和 downloadAllowedHosts 里。
4. 审图是否仍使用 DeepSeek 的 Anthropic Messages 接口？
   - 是：reviewProvider 保留默认。
   - 否：请提供 baseUrl、主机名、模型 ID；提醒我协议必须是 Anthropic Messages，否则当前代码不支持。
5. 你是否要使用 PowerShell DPAPI 启动器？
   - 是：请提供凭据文件路径，并确认两个供应商主机名；我只改脚本第 1 行和第 6 行。
   - 否：跳过脚本，后面用 Windows 用户环境变量提供密钥。
6. 你的输出目录准备放在哪里？提醒我：输出父目录必须已存在、可写、是本地 NTFS，且不能放在原图目录里面。

====================
四、修改配置
====================
只改这些字段，其他字段一律不动，尤其不要改 schemaVersion、并发、重试、超时和 transport 限制：
config/default.json：
- runtime.runtimeDir → 我给你的目录
- 如果换供应商：provider.baseUrl、provider.allowedHosts、provider.downloadAllowedHosts、provider.imageModel、provider.visionModel
- 如果换审图：reviewProvider.baseUrl、reviewProvider.allowedHosts、reviewProvider.model
config/fake.json：
- runtime.runtimeDir → 我给你的 fake 目录，建议与真实批次分开
如果使用 DPAPI 启动器：
- scripts/image-flow-credentials.ps1 第 1 行 → 我的凭据文件路径
- 第 6 行 → 我的两个供应商主机名

每次改完，运行 git diff -- <文件> 把差异摘要给我看；不要 git add、git commit。

====================
五、安装与自检
====================
在仓库根目录依次执行，每步把结果告诉我：
1. npm ci
2. node scripts/validate-project.mjs
3. node --test
   - 如果因为磁盘 I/O 或超时失败，改用 node --test --test-concurrency=2 重跑，并说明这只是测试参数，不改变插件运行并发。
   - 如果不是超时，而是真实断言失败，停下来报告，不要继续。
通过标准：全部测试通过、0 skipped、Validation passed；当前仓库应为 137/137。

====================
六、加载 ZCode 插件
====================
1. 告诉我打开 ZCode → 设置 → Plugin Management → 添加本地插件目录；
2. 目录填仓库的绝对路径；
3. 启用插件，新开一个会话；
4. 确认 MCP 服务 image-flow 已连接；
5. 确认工具列表恰好是四个，分别对应 run、status、resume、stop，不多不少。
如果连接失败或工具数量不对：先报告现象和错误信息，不要改 .mcp.json 或运行代码。

====================
七、fake 冒烟（本轮的完成标准）
====================
1. 让我准备一个测试原图目录，例如 D:\image-test\漏油\group_000001.png。一级目录必须是 9 个中文类别之一，只放一张能正常打开的 PNG/JPG；输出父目录必须另外创建并已存在。
2. 在启动 ZCode 的进程环境里设置：
   IMAGE_FLOW_CONFIG=<仓库绝对路径>\config\fake.json
   IMAGE_FLOW_ALLOW_FAKE=1
   提醒我：改完环境变量要完全退出并重启 ZCode，新的 MCP 子进程才会继承。
3. 新开会话，让我对你说：“使用 image-flow 启动批次，原图目录是 <路径>，输出父目录是 <路径>。”
4. 调用 run，保存返回的 batch_id。
5. 调用 status，确认 provider_mode=fake。
6. 等批次结束，检查输出目录是否出现 ai_pass、ai_fail、human_review、prompts.md。
7. 把 batch_id、输出目录、status 摘要、分类数量汇报给我。
8. 提醒我：移除 IMAGE_FLOW_CONFIG 和 IMAGE_FLOW_ALLOW_FAKE 并重启 ZCode 后，status 必须显示 provider_mode=https，才能跑真实批次。

====================
八、配置 API 密钥（只查存在性，不读取值）
====================
先解释清楚：程序要求三个环境变量，但实际通常只需要两把钥匙。
- IMAGE_API_KEY：生图供应商的 key；
- VISION_API_KEY：规划视觉模型的 key；如果生图和规划是同一个供应商、同一把 key，就填相同值；
- REVIEW_API_KEY：审图供应商（DeepSeek）的 key，必须单独。
所以：
- 同一内部供应商 + DeepSeek 审图：准备两把钥匙，IMAGE_API_KEY 和 VISION_API_KEY 填同一个值；
- 生图和规划用不同供应商或不同 key：才需要三把。

设置方式，默认按 ZCode/MCP 方式：
1. 让我自己打开“系统属性 → 环境变量”，在“用户变量”里新建上面三个变量；
2. 告诉我每个变量填哪把钥匙，但不要让我把值发到聊天里；
3. 设置完成后，完全退出并重启 ZCode；
4. 你可以检查变量是否存在，例如：
   [bool]$env:IMAGE_API_KEY
   [bool]$env:VISION_API_KEY
   [bool]$env:REVIEW_API_KEY
   只允许输出 True/False，禁止输出变量值；
5. 如果三项都是 True，告诉我“密钥存在性检查通过”；否则指出缺哪一项，让我补。
如果我选择 DPAPI 启动器：只在我明确要求时，带我运行 real-execute-secure.ps1 -SaveCredentials，由我本人在不显示密码的窗口输入，你不要读取或打印任何值。
注意：DPAPI 启动器只给 real-execute-secure.ps1 / real-acceptance.mjs 启动的子进程注入密钥，不会改变 ZCode 里 MCP run 的进程环境；如果我要在 ZCode 对话框里 run 真实批次，仍然要按上面的用户环境变量方式设置。

====================
九、收尾报告
====================
按下面格式汇报：
1. 修改过的文件：路径、字段、旧值 → 新值；
2. npm ci / validate / test 的结果；
3. ZCode 插件与四个 MCP 工具的状态；
4. fake 批次：batch_id、输出目录、ai_pass/ai_fail/human_review 数量；
5. 密钥存在性：三个变量分别 True/False，不显示值；
6. 还没做的真实运行步骤，以及需要我确认的事项；
7. 明确写一句：本轮没有发起任何真实模型调用。

====================
十、遇到这些错误时
====================
- API_KEY_REQUIRED：不要猜密钥，回到第八步检查存在性；
- FAKE_MODE_DISABLED：确认 IMAGE_FLOW_ALLOW_FAKE=1；
- INVALID_API_BASE：baseUrl 的主机名必须同时出现在 allowedHosts 和 downloadAllowedHosts；
- INVALID_RUNTIME_DIR：runtimeDir 必须是绝对路径；
- SOURCE_NOT_FOUND / OUTPUT_PARENT_NOT_FOUND：先创建目录；
- UNSUPPORTED_CATEGORY：一级目录只能是九个中文类别；
- SOURCE_FORMAT_MISMATCH：后缀和实际内容不符，重新导出或改后缀；
- DUPLICATE_SOURCE_GROUP：同类别下文件名主体必须唯一；
- OUTPUT_NAME_CONFLICT：换新的输出父目录，不要删旧图；
- BATCH_STATE_CONFLICT：不要手改 SQLite，保留目录并报告；
- EACCES / EPERM：换一个有写权限的本地 NTFS 路径。
任何涉及真实生图或审图的请求：停下来，等我明确授权。

====================
十一、现在开始
====================
先用一句话复述你的理解，列出你准备执行的步骤和会修改的文件，等我确认后再开始第二步。
```

这段 prompt 不包含任何密钥；密钥由同学本人在本机设置。Agent 只允许检查变量是否存在，不得读取或回显值。
