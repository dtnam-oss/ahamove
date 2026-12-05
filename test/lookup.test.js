// Tests for the client lookup (web/lookup.js) and the Apps Script backend (gas/Code.js).
// Both files are loaded into a Node VM so the deployed code is exactly what is tested.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import nodeCrypto from 'node:crypto';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function loadLookup() {
  const src = read('web/lookup.js');
  const ctx = vm.createContext({});
  vm.runInContext(`${src}\nthis.Lookup = Lookup;`, ctx);
  return ctx.Lookup;
}

/** Sheet backed by a 2D array (read as display strings, writable cell by cell through getRange().setValues()). */
function gridSheet(values) {
  const width = () => Math.max(0, ...values.map((r) => r.length));
  const cell = (v) => (v == null ? '' : String(v));
  return {
    values,
    getDataRange: () => ({ getDisplayValues: () => values.map((r) => Array.from({ length: width() }, (_, j) => cell(r[j]))) }),
    getLastRow: () => values.length,
    getLastColumn: () => width(),
    setFrozenRows() {},
    getRange: (row, col, numRows, numCols) => ({
      setNumberFormat() { return this; },
      getDisplayValues: () => Array.from({ length: numRows }, (_, i) => Array.from({ length: numCols }, (_, j) => cell((values[row - 1 + i] || [])[col - 1 + j]))),
      setValues(v) {
        assert.equal(v.length, numRows);
        v.forEach((r, i) => {
          assert.equal(r.length, numCols);
          while (values.length < row + i) values.push([]);
          const target = values[row - 1 + i];
          r.forEach((x, j) => { target[col - 1 + j] = x; });
        });
        return this;
      },
    }),
  };
}

/**
 * Fake SpreadsheetApp over `tables` (sheet name -> 2D display values, or a fake sheet object).
 * `geo` maps the first part of a Goong geocoding query (the street part of a full address, or a bare
 * ward name) to {lat, lng, district, commune} - Goong's location + `compound`. Limits: `geo.httpStatus`
 * forces an HTTP error, `geo.tooFast` = number of next calls answered 429 (quota left), `geo.quota` =
 * successful calls allowed before 429 with X-RateLimit-Remaining 0. Queried addresses: ctx.geocoded.
 */
function loadServer(tables, geo = {}) {
  const spreadsheet = {
    getSheetByName: (name) => {
      const t = tables[name];
      if (!t) return null;
      return Array.isArray(t) ? gridSheet(t) : t;
    },
    insertSheet: (name) => { tables[name] = []; return gridSheet(tables[name]); },
  };
  const geocoded = [];
  const goong = (url) => {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://rsapi.goong.io/geocode');
    assert.equal(u.searchParams.get('api_key'), 'test-key');
    const address = u.searchParams.get('address');
    const limited = (status, left) => ({
      getResponseCode: () => status,
      getHeaders: () => ({ 'X-RateLimit-Limit': '1000', 'X-RateLimit-Remaining': String(left) }),
      getContentText: () => '{}',
    });
    if (geo.tooFast > 0) { geo.tooFast--; return limited(429, 500); }
    if (geo.quota !== undefined && geo.quota-- <= 0) return limited(429, 0);
    geocoded.push(address);
    const point = geo[address.split(',')[0].trim()];
    const body = point
      ? { status: 'OK', results: [{ geometry: { location: { lat: point.lat, lng: point.lng } }, compound: { district: point.district, commune: point.commune, province: 'Hà Nội' } }] }
      : { status: 'OK', results: [] };
    return { getResponseCode: () => geo.httpStatus || 200, getHeaders: () => ({}), getContentText: () => JSON.stringify(body) };
  };
  // Telegram sendMessage: bodies are kept in ctx.telegram; geo.telegramError = API error description,
  // geo.telegramDown = network failure (its message carries the URL, so the token must be scrubbed).
  // Every other Bot API call is kept in ctx.telegramCalls as {method, body}.
  const telegram = [];
  const telegramCalls = [];
  const tg = (url, opts) => {
    const method = url.replace('https://api.telegram.org/bottest-token/', '');
    assert.match(method, /^\w+$/, url);
    assert.equal(opts.muteHttpExceptions, true);
    if (geo.telegramDown) throw new Error('Địa chỉ không khả dụng: ' + url);
    const body = JSON.parse(opts.payload);
    if (method === 'sendMessage') telegram.push(body);
    else telegramCalls.push({ method, body });
    // geo.failMethods: methods answered with an API error (e.g. pinning without admin rights).
    const fail = geo.telegramError || ((geo.failMethods || []).includes(method) && 'Bad Request: ' + method + ' failed');
    const sent = method === 'sendMessage' || method === 'sendAnimation';
    const result = method === 'getWebhookInfo' ? (geo.webhookInfo || {}) : sent ? { message_id: 100 + telegram.length + telegramCalls.length } : true;
    return {
      getResponseCode: () => (fail ? 400 : 200),
      getContentText: () => JSON.stringify(fail ? { ok: false, description: fail } : { ok: true, result }),
    };
  };
  const UrlFetchApp = {
    fetch: (url, opts) => (url.startsWith('https://api.telegram.org/') ? tg(url, opts) : goong(url)),
    fetchAll: (requests) => {
      if (geo.networkErrors > 0) { geo.networkErrors--; throw new Error('Địa chỉ không khả dụng: ' + requests[0].url); }
      return requests.map((r) => { assert.equal(r.muteHttpExceptions, true); return goong(r.url); });
    },
  };
  // formatDate supports the patterns the backend uses, in Vietnam time (UTC+7, no DST).
  const Utilities = {
    sleep() {},
    formatDate: (date, tz, pattern) => {
      assert.equal(tz, 'Asia/Ho_Chi_Minh');
      const v = new Date(date.getTime() + 7 * 3600e3);
      const p2 = (n) => String(n).padStart(2, '0');
      const parts = {
        yyyy: String(v.getUTCFullYear()), yy: String(v.getUTCFullYear()).slice(2), MM: p2(v.getUTCMonth() + 1),
        dd: p2(v.getUTCDate()), HH: p2(v.getUTCHours()), mm: p2(v.getUTCMinutes()), ss: p2(v.getUTCSeconds()),
      };
      return pattern.replace(/yyyy|yy|MM|dd|HH|mm|ss/g, (k) => parts[k]);
    },
    DigestAlgorithm: { SHA_256: 'sha256' },
    // Apps Script returns signed bytes.
    computeDigest: (alg, text) => Array.from(nodeCrypto.createHash(alg).update(text, 'utf8').digest(), (b) => (b > 127 ? b - 256 : b)),
  };
  // Installable triggers: ctx.triggers lists {handler, at | daily: {hour, tz}}.
  const triggers = [];
  const ScriptApp = {
    getProjectTriggers: () => triggers.map((t) => ({ t, getHandlerFunction: () => t.handler })),
    deleteTrigger: (w) => { triggers.splice(triggers.indexOf(w.t), 1); },
    newTrigger: (handler) => {
      const t = { handler };
      const clock = {
        at(date) { t.at = date; return clock; },
        atHour(h) { t.daily = { hour: h }; return clock; },
        everyDays(n) { assert.equal(n, 1); return clock; },
        inTimezone(tz) { t.daily.tz = tz; return clock; },
        create() { triggers.push(t); return t; },
      };
      return { timeBased: () => clock };
    },
  };
  const cacheStore = {};
  const CacheService = { getScriptCache: () => ({ get: (k) => cacheStore[k] || null, put: (k, v) => { cacheStore[k] = v; } }) };
  const props = {};
  const PropertiesService = { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); } }) };
  const ContentService = {
    MimeType: { JSON: 'json' },
    createTextOutput: (text) => ({ text, setMimeType(m) { this.mime = m; return this; } }),
  };
  const LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
  const ctx = vm.createContext({
    SpreadsheetApp: { openById: () => spreadsheet, flush() {} }, ContentService, LockService, UrlFetchApp, Utilities, console, geocoded,
    telegram, telegramCalls, ScriptApp, triggers, CacheService, PropertiesService, props,
  });
  const telegramOn = geo.telegramOff ? (s) => s : (s) => s.replace("TELEGRAM_BOT_TOKEN = ''", "TELEGRAM_BOT_TOKEN = 'test-token'")
    .replace("TELEGRAM_CHAT_ID = ''", `TELEGRAM_CHAT_ID = '${geo.chatId || '-100test'}'`);
  vm.runInContext(telegramOn(read('gas/config.example.js').replace("GOONG_API_KEY = ''", "GOONG_API_KEY = 'test-key'")
    .replace("'YOUR_PENDING_PU_SHEET_ID'", "'test-pending-pu'")), ctx);
  vm.runInContext(read('gas/Code.js'), ctx);
  vm.runInContext(read('gas/routes.js'), ctx);
  vm.runInContext(read('gas/goong.js'), ctx);
  vm.runInContext(read('gas/locate.js'), ctx);
  vm.runInContext(read('gas/trips.js'), ctx);
  vm.runInContext(read('gas/telegram.js'), ctx);
  vm.runInContext(read('gas/scan-rounds.js'), ctx);
  vm.runInContext(read('gas/telegram-bot.js'), ctx);
  return ctx;
}

// Mirrors the `raw_data` sheet layout (key = tracking_number, not the first column).
// dropoff is the customer address and must never reach the payload.
const DATA = [
  ['date', 'tracking_number', 'partner', 'status', 'district', 'dropoff'],
  ['2026-11-10', 'GYEGFF9C', 'ghn', 'TRANSPORTING', 'Huyện Thanh Trì', 'Số 1 Ngõ A, Xã Tả Thanh Oai, Huyện Thanh Trì, Hà Nội'],
  ['2026-11-10', ' gyegffye ', 'ghn', 'ASSIGNING', 'Huyện Quốc Oai', 'Số 2 Ngõ B, Phường Mới, Xã Liệp Nghĩa, Huyện Quốc Oai, Hà Nội'],
  ['2026-11-10', 'AAAA1111', 'ghn', 'ACCEPTED', 'Huyện Ứng Hoà', ''], // old-style tone placement
  ['2026-11-10', 'BBBB2222', 'ghn', 'FAILED', '', ''],
  ['2026-11-10', 'CCCC3333', 'ghn', 'NEED_RETURN_TO_PARTNER_ASAP', 'Huyện Thanh Trì', ''],
  ['2026-11-10', 'DDDD4444', 'ghn', ' need_return_to_partner_asap ', 'Huyện Quốc Oai', ''],
  ['', '', '', '', '', ''],
];
const CONFIG = [
  ['ma_vi_tri', 'ten_vi_tri', 'khu_vuc'],
  ['NT1', 'Khu vực 1', 'Quận Hoàng Mai'],
  ['Nthanh1', 'Khu vực 2', 'Huyện Thanh Trì , Huyện Sóc Sơn'],
  ['Nthanh2', 'Khu vực 3', 'Huyện Ứng Hòa , Huyện Thường Tín'],
];

// Mirrors sheet back_log: the days-left column is located by its full header name.
const DAYS = 'Còn lại (ngày), âm là quá hạn';
const BACKLOG = [
  ['tracking_number', 'Ngày N (cột date)', 'Hạn final', DAYS, 'Nhóm hạn'],
  ['GYEGFF9C', '07/11/2026', '12/11/2026', '1', 'Còn hạn'],
  ['eeee5555', '01/11/2026', '09/11/2026', '-2', 'Quá hạn'],
  ['FFFF6666', '07/11/2026', '12/11/2026', '', ''],
  ['GYEGFF9C', '07/11/2026', '20/11/2026', '9', 'Còn hạn'], // duplicate: first row wins
];

function setup() {
  const server = loadServer({ raw_data: DATA, config: CONFIG, back_log: BACKLOG });
  const payload = server.getLookupData();
  const Lookup = loadLookup();
  return { payload, Lookup, index: Lookup.buildIndex(payload) };
}

test('server payload: tracking_number -> {district, status}, parsed config, no PII', () => {
  const { payload } = setup();
  assert.equal(payload.orderCount, 6);
  assert.deepEqual(Object.keys(payload.orders).sort(), ['AAAA1111', 'BBBB2222', 'CCCC3333', 'DDDD4444', 'GYEGFF9C', 'GYEGFFYE']);
  assert.equal(payload.orders.GYEGFFYE.district, 'Huyện Quốc Oai');
  assert.equal(payload.orders.CCCC3333.status, 'NEED_RETURN_TO_PARTNER_ASAP');
  assert.ok(!JSON.stringify(payload).includes('Ngõ'));
  assert.deepEqual([...payload.config[1].khu_vuc], ['Huyện Thanh Trì', 'Huyện Sóc Sơn']);
});

test('orders are read from raw_data, not the old data sheet', () => {
  assert.throws(() => loadServer({ data: DATA, config: CONFIG }).getLookupData(), /Không tìm thấy sheet "raw_data"/);
});

