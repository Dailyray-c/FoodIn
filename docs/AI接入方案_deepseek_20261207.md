# FoodIn × DeepSeek AI 接入方案

> 状态：**P0 代理 + P1 找商品 + P2 菜谱 + P3 语音已实现并本地验证**（未发布）；待回归 / bump / 发布
> 编写日期：2026-12-07
> 基线版本：**v2.38.1 / SW v126**（线上一致）
> 适用需求：模糊信息找商品、菜谱推荐、语音识别

---

## 0. 一页结论

| 项 | 结论 |
|---|---|
| 接入方式 | **不新增后端平台**，复用现有 `proxy/server.js`（已发布在 WorkBuddy），新增 `/ai/chat`、`/ai/asr` 两个薄路由 |
| 密钥边界 | `DEEPSEEK_API_KEY` 只存在代理的环境变量或 `proxy/secrets.json`，**前端、仓库、云同步一律不出现** |
| 模型 | 默认 `deepseek-flash`（1M 上下文、支持 JSON 输出/工具调用/视觉，价格最低）；`deepseek-v4-pro` 作为可选高质量档 |
| 思考模式 | **默认关闭**（`thinking:{type:'disabled'}`）——搜索/菜谱要的是低延迟，不是长推理 |
| 模糊找商品 | 把库存压缩成 JSON 目录交给模型，模型只允许返回**已有 id** + 可套用的搜索 token；前端校验 id，失败降级本地模糊匹配 |
| 菜谱推荐 | 同一份目录 + 「临期优先 / 用时 / 几人份」约束，输出 3 道菜的结构化 JSON；**MVP 只读，不自动扣库存** |
| 语音识别 | 浏览器 `MediaRecorder` 录音 → **前端转 16k 单声道 PCM16 WAV** → `/ai/asr`。❗DeepSeek 只收 WAV / Ogg Opus，浏览器默认的 webm 不能直传 |
| UI 入口 | 首页顶栏新增 ✦ 按钮 → 全屏「AI 助手」面板（`z-50`），面板内两个模式：找商品 / 今天吃什么 |
| 部署影响 | **GitHub Pages 链路零改动**；只需重新发布一次代理（同一 App，地址不变） |
| 成本 | 单次找商品 ≈ ¥0.01，单次菜谱 ≈ ¥0.03，60 秒语音 ≈ ¥0.007；日常家用**每月 < ¥10** |
| 建议版本 | 新功能 → **v2.39.0**，SW **v127** |

---

## 1. 项目现状核对（需求 1 的答案）

### 1.1 仓库与线上

| 项 | 值 |
|---|---|
| 仓库 | `https://github.com/Dailyray-c/FoodIn.git`，分支 `master` |
| 本地代码 | `c984abc`（v2.38.1） |
| 远程 HEAD（2026-12-07 核对） | `1c0a4ec`，比本地多 **6 个** `chore: daily inventory backup [skip ci]` 提交 |
| 差异结论 | 业务代码**完全一致**，本地仅缺 CI 每日备份提交；`backups/` 不要手动提交 |
| 线上地址 | `https://dailyray-c.github.io/FoodIn/` |
| 版本 | `CURRENT_VERSION = 2.38.1`（`index.html:4385`），SW `CACHE_NAME = v126` |

### 1.2 部署方式

```
git push origin master
  └─ GitHub Actions: .github/workflows/deploy.yml
       ├─ 只 cp 白名单到 _site/：
       │    index.html / styles.css / service-worker.js / manifest.json
       │    icon-180|192|512.png / vendor/
       └─ upload-pages-artifact → deploy-pages
            └─ https://dailyray-c.github.io/FoodIn/（约 1 分钟生效）
```

关键事实：

- **没有构建框架**，唯一构建动作是 `npx tailwindcss -i ./src/tailwind.css -o ./styles.css --minify`。
- **GitHub Pages 只能托管静态文件**，不能跑 Node 代理。所以任何 AI 调用都必须走外部代理。
- 改过 `service-worker.js` 后线上要刷新两次才拿到新资源。
- 发布脚本：常规用 `./push-safe.sh`；`push-safe.sh` 的白名单**不含 `proxy/`**，代理改动需单独 `git add proxy/...`。
- 本机推送需 40 位 PAT（见 `.workbuddy/memory/MEMORY.md`），且**禁止 `git add .` / `-A`**。

### 1.3 现有后端能力（AI 接入的落点）

| 项 | 现状 |
|---|---|
| 代理文件 | `proxy/server.js`（Node 单文件、零依赖，12KB） |
| 现有路由 | `GET /health`、`POST /baidu-receipt`、`POST /baidu-ocr` |
| 密钥来源 | 环境变量优先 → 同目录 `proxy/secrets.json` 兜底（已 gitignore） |
| 已发布地址 | `https://foodin-baidu-receipt.app.workbuddy.host/?sharecode=…`（**带访问码**） |
| 前端拼接 | `buildProxyUrl(base, endpoint)`（`index.html:8603`）——用 URL 对象改 pathname、保留 search，**不能朴素字符串拼接** |
| 代理地址设置 | `settings.ocrProxyUrl`（高级设置页，`index.html:2590`） |
| 备选实现 | `proxy/deno.js`、`proxy/worker.js`（协议与 Node 版一致；Deno Deploy 官方已宣布停服，不建议） |

> **结论**：AI 直接复用这套代理与 `buildProxyUrl` 机制，是改动面最小、密钥最安全的路径。

### 1.4 AI 接入相关的代码坐标

| 位置 | 行号 | 说明 |
|---|---|---|
| `settings` reactive | 4386 | 现有设置项集中定义 |
| `SETTINGS_SYNC_SCHEMA` | 4494 | 云同步字段白名单（新增设置必须登记） |
| `products` / `records` | 4382 / 4383 | 库存与流水 |
| `parseSearchQuery` | 4591 | 现有搜索语法：`#分类` `@位置` `&状态` `?空值` |
| `matchesProduct` | 4612 | 现有匹配逻辑（子串 + 分类/位置/状态） |
| `filteredProducts` | 5728 | 首页列表计算属性 |
| `addRecord` | 6713 | 流水写入（吃/浪费/加热） |
| 高级设置页模板 | 2399–2646 | 新设置卡的落点 |
| `showTip` | 6488 | 长说明 / 失败 / 引导弹窗 |
| `saveData` / `loadData` | 6602 / 6622 | 本地持久化 |
| `window.__foodin` | 11303 | E2E 白名单 |
| `return {}` | 11305 | 模板白名单 |

### 1.5 必须遵守的工程约束（改代码前先过一遍）

