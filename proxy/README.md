# FoodIn 代理（百度 OCR + DeepSeek AI）

## 这个目录是干什么的

FoodIn 的两类能力需要中转服务，原因都不是可以绕过的：

1. **百度云文字识别（小票 OCR）**
   - 百度接口不返回 CORS 响应头 —— 浏览器直连会被拦（预检直接 400）。实测确认过。
   - AK/SK 不能放前端 —— 网页里的任何字符串都是公开的，SK 泄漏后别人可以盗刷识别额度。
2. **DeepSeek AI（模糊找商品 / 菜谱推荐 / 语音识别）**
   - DeepSeek API Key 同样不能放前端。
   - 代理统一做参数白名单、`max_tokens` 上限与限流，避免代理地址泄漏后被刷额度。

所以密钥只存在于这台代理服务里，前端只填一个代理地址。

## 放到哪运行

> ❗**GitHub Pages 跑不了这个代理**。Pages 只托管静态文件，没有服务端执行环境 ——
> 把 `server.js` 放进去也只会被当成文本文件下载，不会被运行。
> FoodIn 页面本身在 Pages，**代理必须部署在别处**。

三种实现的 **OCR 协议完全一致**（`/health`、`/baidu-receipt`、`/baidu-ocr`），前端只认「代理地址」，换哪个都不用改前端。

> ❗**AI 路由（`/ai/chat`、`/ai/asr`）目前只在 `server.js` 实现**。`deno.js` / `worker.js` 是 OCR 备选实现，尚未同步 AI 路由；若改用 Deno / Cloudflare，需要按下方「接口」自行补齐，或直接继续用 `server.js`。

| 方式 | 适合 | 文件 | 备注 |
|---|---|---|---|
| **WorkBuddy 发布**（已实测可用） | 不想注册其他平台 | `proxy/server.js` | 只注入 `PORT`、不能注入环境变量 → 密钥放 `proxy/secrets.json`（已被 `.gitignore` 屏蔽，永不进 Git） |
| Deno Deploy | ⚠️ 不建议：官方公告 2026-10 起「再运营 6 个月后关闭」 | `proxy/deno.js` | GitHub 账号登录，网页贴代码即发布 |
| Cloudflare Worker | 已有 CF 账号 | `proxy/worker.js` | `npx wrangler deploy`，免费 10 万请求/天 |
| 自建 Node | 有自己的服务器 / 只在本机用 | `proxy/server.js` | 无第三方依赖 |

### WorkBuddy 发布要点

发布沙箱**只注入 `PORT`，没有自定义环境变量**，所以密钥走同目录文件：

```json
// proxy/secrets.json  （.gitignore 已屏蔽，不会进仓库）
{
  "BAIDU_AK": "你的APIKey",
  "BAIDU_SK": "你的SecretKey",
  "DEEPSEEK_API_KEY": "sk-你的DeepSeek密钥",
  "ALLOW_ORIGIN": "*"
}
```

> 只做 OCR 时可以不填 `DEEPSEEK_API_KEY`：`/health` 会返回 `ai:false`，AI 路由返回 503，OCR 不受影响。

优先级是「环境变量 > secrets.json」，因此本机跑仍然可以用环境变量，不受影响。

发布后得到的链接可能带访问码，形如 `https://xxx.app.workbuddy.host/?sharecode=ABC`。
FoodIn 从 v2.38.1 起支持这种地址（会正确拼成 `/baidu-receipt?sharecode=ABC`）；**旧版本会拼坏**。

**手机访问必须是 https**：FoodIn 线上是 https 页面，如果代理只有 `http://`，浏览器会按混合内容拦掉。
本地 `http://localhost:8080` 在电脑上可用（localhost 属可信来源），但手机连不到你的电脑。

### Deno Deploy 部署（约 2 分钟）

1. 打开 <https://dash.deno.com> → 用 **GitHub 账号**登录 → **New Playground**
2. 把 `proxy/deno.js` 全文粘进去 → **Save**
3. 左侧 **Settings → Environment Variables**，添加 `BAIDU_AK`、`BAIDU_SK`（可选 `ALLOW_ORIGIN`）
4. 拿到形如 `https://xxxx.deno.dev` 的地址 → 填进 FoodIn 的「百度云代理地址」