test('server reports missing columns and sheets', () => {
  assert.throws(() => loadServer({ raw_data: [['x']], config: CONFIG }).getLookupData(), /thiếu cột tracking_number/);
  assert.throws(() => loadServer({ raw_data: [['tracking_number', 'district']], config: CONFIG }).getLookupData(), /thiếu cột status/);
  assert.throws(() => loadServer({ config: CONFIG }).getLookupData(), /Không tìm thấy sheet "raw_data"/);
});

test('doGet ?action=data returns JSON payload, errors as {error}', () => {
  const ok = loadServer({ raw_data: DATA, config: CONFIG }).doGet({ parameter: { action: 'data' } });
  assert.equal(ok.mime, 'json');
  assert.equal(JSON.parse(ok.text).orderCount, 6);
  const bad = loadServer({ config: CONFIG }).doGet({ parameter: { action: 'data' } });
  assert.match(JSON.parse(bad.text).error, /Không tìm thấy sheet "raw_data"/);
});

test('mapped district speaks ten_vi_tri + district', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveScan('GYEGFF9C', index);
  assert.equal(r.status, 'ok');
  assert.equal(r.speech, 'Khu vực 2, Huyện Thanh Trì');
});

test('scan is case/space insensitive', () => {
  const { Lookup, index } = setup();
  assert.equal(Lookup.resolveScan('  gyegff9c\n', index).status, 'ok');
});

test('cancelled status speaks "Đơn đã huỷ" and skips location lookup', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveScan('CCCC3333', index); // district is mapped, but cancel wins
  assert.equal(r.status, 'cancelled');
  assert.equal(r.speech, 'Đơn đã huỷ');
  assert.equal(r.location, undefined);
});

test('cancelled status match ignores case and surrounding spaces', () => {
  const { Lookup, index } = setup();
  assert.equal(Lookup.resolveScan('DDDD4444', index).status, 'cancelled');
});

test('other statuses continue to normal lookup', () => {
  const { Lookup } = setup();
  for (const status of ['VERIFYING', '', 'RETURNED']) {
    const index = Lookup.buildIndex({ orders: { X1: { district: 'Quận Hoàng Mai', status } }, config: [{ ten_vi_tri: 'Khu vực 1', khu_vuc: ['Quận Hoàng Mai'] }] });
    assert.equal(Lookup.resolveScan('X1', index).speech, 'Khu vực 1, Quận Hoàng Mai');
  }
});

test('district in a multi-district config cell matches the second entry', () => {
  const { Lookup } = setup();
  const index = Lookup.buildIndex({ orders: { X1: { district: 'Huyện Sóc Sơn', status: 'VERIFYING' } }, config: [{ ten_vi_tri: 'Khu vực 2', khu_vuc: ['Huyện Thanh Trì', 'Huyện Sóc Sơn'] }] });
  assert.equal(Lookup.resolveScan('X1', index).speech, 'Khu vực 2, Huyện Sóc Sơn');
});

test('tone-placement variants (Hoà vs Hòa) still match', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveScan('AAAA1111', index);
  assert.equal(r.status, 'ok');
  assert.equal(r.location, 'Khu vực 3');
});

test('unmapped district speaks "Chưa có vị trí, <district>"', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveScan('GYEGFFYE', index);
  assert.equal(r.status, 'unmapped');
  assert.equal(r.speech, 'Chưa có vị trí, Huyện Quốc Oai');
});

test('order without district', () => {
  const { Lookup, index } = setup();
  assert.equal(Lookup.resolveScan('BBBB2222', index).status, 'no_district');
});

test('unknown code (e.g. Shopee order number) speaks not found', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveScan('261106KCTVHNT9', index);
  assert.equal(r.status, 'not_found');
  assert.equal(r.speech, 'Không tìm thấy đơn');
});

test('code embedded in a QR payload (URL / JSON) is found', () => {
  const { Lookup, index } = setup();
  assert.equal(Lookup.resolveScan('https://ahamove.com/track?code=GYEGFF9C&x=1', index).code, 'GYEGFF9C');
  assert.equal(Lookup.resolveScan('{"tracking":"GYEGFF9C"}', index).status, 'ok');
});

test('empty scan is ignored', () => {
  const { Lookup, index } = setup();
  assert.equal(Lookup.resolveScan('   ', index).status, 'empty');
});

// ---------- Backlog mode: sheet back_log ----------

test('server payload carries back_log days only (first row wins)', () => {
  const { payload } = setup();
  assert.deepEqual({ ...payload.backlog }, { GYEGFF9C: '1', EEEE5555: '-2', FFFF6666: '' });
  assert.equal(payload.backlogError, '');
  assert.ok(!JSON.stringify(payload.backlog).includes('12/11/2026'));
});

test('missing back_log sheet or column does not break the sorting payload', () => {
  const noSheet = loadServer({ raw_data: DATA, config: CONFIG }).getLookupData();
  assert.equal(noSheet.backlog, null);
  assert.match(noSheet.backlogError, /Không tìm thấy sheet "back_log"/);
  assert.equal(noSheet.orderCount, 6);
  const noCol = loadServer({ raw_data: DATA, config: CONFIG, back_log: [['tracking_number', 'Còn lại']] }).getLookupData();
  assert.match(noCol.backlogError, /thiếu cột Còn lại \(ngày\), âm là quá hạn/);
});

test('backlog scan speaks days left + " ngày"', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveBacklog(' gyegff9c ', index);
  assert.equal(r.status, 'ok');
  assert.equal(r.speech, '1 ngày');
});

test('negative days left is overdue and still spoken as the value', () => {
  const { Lookup, index } = setup();
  const r = Lookup.resolveBacklog('EEEE5555', index);
  assert.equal(r.status, 'overdue');
  assert.equal(r.speech, '-2 ngày');
});

test('backlog: not listed, empty days, QR payload, no back_log data', () => {
  const { Lookup, index } = setup();
  const nf = Lookup.resolveBacklog('AAAA1111', index); // in raw_data, not in back_log
  assert.equal(nf.status, 'not_found');
  assert.equal(nf.speech, 'Không có trong backlog');
  assert.equal(Lookup.resolveBacklog('FFFF6666', index).status, 'no_days');
  assert.equal(Lookup.resolveBacklog('https://x.vn/t?code=GYEGFF9C', index).speech, '1 ngày');
  assert.equal(Lookup.resolveBacklog('  ', index).status, 'empty');
  const noBacklog = Lookup.buildIndex({ orders: {}, config: [], backlog: null });
  assert.equal(Lookup.resolveBacklog('GYEGFF9C', noBacklog).status, 'unavailable');
});

// ---------- Hàng hoàn mode: sheet return ----------

const RETURNS = [
  ['ma_don', 'kho', 'note', 'trang_thai'],
  [' gyebm4tc ', 'Yên Phong', 'đơn thao tác fail pickup 3 lần đơn tự hủy', 'Phân loại'],
  ['GYE9GKRV', 'Thuận Thành', 'đơn cho hoàn bình thường', 'Hoàn hàng'],
  ['GYE9GKRV', 'Yên Phong', 'dòng trùng', 'Phân loại'],
  ['GYENOKHO', '', 'ghi chú', ''],
  ['', 'Yên Phong', '', 'Phân loại'],
];

test('server payload carries sheet return as code -> kho + trang_thai only (first row wins)', () => {
  const payload = loadServer({ raw_data: DATA, config: CONFIG, return: RETURNS }).getLookupData();
  assert.deepEqual(JSON.parse(JSON.stringify(payload.returns)), {
    GYEBM4TC: { kho: 'Yên Phong', trang_thai: 'Phân loại' },
    GYE9GKRV: { kho: 'Thuận Thành', trang_thai: 'Hoàn hàng' },
    GYENOKHO: { kho: '', trang_thai: '' },
  });
  assert.equal(payload.returnsError, '');
  assert.ok(!JSON.stringify(payload.returns).includes('ghi chú'), 'note stays in the sheet');
  const noSheet = loadServer({ raw_data: DATA, config: CONFIG }).getLookupData();
  assert.equal(noSheet.returns, null);
  assert.match(noSheet.returnsError, /Không tìm thấy sheet "return"/);
  assert.equal(noSheet.orderCount, 6);
  const noCol = loadServer({ raw_data: DATA, config: CONFIG, return: [['ma_don', 'kho']] }).getLookupData();
  assert.match(noCol.returnsError, /thiếu cột trang_thai/);
});

test('hàng hoàn scan speaks the warehouse and the state', () => {
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: DATA, config: CONFIG, return: RETURNS }).getLookupData());
  const ok = Lookup.resolveReturn(' gyebm4tc ', index);
  assert.deepEqual([ok.status, ok.code, ok.kho, ok.trangThai, ok.speech], ['ok', 'GYEBM4TC', 'Yên Phong', 'Phân loại', 'Yên Phong, Phân loại']);
  assert.equal(Lookup.resolveReturn('https://x.vn/t?code=GYE9GKRV', index).speech, 'Thuận Thành, Hoàn hàng');
  const nf = Lookup.resolveReturn('GYEGFF9C', index); // in raw_data, not in sheet return
  assert.deepEqual([nf.status, nf.input, nf.speech], ['not_found', 'GYEGFF9C', 'Không có trong hàng hoàn']);
  assert.equal(Lookup.resolveReturn('GYENOKHO', index).status, 'no_info');
  assert.equal(Lookup.resolveReturn('  ', index).status, 'empty');
  const noReturns = Lookup.buildIndex({ orders: {}, config: [], returns: null });
  assert.equal(Lookup.resolveReturn('GYEBM4TC', noReturns).speech, 'Chưa có dữ liệu hàng hoàn');
});

// ---------- Kiểm kho mode: raw_data columns trang_thai + ket_qua ----------

// DATA plus the two Vietnamese columns of the live raw_data (ket_qua, trang_thai), in that order.
const STOCK_DATA = DATA.map((row, i) => row.concat(i === 0 ? ['ket_qua', 'trang_thai'] : [
  ['Quá hạn', 'Trả hàng'], ['Còn hạn', 'Đang vận chuyển'], ['Còn hạn', ''], ['', ''], ['Còn hạn', 'Đã nhận'], ['', ''], ['', ''],
][i - 1]));

test('server payload carries trang_thai + ket_qua per order; missing columns never break sorting', () => {
  const payload = loadServer({ raw_data: STOCK_DATA, config: CONFIG }).getLookupData();
  assert.deepEqual([payload.orders.GYEGFF9C.trang_thai, payload.orders.GYEGFF9C.ket_qua], ['Trả hàng', 'Quá hạn']);
  assert.deepEqual([payload.orders.AAAA1111.trang_thai, payload.orders.AAAA1111.ket_qua], ['', 'Còn hạn']);
  assert.equal(payload.stockError, '');
  assert.ok(!JSON.stringify(payload).includes('Ngõ'));
  const old = loadServer({ raw_data: DATA, config: CONFIG }).getLookupData();
  assert.equal(old.orderCount, 6);
  assert.equal(old.orders.GYEGFF9C.district, 'Huyện Thanh Trì');
  assert.match(old.stockError, /Sheet "raw_data" thiếu cột trang_thai, ket_qua/);
});

test('kiểm kho scan speaks trang_thai then ket_qua in Vietnamese', () => {
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: STOCK_DATA, config: CONFIG }).getLookupData());
  const over = Lookup.resolveStock(' gyegff9c ', index);
  assert.deepEqual([over.status, over.code, over.trangThai, over.ketQua, over.speech],
    ['overdue', 'GYEGFF9C', 'Trả hàng', 'Quá hạn', 'Trả hàng, Quá hạn']);
  const ok = Lookup.resolveStock('https://x.vn/t?code=GYEGFFYE', index);
  assert.deepEqual([ok.status, ok.speech], ['ok', 'Đang vận chuyển, Còn hạn']);
  assert.deepEqual([Lookup.resolveStock('AAAA1111', index).speech], ['Còn hạn']); // trang_thai still empty
  const none = Lookup.resolveStock('BBBB2222', index);
  assert.deepEqual([none.status, none.speech], ['no_info', 'Chưa có trạng thái và kết quả']);
  const nf = Lookup.resolveStock('ZZZZ9999', index);
  assert.deepEqual([nf.status, nf.input, nf.speech], ['not_found', 'ZZZZ9999', 'Không tìm thấy đơn']);
  assert.equal(Lookup.resolveStock('  ', index).status, 'empty');
  const noCols = Lookup.buildIndex(loadServer({ raw_data: DATA, config: CONFIG }).getLookupData());
  assert.deepEqual([Lookup.resolveStock('GYEGFF9C', noCols).status, Lookup.resolveStock('GYEGFF9C', noCols).speech],
    ['unavailable', 'Chưa có dữ liệu kiểm kho']);
});