1. **密钥绝不进前端**。网页里的任何字符串都是公开的，`DEEPSEEK_API_KEY` 只能在代理。
2. **新增状态/函数必须同时进 `return {}` 与 `window.__foodin`**，否则「UI 正常但不落盘 / 测不到」。
3. **发布前必跑** `tools/chk_exports.py` 与 `node --check service-worker.js`。
4. **同文件多 Edit 必须串行**（一条消息一个 Edit）。
5. **新增 utility class 必须重编译 Tailwind**；组件类自带 `font-size` 必须登记 fontScale 三档。
6. **弹层只有 `z-40` / `z-50` 两档**；居中确认用 `.fi-modal`，全屏流程用 `z-50` 自绘。
7. **提示二选一**：成功类用 toast；失败 / 引导 / 长说明（>22 汉字）用 `showTip`。
8. **验收顺序**：改代码 → 截图交用户确认 → 才跑回归 → 才 push。

---

## 2. DeepSeek API 核对（2026-12-07 官方文档）

### 2.1 基础信息

| 项 | 值 |
|---|---|
| OpenAI 兼容 base_url | `https://api.deepseek.com` |
| Anthropic 兼容 base_url | `https://api.deepseek.com/anthropic` |
| Chat 端点 | `POST https://api.deepseek.com/chat/completions` |
| ASR 端点 | `POST https://api.deepseek.com/v1/tools/asr` |
| 鉴权 | `Authorization: Bearer <DEEPSEEK_API_KEY>` |
| 模型 | `deepseek-flash`（V4.1-Flash-1017）、`deepseek-v4-pro`（V4-Pro-0813） |
| 上下文 / 最大输出 | 1M / 384K |

### 2.2 价格（每 1M token，USD）

| 模型 | 输入（缓存命中） | 输入（未命中） | 输出 |
|---|---|---|---|
| `deepseek-flash` 低谷 | $0.003 | $0.15 | $0.60 |
| `deepseek-flash` 高峰 | $0.006 | $0.30 | $1.20 |
| `deepseek-v4-pro` 低谷 | $0.022 | $0.66 | $1.98 |
| `deepseek-v4-pro` 高峰 | $0.044 | $1.32 | $3.96 |

- 高峰 = 周一至周五 UTC `01:00–04:00` 与 `06:00–10:00`（中国法定节假日除外），其余为低谷。
- 语音：ASR 列表价 **$0.116/小时**，限时 5 折 **$0.058/小时**，按秒计费。
- 视觉：每张图最多 **1024 token**，与文本合并计费。

### 2.3 能力开关

| 能力 | 结论 |
|---|---|
| JSON Output | `response_format: {"type":"json_object"}`；**prompt 里必须出现 "json" 并给示例**；建议设 `max_tokens` 防截断；模型若输出非 JSON，`content` 会被替换成**纯空格**（需重试一次） |
| 思考模式 | **默认开启，effort 默认 high**；关闭用 `"thinking": {"type": "disabled"}`；思考模式下 `temperature` 无效 |
| 工具调用 | 标准 OpenAI `tools` 格式；思考模式 + tools 时必须回传 `reasoning_content`，否则 400 |
| 视觉 | 仅 `deepseek-flash`；JPEG/PNG/GIF/WebP；base64 data URL 或公网 URL；请求体上限 48MiB |
| ASR | **只收 16-bit PCM WAV 或 Ogg Opus**；采样率 8000/16000/22050/24000/32000/44100/48000；单声道或立体声（只识别左声道）；≤8MiB；≤120 秒；无语言参数（自动检测）；不支持流式 |

> **对本项目的直接影响**：
> 1. 搜索/菜谱一律 **关思考**，否则首字延迟和输出 token 都会明显上升。
> 2. 语音必须在浏览器端转成 WAV（详见 §7），不能把 `MediaRecorder` 的 webm 直接上传。

---

## 3. 总体架构

```
┌─────────────────────────────┐
│  FoodIn PWA（GitHub Pages） │
│  index.html（Vue3 单文件）  │
│                             │
│  首页 ✦ → AI 面板           │
│   ├─ 找商品（文本/语音）    │
│   ├─ 今天吃什么（菜谱）     │
│   └─ 语音 → 16k WAV Blob    │
└──────────────┬──────────────┘
               │ HTTPS + JSON / multipart
               │ （只带业务数据，不带任何密钥）
               ▼
┌─────────────────────────────┐
│  FoodIn 代理（WorkBuddy）   │
│  proxy/server.js            │
│                             │
│  GET  /health               │
│  POST /ai/chat   ──┐        │
│  POST /ai/asr    ──┤        │
│  POST /baidu-*   ──┘        │
│                             │
│  DEEPSEEK_API_KEY 只在这里  │
└──────────────┬──────────────┘
               │ Authorization: Bearer
               ▼
┌─────────────────────────────┐
│  DeepSeek API               │
│  /chat/completions          │
│  /v1/tools/asr              │
└─────────────────────────────┘
```

**为什么不让浏览器直连 DeepSeek？**

1. 密钥必然暴露在 `index.html` 里，任何人 F12 就能拿走刷额度。
2. 即使 DeepSeek 支持 CORS，也无法限制调用量；代理可以做限流、`max_tokens` 上限和来源白名单。
3. 复用现有代理，部署与排障路径都是现成的。

---

## 4. 代理接口设计

### 4.1 新增配置

`proxy/secrets.json`（已 gitignore，永不进仓库）：

```json
{
  "BAIDU_AK": "…",
  "BAIDU_SK": "…",
  "DEEPSEEK_API_KEY": "sk-…",
  "ALLOW_ORIGIN": "https://dailyray-c.github.io"
}
```

环境变量优先，文件兜底（与现有 AK/SK 同一套逻辑）：

| 变量 | 必填 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | 是 | DeepSeek 平台申请 |
| `DEEPSEEK_BASE` | 否 | 默认 `https://api.deepseek.com` |
| `AI_MODEL` | 否 | 默认 `deepseek-flash` |
| `AI_RATE_PER_MIN` | 否 | 每 IP 每分钟请求上限，默认 `30` |
| `ALLOW_ORIGIN` | 否 | 建议收敛到 `https://dailyray-c.github.io` |

### 4.2 `GET /health`（扩展）

```json
{
  "ok": true,
  "configured": true,
  "receipt": true,
  "ai": true,
  "asr": true,
  "model": "deepseek-flash"
}
```

前端「保存并检测」只探这个接口，**不消耗任何额度**。

### 4.3 `POST /ai/chat`

请求：

```json
{
  "messages": [
    { "role": "system", "content": "…" },
    { "role": "user", "content": "…" }
  ],
  "max_tokens": 1200,
  "json": true,
  "thinking": false
}
```

代理侧白名单与上限（**不转发任意字段**）：

