// Сбор данных из API Wildberries и запись зашифрованного файла data/data.enc.json.
// Запускается GitHub Actions по расписанию. Секреты:
//   WB_TOKENS          — один или несколько кабинетов, каждый с новой строки: Название=токен
//                        (можно просто токен — тогда кабинет называется «Кабинет»)
//   DASHBOARD_PASSWORD — пароль, которым шифруются данные и открывается страница
import fs from 'node:fs';
import path from 'node:path';
import { encrypt, decrypt } from './crypto.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'data', 'data.enc.json');
const KEEP_DAYS = 400;
const TZ = 'Europe/Moscow';
const COSTS_URL = process.env.COSTS_SHEET || '';

const password = process.env.DASHBOARD_PASSWORD;
const tokensRaw = process.env.WB_TOKENS || process.env.WB_TOKEN || '';
if (!password) fail('Не задан секрет DASHBOARD_PASSWORD');
if (!tokensRaw.trim()) fail('Не задан секрет WB_TOKENS');

const cabinetsCfg = tokensRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map((line, i) => {
  const eq = line.indexOf('=');
  // у токена WB нет знака «=» в начале, а название — короткое; разделяем по первому «=», если слева не JWT
  if (eq > 0 && !line.slice(0, eq).includes('.')) return { name: line.slice(0, eq).trim(), token: line.slice(eq + 1).trim() };
  return { name: i === 0 ? 'Кабинет' : `Кабинет ${i + 1}`, token: line };
});

function fail(msg) { console.error('ОШИБКА: ' + msg); process.exit(1); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const day = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(d); // YYYY-MM-DD по Москве
const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const num = (...v) => { for (const x of v) if (x !== undefined && x !== null && x !== '' && !isNaN(+x)) return +x; return 0; };

async function wb(token, url, { method = 'GET', body, tries = 6 } = {}) {
  for (let a = 1; a <= tries; a++) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = num(res.headers.get('x-ratelimit-retry'), res.headers.get('retry-after')) || 20;
      if (wait > 120) throw Object.assign(new Error(`лимит запросов WB, повтор через ${Math.ceil(wait / 60)} мин — догружу в следующий запуск`), { status: 429, limit: true });
      console.log(`  ${res.status} на ${url.split('?')[0]} — жду ${wait} с (попытка ${a})`);
      await sleep((wait + 1) * 1000);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`${res.status} ${url.split('?')[0]}: ${text.slice(0, 300)}`), { status: res.status });
    return text ? JSON.parse(text) : null;
  }
  throw new Error('Превышено число попыток: ' + url);
}

// ---------- Карточки: название, артикул продавца, главное фото ----------
async function getCards(token) {
  const cards = [];
  let cursor = { limit: 100 };
  for (let page = 0; page < 200; page++) {
    const r = await wb(token, 'https://content-api.wildberries.ru/content/v2/get/cards/list', {
      method: 'POST', body: { settings: { cursor, filter: { withPhoto: -1 } } },
    });
    const list = r?.cards || [];
    cards.push(...list);
    if (list.length < cursor.limit) break;
    cursor = { limit: 100, updatedAt: r.cursor.updatedAt, nmID: r.cursor.nmID };
    await sleep(700);
  }
  return cards.map(c => {
    const p = (c.photos || [])[0] || {};
    return {
      nmId: c.nmID, vendorCode: c.vendorCode, title: c.title || '', brand: c.brand || '', subject: c.subjectName || '',
      photo: p.c246x328 || p.c516x688 || p.big || p.square || '', photoBig: p.big || p.c516x688 || '',
      photosCount: (c.photos || []).length, photoSet: (c.photos || []).map(x => x.big || x.c516x688 || '').join('|'),
    };
  });
}