test('kiểm kho session scan: real codes join (also ones missing from raw_data), junk and repeats do not', () => {
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: STOCK_DATA, config: CONFIG }).getLookupData());
  const over = Lookup.resolveStockRound('gyegff9c', index, {});
  assert.deepEqual([over.status, over.code, over.speech], ['overdue', 'GYEGFF9C', 'Trả hàng, Quá hạn']);
  const stranger = Lookup.resolveStockRound('ZZZZ9999', index, {});
  assert.deepEqual([stranger.status, stranger.code, stranger.speech], ['not_found', 'ZZZZ9999', 'Không tìm thấy đơn']);
  assert.equal(Lookup.resolveStockRound('https://x.vn/t?code=GYEGFFYE', index, {}).code, 'GYEGFFYE');
  for (const bad of ['GYE7WB4', 'https://x.vn/unknown12', 'GYE7 WB4C']) {
    assert.deepEqual([Lookup.resolveStockRound(bad, index, {}).status, Lookup.resolveStockRound(bad, index, {}).speech], ['invalid', 'Mã không hợp lệ'], bad);
  }
  assert.equal(Lookup.resolveStockRound('GYEGFF9C', index, { GYEGFF9C: true }).status, 'duplicate');
  assert.equal(Lookup.resolveStockRound('ZZZZ9999', index, { ZZZZ9999: true }).speech, 'Đã quét');
  assert.equal(Lookup.resolveStockRound(' ', index, {}).status, 'empty');
  const noCols = Lookup.buildIndex(loadServer({ raw_data: DATA, config: CONFIG }).getLookupData());
  assert.equal(Lookup.resolveStockRound('GYEGFF9C', noCols, {}).status, 'unavailable');
});

test('saveKiemKho creates sheet kiem_kho: day, code, state + result from raw_data (not the device)', () => {
  const tables = { raw_data: STOCK_DATA, config: CONFIG };
  const server = loadServer(tables);
  const r = server.saveKiemKho('21/11/2026', ['gyegff9c', 'ZZZZ9999', 'BBBB2222', 'GYEGFF9C', 'AAAA1111']);
  assert.deepEqual([r.ok, r.count], [true, 4]);
  assert.deepEqual(plain(tables.kiem_kho), [
    ['ngay_kiem', 'ma_don', 'trang_thai', 'ket_qua'],
    ['21/11/2026', 'GYEGFF9C', 'Trả hàng', 'Quá hạn'],
    ['21/11/2026', 'ZZZZ9999', 'Không có trong raw_data', ''],
    ['21/11/2026', 'BBBB2222', '', ''],
    ['21/11/2026', 'AAAA1111', '', 'Còn hạn'],
  ]);
  // A second session appends below the first.
  server.saveKiemKho('22/11/2026', ['GYEGFFYE']);
  assert.deepEqual(plain(tables.kiem_kho).slice(-1), [['22/11/2026', 'GYEGFFYE', 'Đang vận chuyển', 'Còn hạn']]);

  assert.throws(() => server.saveKiemKho('2026-11-21', ['GYEGFF9C']), /Ngày kiểm kho không hợp lệ/);
  assert.throws(() => server.saveKiemKho('21/11/2026', []), /Chưa quét đơn nào/);
  assert.throws(() => server.saveKiemKho('21/11/2026', ['=1+1+1+1']), /Mã không hợp lệ/);
  assert.throws(() => loadServer({ raw_data: DATA, config: CONFIG }).saveKiemKho('21/11/2026', ['GYEGFF9C']), /thiếu cột trang_thai/);

  const post = server.doPost({ postData: { contents: JSON.stringify({ action: 'kiemkho', ngay: '23/11/2026', codes: ['AAAA1111'] }) } });
  assert.equal(JSON.parse(post.text).count, 1);
  assert.deepEqual(plain(tables.kiem_kho).slice(-1), [['23/11/2026', 'AAAA1111', '', 'Còn hạn']]);
});

// ---------- Route mode: sheet config_tuyen (wards grouped into routes) ----------

const ROUTES = [
  ['ten_tuyen', 'phuong_xa', 'quan_huyen', 'lat', 'lng', 'so_don'],
  ['Tuyến 1', 'Xã Tả Thanh Oai', 'Huyện Thanh Trì', '20.93', '105.80', '1'],
  ['Tuyến 2', 'Xã Liệp Nghĩa', 'Huyện Quốc Oai', '20.98', '105.62', '1'],
  ['', 'Xã Không Toạ Độ', 'Huyện Quốc Oai', '', '', '1'], // not yet routed by the user
];

function routeSetup(routes = ROUTES) {
  const payload = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: routes }).getLookupData();
  const Lookup = loadLookup();
  return { payload, Lookup, index: Lookup.buildIndex(payload) };
}

test('parseWard_ takes the last ward-level part of the address', () => {
  const server = loadServer({});
  assert.equal(server.parseWard_('Số 1 Ngõ A, Xã Đại Đồng, Huyện Thạch Thất, Hà Nội'), 'Xã Đại Đồng');
  assert.equal(server.parseWard_('12 Phường Mới, Phường  Ngọc Hà, Quận Ba Đình, Hà Nội'), 'Phường Ngọc Hà');
  assert.equal(server.parseWard_('Khu 3, Thị trấn Liên Quan, Huyện Thạch Thất, Hà Nội'), 'Thị trấn Liên Quan');
  assert.equal(server.parseWard_('Số 5, Thị xã Sơn Tây, Hà Nội'), ''); // town (district level) is not a ward
  assert.equal(server.parseWard_(''), '');
});

test('payload carries ward per order and config_tuyen routes, never the address', () => {
  const { payload } = routeSetup();
  assert.equal(payload.orders.GYEGFF9C.ward, 'Xã Tả Thanh Oai');
  assert.equal(payload.orders.GYEGFFYE.ward, 'Xã Liệp Nghĩa');
  assert.equal(payload.orders.AAAA1111.ward, '');
  assert.equal(payload.routes.length, 2); // rows without ten_tuyen are not routes
  assert.equal(payload.routesError, '');
  const json = JSON.stringify(payload);
  assert.ok(!json.includes('Ngõ') && !json.includes('Số 1'));
});

test('missing config_tuyen does not break the other modes', () => {
  const payload = loadServer({ raw_data: DATA, config: CONFIG }).getLookupData();
  assert.equal(payload.routes, null);
  assert.match(payload.routesError, /Không tìm thấy sheet "config_tuyen"/);
  assert.equal(payload.orderCount, 6);
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(payload);
  assert.equal(Lookup.resolveRouteCheck('GYEGFF9C', index, ['Tuyến 1'], {}).status, 'unavailable');
  assert.equal(Lookup.routeSummary(index).length, 0);
});

// Orders for the route picker: Tuyến 1 = Tả Thanh Oai + Vĩnh Quỳnh (Thanh Trì), Tuyến 2 = Liệp Nghĩa,
// Tuyến 10 has no order today. One cancelled order sits in Tuyến 1 and must not count.
const PICK_DATA = [
  ['date', 'tracking_number', 'partner', 'status', 'district', 'dropoff'],
  ['d', 'T1A', 'ghn', 'ASSIGNING', 'Huyện Thanh Trì', 'Số 1, Xã Tả Thanh Oai, Huyện Thanh Trì, Hà Nội'],
  ['d', 'T1B', 'ghn', 'ASSIGNING', 'Huyện Thanh Trì', 'Số 2, xã tả thanh oai, Huyện Thanh Trì, Hà Nội'],
  ['d', 'T1C', 'ghn', 'ASSIGNING', 'Huyện Thanh Trì', 'Số 3, Xã Vĩnh Quỳnh, Huyện Thanh Trì, Hà Nội'],
  ['d', 'T1X', 'ghn', 'NEED_RETURN_TO_PARTNER_ASAP', 'Huyện Thanh Trì', 'Số 4, Xã Vĩnh Quỳnh, Huyện Thanh Trì, Hà Nội'],
  ['d', 'T2A', 'ghn', 'ASSIGNING', 'Huyện Quốc Oai', 'Số 5, Xã Liệp Nghĩa, Huyện Quốc Oai, Hà Nội'],
  ['d', 'NOR', 'ghn', 'ASSIGNING', 'Huyện Ba Vì', 'Số 6, Xã Ba Trại, Huyện Ba Vì, Hà Nội'],
];
const PICK_ROUTES = [
  ['ten_tuyen', 'phuong_xa', 'quan_huyen', 'lat', 'lng', 'so_don'],
  ['Tuyến 10', 'Xã Ba Vì', 'Huyện Ba Vì', '21,1', '105,4', '0'],
  ['Tuyến 2', 'Xã Liệp Nghĩa', 'Huyện Quốc Oai', '20,98', '105,62', '1'],
  ['Tuyến 1', 'Xã Tả Thanh Oai', 'Huyện Thanh Trì', '20,93', '105,8', '2'],
  ['Tuyến 1', 'Xã Vĩnh Quỳnh', 'Huyện Thanh Trì', '20,95', '105,81', '2'],
  ['Tuyến 1', 'Phường Định Công', 'Quận Hoàng Mai', '20,98', '105,83', '0'],
];
function pickSetup() {
  const payload = loadServer({ raw_data: PICK_DATA, config: CONFIG, config_tuyen: PICK_ROUTES }).getLookupData();
  const Lookup = loadLookup();
  return { Lookup, index: Lookup.buildIndex(payload) };
}

test('routeSummary: routes in number order, districts with ward details, today\'s active orders', () => {
  const { Lookup, index } = pickSetup();
  const list = JSON.parse(JSON.stringify(Lookup.routeSummary(index)));
  assert.deepEqual(list.map((r) => [r.name, r.total]), [['Tuyến 1', 3], ['Tuyến 2', 1], ['Tuyến 10', 0]]);
  assert.deepEqual(list[0].districts, [
    { name: 'Huyện Thanh Trì', total: 3, wards: [{ name: 'Xã Tả Thanh Oai', total: 2 }, { name: 'Xã Vĩnh Quỳnh', total: 1 }] },
    { name: 'Quận Hoàng Mai', total: 0, wards: [{ name: 'Phường Định Công', total: 0 }] },
  ]);
});

test('routeOrderCodes: active orders of the selected routes only', () => {
  const { Lookup, index } = pickSetup();
  assert.deepEqual([...Lookup.routeOrderCodes(['Tuyến 1'], index)].sort(), ['T1A', 'T1B', 'T1C']);
  assert.deepEqual([...Lookup.routeOrderCodes(['Tuyến 1', 'Tuyến 2'], index)].sort(), ['T1A', 'T1B', 'T1C', 'T2A']);
  assert.equal(Lookup.routeOrderCodes([], index).length, 0);
});

test('resolveRouteCheck: "Có" for the selection, then "Đã quét"; other routes say which one', () => {
  const { Lookup, index } = pickSetup();
  const scanned = {};
  const ok = Lookup.resolveRouteCheck(' t1a ', index, ['Tuyến 1'], scanned);
  assert.deepEqual([ok.status, ok.speech, ok.route, ok.ward], ['ok', 'Có', 'Tuyến 1', 'Xã Tả Thanh Oai']);
  scanned.T1A = 1;
  assert.equal(Lookup.resolveRouteCheck('T1A', index, ['Tuyến 1'], scanned).speech, 'Đã quét');
  assert.equal(Lookup.resolveRouteCheck('https://x.vn/t?code=T2A', index, ['Tuyến 1'], scanned).speech, 'Không, Tuyến 2');
  assert.equal(Lookup.resolveRouteCheck('NOR', index, ['Tuyến 1'], scanned).speech, 'Không, đơn chưa có tuyến');
  assert.equal(Lookup.resolveRouteCheck('T1X', index, ['Tuyến 1'], scanned).speech, 'Đơn đã huỷ');
  assert.equal(Lookup.resolveRouteCheck('ZZZZ', index, ['Tuyến 1'], scanned).speech, 'Không tìm thấy đơn');
  assert.equal(Lookup.resolveRouteCheck('  ', index, ['Tuyến 1'], scanned).status, 'empty');
  assert.equal(Lookup.resolveRouteCheck('T2A', index, ['Tuyến 1', 'Tuyến 2'], scanned).status, 'ok');
});

test('route membership tolerates tone/case variants of ward and district', () => {
  const rows = ROUTES.map((r) => r.slice());
  rows[1][1] = 'xã tả thanh oai';
  rows[1][2] = 'HUYỆN THANH TRÌ';
  const { Lookup, index } = routeSetup(rows);
  assert.equal(Lookup.resolveRouteCheck('GYEGFF9C', index, ['Tuyến 1'], {}).status, 'ok');
});

// Points along a line of latitude (0.009 deg lat ~ 1 km).
const ward = (name, km, orders) => ({ key: name, phuong_xa: name, quan_huyen: 'H', lat: 21 + km * 0.009, lng: 105.8, so_don: orders });
const routesOf = (rows) => rows.reduce((m, r) => ({ ...m, [r.ten_tuyen]: [...(m[r.ten_tuyen] || []), r.phuong_xa] }), {});
const loadsOf = (rows) => rows.reduce((m, r) => ({ ...m, [r.ten_tuyen]: (m[r.ten_tuyen] || 0) + r.so_don }), {});
const TRUCK = { so_don_toi_thieu_moi_tuyen: 30, so_don_toi_da_moi_tuyen: 45 };