| 字段 | 处理 |
|---|---|
| `messages` | 只保留 `role`（system/user/assistant）与 `content`（字符串），最多 12 条，单条 ≤ 100k 字符 |
| `max_tokens` | 夹在 `64..2048` |
| `json` | 默认 `true` → `response_format: {type:'json_object'}` |
| `thinking` | 默认 `false` → `thinking:{type:'disabled'}` |
| `model` | **不接受前端指定**，固定读 `AI_MODEL` |
| 其他字段 | 一律丢弃（防越权参数） |

响应：

```json
{
  "content": "{\"ids\":[…]}",
  "finish": "stop",
  "usage": { "prompt_tokens": 5123, "completion_tokens": 280 },
  "model": "deepseek-flash"
}
```

错误：

| 状态 | 场景 | 前端文案 |
|---|---|---|
| `400` | messages 缺失/超长、body 非 JSON | 「请求格式有误」 |
| `429` | 本代理限流或 DeepSeek 限流 | 「请求太频繁，请稍后再试」 |
| `502` | DeepSeek 返回错误 | 「AI 服务暂时不可用」 |
| `504` | 超时（45s） | 「AI 响应超时，请重试」 |
| `503` | 未配置 `DEEPSEEK_API_KEY` | 「AI 未配置，请先在代理中设置密钥」 |

### 4.4 `POST /ai/asr`

- 请求：`multipart/form-data`，字段名 `file`，文件名 `speech.wav`。
- 代理**不解析 multipart**，按原始字节转发，保留原始 `Content-Type`（含 boundary）。
- 上限：**8MiB**（DeepSeek 硬限制），代理先挡一层，超出直接 `413`。
- 响应：`{ "text": "…", "duration_ms": 3200 }`。
- 错误：`400`（格式不对）、`413`（过大）、`429`（并发超 50）、`503/504`（服务忙/超时）。

> 代理侧超时建议 60s；ASR 官方 120 秒音频，实际 60 秒内返回。

### 4.5 安全与限流

```js
// 极简令牌桶：每 IP 每分钟 N 次，内存即可（单实例）
const buckets = new Map();
function allow(ip, max = 30) {
  const now = Date.now();
  const b = buckets.get(ip) || { start: now, n: 0 };
  if (now - b.start > 60_000) { b.start = now; b.n = 0; }
  b.n += 1;
  buckets.set(ip, b);
  return b.n <= max;
}
```

补充：

- `ALLOW_ORIGIN` 收敛到 Pages 域名（注意：CORS 只防浏览器，不防 curl）。
- 不记录请求体与响应体到日志（库存数据属隐私）。
- 定期轮换 `DEEPSEEK_API_KEY`；代理重启即生效。
- 若代理链接带 `?sharecode=`，**该链接本身就是凭据**，不要发到公开群。

---

## 5. 功能一：模糊查找商品

### 5.1 用户场景（验收口径）

| 输入 | 期望 |
|---|---|
| 「上次买的那个奶」 | 命中牛奶/酸奶/奶酪，按相关度排序 |
| 「冰箱里快过期的」 | 位置属于冰箱（含分区）+ 剩余天数 ≤ 7 |
| 「做汤用的」 | 紫菜、鸡蛋、豆腐、番茄等用途联想 |
| 「零度可乐」 | 精确命中；没有则明确说「库存里没有」 |
| 「那个红色的酱」 | 低置信时给出候选，并说明依据 |

### 5.2 库存目录打包

只发**必要字段**，用短键压缩 token：

```js
function buildAiCatalog(scope = 'minimal') {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return products.value.slice(0, 300).map(p => {
    const d = p.expiryDate
      ? Math.round((new Date(p.expiryDate + 'T00:00:00') - today) / 86400000)
      : null;
    const row = {
      id: p.id,
      n: p.name,
      c: p.category || '',
      l: p.location || '',
      q: p.quantity || 0,
      d
    };
    if (scope === 'full') {
      if (p.brand) row.b = p.brand;
      if (p.spec) row.s = p.spec;
      if (p.netContent) row.w = p.netContent;
    }
    return row;
  });
}
```

- **默认 minimal**：名称/分类/位置/数量/剩余天数，不含价格、备注、条码、厂家、图片。
- 商品 > 300 时：先按「临期优先 + 与查询字符重叠度」取 300，并在 prompt 里说明「目录已截断」。
- Token 估算：150 件 ≈ 4–6k token；300 件 ≈ 10k，仍在 1M 上下文内，成本可忽略。

### 5.3 Prompt（可直接用）

System：

```
你是 FoodIn 家庭库存检索助手。今天是 {YYYY-MM-DD}，临期阈值 {N} 天。

用户会用模糊、口语化的描述找商品：同义词、错别字、用途、状态、位置、时间都可能出现。
你只能从「库存目录」里选择商品，绝不能编造 id。

只输出 json，不要 markdown、不要前后缀，格式：
{
  "ids": [{"id": "目录中的 id", "why": "不超过 12 字的命中理由"}],
  "tokens": "可选：现有搜索语法，如 @冰箱 &临期 #乳品蛋类",
  "answer": "一句话说明筛选条件，不超过 30 字",
  "confidence": "high" 或 "low"
}

规则：
1. 最多 20 个 id，按相关度降序；没有匹配就返回空数组。
2. 同义词/品类要展开：「奶」→ 牛奶/酸奶/奶酪；「做汤的」→ 紫菜/鸡蛋/豆腐/番茄。
3. 「快过期/要坏了」= 剩余天数 0..N；「已经过期」= 剩余天数 < 0。
4. tokens 只在能用现有语法精确表达时给出，不确定就留空字符串。
5. 不要输出目录之外的任何商品名。
```

User：

```
库存目录（json 数组；id=商品id，n=名称，c=分类，l=位置，q=数量，d=距到期天数）：
{catalog}

查询：{query}
```

### 5.4 前端流程

```
用户输入（文本或语音）
  → 校验：aiEnabled / 代理地址 / 库存非空 / 未在请求中
  → buildAiCatalog(settings.aiDataScope)
  → aiJson([system, user], { maxTokens: 1200 })
  → 校验返回：
       ① JSON.parse 失败 → 重试一次
       ② content 为纯空格 → 重试一次
       ③ ids 过滤：只保留 products 中真实存在的 id
       ④ 去重、截断 20 条
  → 渲染结果
```

**降级链**（任何一步失败都不留白屏）：

```
AI 结果为空 / 失败
  → 若返回了 tokens：套用现有搜索语法（searchQuery = tokens）
  → 否则本地模糊匹配：字符二元组相似度 + 分类/位置子串，取前 20
  → 仍为空：showTip「没找到，换个说法试试」+ 建议示例
```

### 5.5 结果如何落到首页列表

推荐**两层**，避免污染现有搜索语法：