// ---------- Воронка по дням (Аналитика, v3) ----------
async function getFunnel(token, cabinet, nmIds, end) {
  const oldest = addDays(end, -6);
  const recent = addDays(end, -2);
  const days = Array.from({ length: 7 }, (_, i) => addDays(oldest, i));
  const lastRequest = (cabinet.funnelLastRequest ||= {});
  const queue = nmIds.map(nm => ({
    nm,
    missing: days.find(date => !cabinet.funnel[nm]?.[date]),
    requested: lastRequest[nm] || 0,
  }));
  queue.sort((a, b) => a.requested - b.requested ||
    (a.missing || '9999').localeCompare(b.missing || '9999'));
  for (let i = 0; i < queue.length; i += 20) {
    const itemsToFetch = queue.slice(i, i + 20);
    const batch = itemsToFetch.map(item => item.nm);
    const start = itemsToFetch.reduce((date, item) =>
      item.missing && item.missing < date ? item.missing : date, recent);
    let r;
    try {
      r = await wb(token, 'https://seller-analytics-api.wildberries.ru/api/analytics/v3/sales-funnel/products/history', {
        method: 'POST', body: { selectedPeriod: { start, end }, nmIds: batch, skipDeletedNm: false, aggregationLevel: 'day' },
      });
    } catch (error) {
      error.partial = i > 0;
      throw error;
    }
    const items = Array.isArray(r) ? r : (r?.data?.products || r?.data || r?.products || []);
    for (const it of items) {
      const nm = it.product?.nmId ?? it.nmId ?? it.nmID;
      const rows = it.history || it.periodStats || it.stats || it.days || [];
      for (const s of rows) {
        const d = String(s.date || s.dt || '').slice(0, 10);
        if (!nm || !d) continue;
        (cabinet.funnel[nm] ||= {})[d] = {
          open: num(s.openCount, s.openCardCount),
          cart: num(s.cartCount, s.addToCartCount),
          order: num(s.orderCount, s.ordersCount),
          orderSum: num(s.orderSum, s.ordersSumRub),
          buyout: num(s.buyoutCount, s.buyoutsCount),
          buyoutSum: num(s.buyoutSum, s.buyoutsSumRub),
          cancel: num(s.cancelCount, s.cancelsCount),
        };
      }
    }
    const completedAt = Date.now();
    for (const nm of batch) lastRequest[nm] = completedAt;
    if (i + batch.length < queue.length) await sleep(21000);
  }
}

// ---------- Заказы (Статистика) ----------
async function getOrders(token, fromDate) {
  const rows = await wb(token, `https://statistics-api.wildberries.ru/api/v1/supplier/orders?dateFrom=${fromDate}T00:00:00&flag=0`);
  const out = {}; // nmId -> date -> {count,sum,cancel}
  for (const o of rows || []) {
    const d = String(o.date).slice(0, 10);
    const a = ((out[o.nmId] ||= {})[d] ||= { count: 0, sum: 0, cancel: 0 });
    a.count++; a.sum += num(o.priceWithDisc, o.finishedPrice, o.totalPrice); if (o.isCancel) a.cancel++;
  }
  return out;
}

// ---------- Остатки ----------
async function getStocks(token) {
  const byNm = {}; // nmId -> {total, inWayTo, inWayFrom, wh:{name:qty}}
  const add = (nm, wh, q, to = 0, from = 0) => {
    const s = (byNm[nm] ||= { total: 0, inWayTo: 0, inWayFrom: 0, wh: {} });
    s.total += q; s.inWayTo += to; s.inWayFrom += from; if (q) s.wh[wh] = (s.wh[wh] || 0) + q;
  };
  try {
    const rows = await wb(token, 'https://statistics-api.wildberries.ru/api/v1/supplier/stocks?dateFrom=2019-06-20T00:00:00');
    for (const r of rows || []) add(r.nmId, r.warehouseName, num(r.quantity), num(r.inWayToClient), num(r.inWayFromClient));
    return byNm;
  } catch (e) { console.log('  остатки (статистика): ' + e.message + ' — пробую отчёт об остатках на складах'); }
  // запасной путь: отчёт «Остатки на складах» (асинхронный)
  const base = 'https://seller-analytics-api.wildberries.ru/api/v1/warehouse_remains';
  const t = await wb(token, `${base}?groupByNm=true&groupBySa=true`);
  const id = t?.data?.taskId;
  for (let i = 0; i < 30; i++) {
    await sleep(6000);
    const st = await wb(token, `${base}/tasks/${id}/status`);
    if (st?.data?.status === 'done') break;
  }
  const rows = await wb(token, `${base}/tasks/${id}/download`);
  for (const r of rows || []) for (const w of r.warehouses || []) {
    const n = w.warehouseName || '';
    if (/в пути до получателей/i.test(n)) add(r.nmId, n, 0, num(w.quantity));
    else if (/в пути возвраты/i.test(n)) add(r.nmId, n, 0, 0, num(w.quantity));
    else if (/всего находится/i.test(n)) continue;
    else add(r.nmId, n, num(w.quantity));
  }
  return byNm;
}