test('clusterWards_: every route has between min and max orders, wards stay contiguous', () => {
  const server = loadServer({});
  const wards = Array.from({ length: 10 }, (_, i) => ward('W' + i, i, 8)); // 80 orders on a line
  const rows = server.clusterWards_(wards, TRUCK, 1);
  assert.equal(rows.length, 10);
  Object.values(loadsOf(rows)).forEach((load) => assert.ok(load >= 30 && load <= 45, String(load)));
  Object.values(routesOf(rows)).forEach((names) => {
    const pos = names.map((n) => Number(n.slice(1))).sort((a, b) => a - b);
    assert.equal(pos[pos.length - 1] - pos[0], pos.length - 1, pos.join()); // no gaps: nearby wards together
  });
});

test('clusterWards_: no distance cap, a far small ward joins a route instead of staying tiny', () => {
  const server = loadServer({});
  const wards = [ward('A', 0, 10), ward('B', 1, 10), ward('C', 2, 10), ward('FAR', 40, 3)];
  const rows = server.clusterWards_(wards, TRUCK, 1);
  assert.deepEqual(Object.keys(routesOf(rows)), ['Tuyến 1']);
  assert.equal(loadsOf(rows)['Tuyến 1'], 33);
});

test('clusterWards_: an oversized ward stands alone; small routes stay when nothing has room', () => {
  const server = loadServer({});
  const big = server.clusterWards_([ward('A', 0, 10), ward('B', 1, 25), ward('D', 2, 60)], TRUCK, 1);
  assert.ok(Object.values(routesOf(big)).some((names) => names.length === 1 && names[0] === 'D'));
  Object.entries(loadsOf(big)).forEach(([name, load]) => assert.ok(load <= 45 || routesOf(big)[name].length === 1));
  const tight = server.clusterWards_([ward('A', 0, 20), ward('B', 1, 20)], { so_don_toi_thieu_moi_tuyen: 30, so_don_toi_da_moi_tuyen: 30 }, 1);
  assert.equal(Object.keys(routesOf(tight)).length, 2); // 20 + 20 > max 30: kept apart, reported as small
});

test('taoCauHinhTuyen builds config_tuyen and default settings from raw_data', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  const server = loadServer(tables, {
    'Số 1 Ngõ A': { lat: 20.93, lng: 105.8, district: 'Thanh Trì', commune: 'Tả Thanh Oai' },
    'Số 2 Ngõ B': { lat: 21.5, lng: 106.1, district: 'Hiệp Hoà', commune: 'X' }, // wrong district: rejected
    'Liệp Nghĩa': { lat: 20.98, lng: 105.62, district: 'Quốc Oai', commune: 'Liệp Nghĩa' }, // bare-name fallback
  });
  const msg = server.taoCauHinhTuyen();
  assert.match(msg, /Tạo 2 xã vào 1 tuyến/); // 2 orders in total: one route, flagged as under the minimum
  assert.match(msg, /1 tuyến dưới 30 đơn.*Tuyến 1 \(2 đơn\)/);
  assert.deepEqual([...tables.config_tuyen[0]], ['ten_tuyen', 'phuong_xa', 'quan_huyen', 'lat', 'lng', 'so_don']);
  const body = tables.config_tuyen.slice(1);
  assert.deepEqual(body.map((r) => r[1]).sort(), ['Xã Liệp Nghĩa', 'Xã Tả Thanh Oai']);
  assert.ok(body.every((r) => r[0] === 'Tuyến 1'));
  assert.deepEqual([...body.find((r) => r[1] === 'Xã Liệp Nghĩa').slice(3, 5)], [20.98, 105.62]);
  assert.deepEqual([...server.geocoded].sort(), [
    'Liệp Nghĩa, Quốc Oai, Hà Nội', // only after its address landed in the wrong district
    'Số 1 Ngõ A, Xã Tả Thanh Oai, Huyện Thanh Trì, Hà Nội',
    'Số 2 Ngõ B, Phường Mới, Xã Liệp Nghĩa, Huyện Quốc Oai, Hà Nội',
  ]);
  assert.deepEqual(tables.toa_do_don.slice(1).map((r) => [...r]), [['GYEGFF9C', 20.93, 105.8, 'dia_chi']]); // map cache
  assert.deepEqual(tables.cai_dat_tuyen.slice(1).map((r) => [r[0], r[1]]), [['so_don_toi_thieu_moi_tuyen', 30], ['so_don_toi_da_moi_tuyen', 45]]);
  assert.throws(() => server.taoCauHinhTuyen(), /đã có 2 dòng/); // never overwrites
});

test('boSungTuyen adds only new wards, keeps existing rows, lists ungeocoded ones', () => {
  const data = DATA.concat([
    ['2026-11-11', 'NEW00001', 'ghn', 'ASSIGNING', 'Huyện Thanh Trì', 'Số 9, Xã Vĩnh Quỳnh, Huyện Thanh Trì, Hà Nội'],
    ['2026-11-11', 'NEW00002', 'ghn', 'ASSIGNING', 'Huyện Sóc Sơn', 'Thôn 1, Xã Xa Lạ, Huyện Sóc Sơn, Hà Nội'],
  ]);
  const routes = ROUTES.slice(0, 3).map((r) => r.slice());
  const settings = [['ten', 'gia_tri'], ['so_don_toi_thieu_moi_tuyen', '1'], ['so_don_toi_da_moi_tuyen', '45']];
  const tables = { raw_data: data, config: CONFIG, config_tuyen: routes, cai_dat_tuyen: settings };
  const server = loadServer(tables, { 'Số 9': { lat: 20.95, lng: 105.81, district: 'Thanh Trì', commune: 'Vĩnh Quỳnh' } }); // closest to Tuyến 1
  const msg = server.boSungTuyen();
  assert.match(msg, /^Bổ sung 1 xã vào 1 tuyến\. 1 xã không tìm được toạ độ.*Xã Xa Lạ/);
  assert.deepEqual(tables.config_tuyen.slice(0, 3), ROUTES.slice(0, 3));
  assert.deepEqual([...tables.config_tuyen[3].slice(0, 3)], ['Tuyến 1', 'Xã Vĩnh Quỳnh', 'Huyện Thanh Trì']);
  assert.deepEqual([...tables.config_tuyen[4].slice(0, 3)], ['', 'Xã Xa Lạ', 'Huyện Sóc Sơn']);
  assert.equal(server.boSungTuyen(), 'Bổ sung 0 xã vào 0 tuyến.'); // second run: nothing new
});

test('boSungTuyen opens a new route numbered after the highest one when every route is full', () => {
  const data = DATA.concat([['2026-11-11', 'NEW00003', 'ghn', 'ASSIGNING', 'Huyện Ba Vì', 'Xã Ba Trại, Huyện Ba Vì, Hà Nội']]);
  const full = ROUTES.slice(0, 3).map((r, i) => (i ? [...r.slice(0, 5), '45'] : r.slice()));
  const tables = { raw_data: data, config: CONFIG, config_tuyen: full };
  const server = loadServer(tables, { 'Xã Ba Trại': { lat: 21.1, lng: 105.35, district: 'Ba Vì', commune: 'Ba Trại' } });
  server.boSungTuyen();
  assert.deepEqual([...tables.config_tuyen[3].slice(0, 2)], ['Tuyến 3', 'Xã Ba Trại']);
});

test('route settings: missing keys are added with defaults; invalid values are rejected', () => {
  const old = [['ten', 'gia_tri', 'ghi_chu'], ['so_don_toi_da_moi_tuyen', '50', ''], ['khoang_cach_toi_da_km', '5', '']];
  const server = loadServer({ cai_dat_tuyen: old });
  const settings = server.readRouteSettings_(server.SpreadsheetApp.openById());
  assert.deepEqual({ ...settings }, { so_don_toi_thieu_moi_tuyen: 30, so_don_toi_da_moi_tuyen: 50 });
  assert.equal(old[3][0], 'so_don_toi_thieu_moi_tuyen'); // appended so the user sees and can edit it
  const bad = (rows) => () => loadServer({ raw_data: DATA, config: CONFIG, cai_dat_tuyen: [['ten', 'gia_tri'], ...rows] }).taoCauHinhTuyen();
  assert.throws(bad([['so_don_toi_thieu_moi_tuyen', 'abc']]), /so_don_toi_thieu_moi_tuyen phải là số > 0/);
  assert.throws(bad([['so_don_toi_thieu_moi_tuyen', '50'], ['so_don_toi_da_moi_tuyen', '40']]), /phải ≥ so_don_toi_thieu_moi_tuyen/);
});

test('ward point = median of its order points; bare-name fallback must match ward and district', () => {
  const wards = [
    { key: 'a', phuong_xa: 'Xã Vĩnh Quỳnh', quan_huyen: 'Huyện Thanh Trì', city: 'Hà Nội', so_don: 3,
      samples: [{ code: 'A1', address: 'A1, Xã Vĩnh Quỳnh' }, { code: 'A2', address: 'A2, Xã Vĩnh Quỳnh' }, { code: 'A3', address: 'A3, Xã Vĩnh Quỳnh' }] },
    { key: 'b', phuong_xa: 'Xã Tam Hiệp', quan_huyen: 'Huyện Thanh Trì', city: 'Hà Nội', so_don: 1, samples: [{ code: 'B1', address: 'B1, Xã Tam Hiệp' }] },
  ];
  const geo = {
    A1: { lat: 20.94, lng: 105.80, district: 'Thanh Trì' },
    A2: { lat: 20.96, lng: 105.82, district: 'Thanh Trì' },
    A3: { lat: 20.95, lng: 105.90, district: 'Thanh Trì' },
    'Tam Hiệp': { lat: 21.085, lng: 105.626, district: 'Phúc Thọ', commune: 'Tam Hiệp' }, // the other Tam Hiệp
  };
  const r = loadServer({}, geo).locateWards_(wards);
  assert.deepEqual([r.located[0].lat, r.located[0].lng], [20.95, 105.82]);
  assert.deepEqual([...r.unlocated.map((w) => w.phuong_xa)], ['Xã Tam Hiệp']); // left for manual entry
  assert.deepEqual([...r.orderPoints.map((p) => p.code)], ['A1', 'A2', 'A3']);
});

// ---------- Goong: order location for the map (GET ?action=locate) ----------

const ROUTES_WITH_POINTS = [
  ['ten_tuyen', 'phuong_xa', 'quan_huyen', 'lat', 'lng', 'so_don'],
  ['Tuyến 1', 'Xã Tả Thanh Oai', 'Huyện Thanh Trì', '20,93', '105,8', '1'],
  ['Tuyến 1', 'Xã Vĩnh Quỳnh', 'Huyện Thanh Trì', '20,95', '105,81', '1'],
  ['Tuyến 2', 'Xã Liệp Nghĩa', 'Huyện Quốc Oai', '20,98', '105,62', '1'],
];

test('payload route rows carry ward points; Lookup groups them per route', () => {
  const payload = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS }).getLookupData();
  assert.deepEqual({ ...payload.routes[0] }, { ten_tuyen: 'Tuyến 1', phuong_xa: 'Xã Tả Thanh Oai', quan_huyen: 'Huyện Thanh Trì', lat: 20.93, lng: 105.8 });
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(payload);
  assert.deepEqual([...Lookup.routeWardPoints('Tuyến 1', index).map((w) => w.phuong_xa)], ['Xã Tả Thanh Oai', 'Xã Vĩnh Quỳnh']);
  assert.equal(Lookup.routeWardPoints('Tuyến 9', index).length, 0);
});

test('locateOrder geocodes the full address once, then serves it from toa_do_don', () => {
  const tables = { raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS };
  const server = loadServer(tables, { 'Số 1 Ngõ A': { lat: 20.931, lng: 105.801, district: 'Thanh Trì' } });
  const r = server.locateOrder(' gyegff9c ');
  assert.deepEqual({ ...r }, { code: 'GYEGFF9C', lat: 20.931, lng: 105.801, nguon: 'dia_chi' });
  assert.deepEqual([...server.geocoded], ['Số 1 Ngõ A, Xã Tả Thanh Oai, Huyện Thanh Trì, Hà Nội']);
  assert.deepEqual([...tables.toa_do_don[0]], ['tracking_number', 'lat', 'lng', 'nguon']);
  assert.deepEqual([...tables.toa_do_don[1]], ['GYEGFF9C', 20.931, 105.801, 'dia_chi']);
  assert.deepEqual({ ...server.locateOrder('GYEGFF9C') }, { ...r });
  assert.equal(server.geocoded.length, 1); // cached: no second Goong call
  assert.equal(tables.toa_do_don.length, 2);
});

test('locateOrder falls back to the ward point when the address is not found or in another district', () => {
  const far = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS }, { 'Số 1 Ngõ A': { lat: 10.97, lng: 106.75, district: 'Tân Uyên' } });
  assert.deepEqual({ ...far.locateOrder('GYEGFF9C') }, { code: 'GYEGFF9C', lat: 20.93, lng: 105.8, nguon: 'phuong_xa' });
  const none = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS }, {});
  assert.equal(none.locateOrder('GYEGFF9C').nguon, 'phuong_xa');
  assert.throws(() => none.locateOrder('AAAA1111'), /Không định vị được đơn AAAA1111/); // no address, no ward
});