1. **AI 面板内直接展示结果**（轻量行卡：名称、位置、剩余天数、命中理由），点一行 → 关闭面板并滚动定位到该商品。
2. 面板底部两个动作：
   - **「只看这些」** → 设置 `aiMatchIds`，首页 `filteredProducts` 在 `aiMatchIds.length` 时按 id 过滤，顶部显示一枚可关闭的胶囊「AI 筛选 · N 件 ×」。
   - **「套用为搜索词」** → 把模型返回的 `tokens` 写入 `searchQuery`（用户可继续编辑）。

`filteredProducts` 改动（示意）：

```js
const filteredProducts = computed(() => {
  let result = products.value;
  if (aiMatchIds.value.length) {
    const set = new Set(aiMatchIds.value);
    result = result.filter(p => set.has(p.id));
  }
  if (searchQuery.value) { … }   // 原有逻辑不动
  …
});
```

> `aiMatchIds` 必须进 `return {}` 与 `window.__foodin`；并在 `resetHomeFilters()` 里清空。

### 5.6 边界

| 情况 | 处理 |
|---|---|
| 库存为 0 | 不进 AI，直接提示「先录入商品」 |
| 未配置代理 / 未开启 | `showTip` 引导去高级设置（`action: {label:'去设置', run: openAdvancedSettings}`） |
| 离线 | `navigator.onLine === false` → toast「离线时不可用」 |
| 模型返回未知 id | 静默丢弃；全部无效 → 走降级链 |
| 模型说「没有」 | 展示 answer + 本地模糊候选，不硬凑 |
| 超时 30s | 中止请求，提示重试；按钮恢复可点 |

---

## 6. 功能二：菜谱推荐

### 6.1 输入

- 库存目录（同 §5.2，默认 minimal）。
- 约束：`servings`（1–4）、`maxMinutes`（15/30/45/不限）、`taste`（清淡/下饭/随便）。
- 额外：`exclude`（「换一批」时排除上一轮菜名）。
- 临期优先：prompt 明确「优先消耗 d ≤ N 的食材」。

### 6.2 输出 Schema

```json
{
  "dishes": [
    {
      "name": "番茄炒蛋",
      "serves": 2,
      "minutes": 15,
      "uses": [
        { "id": "p_abc", "name": "番茄", "amount": "2 个" },
        { "id": "p_def", "name": "鸡蛋", "amount": "3 个" }
      ],
      "missing": [{ "name": "小葱", "amount": "少许" }],
      "steps": ["番茄切块，鸡蛋打散", "热油炒蛋盛出", "炒番茄出汁后回锅调味"],
      "why": "用掉 2 个临期番茄"
    }
  ],
  "shoppingList": [{ "name": "小葱", "amount": "1 把" }],
  "note": "总共约 40 分钟"
}
```

硬约束（前端校验）：

- `dishes.length` 3 条（不足就按实际展示）。
- `uses[].id` 必须存在于库存；不存在则从 `uses` 移除，并把该菜标记为「含非库存食材」。
- `steps` 3–6 条；`missing` 合计 ≤ 5。
- 所有文本字段截断到合理长度，防模型输出超长撑破卡片。

### 6.3 UI

- AI 面板「今天吃什么」模式：顶部三个 chip（几人份 / 用时 / 口味），一个「开始推荐」主按钮。
- 结果卡片（`.fi-card`）：
  - 标题行：菜名 + 「15 分钟」胶囊 + 「用掉 2 件临期」小字。
  - 用料行：库存内食材（绿点）/ 需购买（灰点）。
  - 步骤：默认折叠，点「看做法」展开（避免一屏太长）。
  - 底部：`换一批`（次按钮）。
- **MVP 不做自动扣库存**。二期若要做，必须走「确认弹窗 → 按 uses 逐条扣减 → 写 eat 流水 → 支持撤销」，不能一键静默改数据。

### 6.4 缓存与成本

- 缓存键：`hash(库存 id+数量+到期日) + 日期 + 偏好`，存 `localStorage`，TTL 6 小时，最多 20 条。
- 命中缓存直接渲染，卡片角标「缓存」；「换一批」强制绕过缓存。
- 库存变动（增删改）自动失效：哈希里已包含 id/数量/到期日。

### 6.5 Prompt 要点

```
你是家常菜助手。根据库存推荐 3 道能做的菜，优先用掉临期食材。
只使用目录中存在的 id 作为 uses；missing 只放少量需另买的配料。
只输出 json：{ "dishes": [...], "shoppingList": [...], "note": "" }
步骤 3–6 条、每条 ≤ 20 字；missing 合计 ≤ 5 项；不要编造 id。
用户约束：{servings} 人份，{maxMinutes} 分钟内，口味 {taste}。
```

---

## 7. 功能三：语音识别

### 7.1 硬约束（先记住这三条）

1. **格式**：只收 16-bit PCM WAV 或 Ogg Opus。
2. **时长**：≤ 120 秒（UI 上限设 **60 秒**，留余量）。
3. **大小**：≤ 8 MiB（16k 单声道 60 秒 ≈ 1.9 MB，安全）。

### 7.2 为什么必须转码

`MediaRecorder` 在 Chrome/Edge 默认输出 `audio/webm;codecs=opus`，Safari 输出 `audio/mp4`。
**webm 不是 Ogg Opus**，直接上传会被 DeepSeek 以 `400` 拒绝。

正确链路：

```
getUserMedia
  → MediaRecorder 录音（webm/ogg/mp4 都行）
  → Blob
  → AudioContext.decodeAudioData 解码
  → 混单声道 + 重采样到 16k
  → 编码 16-bit PCM WAV
  → POST /ai/asr（multipart，字段 file）
```

### 7.3 关键代码（WAV 编码器）

```js
async function blobToWav16k(blob) {
  const arr = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: 16000 });
  let audio;
  try {
    audio = await ctx.decodeAudioData(arr.slice(0));   // 注意 slice：decode 会 detach
  } finally {
    ctx.close();
  }

  const ch = audio.numberOfChannels;
  const len = audio.length;
  const mono = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const d = audio.getChannelData(c);
    for (let i = 0; i < len; i++) mono[i] += d[i] / ch;
  }

  const target = 16000;
  const ratio = audio.sampleRate / target;
  const outLen = Math.floor(len / ratio);
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, len - 1);
    const f = src - i0;
    const s = mono[i0] * (1 - f) + mono[i1] * f;
    pcm[i] = Math.max(-1, Math.min(1, s)) * 0x7fff;
  }
  return encodeWav(pcm, target);
}

function encodeWav(pcm, sampleRate) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  let o = 44;
  for (let i = 0; i < pcm.length; i++, o += 2) v.setInt16(o, pcm[i], true);
  return new Blob([buf], { type: 'audio/wav' });
}
```