// ---------- Реклама: кампании и статистика по артикулам ----------
async function getAdIds(token, since) {
  const r = await wb(token, 'https://advert-api.wildberries.ru/adv/v1/promotion/count');
  const ids = [];
  for (const g of r?.adverts || []) {
    if (![7, 9, 11].includes(g.status)) continue;
    for (const a of g.advert_list || []) if (g.status !== 7 || String(a.changeTime || '').slice(0, 10) >= since) ids.push(a.advertId);
  }
  return ids;
}
async function getAdStats(token, ids, start, end) {
  const byNm = {}, byCmp = {};
  const z = () => ({ views: 0, clicks: 0, sum: 0, atbs: 0, orders: 0, sumPrice: 0 });
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    let r;
    try { r = await wb(token, `https://advert-api.wildberries.ru/adv/v3/fullstats?ids=${batch.join(',')}&beginDate=${start}&endDate=${end}`); }
    catch (e) { if (e.limit && Object.keys(byNm).length) break; if (e.status === 400 && /no.*stat|нет/i.test(e.message)) continue; throw e; }
    for (const c of (Array.isArray(r) ? r : []) ) for (const d of c.days || []) {
      const date = String(d.date).slice(0, 10);
      for (const app of d.apps || []) for (const n of app.nms || app.nm || []) {
        for (const o of [((byNm[n.nmId] ||= {})[date] ||= z()), ((byCmp[c.advertId] ||= {})[date] ||= z())]) {
          o.views += num(n.views); o.clicks += num(n.clicks); o.sum += num(n.sum); o.atbs += num(n.atbs);
          o.orders += num(n.orders); o.sumPrice += num(n.sum_price, n.sumPrice);
        }
      }
    }
    if (i + 50 < ids.length) await sleep(21000);
  }
  return { byNm, byCmp };
}