test('locate endpoint: errors come back as {error}', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG }, {});
  const call = (code) => JSON.parse(server.doGet({ parameter: { action: 'locate', code } }).text);
  assert.match(call('=1+1').error, /Mã không hợp lệ/);
  assert.match(call('ZZZZ9999').error, /Không tìm thấy đơn ZZZZ9999/);
});

test('Goong key problems stop the run instead of misplacing wards', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  assert.throws(() => loadServer(tables, { httpStatus: 403 }).taoCauHinhTuyen(), /Goong từ chối API key \(HTTP 403\)/);
  assert.equal(tables.config_tuyen, undefined);
});

test('Goong 429: a short burst is retried; persistent "too fast" or an empty quota stops the run', () => {
  const geo = { tooFast: 2, 'Số 1 Ngõ A': { lat: 20.931, lng: 105.801, district: 'Thanh Trì' } };
  const server = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS }, geo);
  assert.equal(server.locateOrder('GYEGFF9C').nguon, 'dia_chi'); // succeeded after two 429s
  const tooFast = loadServer({ raw_data: DATA, config: CONFIG }, { tooFast: 99 });
  assert.throws(() => tooFast.locateOrder('GYEGFF9C'), /gọi quá nhanh \(HTTP 429\) kể cả sau 3 lần chờ/);
  const empty = loadServer({ raw_data: DATA, config: CONFIG }, { quota: 0 });
  assert.throws(() => empty.locateOrder('GYEGFF9C'), /đã dùng hết hạn mức 1000 lượt/);
});

test('a run stopped by the quota keeps its order points; the rerun reuses them', () => {
  const data = DATA.concat(Array.from({ length: 7 }, (_, i) =>
    ['2026-11-11', 'Q' + i, 'ghn', 'ASSIGNING', 'Huyện Thanh Trì', `Nhà ${i}, Xã Vĩnh Quỳnh, Huyện Thanh Trì, Hà Nội`]));
  const geo = { quota: 5, 'Số 1 Ngõ A': { lat: 20.93, lng: 105.8, district: 'Thanh Trì' } };
  for (let i = 0; i < 7; i++) geo['Nhà ' + i] = { lat: 20.95, lng: 105.81, district: 'Thanh Trì' };
  const tables = { raw_data: data, config: CONFIG };
  assert.throws(() => loadServer(tables, geo).taoCauHinhTuyen(), /hết hạn mức/);
  assert.equal(tables.config_tuyen, undefined); // nothing half-built
  const saved = tables.toa_do_don.length - 1;
  assert.equal(saved, 4); // 2 wards, up to 3 samples each: the first batch of 5 minus the miss (Số 2 Ngõ B)

  geo.quota = 100;
  const rerun = loadServer(tables, geo);
  rerun.taoCauHinhTuyen();
  assert.ok(rerun.geocoded.every((a) => !/^Nhà [0-2],|^Số 1 Ngõ A/.test(a)), 'cached orders are not geocoded again');
  assert.ok(tables.config_tuyen.length > 1);
});

test('Goong network failures are retried, and the final error never shows the API key', () => {
  const geo = { networkErrors: 2, 'Số 1 Ngõ A': { lat: 20.931, lng: 105.801, district: 'Thanh Trì' } };
  const server = loadServer({ raw_data: DATA, config: CONFIG, config_tuyen: ROUTES_WITH_POINTS }, geo);
  assert.equal(server.locateOrder('GYEGFF9C').nguon, 'dia_chi');
  const down = loadServer({ raw_data: DATA, config: CONFIG }, { networkErrors: 99 });
  assert.throws(() => down.locateOrder('GYEGFF9C'), (err) =>
    /Không kết nối được Goong \(Địa chỉ không khả dụng\) sau 3 lần/.test(err.message) && !err.message.includes('test-key'));
});

test('a long batch run stops itself before the 6-minute limit, keeping its progress', () => {
  const server = loadServer({}, { 'Số 1 Ngõ A': { lat: 20.93, lng: 105.8, district: 'Thanh Trì' } });
  vm.runInContext('GOONG_STARTED_AT = Date.now() - 10 * 60 * 1000', server); // pretend 10 minutes passed
  const queries = [1, 2, 3, 4, 5, 6].map((i) => ({ address: 'Số 1 Ngõ A, x' + i, district: 'Thanh Trì' }));
  let saved = 0;
  assert.throws(() => server.goongGeocodeMany_(queries, (r) => { saved += r.length; }), /bấm Run lần nữa để chạy tiếp/);
  assert.equal(saved, 5); // the first batch finished and was handed over before stopping
});

const ZONE_DATA = [
  ['date', 'tracking_number', 'status', 'district', 'dropoff', 'zone'],
  ['d', 'Z1A', 'ASSIGNING', 'Huyện Thanh Trì', 'Số 1, Xã Vĩnh Quỳnh, Huyện Thanh Trì, Hà Nội', ' Thịnh Liệt '],
  ['d', 'Z1B', 'ASSIGNING', 'Quận Cầu Giấy', '', 'Hoàng Quốc Việt'],
  ['d', 'Z1X', 'NEED_RETURN_TO_PARTNER_ASAP', 'Huyện Thanh Trì', '', 'Thịnh Liệt'],
  ['d', 'Z1N', 'ASSIGNING', 'Huyện Ba Vì', 'Số 6, Xã Ba Trại, Huyện Ba Vì, Hà Nội', ''],
];

test('payload carries zone per order; a missing zone column is reported, not fatal', () => {
  const payload = loadServer({ raw_data: ZONE_DATA, config: CONFIG }).getLookupData();
  assert.equal(payload.orders.Z1A.zone, 'Thịnh Liệt');
  assert.equal(payload.orders.Z1N.zone, '');
  assert.equal(payload.zoneError, '');
  const old = loadServer({ raw_data: DATA, config: CONFIG }).getLookupData();
  assert.equal(old.orders.GYEGFF9C.zone, '');
  assert.match(old.zoneError, /Sheet "raw_data" thiếu cột zone/);
});

test('Chia tuyến: speaks the order\'s zone from raw_data, like Chia chọn speaks the area', () => {
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: ZONE_DATA, config: CONFIG }).getLookupData());
  const r = Lookup.resolveRouteSort(' z1a ', index);
  assert.deepEqual([r.status, r.speech, r.zone, r.ward, r.district], ['ok', 'Thịnh Liệt', 'Thịnh Liệt', 'Xã Vĩnh Quỳnh', 'Huyện Thanh Trì']);
  assert.equal(Lookup.resolveRouteSort('https://x.vn/t?code=Z1B', index).speech, 'Hoàng Quốc Việt'); // no ward needed
  assert.equal(Lookup.resolveRouteSort('Z1X', index).speech, 'Đơn đã huỷ');
  const empty = Lookup.resolveRouteSort('Z1N', index);
  assert.deepEqual([empty.status, empty.speech, empty.ward], ['no_zone', 'Chưa có zone', 'Xã Ba Trại']);
  assert.equal(Lookup.resolveRouteSort('ZZZZ', index).speech, 'Không tìm thấy đơn');
  assert.equal(Lookup.resolveRouteSort('  ', index).status, 'empty');
  const none = Lookup.buildIndex(loadServer({ raw_data: DATA, config: CONFIG }).getLookupData());
  assert.deepEqual([Lookup.resolveRouteSort('GYEGFF9C', none).status, Lookup.resolveRouteSort('GYEGFF9C', none).speech],
    ['unavailable', 'Chưa có dữ liệu zone']);
});

// ---------- Chuyến đi mode: sheet chuyen_di ----------

const TRIP_HEADER = ['ma_chuyen', 'bks', 'thoi_gian', 'tracking_number', 'ket_thuc', 'ban_kiem'];

function tripServer(rows) {
  const tables = { raw_data: DATA, config: CONFIG };
  if (rows) tables.chuyen_di = rows;
  return { server: loadServer(tables), tables };
}

const plain = (x) => JSON.parse(JSON.stringify(x)); // VM-realm objects -> plain host objects