录音与上传：

```js
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/mp4'
];

async function startRecording() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
  });
  const mime = MIME_CANDIDATES.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    const raw = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
    const wav = await blobToWav16k(raw);
    await uploadAsr(wav);
  };
  rec.start();
  return rec;
}

async function uploadAsr(wavBlob) {
  const base = String(settings.aiProxyUrl || settings.ocrProxyUrl || '').trim();
  const url = buildProxyUrl(base, '/ai/asr');
  const fd = new FormData();
  fd.append('file', wavBlob, 'speech.wav');
  const resp = await fetch(url, { method: 'POST', body: fd });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
  return String(data.text || '').trim();
}
```

> 注意：`fetch` 上传 `FormData` 时**不要手动设置 `Content-Type`**，浏览器要自己带 boundary。

### 7.4 交互

- AI 面板输入框右侧麦克风按钮：
  - 点击 → 开始录音，按钮变红 + 计时「0:12 / 1:00」。
  - 再点 → 停止并上传；显示「识别中…」。
  - 60 秒自动停止。
  - 识别结果写入输入框，**不自动提交**（用户可改错字），再点「开始」。
- 录音期间禁止关闭面板？不禁止，但关闭即停止并取消上传。
- 权限被拒：`showTip`「需要麦克风权限」+ 说明在浏览器地址栏开启。
- 不支持 `MediaRecorder`：隐藏麦克风按钮，只留文字输入。

### 7.5 兼容性

| 环境 | 结论 |
|---|---|
| Chrome / Edge（桌面 + 安卓） | 支持，webm/opus |
| Safari / iOS 14.3+ | 支持，mp4/aac；`decodeAudioData` 可解 |
| 微信内置浏览器 | 可能禁用 `getUserMedia` → 隐藏按钮，提示用系统浏览器 |
| http（非 localhost） | 不允许麦克风 → 线上是 https，无影响 |

---

## 8. UI 落点与规范符合性

### 8.1 入口

**首页顶栏新增 ✦ 按钮**（与铃铛、冰箱钮同尺寸 `w-9 h-9 rounded-full`）：

```
bg-violet-50 text-violet-600 border border-violet-200
```

- 只在 `currentPage === 'home'` 显示，简洁模式下也保留（AI 是核心能力，不随简洁模式隐藏）。
- 点击 → `showAiPanel = true`，默认「找商品」模式；若搜索框有内容，自动带入。

### 8.2 AI 面板（全屏 `z-50`）

```
┌──────────────────────────────┐
│ 关闭        AI 助手       清空 │  ← 白底 header，safe-top
├──────────────────────────────┤
│ [找商品] [今天吃什么]          │  ← fi-chip，选中紫底白字
├──────────────────────────────┤
│ ┌──────────────────────────┐ │
│ │ textarea（口语描述）      │ │
│ │ [🎤 语音输入] [开始]      │ │
│ └──────────────────────────┘ │
│                              │
│ AI 理解：冰箱里 7 天内到期的奶 │
│ ┌──────────────────────────┐ │
│ │ 纯牛奶  冷藏 · 还剩 3 天  │ │
│ │ 命中：名称含「奶」        │ │
│ └──────────────────────────┘ │
│ …                            │
│ [只看这些] [套用为搜索词]      │
└──────────────────────────────┘
```

规范对应：

| 元素 | 写法 |
|---|---|
| 面板容器 | `fixed inset-0 z-50 bg-gray-50 flex flex-col`（全屏流程，与扫码层同档） |
| 输入框 | `.input`（多行用 `textarea` + `rows="3"`） |
| 模式切换 | `.fi-chip`，选中 `bg-violet-600 border-violet-600 text-white` |
| 结果卡 | `.fi-card` + `.fi-card-pad-sm` |
| 主按钮 | `py-2 rounded-lg bg-violet-600 text-white text-sm font-medium` |
| 次按钮 | `.fi-btn-2nd` |
| 长说明/失败 | `showTip`（不用 toast） |
| 成功提示 | `toastDone('…')` |

> ❗不要用 `:disabled` 灰按钮——按项目规则用 `:aria-disabled`，点击仍能弹引导。

### 8.3 设置卡（高级设置页，OCR 卡下方）

```html
<div class="fi-card">
  <div class="px-4 py-3.5 flex items-center justify-between">
    <div class="flex items-center gap-3">
      <div class="w-8 h-8 rounded-lg bg-violet-50 flex items-center justify-center flex-shrink-0">✦</div>
      <div>
        <div class="text-sm text-gray-700">AI 助手（DeepSeek）</div>
        <div class="fi-hint">{{ settings.aiEnabled ? aiStatusHint : '已关闭' }}</div>
      </div>
    </div>
    <toggle-setting :model-value="settings.aiEnabled" color="violet"
      @update:model-value="v => setAiEnabled(v)" />
  </div>
  <div v-if="settings.aiEnabled" class="px-4 pb-3.5 space-y-2 border-t border-gray-50 pt-3">
    <label class="fi-label">AI 代理地址</label>
    <input v-model="settings.aiProxyUrl" class="input input-sm"
      placeholder="留空则复用百度云代理地址" @change="saveData()">
    <p class="fi-hint">DeepSeek 密钥只保存在代理服务端，不要填在这里。</p>

    <label class="fi-label">发送给 AI 的库存信息</label>
    <div class="grid grid-cols-2 gap-2">
      <label><input type="radio" v-model="settings.aiDataScope" value="minimal" class="sr-only">
        <div class="fi-seg-btn-sm …">仅名称/位置/到期</div></label>
      <label><input type="radio" v-model="settings.aiDataScope" value="full" class="sr-only">
        <div class="fi-seg-btn-sm …">含品牌/规格</div></label>
    </div>

    <button @click="saveAiSettings" class="w-full py-2 rounded-lg bg-violet-600 text-white text-xs font-medium">
      保存并检测
    </button>
  </div>
</div>
```

### 8.4 新增设置项

```js
// settings reactive 增加
aiEnabled: false,        // 总开关，默认关（明确 opt-in）
aiProxyUrl: '',          // 空则回退 ocrProxyUrl
aiDataScope: 'minimal'   // minimal | full
```

```js
// SETTINGS_SYNC_SCHEMA 增加
{ key: 'aiEnabled',   type: 'bool',   default: false },
{ key: 'aiProxyUrl',  type: 'string', default: '', allowEmpty: true },
{ key: 'aiDataScope', type: 'string', default: 'minimal', values: ['minimal', 'full'] }
```

**不放进 schema**：

- `aiConsentAt`（首次使用同意时间）→ 本机专属，新设备应重新同意。
- `DEEPSEEK_API_KEY` → 只在代理。

### 8.5 改 UI 三件套检查

