// ============================================================
// FoodIn 百度 OCR 代理 —— Cloudflare Worker 版  proxy/worker.js
// ------------------------------------------------------------
// 与 proxy/server.js 功能等价，但跑在 Serverless 上（免费额度 + 自带 https），
// 解决「GitHub Pages 只能托管静态文件、跑不了 Node 常驻服务」的问题。
// 手机上打开 https 版 FoodIn 时，代理也必须是 https，Node 版通常只能用 localhost。
//
// 协议（与 server.js 完全一致，前端无需改动）：
//   GET  /health                 → { ok, configured, receipt }
//   POST /baidu-receipt { image } → { receipt: {...}, words }    购物小票识别（主通道）
//   POST /baidu-ocr     { image } → { words, count }             通用文字识别（需已开通）
//
// 环境变量（wrangler secret，不要写进本文件）：
//   BAIDU_AK / BAIDU_SK   必填
//   ALLOW_ORIGIN          可选，默认 *（建议收敛到 https://dailyray-c.github.io）
//
// ❗百度按接口单独授权：只开通 shopping_receipt 的密钥调 accurate_basic 会 error_code 6。
// ============================================================

const MAX_BODY = 10 * 1024 * 1024;

// token 缓存：Worker 实例（isolate）之间不共享，单实例内有效即可。
// 取不到也只是多重取一次 token（百度侧 ~100ms），不影响正确性。
let tokenCache = { value: '', expireAt: 0 };

async function getAccessToken(env) {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expireAt) return tokenCache.value;

  const u = 'https://aip.baidubce.com/oauth/2.0/token'
    + '?grant_type=client_credentials'
    + '&client_id=' + encodeURIComponent(env.BAIDU_AK)
    + '&client_secret=' + encodeURIComponent(env.BAIDU_SK);

  const res = await fetch(u, { method: 'POST' });
  const data = await res.json().catch(() => ({}));

  if (!data.access_token) {
    throw new Error('百度 token 获取失败：' + (data.error_description || data.error || JSON.stringify(data)));
  }
  const ttl = (Number(data.expires_in) || 2592000) * 1000;
  tokenCache = { value: data.access_token, expireAt: now + ttl - 5 * 60 * 1000 };
  return tokenCache.value;
}

// 购物小票识别：返回结构化字段 + 商品明细（把百度的 [{ word }] 嵌套拍平）
async function baiduReceipt(image, env) {
  const token = await getAccessToken(env);
  const u = 'https://aip.baidubce.com/rest/2.0/ocr/v1/shopping_receipt?access_token=' + encodeURIComponent(token);

  const res = await fetch(u, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: 'image=' + encodeURIComponent(image) + '&probability=true',
  });
  const data = await res.json().catch(() => ({}));
  if (data.error_code) {
    throw new Error('百度小票识别失败 [' + data.error_code + ']：' + (data.error_msg || '未知错误'));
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

  const words = [];
  if (pick('shop_name')) words.push(pick('shop_name'));
  if (pick('consumption_date')) words.push('消费日期：' + pick('consumption_date'));
  items.forEach(it => {
    words.push([it.name, it.quantity && ('x' + it.quantity), it.unitPrice, it.subtotal].filter(Boolean).join(' '));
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

// 通用文字识别（仅在应用已开通 accurate_basic 时可用）
async function baiduOcr(image, env) {
  const token = await getAccessToken(env);
  const u = 'https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic?access_token=' + encodeURIComponent(token);

  const res = await fetch(u, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: 'image=' + encodeURIComponent(image),
  });
  const data = await res.json().catch(() => ({}));
  if (data.error_code) {
    throw new Error('百度 OCR 失败 [' + data.error_code + ']：' + (data.error_msg || '未知错误'));
  }

  const words = Array.isArray(data.words_result)
    ? data.words_result.map(w => (w && w.words) || '').filter(Boolean)
    : [];
  return { words, count: data.words_result_num || words.length };
}

export default {
  async fetch(request, env) {
    const allow = env.ALLOW_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allow,
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors),
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const path = new URL(request.url).pathname;

    if (request.method === 'GET' && path === '/health') {
      return json({ ok: true, configured: Boolean(env.BAIDU_AK && env.BAIDU_SK), receipt: true });
    }

    if (request.method === 'POST' && (path === '/baidu-receipt' || path === '/baidu-ocr')) {
      if (!env.BAIDU_AK || !env.BAIDU_SK) {
        return json({ error: '代理未配置百度凭证', detail: '请设置 Worker 环境变量 BAIDU_AK 与 BAIDU_SK。' }, 503);
      }

      // 先按 Content-Length 拦超大请求，避免读进内存
      const len = Number(request.headers.get('content-length') || 0);
      if (len > MAX_BODY) return json({ error: '图片过大（超过 10MB 限制）' }, 413);

      let image = '';
      try {
        const body = await request.json();
        image = String((body && body.image) || '').trim();
      } catch {
        return json({ error: '请求体不是合法 JSON' }, 400);
      }
      if (!image) return json({ error: '缺少 image 字段' }, 400);
      image = image.replace(/^data:image\/[^;]+;base64,/, '');

      try {
        const out = path === '/baidu-receipt'
          ? await baiduReceipt(image, env)
          : await baiduOcr(image, env);
        return json(out);
      } catch (err) {
        return json({ error: String((err && err.message) || err) }, 502);
      }
    }

    return json({ error: 'Not found', path }, 404);
  },
};