test('createTrip creates chuyen_di, saves one text row per order and numbers trips per day', () => {
  const { server, tables } = tripServer();
  const now = server.tripNow_();
  const a = server.createTrip(' 29c-123.45 ', ['gyegff9c', 'AAAA1111', 'GYEGFF9C']);
  assert.equal(a.ok, true);
  assert.equal(a.ma_chuyen, `CD${now.stamp}-01`);
  assert.equal(a.bks, '29C-123.45');
  assert.match(a.thoi_gian, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
  assert.deepEqual([...a.codes], ['GYEGFF9C', 'AAAA1111']); // repeats dropped, scan order kept
  const b = server.createTrip('30A  12345', ['BBBB2222']);
  assert.equal(b.ma_chuyen, `CD${now.stamp}-02`);
  assert.equal(b.bks, '30A 12345');
  assert.deepEqual(plain(tables.chuyen_di), [
    TRIP_HEADER,
    [a.ma_chuyen, '29C-123.45', a.thoi_gian, 'GYEGFF9C', '', ''],
    [a.ma_chuyen, '29C-123.45', a.thoi_gian, 'AAAA1111', '', ''],
    [b.ma_chuyen, '30A 12345', b.thoi_gian, 'BBBB2222', '', ''],
  ]);
});

test('createTrip refuses orders on a trip not ended yet, any day, without writing; ended trips free them', () => {
  const { server, tables } = tripServer();
  const first = server.createTrip('29C12345', ['GYEGFF9C']);
  const rowsBefore = tables.chuyen_di.length;
  const r = server.createTrip('30A12345', ['AAAA1111', 'gyegff9c']);
  assert.equal(r.ok, false);
  assert.deepEqual(plain(r.conflicts), [{ code: 'GYEGFF9C', ma_chuyen: first.ma_chuyen, bks: '29C12345' }]);
  assert.equal(tables.chuyen_di.length, rowsBefore);

  // Old 4-column sheet (before trips could end): an open trip of an earlier day still holds its orders.
  const legacy = [['ma_chuyen', 'bks', 'thoi_gian', 'tracking_number'], ['CD000101-01', '29C12345', '01/01/2000 08:00:00', 'AAAA1111']];
  const old = tripServer(legacy);
  assert.deepEqual(plain(old.server.createTrip('30A12345', ['AAAA1111']).conflicts), [{ code: 'AAAA1111', ma_chuyen: 'CD000101-01', bks: '29C12345' }]);
  assert.deepEqual(plain(legacy[0]), TRIP_HEADER); // the new headers were added on the way

  const ended = tripServer([TRIP_HEADER, ['CD000101-01', '29C12345', '01/01/2000 08:00:00', 'AAAA1111', '01/01/2000 18:00:00', '']]);
  const again = ended.server.createTrip('30A12345', ['AAAA1111']);
  assert.equal(again.ok, true);
  assert.match(again.ma_chuyen, /-01$/); // numbering restarts each day
});

test('createTrip rejects bad plates, empty or formula-like codes', () => {
  const { server, tables } = tripServer();
  for (const plate of ['', 'AB', '=1+1', '@29C', '29C-123.45-67890']) {
    assert.throws(() => server.createTrip(plate, ['GYEGFF9C']), /Biển kiểm soát không hợp lệ/);
  }
  assert.throws(() => server.createTrip('29C12345', []), /Chuyến chưa có đơn/);
  assert.throws(() => server.createTrip('29C12345', 'GYEGFF9C'), /Chuyến chưa có đơn/);
  for (const code of ['', '=HYPERLINK("x")', '+1', 'https://x.y/z']) {
    assert.throws(() => server.createTrip('29C12345', ['GYEGFF9C', code]), /Mã không hợp lệ/);
  }
  assert.throws(() => server.createTrip('29C12345', Array.from({ length: 2001 }, (_, i) => `C${i}`)), /quá 2000 đơn/);
  assert.equal(tables.chuyen_di, undefined); // nothing created by refused trips
});

test('endTrip stamps every row of the trip, marks FAILED orders checked or missing, and frees the orders', () => {
  const { server, tables } = tripServer();
  const a = server.createTrip('29C12345', ['GYEGFF9C', 'AAAA1111', 'BBBB2222']);
  const b = server.createTrip('30A12345', ['CCCC3333']);
  const r = server.endTrip(a.ma_chuyen.toLowerCase(), ['AAAA1111', 'BBBB2222'], ['bbbb2222']);
  assert.equal(r.ok, true);
  assert.equal(r.ma_chuyen, a.ma_chuyen);
  assert.deepEqual([...r.missing], ['AAAA1111']);
  assert.deepEqual(plain(tables.chuyen_di.slice(1).map((row) => row.slice(3))), [
    ['GYEGFF9C', r.ket_thuc, ''],
    ['AAAA1111', r.ket_thuc, 'Thiếu'],
    ['BBBB2222', r.ket_thuc, 'Đã kiểm'],
    ['CCCC3333', '', ''], // the other trip is untouched
  ]);
  assert.throws(() => server.endTrip(a.ma_chuyen, [], []), /đã kết thúc lúc/);
  assert.throws(() => server.endTrip('CD000000-99', [], []), /Không tìm thấy chuyến/);
  assert.throws(() => server.endTrip(b.ma_chuyen, ['GYEGFF9C'], []), /Đơn không thuộc chuyến/);
  assert.throws(() => server.endTrip('', [], []), /Thiếu mã chuyến/);
  assert.equal(server.createTrip('31B12345', ['AAAA1111']).ok, true); // ended trip no longer holds its orders
  assert.deepEqual(plain(server.openTrips().trips.map((t) => t.ma_chuyen)), [b.ma_chuyen, `CD${server.tripNow_().stamp}-03`]);
});

test('listTrips: trips of one day, newest first, with codes, end time and missing FAILED orders', () => {
  const rows = [
    ['ma_chuyen', 'bks', 'thoi_gian', 'tracking_number'], // sheet made before trips could end
    ['CD261112-01', '29C1', '12/11/2026 07:00:00', 'OLD1'],
    ['CD261113-01', '29C1', '13/11/2026 08:00:00', 'A1', '13/11/2026 18:00:00', 'Thiếu'],
    ['CD261113-01', '29C1', '13/11/2026 08:00:00', 'a2', '13/11/2026 18:00:00', 'Đã kiểm'],
    ['', '', '', ''],
    ['CD261113-02', '30A2', '13/11/2026 09:15:00', 'B1'],
  ];
  const { server } = tripServer(rows);
  const r = server.listTrips('13/11/2026');
  assert.equal(r.day, '13/11/2026');
  assert.deepEqual(plain(r.trips), [
    { ma_chuyen: 'CD261113-02', bks: '30A2', thoi_gian: '13/11/2026 09:15:00', ket_thuc: '', codes: ['B1'], missing: [] },
    { ma_chuyen: 'CD261113-01', bks: '29C1', thoi_gian: '13/11/2026 08:00:00', ket_thuc: '13/11/2026 18:00:00', codes: ['A1', 'A2'], missing: ['A1'] },
  ]);
  assert.equal(server.listTrips('01/01/2000').trips.length, 0);
  assert.throws(() => server.listTrips('2026-11-13'), /Ngày không hợp lệ/);
  assert.equal(rows[0].length, 4); // reading never rewrites the sheet
  const empty = tripServer().server.listTrips();
  assert.match(empty.day, /^\d{2}\/\d{2}\/\d{4}$/); // default = today
  assert.equal(empty.trips.length, 0);
  assert.deepEqual(plain(server.openTrips().trips.map((t) => t.ma_chuyen)), ['CD261112-01', 'CD261113-02']);
});

test('trip endpoints: POST trip/endTrip, GET trips/opentrips, errors as {error}', () => {
  const { server } = tripServer();
  const post = (body) => JSON.parse(server.doPost({ postData: { contents: JSON.stringify(body) } }).text);
  const saved = post({ action: 'trip', plate: '29C12345', codes: ['GYEGFF9C'] });
  assert.equal(saved.ok, true);
  const get = (parameter) => JSON.parse(server.doGet({ parameter }).text);
  assert.deepEqual(get({ action: 'opentrips' }).trips[0].codes, ['GYEGFF9C']);
  assert.equal(post({ action: 'endTrip', ma_chuyen: saved.ma_chuyen, failed: [], checked: [] }).ok, true);
  assert.equal(get({ action: 'opentrips' }).trips.length, 0);
  assert.deepEqual(get({ action: 'trips' }).trips[0].codes, ['GYEGFF9C']);
  assert.match(post({ action: 'write', cell: 'C3', code: 'X1' }).error, /Thao tác không hợp lệ/);
  assert.match(post({ action: 'trip', plate: '', codes: ['X1'] }).error, /Biển kiểm soát/);
  assert.ok(JSON.parse(server.doPost({ postData: { contents: 'not json' } }).text).error);
  assert.match(get({ action: 'trips', day: 'x' }).error, /Ngày không hợp lệ/);
});

test('Chuyến đi scan: "Có" for a known order; refuses EOD returns, repeats, other trips, unknown codes', () => {
  const data = [...DATA.slice(0, -1), ['2026-11-10', 'EEEE5555', 'ghn', ' need_return_to_partner_eod ', 'Quận Hoàng Mai', '']];
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: data, config: CONFIG }).getLookupData());
  const none = new Map();
  const ok = Lookup.resolveTripScan(' gyegff9c ', index, {}, none);
  assert.deepEqual([ok.status, ok.code, ok.speech], ['ok', 'GYEGFF9C', 'Có']);
  assert.equal(Lookup.resolveTripScan('https://x.vn/t?code=GYEGFF9C', index, {}, none).code, 'GYEGFF9C');
  assert.equal(Lookup.resolveTripScan('CCCC3333', index, {}, none).speech, 'Có'); // only EOD returns are refused
  const refused = Lookup.resolveTripScan('eeee5555', index, {}, none);
  assert.deepEqual([refused.status, refused.speech], ['refused', 'Không, đơn trả đối tác']);
  assert.equal(Lookup.resolveTripScan('GYEGFF9C', index, { GYEGFF9C: true }, none).speech, 'Đã quét');
  const taken = new Map([['AAAA1111', { ma_chuyen: 'CD261113-01', bks: '29C12345' }]]);
  const other = Lookup.resolveTripScan('AAAA1111', index, {}, taken);
  assert.deepEqual([other.status, other.trip.ma_chuyen, other.speech], ['taken', 'CD261113-01', 'Đã ở chuyến xe 29C12345']);
  assert.equal(Lookup.resolveTripScan('ZZZZ9999', index, {}, none).speech, 'Không tìm thấy đơn');
  assert.equal(Lookup.resolveTripScan('   ', index, {}, none).status, 'empty');
});

test('client plate rule matches the server: normalizePlate', () => {
  const Lookup = loadLookup();
  assert.equal(Lookup.normalizePlate(' 29c-123.45 '), '29C-123.45');
  assert.equal(Lookup.normalizePlate('30a   12345'), '30A 12345');
  for (const bad of ['', 'AB', '=1+1', '29C-123.45-67890']) assert.equal(Lookup.normalizePlate(bad), '');
});

test('bắn kiểm: FAILED orders of the trip from current statuses; "Có", repeats, other orders', () => {
  const data = [...DATA.slice(0, -1), ['2026-11-10', 'FFFF7777', 'ghn', ' failed ', 'Quận Hoàng Mai', '']];
  const Lookup = loadLookup();
  const index = Lookup.buildIndex(loadServer({ raw_data: data, config: CONFIG }).getLookupData());
  const tripCodes = ['GYEGFF9C', 'BBBB2222', 'FFFF7777', 'GONE0000']; // GONE0000 left raw_data
  const failedList = [...Lookup.tripFailedCodes(tripCodes, index)];
  assert.deepEqual(failedList, ['BBBB2222', 'FFFF7777']);
  const failed = { BBBB2222: true, FFFF7777: true };
  const inTrip = Object.fromEntries(tripCodes.map((c) => [c, true]));
  const ok = Lookup.resolveTripCheck(' bbbb2222 ', index, failed, {}, inTrip);
  assert.deepEqual([ok.status, ok.code, ok.speech], ['ok', 'BBBB2222', 'Có']);
  assert.equal(Lookup.resolveTripCheck('BBBB2222', index, failed, { BBBB2222: true }, inTrip).speech, 'Đã quét');
  const notFailed = Lookup.resolveTripCheck('GYEGFF9C', index, failed, {}, inTrip);
  assert.deepEqual([notFailed.status, notFailed.orderStatus, notFailed.speech], ['not_failed', 'TRANSPORTING', 'Không cần kiểm']);
  assert.equal(Lookup.resolveTripCheck('gone0000', index, failed, {}, inTrip).status, 'not_failed');
  assert.equal(Lookup.resolveTripCheck('AAAA1111', index, failed, {}, inTrip).speech, 'Không thuộc chuyến');
  assert.equal(Lookup.resolveTripCheck('  ', index, failed, {}, inTrip).status, 'empty');
});

test('bắn kiểm lists: FAILED orders split into scanned and still missing, in trip order', () => {
  const Lookup = loadLookup();
  const failed = ['AAAA1111', 'BBBB2222', 'CCCC3333'];
  const none = Lookup.tripCheckLists(failed, {});
  assert.deepEqual([[...none.scanned], [...none.missing]], [[], failed]);
  const some = Lookup.tripCheckLists(failed, { CCCC3333: true, AAAA1111: true, ZZZZ9999: true });
  assert.deepEqual([[...some.scanned], [...some.missing]], [['AAAA1111', 'CCCC3333'], ['BBBB2222']]);
  const empty = Lookup.tripCheckLists([], {});
  assert.deepEqual([[...empty.scanned], [...empty.missing]], [[], []]);
});

test('trip filter tabs: running, ended, ended with missing FAILED orders', () => {
  const Lookup = loadLookup();
  const running = { ket_thuc: '', missing: [] };
  const ended = { ket_thuc: '19/11/2026 17:20:00', missing: [] };
  const short = { ket_thuc: '19/11/2026 18:00:00', missing: ['BBBB2222'] };
  const pick = (f) => [running, ended, short].map((t) => Lookup.tripMatchesFilter(t, f));
  assert.deepEqual(pick('all'), [true, true, true]);
  assert.deepEqual(pick('open'), [true, false, false]);
  assert.deepEqual(pick('ended'), [false, true, true]);
  assert.deepEqual(pick('missing'), [false, false, true]);
});

test('đồng kiểm scan: 8 letters/digits is "Có", anything else "Không", repeats "Đã quét"', () => {
  const Lookup = loadLookup();
  const ok = Lookup.resolveDongKiemScan(' gye7wb4c ', {});
  assert.deepEqual([ok.status, ok.code, ok.speech], ['ok', 'GYE7WB4C', 'Có']);
  assert.equal(Lookup.resolveDongKiemScan('GYEFAPQW', {}).speech, 'Có'); // letters only is a real code too
  for (const bad of ['GYE7WB4', 'GYE7WB4CX', 'GYE7 WB4C', 'GYE7-B4C', 'https://x.vn/GYE7WB4C']) {
    assert.deepEqual([Lookup.resolveDongKiemScan(bad, {}).status, Lookup.resolveDongKiemScan(bad, {}).speech], ['invalid', 'Không'], bad);
  }
  assert.equal(Lookup.resolveDongKiemScan('GYE7WB4C', { GYE7WB4C: true }).speech, 'Đã quét');
  assert.equal(Lookup.resolveDongKiemScan('', {}).status, 'empty');
});

test('saveDongKiem appends one text row per order; columns found by header, missing ones added', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  const server = loadServer(tables);
  const r = server.saveDongKiem('18/11/2026', 'Yên Phong', ['gye7wb4c', 'GYEFAPQW', 'GYE7WB4C']);
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.deepEqual(plain(tables.data_dong_kiem), [
    ['ngay', 'kho', 'ma_don', 'thoi_gian'],
    ['18/11/2026', 'Yên Phong', 'GYE7WB4C', r.thoi_gian],
    ['18/11/2026', 'Yên Phong', 'GYEFAPQW', r.thoi_gian],
  ]);

  // A sheet made by hand: other column order, an extra column, thoi_gian missing.
  const own = [['ma_don', 'ghi_chu', 'kho', 'ngay'], ['OLD00001', 'x', 'Thuận Thành', '17/11/2026']];
  const s2 = loadServer({ raw_data: DATA, config: CONFIG, data_dong_kiem: own });
  const r2 = s2.saveDongKiem('18/11/2026', 'Thuận Thành', ['GYE7WB4C']);
  assert.deepEqual(plain(own), [
    ['ma_don', 'ghi_chu', 'kho', 'ngay', 'thoi_gian'],
    ['OLD00001', 'x', 'Thuận Thành', '17/11/2026'],
    ['GYE7WB4C', '', 'Thuận Thành', '18/11/2026', r2.thoi_gian],
  ]);
});

test('saved đồng kiểm round posts warehouse + picked-up codes to the Telegram group', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG });
  const r = server.saveDongKiem('21/11/2026', 'Yên Phong', ['gye7wb4c', 'GYEFAPQW', 'GYE7WB4C']);
  assert.equal(r.telegram, 'ok');
  assert.deepEqual(JSON.parse(JSON.stringify(server.telegram)), [{
    chat_id: '-100test',
    text: 'Đồng kiểm kho Yên Phong · ngày nhận 21/11/2026\nĐã lấy thành công 2 đơn:\nGYE7WB4C\nGYEFAPQW',
    disable_web_page_preview: true,
  }]);

  // Trả hàng and Kiểm kho send nothing.
  server.saveTraHang('21/11/2026', 'Yên Phong', ['GYE7WB4C']);
  assert.equal(server.telegram.length, 1);

  // A long round is split under Telegram's limit; every code is sent once, in order.
  const many = Array.from({ length: 600 }, (_, i) => 'GYE' + String(i).padStart(5, '0'));
  const big = loadServer({ raw_data: DATA, config: CONFIG });
  assert.equal(big.saveDongKiem('21/11/2026', 'Thuận Thành', many).telegram, 'ok');
  assert.ok(big.telegram.length > 1);
  big.telegram.forEach((m) => assert.ok(m.text.length <= 4000));
  assert.match(big.telegram[1].text, /^Đồng kiểm kho Thuận Thành · ngày nhận 21\/11\/2026\nĐã lấy thành công 600 đơn: \(tiếp\)\n/);
  const sent = big.telegram.flatMap((m) => m.text.split('\n').slice(2)); // after the two header lines
  assert.deepEqual(sent, many);
});