- [ ] 新增 utility class（如 `bg-violet-600`、`max-h-[60vh]`）→ 重编译 Tailwind。
- [ ] 新组件类若自带 `font-size` → 在 `<style>` ② 登记 `fs-large` / `fs-xlarge` 等值规则。
- [ ] 新状态/函数 → 同时进 `return {}` 与 `window.__foodin`。
- [ ] `aiMatchIds` 清空逻辑接入 `resetHomeFilters()`。
- [ ] 版本四处联动：`CURRENT_VERSION` / `CACHE_NAME` / changelog / `versions/v2.39.0/`。

### 8.6 文案

| 场景 | 方式 | 文案 |
|---|---|---|
| 未开启 AI | `showTip` | 标题「AI 助手未开启」，正文说明需要代理与密钥，`action` 去高级设置 |
| 未配置代理 | `showTip` | 「还差一步：填写 AI 代理地址」+ 去设置 |
| 搜索无结果 | `showTip` | 「没找到匹配的商品」+ 示例说法 |
| 搜索成功 | toast | `已找到 3 件` |
| 语音识别中 | 按钮内文案 | `识别中…` |
| 语音失败 | `showTip` | 「没听清，请再说一次」/「录音格式不支持」 |
| AI 超时 | `showTip` | 「AI 响应超时」+ 重试按钮 |

---

## 9. 安全、隐私与成本

### 9.1 隐私

- 首次开启 AI 时弹一次说明（`showTip`）：
  - 会把你**选择的库存字段**发送给 DeepSeek；
  - 不发送价格、备注、图片、条码；
  - 可随时在设置里关闭；
  - 代理不落盘请求体。
- 默认 `minimal`，用户主动切 `full` 才发品牌/规格。
- 菜谱缓存只存本机 `localStorage`，不进云同步。

### 9.2 成本估算（按 `deepseek-flash` 高峰价，汇率 ≈ 7.2）

| 场景 | 输入 token | 输出 token | 单次成本 |
|---|---|---|---|
| 找商品（150 件目录） | ~5,000 | ~300 | ≈ $0.0019 ≈ **¥0.014** |
| 菜谱（3 道） | ~8,000 | ~1,500 | ≈ $0.0042 ≈ **¥0.030** |
| 语音 60 秒 | — | — | ≈ $0.001 ≈ **¥0.007** |

日常假设：每天 10 次找商品 + 2 次菜谱 + 5 次语音 → 约 **¥0.25/天**，**¥8/月**。
低谷价再打 5 折；实际远低于此（大部分查询走缓存/本地降级）。

### 9.3 滥用防护

| 风险 | 措施 |
|---|---|
| 代理地址泄漏被人刷 | 每 IP 30 次/分钟；`max_tokens` ≤ 2048；`ALLOW_ORIGIN` 收敛 |
| 密钥泄漏 | 只存服务端；定期轮换；不在日志打印 |
| 模型被诱导输出超长 | 前端截断 + 后端 `max_tokens` |
| 库存隐私 | 默认最小字段；可关闭；不落盘 |

---

## 10. 分阶段实施计划

### P0 · 代理能力（0.5 天）✅ 已实现

- `proxy/server.js` 已增加 `/ai/chat`、`/ai/asr`，扩展 `/health`（`ai` / `asr` / `model`）。
- `proxy/README.md` 已补接口、密钥、参数白名单与排错说明。
- 本地已验证：
  - `/health` → `{ ok:true, configured:true, receipt:true, ai:false, asr:true, model:"deepseek-flash" }`（未配 DeepSeek key）
  - 未配 key 时 `/ai/chat`、`/ai/asr` → `503 {"error":"AI 未配置"}`
  - 非法 JSON → `400`；缺 `messages` → `400`；3MB body → `413`
  - 用无效 key 实测：请求到达 DeepSeek，返回 `502 Authentication Fails`（说明 base_url / 鉴权头 / 参数形状正确）
  - `/ai/asr` 用 1 秒 16k WAV 实测：multipart 原样转发成功，同样返回 `502 Authentication Fails`
- ⏳ **待办**：拿到真实 `DEEPSEEK_API_KEY` 后写入 `proxy/secrets.json` → 重启本地验证 → **重新发布代理**（同一 WorkBuddy App，地址不变）。

