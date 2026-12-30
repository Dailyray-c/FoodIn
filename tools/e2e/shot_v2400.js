// v2.40.0 批量录入「AI 整理」验收：15 用例（设计 §5.1）
// ❗全部走 page.route('**/ai/chat') 打桩，不花真实额度；种子经 localStorage + window.__foodin 注入
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const URL = 'http://127.0.0.1:8777/index.html';
const OUT = '_shots_2400';
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail: detail || '' });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// ===== 种子 =====
const baseSettings = (over) => Object.assign({
  tourDone: true, fontScale: 'normal', expiringDays: 0, cloudSyncEnabled: false,
  aiEnabled: true, aiProxyUrl: 'http://stub-ai.local', ocrProxyUrl: '',
  places: [
    { name: '冰箱', partitioned: true, zones: ['冷藏', '冷冻'], layout: '', newZoneInput: '' },
    { name: '储物间', partitioned: false, zones: [], layout: '', newZoneInput: '' },
  ],
  categories: ['乳品蛋类', '零食饮料', '其他'],
  builtinCategories: ['剩菜剩饭'],
}, over || {});

// 批量条目：默认能通过 checkBatchItem（名称/数量/日期两项），便于 submitAllBatch 成功路径
const mkItem = (o = {}) => Object.assign({
  barcode: '', name: '', location: [], _locPlace: '', category: [],
  stockInDate: '2026-12-20', productionDate: '2026-12-18', shelfLife: '30天', shelfLifeUnit: 'day',
  expiryDate: '2027-01-17', quantity: 1, brand: '', spec: '', netContent: '', manufacturer: '',
  price: '', imageUrl: '', note: '', more: false,
  _apiMessage: '', _apiSuccess: false, _apiLoading: false, _cachedMode: false,
}, o);

// ===== 打开批量页 =====
async function openBatch(browser, opts) {
  const o = opts || {};
  const ctx = await browser.newContext({
    viewport: o.viewport || { width: 390, height: 844 },
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + String(e)));
  page.on('console', m => {
    const t = m.text();
    if (m.type() === 'error' && !/404|_paddle_models|Failed to load resource|net::ERR/.test(t)) errs.push('console: ' + t);
  });
  const seed = { settings: o.settings || baseSettings() };
  await ctx.addInitScript((s) => {
    localStorage.setItem('food_inventory_settings', JSON.stringify(s.settings));
    localStorage.setItem('food_inventory_products', '[]');
    localStorage.setItem('food_inventory_records', '[]');
    sessionStorage.setItem('expiryReminderShown', 'true');
  }, seed);
  const calls = { n: 0, bodies: [] };
  if (o.handler) {
    await page.route('**/ai/chat', async (route) => {
      calls.n++;
      calls.bodies.push(route.request().postData() || '');
      try { await o.handler(route, calls.n); }
      catch (e) { await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }); }
    });
  } else {
    page.on('request', req => { if (/\/ai\/chat/.test(req.url())) calls.n++; });
  }
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__foodin, null, { timeout: 20000 });
  await page.evaluate((items) => {
    window.__foodin.batchItems.value = items;
    window.__foodin.currentPage.value = 'batch';
  }, o.items || [mkItem({ name: '牛奶' })]);
  await page.waitForTimeout(350);
  return { ctx, page, errs, calls };
}

// 打桩响应：proxy /ai/chat 返回 { content: "<模型输出字符串>" }
const stubContent = (content, delayMs) => async (route) => {
  if (delayMs) await new Promise(r => setTimeout(r, delayMs));
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ content }) });
};
const stubOps = (obj, delayMs) => stubContent(JSON.stringify(obj), delayMs);

const readItems = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__foodin.batchItems.value)));
const clickGen = (page) => page.locator('button:has-text("AI 生成")').click();
const previewModal = (page) => page.locator('.fi-modal').filter({ hasText: 'AI 整理预览' });
const tipTitle = (page) => page.evaluate(() => window.__foodin.tipModal.value.show ? window.__foodin.tipModal.value.title : '');