test('a failed Telegram notice is reported but never fails the saved round; token never leaks', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  const api = loadServer(tables, { telegramError: 'Bad Request: chat not found' });
  const r = api.saveDongKiem('21/11/2026', 'Yên Phong', ['GYE7WB4C']);
  assert.deepEqual([r.ok, r.count, r.telegram], [true, 1, 'lỗi: Bad Request: chat not found']);
  assert.equal(tables.data_dong_kiem.length, 2, 'the row is saved anyway');

  const down = loadServer({ raw_data: DATA, config: CONFIG }, { telegramDown: true }).saveDongKiem('21/11/2026', 'Yên Phong', ['GYE7WB4C']);
  assert.equal(down.ok, true);
  assert.match(down.telegram, /^lỗi: Địa chỉ không khả dụng/);
  assert.ok(!down.telegram.includes('test-token'), down.telegram);

  const off = loadServer({ raw_data: DATA, config: CONFIG }, { telegramOff: true });
  assert.equal(off.saveDongKiem('21/11/2026', 'Yên Phong', ['GYE7WB4C']).telegram, 'off');
  assert.equal(off.telegram.length, 0);
});

test('saveDongKiem rejects bad day, warehouse or codes; endpoint answers {error}', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  const server = loadServer(tables);
  assert.throws(() => server.saveDongKiem('2026-11-18', 'Yên Phong', ['GYE7WB4C']), /Ngày nhận không hợp lệ/);
  assert.throws(() => server.saveDongKiem('18/11/2026', 'Hà Nội', ['GYE7WB4C']), /Kho nhận không hợp lệ/);
  assert.throws(() => server.saveDongKiem('18/11/2026', 'Yên Phong', []), /Chưa quét đơn nào/);
  for (const bad of ['GYE7WB4', '=1+1+1+1', 'GYE7 WB4C']) {
    assert.throws(() => server.saveDongKiem('18/11/2026', 'Yên Phong', ['GYE7WB4C', bad]), /Mã không hợp lệ/);
  }
  assert.equal(tables.data_dong_kiem, undefined);
  const post = (body) => JSON.parse(server.doPost({ postData: { contents: JSON.stringify(body) } }).text);
  assert.equal(post({ action: 'dongkiem', ngay: '18/11/2026', kho: 'Thuận Thành', codes: ['GYE7WB4C'] }).count, 1);
  assert.match(post({ action: 'dongkiem', ngay: '18/11/2026', kho: '', codes: ['GYE7WB4C'] }).error, /Kho nhận/);
});

test('saveTraHang writes sheet tra_hang with its own day/warehouse columns; data_dong_kiem untouched', () => {
  const tables = { raw_data: DATA, config: CONFIG };
  const server = loadServer(tables);
  const r = server.saveTraHang('19/11/2026', 'Thuận Thành', [' gye7wb4c ', 'GYEFAPQW', 'GYE7WB4C']);
  assert.equal(r.count, 2);
  assert.deepEqual(plain(tables.tra_hang), [
    ['ngay_tra', 'kho_tra', 'tracking_number', 'thoi_gian'],
    ['19/11/2026', 'Thuận Thành', 'GYE7WB4C', r.thoi_gian],
    ['19/11/2026', 'Thuận Thành', 'GYEFAPQW', r.thoi_gian],
  ]);
  assert.equal(tables.data_dong_kiem, undefined);

  assert.throws(() => server.saveTraHang('19-11-2026', 'Yên Phong', ['GYE7WB4C']), /Ngày trả không hợp lệ/);
  assert.throws(() => server.saveTraHang('19/11/2026', 'Hà Nội', ['GYE7WB4C']), /Kho trả không hợp lệ/);
  assert.throws(() => server.saveTraHang('19/11/2026', 'Yên Phong', ['GYE7WB4']), /Mã không hợp lệ/);
  const post = (body) => JSON.parse(server.doPost({ postData: { contents: JSON.stringify(body) } }).text);
  assert.equal(post({ action: 'trahang', ngay: '19/11/2026', kho: 'Yên Phong', codes: ['GYE7WB4C'] }).count, 1);
  assert.equal(plain(tables.tra_hang).length, 4);
  assert.match(post({ action: 'trahang', ngay: '19/11/2026', kho: 'x', codes: ['GYE7WB4C'] }).error, /Kho trả/);
});

// Mirrors sheet export_raw_pending_pu (another spreadsheet); item must never reach the payload.
const PENDING_PU = [
  ['tracking_number', 'request_time', 'partner', 'status', 'wh_pickup', 'item'],
  ['GYE7M8RP', '2026-11-07 16:14:09', 'ghnbulky', 'VERIFYING', 'Thuận Thành', 'Nước xả vải'],
  [' gyegu8fu ', '2026-11-08 0:14:59', 'ghnbulky', 'VERIFYING', ' Yên Phong ', 'Sữa'],
  ['', '', '', '', 'Yên Phong', ''],
  ['GYE3H3BC', '2026-11-15 19:49:08', 'ghnbulky', 'VERIFYING', '', 'Sữa'],
];

test('pendingPu returns code -> pick-up warehouse only; endpoint ?action=pendingpu', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG, export_raw_pending_pu: PENDING_PU });
  const r = plain(server.pendingPu());
  assert.deepEqual(r.orders, { GYE7M8RP: 'Thuận Thành', GYEGU8FU: 'Yên Phong' });
  assert.equal(r.count, 2);
  assert.ok(!JSON.stringify(r).includes('Sữa') && !JSON.stringify(r).includes('VERIFYING'));
  const get = JSON.parse(server.doGet({ parameter: { action: 'pendingpu' } }).text);
  assert.equal(get.count, 2);

  const missing = loadServer({ raw_data: DATA, config: CONFIG });
  assert.match(JSON.parse(missing.doGet({ parameter: { action: 'pendingpu' } }).text).error, /Không tìm thấy sheet export_raw_pending_pu/);
  const noCol = loadServer({ raw_data: DATA, config: CONFIG, export_raw_pending_pu: [['tracking_number', 'kho']] });
  assert.throws(() => noCol.pendingPu(), /thiếu cột tracking_number hoặc wh_pickup/);
});

test('đồng kiểm scan against the pending list: right warehouse "Có", other warehouse names it, unknown "Không"', () => {
  const Lookup = loadLookup();
  const pending = { GYE7M8RP: 'Thuận Thành', GYEGU8FU: 'Yên Phong' };
  const ok = Lookup.resolveDongKiemPending(' gye7m8rp ', pending, 'Thuận Thành', {});
  assert.deepEqual([ok.status, ok.code, ok.speech], ['ok', 'GYE7M8RP', 'Có']);
  const wrong = Lookup.resolveDongKiemPending('GYEGU8FU', pending, 'Thuận Thành', {});
  assert.deepEqual([wrong.status, wrong.kho, wrong.speech], ['wrong_kho', 'Yên Phong', 'Không, kho Yên Phong']);
  const unknown = Lookup.resolveDongKiemPending('GYE7WB4C', pending, 'Thuận Thành', {});
  assert.deepEqual([unknown.status, unknown.speech], ['not_found', 'Không']);
  assert.equal(Lookup.resolveDongKiemPending('constructor', pending, 'Thuận Thành', {}).status, 'not_found');
  assert.equal(Lookup.resolveDongKiemPending('GYE7M8RP', pending, 'Thuận Thành', { GYE7M8RP: true }).speech, 'Đã quét');
  assert.equal(Lookup.resolveDongKiemPending(' ', pending, 'Thuận Thành', {}).status, 'empty');

  // Total = pending orders of the warehouse + scanned ones that have since left the list.
  assert.equal(Lookup.pendingTotal(pending, 'Thuận Thành', []), 1);
  assert.equal(Lookup.pendingTotal(pending, 'Thuận Thành', ['GYE7M8RP', 'GYEOLD01']), 2);
  assert.equal(Lookup.pendingTotal(pending, 'Yên Phong', ['GYEGU8FU']), 1);
});

test('parsePcLink reads the pc-typer pairing hash and rejects malformed parts', () => {
  const L = loadLookup();
  assert.deepEqual({ ...L.parsePcLink('#pc=192.168.1.10%3A8443&key=ABCD2345') }, { pc: '192.168.1.10:8443', key: 'ABCD2345' });
  assert.deepEqual({ ...L.parsePcLink('key=ABCD2345&pc=my-pc.local:8443') }, { pc: 'my-pc.local:8443', key: 'ABCD2345' });
  assert.equal(L.parsePcLink(''), null);
  assert.equal(L.parsePcLink('#pc=192.168.1.10&key=ABCD2345'), null, 'port required');
  assert.equal(L.parsePcLink('#pc=evil.com%2Fx%3A1&key=ABCD2345'), null, 'no path in the host');
  assert.equal(L.parsePcLink('#pc=1.2.3.4:8443&key=abcd2345'), null, 'key is upper case');
  assert.equal(L.parsePcLink('#pc=1.2.3.4:8443&key=ABCD1234'), null, 'no 0/1 in the key alphabet');
  assert.equal(L.parsePcLink('#pc=%E0%A4%A&key=ABCD2345'), null, 'bad escape');
  assert.equal(L.validPcLink('1.2.3.4:8443', 'ABCD2345'), true);
  assert.equal(L.validPcLink(null, 'ABCD2345'), false);
});

// ---------- Telegram group bot (gas/telegram-bot.js) ----------

// Mirrors sheet back_log: "Nhóm hạn" decides which orders are alerted.
const BACK_LOG = [
  ['tracking_number', 'Ngày N (cột date)', 'Hạn final', 'Còn lại (ngày), âm là quá hạn', 'Nhóm hạn', 'Partner', 'Status đơn'],
  ['GYEQH001', '10/11/2026', '20/11/2026', '-3', 'Quá hạn', 'ghn', 'NEED_RETURN_TO_PARTNER_EOD'],
  [' gyedh001 ', '18/11/2026', '23/11/2026', '0', 'Đến hạn hôm nay', 'ghn', 'TRANSPORTING'],
  ['GYECH001', '22/11/2026', '28/11/2026', '5', 'Còn hạn', 'ghn', 'FAILED'],
  ['GYEQH002', '09/11/2026', '19/11/2026', '-4', ' Quá hạn ', 'ghn', ''], // no status: left out of the line
  ['GYEQH001', '10/11/2026', '20/11/2026', '-3', 'Quá hạn', 'ghn', 'FAILED'], // repeated row
  ['', '', '', '', 'Quá hạn', '', ''],
];
const BACKLOG_TEXT = '🟡 Đến hạn hôm nay:\nGYEDH001 - 0 - TRANSPORTING\n🔴 Quá hạn:\nGYEQH001 - -3 - NEED_RETURN_TO_PARTNER_EOD\nGYEQH002 - -4';
// raw_data with trang_thai: orders without a state are left out of Kiểm kho.
const RAW_STATES = [
  ['date', 'tracking_number', 'status', 'district', 'ket_qua', 'trang_thai'],
  ['2026-11-10', 'GYETH001', 'RETURNING', 'Quận 1', 'Quá hạn', 'Trả hàng'],
  ['2026-11-10', 'GYEGT001', 'FAILED', 'Quận 1', 'Còn hạn', 'Giao thất bại'],
  ['2026-11-10', 'gyeth002', 'RETURNING', 'Quận 1', 'Còn hạn', 'Trả hàng'],
  ['2026-11-10', 'GYENO001', 'ASSIGNING', 'Quận 1', 'Còn hạn', ''],
  ['2026-11-10', 'GYETH001', 'RETURNING', 'Quận 1', 'Quá hạn', 'Giao thất bại'], // repeated code: first row wins
];
const TG_SECRET = nodeCrypto.createHash('sha256').update('webhook:test-token').digest('hex').slice(0, 32);
const tgPost = (server, update, secret = TG_SECRET) => server.doPost({ parameter: { tg: secret }, postData: { contents: JSON.stringify(update) } });
const texts = (server) => server.telegram.map((m) => m.text);