### Cloudflare Worker 部署

```bash
npx wrangler login
npx wrangler secret put BAIDU_AK
npx wrangler secret put BAIDU_SK
npx wrangler deploy
```

## 部署（自建 Node，3 步）

### 1. 拿到百度的 AK / SK

浏览器打开 <https://console.bce.baidu.com/ai-engine/ocr/overview/index> →

1. 左侧「文字识别」→「创建应用」
2. 应用类型选「文字识别」，随便起个名字
3. 创建后在「应用列表」里能看到两个值：
   - **API Key** → 等下填进 `BAIDU_AK`
   - **Secret Key** → 等下填进 `BAIDU_SK`

> 免费额度：「通用文字识别（高精度版）」每月 1000 次，够家用。这个服务用的是 `accurate_basic`，
> 中文小票识别率明显好于免费的 `general_basic`。

### 2. 启动代理

只需要 Node（建议 18+，用到了内置 `fetch`）。**没有第三方依赖，不用 npm install。**

```bash
BAIDU_AK=你的APIKey \
BAIDU_SK=你的SecretKey \
PORT=8080 \
node proxy/server.js
```

Windows PowerShell：

```powershell
$env:BAIDU_AK="你的APIKey"
$env:BAIDU_SK="你的SecretKey"
$env:PORT="8080"
node proxy/server.js
```

看到这行就成功了：

```
[FoodIn proxy] listening on :8080  | AK/SK 已配置  | DeepSeek 未配置（/health 会返回 ai:false）
```

### 3. 在 FoodIn 里填地址

设置 → 文字识别 → 识别引擎选「百度云」→ 代理地址填上一步服务对外的地址
（本地测试就是 `http://127.0.0.1:8080`）→ 点「保存设置」。

会立刻探测一次：通了提示「已启用百度云识别（代理已就绪）」，不通会明确告诉你原因。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `BAIDU_AK` | 用 OCR 时必填 | 百度智能云 API Key |
| `BAIDU_SK` | 用 OCR 时必填 | 百度智能云 Secret Key |
| `DEEPSEEK_API_KEY` | 用 AI 时必填 | DeepSeek 平台申请，只存服务端 |
| `DEEPSEEK_BASE` | 否 | DeepSeek 接口根地址，默认 `https://api.deepseek.com` |
| `AI_MODEL` | 否 | 模型名，默认 `deepseek-flash` |
| `AI_RATE_PER_MIN` | 否 | 每 IP 每分钟 AI 请求上限，默认 `30` |
| `PORT` | 否 | 监听端口，默认 `8080`。多数部署平台会自动注入 |
| `ALLOW_ORIGIN` | 否 | 允许的前端来源，默认 `*`。**公网部署建议收敛** |

公网部署时建议设上 `ALLOW_ORIGIN`，只允许你自己的 FoodIn 域名：

```bash
ALLOW_ORIGIN=https://dailyray-c.github.io node proxy/server.js
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/health` | 返回 `{ ok, configured, receipt, ai, asr, model }`。`configured=false` 表示没配百度 AK/SK；`ai=false` 表示没配 `DEEPSEEK_API_KEY`。前端「保存设置」就是探这个，不消耗额度 |
| `POST` | `/baidu-receipt` | **OCR 主通道**。请求体 `{ "image": "<base64>" }` → `shopping_receipt`，返回 `{ receipt: { shopName, date, totalAmount, items: [...] }, words }` |
| `POST` | `/baidu-ocr` | OCR 兼容通道。同样的请求体 → `accurate_basic`，返回 `{ words, count }`。**仅在应用已开通通用文字识别时可用** |
| `POST` | `/ai/chat` | DeepSeek Chat。请求体 `{ messages, max_tokens?, json?, thinking? }`，返回 `{ content, finish, usage, model }` |
| `POST` | `/ai/asr` | DeepSeek 语音转文字。`multipart/form-data`，字段名 `file`，只收 16-bit PCM WAV / Ogg Opus，≤8MiB、≤120 秒 |

### `/ai/chat` 参数白名单

代理**不转发任意字段**，只接受：