// ---------- Финансы: детализация отчёта о реализации (по дням) ----------
async function getFinance(token, start, end) {
  const out = {};
  let rrdId = 0;
  for (let page = 0; page < 20; page++) {
    const rows = await wb(token, 'https://finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed', {
      method: 'POST', body: { dateFrom: start, dateTo: end, limit: 100000, rrdId, period: 'daily' },
    });
    const list = Array.isArray(rows) ? rows : (rows?.data || rows?.rows || rows?.report || []);
    if (!list.length) break;
    for (const r of list) {
      const g = (...k) => { for (const x of k) if (r[x] !== undefined && r[x] !== null && r[x] !== '') return +String(r[x]).replace(',', '.') || 0; return 0; };
      const s = (...k) => { for (const x of k) if (r[x]) return String(r[x]); return ''; };
      const nm = r.nmId ?? r.nm_id ?? 0;
      const date = (s('saleDt', 'sale_dt', 'rrDt', 'rr_dt', 'orderDt', 'order_dt') || end).slice(0, 10);
      const doc = s('docTypeName', 'doc_type_name').toLowerCase();
      const sign = doc.includes('возврат') ? -1 : doc.includes('продажа') ? 1 : 0;
      const a = ((out[nm] ||= {})[date] ||= { qty: 0, soldQty: 0, salesBeforeSpp: 0, retail: 0, forPay: 0, logistics: 0, other: 0, costsReconciled: true });
      const amount = g('retailAmount', 'retail_amount');
      const quantity = g('quantity');
      const logistics = g('deliveryService', 'deliveryRub', 'delivery_rub');
      const outbound = g('deliveryAmount', 'delivery_amount', 'delivery_cnt');
      const inbound = g('returnAmount', 'return_amount');
      const scheme = s('deliveryMethod', 'delivery_method').toLowerCase();
      a.unitCosts ||= { forPaySales: 0, commission: 0, acquiring: 0, storage: 0, outbound: 0, inbound: 0, shipments: 0, unknownShipments: 0 };
      a.unitCosts.commission += sign * g('ppvzSalesCommission', 'ppvz_sales_commission');
      a.unitCosts.acquiring += sign * g('acquiringFee', 'acquiring_fee');
      if (outbound > 0 && !inbound) a.unitCosts.outbound += logistics;
      if (inbound > 0 && !outbound) a.unitCosts.inbound += logistics;
      if (/\bfbs\b|маркетплейс/.test(scheme)) a.unitCosts.shipments += outbound;
      else if (!/\bfbo\b|\bfbw\b|склад\s*(wb|вб|вайлдберриз)/.test(scheme)) a.unitCosts.unknownShipments += outbound;
      a.unitCosts.storage += g('paidStorage', 'storageFee', 'storage_fee');
      a.qty += sign * quantity;
      if (sign === 1) {
        a.unitCosts.forPaySales += g('forPay', 'ppvz_for_pay');
        const sellerPrice = g('retailPriceWithDisc', 'retail_price_withdisc_rub') ||
          g('retailPrice', 'retail_price');
        a.soldQty += quantity;
        if (sellerPrice > 0 && a.salesBeforeSpp != null) a.salesBeforeSpp += sellerPrice * quantity;
        else if (quantity > 0) a.salesBeforeSpp = null;
      }
      a.retail += sign * amount;
      a.forPay += sign * g('forPay', 'ppvz_for_pay');
      a.logistics += logistics;
      a.other += g('paidStorage', 'storageFee', 'storage_fee') + g('penalty') +
        g('paidAcceptance', 'acceptance') + g('deduction') + g('additionalPayment', 'additional_payment') +
        sign * (g('cashbackAmount') + g('cashbackCommissionChange'));
    }
    const last = list[list.length - 1];
    rrdId = last.rrdId ?? last.rrd_id;
    if (!rrdId || list.length < 100000) break;
    await sleep(61000); // лимит метода — 1 запрос в минуту
  }
  return out;
}