验收：`/health` 返回 `ai:true`；`/ai/chat` 用一句「返回 json {\"ok\":true}」拿到合法 JSON；`/ai/asr` 用 3 秒 WAV 拿到文字。

### P1 · AI 面板 + 模糊找商品（1 天）✅ 已实现

- 首页顶栏 ✦ 入口（`openAiPanel`），未开启 / 未配代理时用 `showTip` 引导去高级设置。
- 全屏 `z-50` AI 面板：输入、加载态、结果卡、命中理由、空态、错误态。
- 设置页新增「AI 助手（DeepSeek）」卡：总开关、代理地址（留空复用 `ocrProxyUrl`）、发送范围（minimal / full）。
- 目录打包（≤300 件，短键，默认不含价格/备注/条码/图片）、prompt、`aiJson` 重试、id 白名单校验、字符串 id 兼容。
- 失败降级：本地字符二元组模糊匹配；`aiMatchIds` + 首页「AI 筛选 · N 件」胶囊，可清除。
- 新增设置进 `SETTINGS_SYNC_SCHEMA`：`aiEnabled` / `aiProxyUrl` / `aiDataScope`；`aiDataScope` 在 `loadData` 做枚举校验。

本地验证：

- 真实 DeepSeek：查询「冰箱里快过期的奶」→ 返回 `纯牛奶`、`原味酸奶`，`aiMatchIds` 与结果一致；设置页「保存并检测」→ `已连接 AI 代理`。
- 边界用例：未开启 → 引导弹窗 + 跳高级设置；未配代理 → 对应引导；未知 id → 丢弃并本地降级；`ids:["p1"]` → 兼容；首次空 content → 自动重试一次（实测 2 次调用）。
- 390×844 / 1280×900 / 超大字号：无横向溢出，面板在桌面端居中限宽 `max-w-2xl`。

验收：5 条固定查询（奶 / 冰箱快过期 / 做汤的 / 零度可乐 / 红色酱）结果合理；断网/超时/无 key 均有明确提示。

### P2 · 菜谱推荐（0.5 天）✅ 已实现

- 面板新增模式切换：找商品 / 今天吃什么。
- 偏好：几人份（1–4）、最多用时（15/30/45/不限）、口味（清淡/下饭/随便）；生成后偏好自动折叠成一行摘要，可点「调整」展开。
- 结果卡：菜名、用时/人份、推荐理由、临期标签（用掉 N 件临期）、用料（只显示库存内商品）、需另买、步骤折叠。
- 「换一批」会把上一轮菜名放进 prompt 要求换菜；结果按「库存哈希 + 偏好 + 排除菜名」缓存 6 小时（`localStorage`，最多 20 条，不上云）。
- **只读**：不自动扣库存、不写流水。
- 校验：`uses[].id` 必须存在于库存，编造 id 直接丢弃；`steps` ≤6、`missing` ≤5、`dishes` ≤3；缓存结果再次校验（防止商品已删）。

本地验证：

- 真实 DeepSeek：7 件库存、2 人份/30 分钟/随便 → 3 道菜（番茄炒蛋、紫菜蛋花汤、牛奶蒸蛋），`uses` 全部为库存 id，临期番茄/牛奶被优先使用；再点一次命中缓存（`aiRecipeCached=true`，无新请求）。
- Stub：非法 id 被过滤（`uses` 只剩 p3/p1）；「换一批」发起第二次请求且 prompt 含「上一轮已推荐」；缓存命中不增加请求数。
- 390×844 / 超大字号：偏好 4 列按钮不截断、无横向溢出；折叠偏好后 3 道菜同屏可读。

验收：库存 10 件以上能出 3 道菜；`uses` 全部来自库存；步骤不超 6 条。

### P3 · 语音输入（0.5 天）✅ 已实现

- 只在「找商品」模式显示麦克风；不支持 `MediaRecorder` / 非安全上下文时自动隐藏。
- 录音：`getUserMedia` → `MediaRecorder`（优先 webm/opus，其次 ogg/opus，Safari 用 mp4）→ 60 秒自动停止，按钮显示红点 + 计时。
- 转码：`decodeAudioData` → 混单声道 → 重采样 16k → 16-bit PCM WAV（关键：浏览器默认 webm 不能直传 DeepSeek）。
- 上传：`POST /ai/asr`（`multipart/form-data`，字段 `file`，文件名 `speech.wav`）→ 文本回填输入框，**不自动搜索**。
- 取消：关闭面板 / 清空 / 切换模式都会停止录音并丢弃，不上传。
- 错误：权限被拒、没有麦克风、录音太短、没听清、识别超时、格式不支持，全部走 `showTip`。

本地验证（Edge/Chromium + 假麦克风）：

- 录音 3.2 秒 → 生成的 WAV 头实测 **16000 Hz / 1 声道 / 16 bit**，105,690 字节；stub ASR 回填「冰箱里快过期的牛奶」。
- 录音中关闭面板：`aiRecording=false`，ASR 请求数不增加（确认取消不上传）。
- 权限拒绝：弹「需要麦克风权限」；`MediaRecorder` 不可用：按钮不渲染。
- 真实 DeepSeek ASR：假麦克风播放公开语音样本 6 秒 → 返回英文转写并回填，`aiAsrBusy` 正常复位。
- ❗**iOS Safari 未真机验证**：代码走 `audio/mp4` + `decodeAudioData` 兼容分支，上线后需在 iPhone 上补一次实机录音。

验收：Chrome + iOS Safari 各录 10 秒，识别文本正确；60 秒自动停止；格式错误有提示。

### P4 · 打磨（按需）

- 视觉能力：拍照识别冰箱/货架 → 生成待录入清单（`deepseek-flash` 支持图片，复用现有拍照链路）。
- 菜谱「照着做」→ 批量记消耗（必须确认 + 可撤销）。
- 搜索结果排序学习（本地记录点击，不上云）。

---

## 11. 验收与测试

### 11.1 代理（本地）

```bash
# 1. 健康检查
curl -s http://127.0.0.1:8080/health

# 2. 未配置密钥应 503
curl -s -X POST http://127.0.0.1:8080/ai/chat -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"返回 json {\"ok\":true}"}]}'

# 3. 正常调用（配置 key 后）
curl -s -X POST http://127.0.0.1:8080/ai/chat -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"只输出 json：{\"ok\":true}"}],"max_tokens":64}'

# 4. ASR（3 秒 WAV）
curl -s -X POST http://127.0.0.1:8080/ai/asr -F "file=@test.wav"
```

### 11.2 前端 E2E（不花真实额度）

用 `page.route` 拦截 `/ai/*`：

```js
await page.route('**/ai/chat', route => route.fulfill({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({
    content: JSON.stringify({
      ids: [{ id: 'p1', why: '名称含奶' }],
      tokens: '',
      answer: '找到 1 件乳制品',
      confidence: 'high'
    })
  })
}));
```

必测用例：

1. 未开启 AI → 点 ✦ 弹引导，不请求。
2. 开启但无代理地址 → 弹「还差一步」。
3. 正常返回 → 结果卡渲染 1 条，点「只看这些」首页只剩 1 件。
4. 返回未知 id → 被过滤，走本地降级。
5. 返回纯空格 → 自动重试一次。
6. 超时 → 按钮恢复，提示重试。
7. 语音按钮：不支持的环境隐藏；权限拒绝有提示。

### 11.3 发布前 Gate

```bash
"…/python.exe" tools/chk_exports.py
node --check service-worker.js
# 受影响套件：shot_2360（首页/搜索）+ shot_tip_all（新增提示）+ shot_fontbtn（新按钮字号）
```

验收顺序不变：**截图交用户确认 → 跑回归 → 才 push**。

---

## 12. 待确认决策

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| 1 | AI 入口放哪 | A. 顶栏 ✦（推荐）<br>B. 搜索框内 ✦<br>C. 底部导航新增「AI」 | **A**：不动 5 个导航项，不挤搜索框 |
| 2 | 菜谱是否要「一键记消耗」 | A. MVP 只读（推荐）<br>B. 一期就做扣库存 | **A**：扣库存必须配确认 + 撤销，复杂度高 |
| 3 | 发送范围默认 | A. 最小字段（推荐）<br>B. 含品牌/规格 | **A**：隐私优先，用户可切 |
| 4 | 模型档位 | A. `deepseek-flash`（推荐）<br>B. `deepseek-v4-pro` | **A**：快且便宜，家用足够 |
| 5 | 代理放哪 | A. 扩展现有 WorkBuddy 代理（推荐）<br>B. 单独再发一个 | **A**：一个地址、一套密钥、少一次部署 |

---

## 附录 A：代理代码骨架

```js
// ===== 追加到 proxy/server.js =====
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY || localSecrets.DEEPSEEK_API_KEY || '';
const DEEPSEEK_BASE = process.env.DEEPSEEK_BASE || 'https://api.deepseek.com';
const AI_MODEL = process.env.AI_MODEL || 'deepseek-flash';
const AI_RATE = Number(process.env.AI_RATE_PER_MIN || 30);
const AI_TIMEOUT = 45000;

const buckets = new Map();
function allowAi(ip) {
  const now = Date.now();
  const b = buckets.get(ip) || { start: now, n: 0 };
  if (now - b.start > 60000) { b.start = now; b.n = 0; }
  b.n += 1;
  buckets.set(ip, b);
  return b.n <= AI_RATE;
}

// ❗超限时必须「先回包、再销毁」，否则 socket 已断、413 发不出去（与现有 handleImagePost 同款处理）
function readRaw(req, res, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        send(res, 413, { error: '请求体过大' });
        req.destroy();
        reject(Object.assign(new Error('too large'), { code: 413, handled: true }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function aiChat(req, res) {
  if (!DEEPSEEK_KEY) return send(res, 503, { error: 'AI 未配置：请设置 DEEPSEEK_API_KEY' });
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!allowAi(ip)) return send(res, 429, { error: '请求太频繁，请稍后再试' });

  let body;
  try { body = JSON.parse((await readRaw(req, res, 2 * 1024 * 1024)).toString('utf8') || '{}'); }
  catch (e) {
    if (e.handled) return;   // readRaw 已经回过 413
    return send(res, 400, { error: '请求体不是合法 JSON' });
  }

  const msgs = Array.isArray(body.messages) ? body.messages.slice(0, 12) : [];
  if (!msgs.length) return send(res, 400, { error: '缺少 messages' });
  const clean = msgs.map(m => ({
    role: ['system', 'user', 'assistant'].includes(m.role) ? m.role : 'user',
    content: String(m.content == null ? '' : m.content).slice(0, 100000)
  }));

  const payload = {
    model: AI_MODEL,
    messages: clean,
    max_tokens: Math.max(64, Math.min(Number(body.max_tokens) || 1200, 2048)),
    stream: false,
    thinking: { type: body.thinking === true ? 'enabled' : 'disabled' }
  };
  if (body.json !== false) payload.response_format = { type: 'json_object' };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), AI_TIMEOUT);
  try {
    const r = await fetch(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DEEPSEEK_KEY },
      body: JSON.stringify(payload),
      signal: ctl.signal
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || ('DeepSeek HTTP ' + r.status);
      return send(res, r.status === 429 ? 429 : 502, { error: msg });
    }
    const ch = (data.choices && data.choices[0]) || {};
    send(res, 200, {
      content: (ch.message && ch.message.content) || '',
      finish: ch.finish_reason || '',
      usage: data.usage || null,
      model: data.model || AI_MODEL
    });
  } catch (e) {
    send(res, e.name === 'AbortError' ? 504 : 502, { error: e.name === 'AbortError' ? 'AI 响应超时' : String(e.message || e) });
  } finally {
    clearTimeout(timer);
  }
}

async function aiAsr(req, res) {
  if (!DEEPSEEK_KEY) return send(res, 503, { error: 'AI 未配置：请设置 DEEPSEEK_API_KEY' });
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!allowAi(ip)) return send(res, 429, { error: '请求太频繁，请稍后再试' });

  const ct = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(ct)) return send(res, 400, { error: '需要 multipart/form-data' });

  let buf;
  try { buf = await readRaw(req, res, 8 * 1024 * 1024); }
  catch (e) {
    if (e.handled) return;   // readRaw 已经回过 413
    return send(res, 400, { error: '读取音频失败' });
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  try {
    const r = await fetch(DEEPSEEK_BASE + '/v1/tools/asr', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + DEEPSEEK_KEY, 'Content-Type': ct },
      body: buf,
      signal: ctl.signal
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return send(res, r.status === 429 ? 429 : 502, { error: (data.error && data.error.message) || ('ASR HTTP ' + r.status) });
    send(res, 200, { text: data.text || '', duration_ms: data.duration_ms || 0 });
  } catch (e) {
    send(res, e.name === 'AbortError' ? 504 : 502, { error: e.name === 'AbortError' ? '语音识别超时' : String(e.message || e) });
  } finally {
    clearTimeout(timer);
  }
}

// 路由注册
if (req.method === 'GET' && path === '/health') {
  send(res, 200, { ok: true, configured: Boolean(AK && SK), receipt: true, ai: Boolean(DEEPSEEK_KEY), asr: true, model: AI_MODEL });
  return;
}
if (req.method === 'POST' && path === '/ai/chat') { aiChat(req, res); return; }
if (req.method === 'POST' && path === '/ai/asr') { aiAsr(req, res); return; }
```

> 注意：`readRaw` 在超限时会 `req.destroy()`，此时 `reject` 已发生，`end` 不会再触发；路由里不要再重复读 body。

---

## 附录 B：前端 AI 客户端骨架

```js
function aiBase() {
  return String(settings.aiProxyUrl || settings.ocrProxyUrl || '').trim().replace(/\/+$/, '');
}

async function aiChat(messages, opts = {}) {
  const base = aiBase();
  if (!base) throw new Error('未配置 AI 代理地址');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeout || 30000);
  try {
    const resp = await fetch(buildProxyUrl(base, '/ai/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        max_tokens: opts.maxTokens || 1200,
        json: opts.json !== false,
        thinking: false
      }),
      signal: ctl.signal
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    return data.content || '';
  } finally {
    clearTimeout(timer);
  }
}

async function aiJson(messages, opts = {}) {
  for (let i = 0; i < 2; i++) {
    const text = await aiChat(messages, opts);
    if (!text || !text.trim()) continue;   // JSON 模式可能返回纯空格
    try { return JSON.parse(text); } catch (e) { /* 重试一次 */ }
  }
  throw new Error('AI 返回内容无法解析');
}
```

---

## 附录 C：本地模糊匹配降级（无 AI 时）

```js
function localFuzzyMatch(query, list, limit = 20) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return [];
  const bigrams = s => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const qb = bigrams(q);
  return list.map(p => {
    const hay = [p.name, p.brand, p.spec, p.category, p.location].filter(Boolean).join(' ').toLowerCase();
    let score = hay.includes(q) ? 100 : 0;
    const hb = bigrams(hay);
    for (const g of qb) if (hb.has(g)) score += 3;
    return { p, score };
  }).filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(x => x.p);
}
```

---

## 附录 D：本次核对过的官方文档

- 首次调用 / base_url / 模型：<https://api-docs.deepseek.com/>
- 模型与价格：<https://api-docs.deepseek.com/quick_start/pricing>
- JSON Output：<https://api-docs.deepseek.com/guides/json_mode/>
- 思考模式：<https://api-docs.deepseek.com/guides/thinking_mode/>
- 视觉：<https://api-docs.deepseek.com/guides/vision/>
- 语音转文字：<https://api-docs.deepseek.com/guides/asr/>

---

> 下一步：确认 §12 的 5 个决策后，先做 P0（代理）并用真实 key 跑通，再做 P1 面板与找商品。
