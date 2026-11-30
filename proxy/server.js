// ============================================================
// FoodIn 百度 OCR 代理服务  proxy/server.js
// ------------------------------------------------------------
// 为什么需要它：百度 AI 开放平台的接口【不返回 CORS 响应头】，
// 浏览器无法直连（预检 400、POST 401，均无 Access-Control-Allow-Origin）。
// 且官方明确禁止把 AK/SK 硬编码在客户端 —— SK 一旦泄漏可被盗刷额度。
//
// 因此 SK 只存在于本服务的环境变量里，前端只跟本代理说话。
//
// 协议（前端 ↔ 本服务）：
//   GET  /health                 → { ok: true, configured: bool, receipt: bool }
//   POST /baidu-ocr  { image: "<base64，不含 data: 前缀>" }
//        → { words: ["...", ...] }            通用文字识别（accurate_basic）
//   POST /baidu-receipt { image: "<base64，不含 data: 前缀>" }
//        → { receipt: {...}, words: [...] }   购物小票识别（shopping_receipt，结构化）
//        → 4xx/5xx { error: "...", detail }   失败
//
// ❗百度按【接口】单独授权，不是开了 OCR 就都能调。实测某组 AK/SK 只开了
//   brain_ocr_brain_shopping_receipt：shopping_receipt 正常，general_basic /
//   accurate_basic / general / receipt / invoice 全返回 error_code 6（No permission）。
//   因此前端「百度云」引擎现已定位为「小票专用」，走 /baidu-receipt；
//   /baidu-ocr 保留给已开通通用接口的旧部署，前端会做 404 兜底回退。
//
// 环境变量：
//   BAIDU_AK         百度智能云 API Key      （必填；也可写在同目录 secrets.json）
//   BAIDU_SK         百度智能云 Secret Key   （必填；也可写在同目录 secrets.json）
//   PORT             监听端口（宿主注入，默认 8080）
//   ALLOW_ORIGIN     允许的前端来源，默认 *  （生产建议收敛到 Pages 域名）
//
// 启动：node proxy/server.js
// 发布：见 proxy/README.md「放到哪运行」（GitHub Pages 跑不了本服务）
// ============================================================

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

// ------------------------------------------------------------
// 密钥来源：优先环境变量；没有则读同目录 secrets.json
// 为什么需要文件兜底：WorkBuddy 的发布沙箱只注入 PORT，不能注入自定义环境变量，
// 而 AK/SK 又绝不能进仓库 —— 所以 secrets.json 由 .gitignore 单独屏蔽，
// 只在「本机跑」或「上传到沙箱」时存在，永远不进 Git、不进前端。
// 文件格式：{ "BAIDU_AK": "...", "BAIDU_SK": "...", "ALLOW_ORIGIN": "..." }
// ------------------------------------------------------------
let localSecrets = {};
try {
  const raw = fs.readFileSync(path.join(__dirname, 'secrets.json'), 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === 'object') localSecrets = parsed;
} catch (e) { /* 没有这个文件就用环境变量，属正常情况 */ }

const AK = process.env.BAIDU_AK || localSecrets.BAIDU_AK || '';
const SK = process.env.BAIDU_SK || localSecrets.BAIDU_SK || '';
const PORT = Number(process.env.PORT || 8080);
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || localSecrets.ALLOW_ORIGIN || '*';

// 百度接口上限 10M（base64 后体积约为原图的 4/3），这里留足余量按 10MB body 收
const MAX_BODY = 10 * 1024 * 1024;

// ------------------------------------------------------------
// access_token 缓存：百度签发后有效期 30 天
// 提前 5 分钟过期，避免边界时刻刚好失效
// ------------------------------------------------------------
let tokenCache = { value: '', expireAt: 0 };

async function getAccessToken() {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expireAt) return tokenCache.value;

  const url = 'https://aip.baidubce.com/oauth/2.0/token'
    + '?grant_type=client_credentials'
    + '&client_id=' + encodeURIComponent(AK)
    + '&client_secret=' + encodeURIComponent(SK);

  const res = await fetch(url, { method: 'POST' });
  const data = await res.json().catch(() => ({}));

  if (!data.access_token) {
    // 百度会在 error / error_description 里说明原因（AK 错、SK 错、应用未开通 OCR……）
    throw new Error(
      '百度 token 获取失败：' + (data.error_description || data.error || JSON.stringify(data))
    );
  }

  const ttl = (Number(data.expires_in) || 2592000) * 1000;
  tokenCache = { value: data.access_token, expireAt: now + ttl - 5 * 60 * 1000 };
  return tokenCache.value;
}

// ------------------------------------------------------------
// 调用 accurate_basic（高精度版，无位置信息，返回纯文本行）
// 中文票据场景比 general_basic 明显更准，免费额度也够家用
// ------------------------------------------------------------
async function baiduOcr(imageBase64) {
  const token = await getAccessToken();
  const url = 'https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic'
    + '?access_token=' + encodeURIComponent(token);

  // 百度要求 x-www-form-urlencoded，image 参数是「base64 后再 urlencode」
  const body = 'image=' + encodeURIComponent(imageBase64);

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body,
  });

  const data = await res.json().catch(() => ({}));

  if (data.error_code) {
    throw new Error(
      '百度 OCR 失败 [' + data.error_code + ']：' + (data.error_msg || '未知错误')
    );
  }

  const words = Array.isArray(data.words_result)
    ? data.words_result.map(w => (w && w.words) || '').filter(Boolean)
    : [];

  return { words, count: data.words_result_num || words.length };
}

