// ============================================================
// FoodIn 百度 OCR 代理 —— Deno Deploy 版  proxy/deno.js
// ------------------------------------------------------------
// 为什么单独给这一版：GitHub Pages 只能托管静态文件，跑不了常驻服务；
// 而 Deno Deploy 直接用 GitHub 账号登录、网页里贴代码就能发布，自带 https 域名，
// 免费额度对家庭用量绰绰有余 —— 门槛比装 wrangler 低。
//
// 部署（约 2 分钟）：
//   1. https://dash.deno.com → 用 GitHub 账号登录 → New Playground
//   2. 把本文件内容整段粘进去 → Save
//   3. Settings → Environment Variables 添加 BAIDU_AK / BAIDU_SK（可选 ALLOW_ORIGIN）
//   4. 得到形如 https://xxx.deno.dev 的地址 → 填进 FoodIn「百度云代理地址」
//
// 协议与 proxy/server.js 完全一致，前端无需改动。
// ❗百度按接口单独授权：只开通 shopping_receipt 的密钥调 accurate_basic 会 error_code 6。
// ============================================================

const MAX_BODY = 10 * 1024 * 1024;

let tokenCache = { value: '', expireAt: 0 };

async function getAccessToken() {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expireAt) return tokenCache.value;

  const ak = Deno.env.get('BAIDU_AK') || '';
  const sk = Deno.env.get('BAIDU_SK') || '';
  const u = 'https://aip.baidubce.com/oauth/2.0/token'
    + '?grant_type=client_credentials'
    + '&client_id=' + encodeURIComponent(ak)
    + '&client_secret=' + encodeURIComponent(sk);

  const res = await fetch(u, { method: 'POST' });
  const data = await res.json().catch(() => ({}));

  if (!data.access_token) {
    throw new Error('百度 token 获取失败：' + (data.error_description || data.error || JSON.stringify(data)));
  }
  const ttl = (Number(data.expires_in) || 2592000) * 1000;
  tokenCache = { value: data.access_token, expireAt: now + ttl - 5 * 60 * 1000 };
  return tokenCache.value;
}

async function baiduReceipt(image) {
  const token = await getAccessToken();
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

async function baiduOcr(image) {
  const token = await getAccessToken();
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

Deno.serve(async (request) => {
  const allow = Deno.env.get('ALLOW_ORIGIN') || '*';
  const cors = {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  });

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const path = new URL(request.url).pathname;
  const ak = Deno.env.get('BAIDU_AK') || '';
  const sk = Deno.env.get('BAIDU_SK') || '';

  if (request.method === 'GET' && path === '/health') {
    return json({ ok: true, configured: Boolean(ak && sk), receipt: true });
  }

  if (request.method === 'POST' && (path === '/baidu-receipt' || path === '/baidu-ocr')) {
    if (!ak || !sk) {
      return json({ error: '代理未配置百度凭证', detail: '请在 Deploy 的 Environment Variables 里设置 BAIDU_AK 与 BAIDU_SK。' }, 503);
    }
    if (Number(request.headers.get('content-length') || 0) > MAX_BODY) {
      return json({ error: '图片过大（超过 10MB 限制）' }, 413);
    }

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
      const out = path === '/baidu-receipt' ? await baiduReceipt(image) : await baiduOcr(image);
      return json(out);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 502);
    }
  }

  return json({ error: 'Not found', path }, 404);
});