| 字段 | 处理 |
|---|---|
| `messages` | 只保留 `role`（system/user/assistant）与 `content`（字符串），最多 12 条，单条 ≤100k 字符 |
| `max_tokens` | 夹在 `64..2048` |
| `json` | 默认 `true` → `response_format: { type: "json_object" }` |
| `thinking` | 默认 `false` → `thinking: { type: "disabled" }` |
| `model` | **不接受前端指定**，固定读 `AI_MODEL` |

错误码：`400` 请求格式有误；`413` 请求体过大；`429` 限流；`502` DeepSeek 返回错误；`503` 未配置密钥；`504` 超时（45 秒）。

### `/ai/asr` 注意事项

- 代理**不解析 multipart**，按原始字节转发，保留原始 `Content-Type`（含 boundary）。
- 浏览器 `MediaRecorder` 默认输出的 **webm 不能直传**（DeepSeek 只认 WAV / Ogg Opus），前端必须先解码并转成 16k 单声道 PCM16 WAV。
- 前端上限建议 60 秒（官方上限 120 秒），16k 单声道 60 秒约 1.9MB，远低于 8MiB。

### ❗ 百度按【接口】单独授权

开了「文字识别」应用 **不等于** 所有 OCR 接口都能调。实测一组 AK/SK 的 scope 只含
`brain_ocr_brain_shopping_receipt`：`shopping_receipt` 正常，而 `general_basic` /
`accurate_basic` / `general` / `receipt` / `invoice` 全部返回 `error_code 6`。

FoodIn 的「百度云」引擎因此定位为 **小票专用**：识别时先打 `/baidu-receipt`；
若代理是旧版（404）才回退 `/baidu-ocr`。非小票图片会拿不到明细，前端会自动回退本地识别。

想知道自己的应用开了哪些接口，看 token 返回里的 `scope`：

```bash
curl -s -X POST "https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=$BAIDU_AK&client_secret=$BAIDU_SK" | grep -o 'brain_ocr[a-z_]*'
```

## 排查

| 现象 | 原因 |
|---|---|
| 提示「代理未配置百度凭证」 | `BAIDU_AK` / `BAIDU_SK` 没设或设错了，检查后重启 |
| 提示「百度 token 获取失败：unknown client id」 | AK 不对，或应用类型没选「文字识别」 |
| 提示「百度小票识别失败 [17]」 | 当天额度用完了 |
| 提示「百度小票识别失败 [6]」 | 该应用**没开通小票识别接口**（`shopping_receipt`），去控制台开通 |
| 识别出店名/金额但明细为空 | 图片不是购物小票（如手写便签、商品正面照），这类请用本地引擎 |
| 前端提示「连接代理失败」 | 地址填错、服务没起、或端口被防火墙挡了 |
| 提示「AI 未配置」 | 没设 `DEEPSEEK_API_KEY`（环境变量或 `secrets.json`），重启后生效 |
| 提示「请求太频繁」 | 同一 IP 每分钟超过 `AI_RATE_PER_MIN`（默认 30 次） |
| 语音返回 400 | 音频不是 16-bit PCM WAV / Ogg Opus，或超过 120 秒 |
| 语音返回 413 | 音频超过 8MiB |

### 本地验证 AI 路由

```bash
# 健康检查：确认 ai:true
curl -s http://127.0.0.1:8080/health

# Chat：让模型只输出 json
curl -s -X POST http://127.0.0.1:8080/ai/chat \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"只输出 json：{\"ok\":true}"}],"max_tokens":64}'

# ASR：需要一段 16k 单声道 WAV
curl -s -X POST http://127.0.0.1:8080/ai/asr -F "file=@speech.wav"
```

## 安全说明

- 本服务**只做转发**，不落盘任何图片。图片经内存直接转给百度，识别完即释放。
- 前端页面、仓库、云同步里**都不包含** AK/SK。`settings.baiduApiKey` / `baiduSecretKey`
  是早期版本的遗留字段，现在只做兼容读取，没有任何 UI 入口，也不进云同步。
- 请求体上限 10MB（百度接口本身的限制），超出直接 413。
- `access_token` 在内存里缓存，有效期 30 天，到期前 5 分钟自动续。