// ------------------------------------------------------------
// 购物小票识别（shopping_receipt）：返回结构化字段 + 商品明细表
// ------------------------------------------------------------
// 百度返回的 words_result 是「数组包一层对象」，且每个字段是 [{ word }] 形式，
// 这里统一拍平成普通字符串，前端拿到即可直接用，不必再关心百度的嵌套形状。
// probability=true：明细行带置信度，前端可据此提示低置信行（小票打印模糊时常见）。
async function baiduReceipt(imageBase64) {
  const token = await getAccessToken();
  const url = 'https://aip.baidubce.com/rest/2.0/ocr/v1/shopping_receipt'
    + '?access_token=' + encodeURIComponent(token);

  const body = 'image=' + encodeURIComponent(imageBase64) + '&probability=true';

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body,
  });

  const data = await res.json().catch(() => ({}));

  if (data.error_code) {
    throw new Error(
      '百度小票识别失败 [' + data.error_code + ']：' + (data.error_msg || '未知错误')
    );
  }

  const wr = Array.isArray(data.words_result) ? data.words_result[0] : null;
  if (!wr) return { receipt: null, words: [], logId: data.log_id };

  const pick = (k) => {
    const v = wr[k];
    return (Array.isArray(v) && v[0] && typeof v[0].word === 'string') ? v[0].word.trim() : '';
  };

  const items = (Array.isArray(wr.table) ? wr.table : []).map(row => {
    const f = (k) => (row[k] && typeof row[k].word === 'string') ? row[k].word.trim() : '';
    const conf = row.product && row.product.probability && typeof row.product.probability.average === 'number'
      ? row.product.probability.average : null;
    return {
      name: f('product'),
      quantity: f('quantity'),
      unitPrice: f('unit_price'),
      subtotal: f('subtotal_amount'),
      confidence: conf,
    };
  }).filter(it => it.name || it.quantity || it.unitPrice || it.subtotal);

  // 展平出「文本行」：既给前端做单行兜底，也让现有的条码提取逻辑能复用
  const words = [];
  if (pick('shop_name')) words.push(pick('shop_name'));
  if (pick('consumption_date')) words.push('消费日期：' + pick('consumption_date'));
  items.forEach(it => {
    words.push([it.name, it.quantity && ('x' + it.quantity), it.unitPrice, it.subtotal]
      .filter(Boolean).join(' '));
  });
  if (pick('total_amount')) words.push('合计 ' + pick('total_amount'));

  return {
    receipt: {
      shopName: pick('shop_name'),
      receiptNum: pick('receipt_num'),
      machineNum: pick('machine_num'),
      employeeNum: pick('employee_num'),
      date: pick('consumption_date'),
      time: pick('consumption_time'),
      totalAmount: pick('total_amount'),
      paidAmount: pick('paid_amount'),
      discount: pick('discount'),
      change: pick('change'),
      currency: pick('currency'),
      printDate: pick('print_date'),
      items,
    },
    words,
    logId: data.log_id,
  };
}

// ------------------------------------------------------------
// 共用的图片 POST 处理：读 body → 校验 → 剥 data: 前缀 → 调百度 → 回包
// 两个 OCR 路由只有「调哪个百度接口」不同，其余完全一致，抽出来避免两份漂移。
// ------------------------------------------------------------
function handleImagePost(req, res, handler) {
  let size = 0;
  const chunks = [];
  let aborted = false;

  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) {
      aborted = true;
      send(res, 413, { error: '图片过大（超过 10MB 限制）' });
      req.destroy();
      return;
    }
    chunks.push(c);
  });

  req.on('end', async () => {
    if (aborted) return;
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      let image = '';
      try {
        image = (JSON.parse(raw || '{}').image || '').trim();
      } catch {
        send(res, 400, { error: '请求体不是合法 JSON' });
        return;
      }

      if (!image) {
        send(res, 400, { error: '缺少 image 字段' });
        return;
      }
      if (!AK || !SK) {
        send(res, 503, {
          error: '代理未配置百度凭证',
          detail: '请在环境变量（或同目录 secrets.json）中设置 BAIDU_AK 与 BAIDU_SK 后重启。',
        });
        return;
      }

      // 前端可能带 data:image/...;base64, 前缀，这里兜底剥掉
      image = image.replace(/^data:image\/[^;]+;base64,/, '');

      const out = await handler(image);
      send(res, 200, out);
    } catch (err) {
      send(res, 502, { error: String((err && err.message) || err) });
    }
  });

  req.on('error', () => { try { req.destroy(); } catch {} });
}

// ------------------------------------------------------------
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  cors(res);

  // ---- 预检 ----
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const path = (req.url || '').split('?')[0];

  // ---- 健康检查 / 前端探测代理是否已配置 ----
  if (req.method === 'GET' && path === '/health') {
    send(res, 200, { ok: true, configured: Boolean(AK && SK), receipt: true });
    return;
  }

  // ---- 通用文字识别（旧通道，需应用已开通 accurate_basic） ----
  if (req.method === 'POST' && path === '/baidu-ocr') {
    handleImagePost(req, res, baiduOcr);
    return;
  }

  // ---- 购物小票识别（结构化，前端「百度云」引擎主用） ----
  if (req.method === 'POST' && path === '/baidu-receipt') {
    handleImagePost(req, res, baiduReceipt);
    return;
  }

  send(res, 404, { error: 'Not found', path });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('[FoodIn proxy] listening on :' + PORT
    + '  | AK/SK ' + (AK && SK ? '已配置' : '未配置（/health 会返回 configured:false）'));
});