test('backlog alert lists "Đến hạn hôm nay" then "Quá hạn" as code - days left - status, once each, and plans the next runs', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG, back_log: BACK_LOG });
  server.guiCanhBaoBacklog();
  assert.deepEqual(texts(server), [BACKLOG_TEXT]);
  assert.equal(server.telegram[0].chat_id, '-100test');
  assert.deepEqual(server.triggers.map((t) => t.handler), ['guiCanhBaoBacklog', 'guiCanhBaoBacklog', 'guiNhacCapNhatDon', 'nhacLaiNeuChuaCapNhat']);
  // Each one-time trigger is at 13:00, 19:00, 23:00 or 23:30 Vietnam time, within the next day.
  const vnTime = (d) => new Date(d.getTime() + 7 * 3600e3).toISOString().slice(11, 19);
  assert.deepEqual(server.triggers.map((t) => vnTime(t.at)), ['13:00:00', '19:00:00', '23:00:00', '23:30:00']);
  server.triggers.forEach((t) => assert.ok(t.at > Date.now() && t.at - Date.now() <= 864e5));
  server.guiNhacCapNhatDon();
  assert.equal(server.triggers.length, 4, 'runs re-plan instead of piling up triggers');

  // Empty groups say so; a sheet problem is reported to the group instead of failing silently.
  const none = loadServer({ raw_data: DATA, config: CONFIG, back_log: [BACK_LOG[0], BACK_LOG[3]] });
  none.guiCanhBaoBacklog();
  assert.deepEqual(texts(none), ['🟡 Đến hạn hôm nay:\n(không có)\n🔴 Quá hạn:\n(không có)']);
  const broken = loadServer({ raw_data: DATA, config: CONFIG, back_log: [['tracking_number', 'Partner']] });
  broken.guiCanhBaoBacklog();
  assert.match(texts(broken)[0], /^Không đọc được dữ liệu: Sheet "back_log" thiếu cột Nhóm hạn/);
  assert.equal(broken.triggers.length, 4, 'the next runs are planned even after an error');
});

test('a long backlog alert is split under the Telegram limit and the section goes on with "(tiếp)"', () => {
  const due = Array.from({ length: 30 }, (_, i) => 'GYED' + String(i).padStart(4, '0'));
  const late = Array.from({ length: 700 }, (_, i) => 'GYEQ' + String(i).padStart(4, '0'));
  const rows = [BACK_LOG[0], ...due.map((c) => [c, '', '', '0', 'Đến hạn hôm nay', '', 'TRANSPORTING']),
    ...late.map((c) => [c, '', '', '-1', 'Quá hạn', '', 'NEED_RETURN_TO_PARTNER_EOD'])];
  const server = loadServer({ raw_data: DATA, config: CONFIG, back_log: rows });
  server.guiCanhBaoBacklog();
  const msgs = texts(server);
  assert.ok(msgs.length > 1);
  msgs.forEach((m) => assert.ok(m.length <= 4000));
  assert.match(msgs[1], /^🔴 Quá hạn \(tiếp\):\nGYEQ/);
  const lines = msgs.flatMap((m) => m.split('\n')).filter((l) => /^GYE/.test(l));
  assert.deepEqual(lines, [...due.map((c) => c + ' - 0 - TRANSPORTING'), ...late.map((c) => c + ' - -1 - NEED_RETURN_TO_PARTNER_EOD')]);
});

test('nextVnTime_ picks today or tomorrow in Vietnam time, never within the next minute', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG });
  const at = (iso, hour) => server.nextVnTime_(hour, new Date(iso)).toISOString();
  assert.equal(at('2026-11-23T06:00:30Z', 13), '2026-11-24T06:00:00.000Z', 'just after 13:00 → tomorrow');
  assert.equal(at('2026-11-23T06:00:30Z', 19), '2026-11-23T12:00:00.000Z');
  assert.equal(at('2026-11-23T05:59:50Z', 13), '2026-11-24T06:00:00.000Z', 'a trigger firing a few seconds early');
  assert.equal(at('2026-11-23T17:30:00Z', 13), '2026-11-24T06:00:00.000Z', '00:30 Vietnam time is already the 24th');
  assert.equal(at('2026-11-23T15:59:00Z', 23), '2026-11-24T16:00:00.000Z');
  assert.equal(at('2026-11-23T15:58:00Z', 23), '2026-11-23T16:00:00.000Z');
  assert.equal(server.nextVnTime_(23, new Date('2026-11-23T16:00:20Z'), 30).toISOString(), '2026-11-23T16:30:00.000Z', '23:30 right after 23:00');
});

const REMINDER_CAPTION = '⏰ <b>NHẮC 23:00 — CẬP NHẬT ĐƠN HÀNG LẤY</b>\nBố Kiên | Bố Quân cập nhật đơn hàng lấy @VanKien0902 @Quanle0605';
const calls = (server, method) => server.telegramCalls.filter((c) => c.method === method).map((c) => plain(c.body));

test('23:00 reminder: GIF + bold caption with mentions and a button, pinned with a notification in place of the last one', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG });
  server.guiNhacCapNhatDon();
  assert.deepEqual(calls(server, 'sendAnimation'), [{
    chat_id: '-100test', animation: 'https://dtnam-oss.github.io/ahamove/reminder-alarm.gif', caption: REMINDER_CAPTION,
    parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '✅ Đã cập nhật', callback_data: 'remind_ok' }]] },
  }]);
  const first = JSON.parse(server.props.telegramReminder);
  assert.deepEqual(calls(server, 'pinChatMessage'), [{ chat_id: '-100test', message_id: first.messageId, disable_notification: false }]);
  assert.deepEqual(calls(server, 'unpinChatMessage'), []);
  assert.deepEqual([first.kind, first.confirmed], ['animation', []]);
  assert.match(first.day, /^\d\d\/\d\d\/\d{4}$/);

  server.guiNhacCapNhatDon(); // next day: yesterday's reminder is unpinned
  assert.deepEqual(calls(server, 'unpinChatMessage'), [{ chat_id: '-100test', message_id: first.messageId }]);
  assert.equal(server.triggers.length, 4);

  // GIF refused: the same caption goes as a text message; pinning without admin rights does not stop it.
  const text = loadServer({ raw_data: DATA, config: CONFIG }, { failMethods: ['sendAnimation', 'pinChatMessage'] });
  text.guiNhacCapNhatDon();
  assert.equal(texts(text)[0], REMINDER_CAPTION);
  assert.equal(text.telegram[0].parse_mode, 'HTML');
  assert.equal(JSON.parse(text.props.telegramReminder).kind, 'text');
  assert.equal(calls(text, 'pinChatMessage').length, 1);
  assert.equal(plain(text.sendReminder_()).pin, 'lỗi: Bad Request: pinChatMessage failed');
});

test('"✅ Đã cập nhật" adds who confirmed to the reminder; nobody by 23:30 → a second reminder with the mentions', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG }, { chatId: '-100' });
  const group = { id: -100 };
  server.guiNhacCapNhatDon();
  const id = JSON.parse(server.props.telegramReminder).messageId;

  server.nhacLaiNeuChuaCapNhat(); // nobody pressed yet
  assert.equal(texts(server)[0], '⏰ <b>NHẮC LẦN 2</b> — chưa ai bấm "✅ Đã cập nhật".\nBố Kiên | Bố Quân cập nhật đơn hàng lấy @VanKien0902 @Quanle0605');
  assert.deepEqual(plain(server.telegram[0].reply_parameters), { message_id: id, allow_sending_without_reply: true });

  const press = (update_id, from, messageId = id) => tgPost(server, {
    update_id, callback_query: { id: 'cb' + update_id, data: 'remind_ok', from, message: { chat: group, message_id: messageId } },
  });
  press(1, { id: 7, first_name: 'Văn', last_name: '<Kiên>' });
  const edits = calls(server, 'editMessageCaption');
  assert.equal(edits.length, 1);
  assert.match(edits[0].caption, new RegExp('^' + REMINDER_CAPTION.replace(/[|()]/g, '\\$&') + '\n✅ <b>Văn &lt;Kiên&gt;</b> đã cập nhật lúc \\d\\d:\\d\\d$'));
  assert.deepEqual(edits[0].reply_markup.inline_keyboard[0][0].callback_data, 'remind_ok', 'the button stays for the other person');
  press(2, { id: 7, first_name: 'Văn' });
  press(3, { id: 8, first_name: 'Quân' }, 999);
  const answers = calls(server, 'answerCallbackQuery').map((a) => a.text);
  assert.deepEqual(answers, ['Đã ghi nhận, cảm ơn!', 'Bạn đã xác nhận rồi.', 'Tin nhắc này đã cũ.']);
  assert.equal(calls(server, 'editMessageCaption').length, 1);

  server.nhacLaiNeuChuaCapNhat(); // confirmed: no second reminder
  assert.equal(server.telegram.length, 1);
  assert.equal(server.triggers.length, 4);
});

test('group commands and buttons: /menu shows Backlog | Kiểm kho, buttons and commands send the lists', () => {
  const server = loadServer({ raw_data: RAW_STATES, config: CONFIG, back_log: BACK_LOG }, { chatId: '-100' });
  const group = { id: -100, type: 'supergroup' }; // Telegram sends the chat id as a number
  assert.equal(tgPost(server, { update_id: 1, message: { chat: group, text: '/menu@NAKVIETNAM_bot' } }), undefined, 'nothing is returned to Telegram');
  assert.deepEqual(JSON.parse(JSON.stringify(server.telegram[0])), {
    chat_id: '-100', text: 'Chọn danh sách cần xem:', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: 'Backlog', callback_data: 'backlog' }, { text: 'Kiểm kho', callback_data: 'kiemkho' }]] },
  });

  tgPost(server, { update_id: 2, callback_query: { id: 'cb1', data: 'kiemkho', message: { chat: group } } });
  assert.deepEqual(JSON.parse(JSON.stringify(server.telegramCalls)), [{ method: 'answerCallbackQuery', body: { callback_query_id: 'cb1' } }]);
  assert.equal(texts(server)[1], '📦 Trả hàng (2 đơn):\nGYETH001\nGYETH002\n📦 Giao thất bại (1 đơn):\nGYEGT001');

  tgPost(server, { update_id: 3, callback_query: { id: 'cb2', data: 'backlog', message: { chat: group } } });
  assert.equal(texts(server)[2], BACKLOG_TEXT);
  tgPost(server, { update_id: 4, message: { chat: group, text: '/kiemkho' } });
  tgPost(server, { update_id: 5, message: { chat: group, text: ' /BACKLOG xin danh sách' } });
  assert.equal(server.telegram.length, 5);

  // Ignored: a re-sent update, other chats, plain text, unknown commands, a wrong or missing secret.
  const before = server.telegram.length;
  tgPost(server, { update_id: 5, message: { chat: group, text: '/backlog' } });
  tgPost(server, { update_id: 6, message: { chat: { id: -999 }, text: '/menu' } });
  tgPost(server, { update_id: 7, callback_query: { id: 'cb3', data: 'backlog', message: { chat: { id: -999 } } } });
  tgPost(server, { update_id: 8, message: { chat: group, text: 'menu' } });
  tgPost(server, { update_id: 9, message: { chat: group, text: '/menus' } });
  tgPost(server, { update_id: 10, message: { chat: group, sticker: {} } });
  const wrong = tgPost(server, { update_id: 11, message: { chat: group, text: '/menu' } }, 'wrong');
  assert.match(JSON.parse(wrong.text).error, /Thao tác không hợp lệ/, 'without the secret it is an ordinary app request');
  assert.equal(server.telegram.length, before);
  assert.equal(server.telegramCalls.length, 2);
});

test('caiDatTelegram schedules the messages, the daily re-plan, the webhook and the command list; safe to rerun', () => {
  const server = loadServer({ raw_data: DATA, config: CONFIG, back_log: BACK_LOG });
  const r = plain(server.caiDatTelegram());
  assert.equal(r.webhook, 'ok');
  assert.equal(r.lenh, 'ok');
  assert.equal(r.lich.length, 4);
  server.caiDatTelegram();
  const handlers = server.triggers.map((t) => t.handler).sort();
  assert.deepEqual(handlers, ['guiCanhBaoBacklog', 'guiCanhBaoBacklog', 'guiNhacCapNhatDon', 'lapLichTelegram', 'nhacLaiNeuChuaCapNhat']);
  assert.deepEqual(plain(server.triggers.find((t) => t.handler === 'lapLichTelegram').daily), { hour: 3, tz: 'Asia/Ho_Chi_Minh' });

  const hook = plain(server.telegramCalls.find((c) => c.method === 'setWebhook').body);
  const appUrl = read('web/config.js').match(/apiUrl: '([^']+)'/)[1];
  assert.equal(hook.url, appUrl + '?tg=' + TG_SECRET, 'webhook = the app backend + secret');
  assert.deepEqual(hook.allowed_updates, ['message', 'callback_query']);
  const cmds = plain(server.telegramCalls.find((c) => c.method === 'setMyCommands').body);
  assert.deepEqual(cmds.commands.map((c) => c.command), ['menu', 'backlog', 'kiemkho']);
  assert.deepEqual(cmds.scope, { type: 'chat', chat_id: '-100test' });
  assert.equal(server.telegram.length, 0, 'setup sends nothing to the group');

  const off = loadServer({ raw_data: DATA, config: CONFIG }, { telegramOff: true });
  assert.throws(() => off.caiDatTelegram(), /Chưa đặt TELEGRAM_BOT_TOKEN/);
  assert.equal(off.isTelegramUpdate_({ parameter: { tg: '' } }), false);

  const info = loadServer({ raw_data: DATA, config: CONFIG }, { webhookInfo: { url: appUrl + '?tg=' + TG_SECRET, pending_update_count: 0, last_error_message: 'Wrong response' } });
  const k = plain(info.kiemTraTelegram());
  assert.deepEqual([k.status, k.webhookDung, k.dangCho, k.loiGanNhat], ['ok', true, 0, 'Wrong response']);
});