(async () => {
  const browser = await chromium.launch();

  // ---- T1 未开启 AI：引导弹窗 + 0 请求 + action 跳高级设置 ----
  try {
    const { ctx, page, calls, errs } = await openBatch(browser, { settings: baseSettings({ aiEnabled: false }) });
    await clickGen(page);
    await page.waitForTimeout(400);
    const title = await tipTitle(page);
    check('T1 未开启引导', title === 'AI 助手还没开启' && calls.n === 0, `title=${title} req=${calls.n}`);
    await page.locator('button:has-text("去开启")').click();
    await page.waitForTimeout(400);
    const pg = await page.evaluate(() => window.__foodin.currentPage.value);
    check('T1b action 跳高级设置', pg === 'settingsAdvanced', `page=${pg}`);
    if (errs.length) check('T1 无 JS 错误', false, errs[0]);
    await ctx.close();
  } catch (e) { check('T1 未开启引导', false, String(e).split('\n')[0]); }

  // ---- T2 开启但无代理地址 ----
  try {
    const { ctx, page, calls } = await openBatch(browser, { settings: baseSettings({ aiProxyUrl: '', ocrProxyUrl: '' }) });
    await clickGen(page);
    await page.waitForTimeout(400);
    const title = await tipTitle(page);
    check('T2 未配代理引导', title === '还差一步：代理地址' && calls.n === 0, `title=${title} req=${calls.n}`);
    await ctx.close();
  } catch (e) { check('T2 未配代理引导', false, String(e).split('\n')[0]); }

  // ---- T3 空要求 + merge/patch stub：预览不动数据，应用后字段正确 ----
  const t3Items = [
    mkItem({ name: '牛奶', quantity: 1 }),
    mkItem({ name: '纯牛奶', quantity: 2, price: '8' }),
    mkItem({ name: '酸奶', quantity: 1, category: [], expiryDate: '2027-02-01' }),
  ];
  const t3Ops = { ops: [
    { op: 'merge', keep: 0, drop: [1], name: '纯牛奶', why: '合并重复' },
    { op: 'patch', i: 2, set: { category: ['乳品蛋类'], place: '冰箱', zone: '冷藏' }, why: '补分类位置' },
  ], note: '合并1条补1条' };
  let t3BeforeJson = '';
  try {
    const { ctx, page, errs } = await openBatch(browser, { items: t3Items, handler: stubOps(t3Ops) });
    t3BeforeJson = JSON.stringify(await readItems(page));
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    const mid = JSON.stringify(await readItems(page));
    check('T3a 预览出现且应用前数据不动', mid === t3BeforeJson && JSON.parse(mid).length === 3, `len=${JSON.parse(mid).length}`);
    const txt = await previewModal(page).first().innerText();
    check('T3b 预览含合并说明与未采纳区', txt.includes('并入') && txt.includes('数量 1+2=3'), '');
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(500);
    const after = await readItems(page);
    const okData = after.length === 2 && after[0].quantity === 3 && after[0].name === '纯牛奶'
      && JSON.stringify(after[1].category) === '["乳品蛋类"]'
      && JSON.stringify(after[1].location) === '["冷藏"]' && after[1]._locPlace === '冰箱';
    check('T3c 应用后数量/名称/分类/位置正确', okData, JSON.stringify(after.map(x => [x.name, x.quantity, x.category, x.location, x._locPlace])));
    check('T3d 无 JS 错误', errs.length === 0, errs[0] || '');
    await ctx.close();
  } catch (e) { check('T3 主链路', false, String(e).split('\n')[0]); }

  // ---- T4 附加要求进 extra + 统一位置落地 ----
  try {
    const t4 = await openBatch(browser, {
      items: [mkItem({ name: '鸡蛋' })],
      handler: stubOps({ ops: [{ op: 'patch', i: 0, set: { place: '冰箱', zone: '冷藏' }, why: '统一位置' }] }),
    });
    await t4.page.evaluate(() => { window.__foodin.batchAiInput.value = '统一放冰箱冷藏'; });
    await clickGen(t4.page);
    await previewModal(t4.page).first().waitFor({ state: 'visible', timeout: 8000 });
    const sent = t4.calls.bodies[0] || '';
    check('T4a extra 原文进请求体', sent.includes('统一放冰箱冷藏'), `len=${sent.length}`);
    await t4.page.locator('button:has-text("应用更改")').click();
    await t4.page.waitForTimeout(500);
    const it = (await readItems(t4.page))[0];
    check('T4b 应用后 location=[冷藏] 且 _locPlace=冰箱', JSON.stringify(it.location) === '["冷藏"]' && it._locPlace === '冰箱', JSON.stringify([it.location, it._locPlace]));
    await t4.ctx.close();
  } catch (e) { check('T4 附加要求', false, String(e).split('\n')[0]); }

  // ---- T5 越界下标/未知分类/未知地点：丢弃进未采纳，合法部分生效 ----
  try {
    const { ctx, page } = await openBatch(browser, {
      items: [mkItem({ name: '面包' }), mkItem({ name: '饼干' })],
      handler: stubOps({ ops: [
        { op: 'patch', i: 99, set: { name: '幽灵条目' }, why: '越界' },
        { op: 'patch', i: 0, set: { category: ['不存在的分类'] }, why: '未知分类' },
        { op: 'patch', i: 0, set: { place: '火星' }, why: '未知地点' },
        { op: 'patch', i: 1, set: { name: '黄油饼干' }, why: '改名' },
      ] }),
    });
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    const p = await page.evaluate(() => window.__foodin.batchAiPreview.value);
    const ignoredTxt = p.ignored.join('；');
    const okOnlyName = p.ops.length === 1 && p.ops[0].op === 'patch' && p.ops[0].i === 1 && p.ops[0].set.name === '黄油饼干';
    check('T5a 非法 op/字段被丢弃', okOnlyName, `ops=${JSON.stringify(p.ops)}`);
    check('T5b 未采纳建议列出', ignoredTxt.includes('下标越界') && ignoredTxt.includes('未知分类') && ignoredTxt.includes('未知地点'), ignoredTxt);
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(500);
    const after = await readItems(page);
    check('T5c 合法部分生效、非法部分不落地', after[1].name === '黄油饼干' && after[0].name === '面包' && after[0].category.length === 0, JSON.stringify(after.map(x => [x.name, x.category])));
    await ctx.close();
  } catch (e) { check('T5 越界白名单', false, String(e).split('\n')[0]); }

  // ---- T6 禁止字段（expiryDate/price/productionDate）丢弃 ----
  try {
    const { ctx, page } = await openBatch(browser, {
      items: [mkItem({ name: '牛奶', price: '12', expiryDate: '2027-01-17', productionDate: '2026-12-18' })],
      handler: stubOps({ ops: [{ op: 'patch', i: 0, set: { name: '鲜牛奶', price: '99', expiryDate: '2030-01-01', productionDate: '2020-01-01' }, why: '改名' }] }),
    });
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(500);
    const it = (await readItems(page))[0];
    check('T6 禁止字段丢弃原值不变', it.name === '鲜牛奶' && it.price === '12' && it.expiryDate === '2027-01-17' && it.productionDate === '2026-12-18', JSON.stringify([it.name, it.price, it.expiryDate]));
    await ctx.close();
  } catch (e) { check('T6 禁止字段', false, String(e).split('\n')[0]); }

  // ---- T7 同条码本地合并（stub 无 ops）：数量/价格求和、到期取最早 ----
  try {
    const { ctx, page } = await openBatch(browser, {
      items: [
        mkItem({ name: '可乐', barcode: '6901234567890', quantity: 1, price: '12', expiryDate: '2027-01-17' }),
        mkItem({ name: '可口可乐', barcode: '6901234567890', quantity: 2, price: '8', expiryDate: '2027-01-10' }),
      ],
      handler: stubOps({ ops: [], note: '已经很规整' }),
    });
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    const txt = await previewModal(page).first().innerText();
    check('T7a 本地 merge 候选进预览', txt.includes('并入') && txt.includes('同条码合并'), '');
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(500);
    const after = await readItems(page);
    const it = after[0];
    check('T7b 数量求和/价格求和/到期取最早', after.length === 1 && it.quantity === 3 && it.price === '20' && it.expiryDate === '2027-01-10', JSON.stringify([it.quantity, it.price, it.expiryDate]));
    await ctx.close();
  } catch (e) { check('T7 本地同条码合并', false, String(e).split('\n')[0]); }

  // ---- T8 应用后还原：逐字段一致 ----
  try {
    const { ctx, page } = await openBatch(browser, { items: t3Items, handler: stubOps(t3Ops) });
    const before = JSON.stringify(await readItems(page));
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(400);
    const applied = JSON.stringify(await readItems(page));
    check('T8a 应用改变了数据', applied !== before, '');
    await page.locator('button:has-text("还原到整理前")').click();
    await page.waitForTimeout(400);
    const undone = JSON.stringify(await readItems(page));
    check('T8b 还原后逐字段一致', undone === before, '');
    const undoNull = await page.evaluate(() => window.__foodin.batchAiUndo.value === null);
    check('T8c 还原后快照清空', undoNull, '');
    await ctx.close();
  } catch (e) { check('T8 还原', false, String(e).split('\n')[0]); }

  // ---- T9 应用后增/删/保存成功 → 快照失效 ----
  try {
    const { ctx, page } = await openBatch(browser, { items: [mkItem({ name: '牛奶' })], handler: stubOps({ ops: [{ op: 'patch', i: 0, set: { name: '鲜牛奶' }, why: '改名' }] }) });
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(400);
    let hasBtn = await page.locator('button:has-text("还原到整理前")').count();
    check('T9a 应用后出现还原入口', hasBtn === 1, `count=${hasBtn}`);
    await page.evaluate(() => window.__foodin.addBatchItem());
    await page.waitForTimeout(300);
    hasBtn = await page.locator('button:has-text("还原到整理前")').count();
    const undo1 = await page.evaluate(() => window.__foodin.batchAiUndo.value);
    check('T9b addBatchItem 后快照失效', hasBtn === 0 && undo1 === null, `count=${hasBtn}`);
    // 再走一遍应用 → removeBatchItem 失效
    await page.evaluate((items) => { window.__foodin.batchItems.value = items; }, [mkItem({ name: '牛奶' })]);
    await page.waitForTimeout(250);
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__foodin.removeBatchItem(0));
    await page.waitForTimeout(300);
    const undo2 = await page.evaluate(() => window.__foodin.batchAiUndo.value);
    check('T9c removeBatchItem 后快照失效', undo2 === null, '');
    // 应用后保存全部成功 → 快照失效、回扫码页
    await page.evaluate((items) => { window.__foodin.batchItems.value = items; }, [mkItem({ name: '牛奶' })]);
    await page.waitForTimeout(250);
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('button:has-text("应用更改")').click();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__foodin.submitAllBatch());
    await page.waitForTimeout(600);
    const st = await page.evaluate(() => ({
      undo: window.__foodin.batchAiUndo.value,
      pageNow: window.__foodin.currentPage.value,
      items: window.__foodin.batchItems.value.length,
    }));
    check('T9d submitAllBatch 成功后快照失效', st.undo === null && st.pageNow === 'scan' && st.items === 0, JSON.stringify(st));
    await ctx.close();
  } catch (e) { check('T9 快照失效', false, String(e).split('\n')[0]); }

  // ---- T10 在途请求期间修改条目 → 丢弃 + 提示 ----
  try {
    const { ctx, page, calls } = await openBatch(browser, {
      items: [mkItem({ name: '牛奶' })],
      handler: stubOps({ ops: [{ op: 'patch', i: 0, set: { name: '鲜牛奶' }, why: '改名' }] }, 1200),
    });
    await clickGen(page);
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.__foodin.batchItems.value[0].name = '用户手改'; });
    await page.waitForTimeout(1800);
    const title = await tipTitle(page);
    const pv = await page.evaluate(() => window.__foodin.batchAiPreview.value);
    const loading = await page.evaluate(() => window.__foodin.batchAiLoading.value);
    check('T10 在途修改后结果丢弃并提示', title === '条目已变化，请重新生成' && pv === null && loading === false, `title=${title} preview=${pv === null ? 'null' : 'set'}`);
    void calls;
    await ctx.close();
  } catch (e) { check('T10 竞态指纹', false, String(e).split('\n')[0]); }

  // ---- T11 纯空格 → 自动重试一次成功（请求数=2）----
  try {
    const { ctx, page, calls } = await openBatch(browser, {
      items: [mkItem({ name: '牛奶' })],
      handler: async (route, n) => {
        if (n === 1) return stubContent('   ')(route);
        return stubContent(JSON.stringify({ ops: [{ op: 'patch', i: 0, set: { name: '鲜牛奶' }, why: '改名' }] }))(route);
      },
    });
    await clickGen(page);
    await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
    check('T11 空内容自动重试成功', calls.n === 2, `req=${calls.n}`);
    await ctx.close();
  } catch (e) { check('T11 空内容重试', false, String(e).split('\n')[0]); }

  // ---- T12 stub 502：失败弹窗、数据不动、按钮恢复 ----
  try {
    const { ctx, page } = await openBatch(browser, {
      items: [mkItem({ name: '牛奶' })],
      handler: async (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: '上游服务异常' }) }),
    });
    const before = JSON.stringify(await readItems(page));
    await clickGen(page);
    await page.waitForTimeout(900);
    const title = await tipTitle(page);
    const after = JSON.stringify(await readItems(page));
    const loading = await page.evaluate(() => window.__foodin.batchAiLoading.value);
    const genText = await page.locator('button:has-text("AI 生成"), button:has-text("整理中…")').first().innerText();
    check('T12 失败弹窗+数据不动+按钮恢复', title.startsWith('AI 整理失败') && after === before && loading === false && genText.includes('AI 生成'), `title=${title} btn=${genText}`);
    await ctx.close();
  } catch (e) { check('T12 失败弹窗', false, String(e).split('\n')[0]); }

  // ---- T13 41 条：最多 40 条引导、0 请求 ----
  try {
    const many = Array.from({ length: 41 }, (_, i) => mkItem({ name: '商品' + (i + 1) }));
    const { ctx, page, calls } = await openBatch(browser, { items: many, handler: stubOps({ ops: [] }) });
    await clickGen(page);
    await page.waitForTimeout(500);
    const title = await tipTitle(page);
    check('T13 超 40 条拦截', title.includes('最多整理 40 条') && calls.n === 0, `title=${title} req=${calls.n}`);
    await ctx.close();
  } catch (e) { check('T13 超限拦截', false, String(e).split('\n')[0]); }

  // ---- T14 请求体隐私：不含 price/barcode/note/imageUrl/manufacturer（键与值双重检查）----
  try {
    const secret = { barcode: '6901234567890', price: '12.5', note: '私密备注ABC', imageUrl: 'http://img.secret/x.png', manufacturer: '某神秘厂家' };
    const t14 = await openBatch(browser, {
      items: [mkItem(Object.assign({ name: '牛奶' }, secret))],
      handler: stubOps({ ops: [{ op: 'patch', i: 0, set: { name: '鲜牛奶' }, why: '改名' }] }),
    });
    await clickGen(t14.page);
    await previewModal(t14.page).first().waitFor({ state: 'visible', timeout: 8000 });
    const sent = t14.calls.bodies[0] || '';
    // 精确口径：解析请求 messages，取 user 消息里内嵌的 payload（"输入数据（json）：\n{...}\n\n请按…"），
    // 逐条目检查字段键与敏感值；system 里的 json 格式示例（含 "note" 字样）不算泄漏
    let payload = null;
    try {
      const outer = JSON.parse(sent);
      const userMsg = (outer.messages || []).find(m => m.role === 'user');
      const m = userMsg && userMsg.content.match(/输入数据（json）：\n([\s\S]*?)\n\n请按/);
      if (m) payload = JSON.parse(m[1]);
    } catch (e) {}
    const BANNED = ['price', 'barcode', 'note', 'imageUrl', 'manufacturer'];
    const keyHit = !!payload && (payload.items || []).some(row => BANNED.some(k => k in row));
    const valHit = ['6901234567890', '12.5', '私密备注ABC', 'img.secret', '某神秘厂家'].some(v => sent.includes(v));
    check('T14 请求体无隐私字段（键+值）', !!payload && !keyHit && !valHit, `payload=${!!payload} keyHit=${keyHit} valHit=${valHit}`);
    await t14.ctx.close();
  } catch (e) { check('T14 隐私边界', false, String(e).split('\n')[0]); }

  // ---- T15 三视口：预览弹窗无横向溢出、按钮可达（含 >12 条折叠）----
  try {
    const many15 = Array.from({ length: 20 }, (_, i) => mkItem({ name: '商品' + (i + 1) }));
    const ops15 = { ops: many15.map((_, i) => ({ op: 'patch', i, set: { name: '整理后' + (i + 1) }, why: '改名' })) };
    const vps = [
      { tag: 'mobile', viewport: { width: 390, height: 844 }, settings: baseSettings() },
      { tag: 'desktop', viewport: { width: 1280, height: 900 }, settings: baseSettings() },
      { tag: 'mobile_xlarge', viewport: { width: 390, height: 844 }, settings: baseSettings({ fontScale: 'xlarge' }) },
    ];
    for (const vp of vps) {
      const { ctx, page } = await openBatch(browser, { items: many15, settings: vp.settings, viewport: vp.viewport, handler: stubOps(ops15) });
      await clickGen(page);
      await previewModal(page).first().waitFor({ state: 'visible', timeout: 8000 });
      const txt = await previewModal(page).first().innerText();
      const collapseOk = txt.includes('另有 8 处更改');
      const geo = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        return { overflow, iw: window.innerWidth, sw: document.documentElement.scrollWidth };
      });
      const btn = page.locator('button:has-text("应用更改")');
      await btn.scrollIntoViewIfNeeded();
      const box = await btn.boundingBox();
      const reach = box && box.y >= 0 && box.y + box.height <= 844 + 60;
      await page.screenshot({ path: path.join(OUT, `t15_${vp.tag}.png`), fullPage: false });
      check(`T15 ${vp.tag}`, !geo.overflow && collapseOk && !!reach, `overflow=${geo.overflow} sw=${geo.sw} reach=${!!reach}`);
      await ctx.close();
    }
  } catch (e) { check('T15 三视口布局', false, String(e).split('\n')[0]); }

  await browser.close();

  fs.writeFileSync(path.join(OUT, '_results.json'), JSON.stringify(results, null, 2));
  const fail = results.filter(r => !r.pass).length;
  console.log(`\n合计 ${results.length - fail}/${results.length} 通过`);
  process.exit(fail ? 1 : 0);
})();