// ---------- Себестоимость из Google Таблицы ----------
function parseCsv(t) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (ch !== '\r') cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
async function getCosts(url) {
  const id = (url.match(/\/d\/([\w-]+)/) || [])[1] || url.trim();
  const gid = (url.match(/gid=(\d+)/) || [])[1];
  const res = await fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid ? '&gid=' + gid : ''}`);
  if (!res.ok) throw new Error(`таблица себестоимости недоступна (${res.status}) — откройте доступ «всем, у кого есть ссылка»`);
  const rows = parseCsv(await res.text());
  const head = (rows[0] || []).map(h => h.toLowerCase());
  const iNm = head.findIndex(h => /артикул\s*(вб|wb)|nm/.test(h));
  const iCost = head.findIndex(h => /с\/с|себест/.test(h));
  const iName = head.findIndex((h, i) => /артикул/.test(h) && i !== iNm);
  const extras = Object.fromEntries(Object.entries({
    fulfillment: /^фулфилмент(?:,.*)?$/,
    fbsHandling: /^(?:фф|фулфилмент)[\s-]+обработка(?:[\s,].*)?$/,
    fbsDelivery: /^(?:фф|фулфилмент)[\s-]+доставка(?:[\s,].*)?$/,
    fbsPreparation: /^(?:фф|фулфилмент)[\s-]+подготовка(?:[\s,].*)?$/,
    extra: /^доп(?:\.|олнительные)\s*затраты(?:,.*)?$/,
    defectRate: /^брак(?:,.*)?$/,
    marketing: /^внешний маркетинг(?:,.*)?$/,
  }).map(([key, pattern]) => [key, head.findIndex(h => pattern.test(h.trim()))]));
  if (iNm < 0 || iCost < 0) throw new Error('в таблице себестоимости нет столбцов «Артикул ВБ» и «С/С»');
  const out = {};
  for (const r of rows.slice(1)) {
    const nm = String(r[iNm] || '').replace(/\D/g, '');
    const cost = +String(r[iCost] || '').replace(/\s/g, '').replace(',', '.');
    if (!nm || !cost) continue;
    const item = out[nm] = { cost, name: String(r[iName] || '').trim() };
    for (const [key, index] of Object.entries(extras)) {
      const value = String(r[index] ?? '').trim();
      const amount = Number(value.replace(/[\s%₽]/g, '').replace(',', '.'));
      if (value && Number.isFinite(amount) && amount >= 0 && (key !== 'defectRate' || amount <= 100)) {
        item[key] = key === 'defectRate' ? amount / 100 : amount;
      }
    }
  }
  return out;
}

// ---------- Сборка ----------
async function main() {
  let store = { cabinets: {} };
  if (fs.existsSync(OUT)) {
    try { store = decrypt(JSON.parse(fs.readFileSync(OUT, 'utf8')), password); }
    catch { console.log('Старый файл не расшифровался (сменился пароль?) — начинаю историю заново'); }
  }
  const today = day();
  const cutoff = addDays(today, -KEEP_DAYS);

  for (const cab of cabinetsCfg) {
    console.log(`\n=== ${cab.name} ===`);
    const C = (store.cabinets[cab.name] ||= { cards: {}, photoHistory: {}, funnel: {}, orders: {}, stocks: {}, stockWh: {}, errors: [] });
    C.ads ||= {}; C.adCmp ||= {}; C.fin ||= {};
    C.errors = []; let okSteps = 0;
    const step = async (label, fn) => {
      try { await fn(); okSteps++; console.log('  ✓ ' + label); }
      catch (e) {
        if (e.partial) okSteps++;
        console.log('  ✗ ' + label + ': ' + e.message);
        C.errors.push(`${label}: ${e.message.slice(0, 200)}`);
      }
    };

    await step('карточки и фото', async () => {
      const cards = await getCards(cab.token);
      for (const c of cards) {
        const prev = C.cards[c.nmId];
        C.cards[c.nmId] = { vendorCode: c.vendorCode, title: c.title, brand: c.brand, subject: c.subject, photo: c.photo, photoBig: c.photoBig, photosCount: c.photosCount };
        const h = (C.photoHistory[c.nmId] ||= []);
        const last = h[h.length - 1];
        if (!last || last.url !== c.photoBig || last.set !== c.photoSet) {
          // одинаковый адрес при смене файла бывает у WB, поэтому храним и весь набор фото
          h.push({ date: today, url: c.photoBig, thumb: c.photo, set: c.photoSet, count: c.photosCount, first: !prev });
        }
      }
    });

    let nmIds = Object.keys(C.cards).map(Number);

    await step('заказы', async () => {
      const o = await getOrders(cab.token, addDays(today, -29));
      for (const [nm, days] of Object.entries(o)) Object.assign((C.orders[nm] ||= {}), days);
      for (const nm of Object.keys(o)) if (!C.cards[nm]) nmIds.push(+nm);
    });

    await step('остатки', async () => {
      const s = await getStocks(cab.token);
      const all = new Set([...Object.keys(C.cards), ...Object.keys(s)]);
      for (const nm of all) {
        const v = s[nm] || { total: 0, inWayTo: 0, inWayFrom: 0, wh: {} };
        (C.stocks[nm] ||= {})[today] = { qty: v.total, to: v.inWayTo, from: v.inWayFrom };
        C.stockWh[nm] = v.wh;
      }
    });

    await step('воронка (переходы, корзины, заказы, выкупы)', async () => {
      const articles = [...new Set([...nmIds, ...[C.orders, C.stocks, C.funnel, C.ads]
        .flatMap(source => Object.keys(source).map(Number))])]
        .filter(nm => Number.isSafeInteger(nm) && nm > 0);
      const start = addDays(today, -6);
      const hasFunnel = nm => Object.keys(C.funnel[nm] || {}).some(d => d >= start && d <= today);
      const emptyBefore = articles.filter(nm => !hasFunnel(nm));
      try {
        await getFunnel(cab.token, C, articles, today);
      } finally {
        const emptyAfter = articles.filter(nm => !hasFunnel(nm)).length;
        const recovered = emptyBefore.filter(hasFunnel).length;
        console.log(`  Воронка WB ${start}–${today}: с данными ${articles.length - emptyAfter} из ${articles.length}; восстановлено ${recovered} из ${emptyBefore.length} ранее пустых; без данных ${emptyAfter}`);
      }
    });

    if (COSTS_URL) await step('себестоимость из таблицы', async () => {
      C.costs = await getCosts(COSTS_URL);
      const items = Object.values(C.costs);
      const fields = { fulfillment: 'фулфилмент', extra: 'дополнительные затраты', marketing: 'внешний маркетинг', defectRate: 'брак' };
      const counts = Object.entries(fields).map(([key, label]) =>
        `${label}: ${items.filter(item => item[key] != null).length} из ${items.length}`);
      console.log(`    Артикулов с себестоимостью: ${items.length}. Заполнено по статьям: ${counts.join(', ')}.`);
    });

    await step('реклама', async () => {
      const ids = await getAdIds(cab.token, addDays(today, -35));
      console.log('    кампаний: ' + ids.length);
      const back = Object.keys(C.ads).length ? -3 : -13;
      const { byNm, byCmp } = await getAdStats(cab.token, ids, addDays(today, back), today);
      for (const [nm, days] of Object.entries(byNm)) Object.assign((C.ads[nm] ||= {}), days);
      for (const [id, days] of Object.entries(byCmp)) Object.assign((C.adCmp[id] ||= {}), days);
    });

    await step('финансы (выручка, комиссия, логистика)', async () => {
      let start = addDays(today, C.finTracksUnitCosts ? -14 : -30);
      const end = addDays(today, -1);
      const coverage = C.finCoverage ||= {};
      const factStart = '2026-12-05';
      if (factStart >= addDays(today, -30) && start > factStart &&
          Array.from({ length: 14 }, (_, i) => addDays(factStart, i)).some(day => !coverage[day])) start = factStart;
      const f = await getFinance(cab.token, start, end);
      for (const [nm, days] of Object.entries(f)) {
        Object.assign((C.fin[nm] ||= {}), days);
        for (const day of Object.keys(days)) if (day >= start && day <= end) coverage[day] = true;
      }
      const financeDays = Object.values(f).flatMap(days => Object.values(days));
      if (financeDays.length) C.finTracksUnitCosts = true;
      const withoutPrice = financeDays.filter(value => value.salesBeforeSpp == null).length;
      console.log(`    Финансы WB: ${financeDays.length} строк по артикулам и датам, из них ${withoutPrice} без цены до СПП.`);
    });

    // чистка старого
    for (const key of ['funnel', 'orders', 'stocks', 'ads', 'adCmp', 'fin']) for (const nm of Object.keys(C[key]))
      for (const d of Object.keys(C[key][nm])) if (d < cutoff) delete C[key][nm][d];
    for (const day of Object.keys(C.finCoverage || {})) if (day < cutoff) delete C.finCoverage[day];
    C.okSteps = okSteps;
  }

  store.updatedAt = new Date().toISOString();
  store.cabinetOrder = cabinetsCfg.map(c => c.name);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(encrypt(store, password)));
  console.log('\nГотово, данные зашифрованы: data/data.enc.json');
  if (cabinetsCfg.every(c => !store.cabinets[c.name].okSteps)) fail('Ни один раздел не загрузился — проверьте токен WB');
}

main().catch(e => fail(e.stack || e.message));
