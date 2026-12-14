/**
 * MBR Bridge beta: backend on Google Apps Script + Google Sheets.
 *
 * Landing (GitHub Pages) -> ?r=click        : saves the ad click (fbclid, fbc, fbp, ua, utm)
 * Telegram bot webhook  -> POST ?r=tg&p=KEY : /start <click_id>, replies with the offer button, sends Lead to Meta
 * Partner postback      -> ?r=pb            : reg / dep -> CompleteRegistration / Purchase to Meta
 * Stats                 -> ?r=stats         : funnel by product and campaign (JSON), /stats in the bot for admins
 *
 * All settings and tokens live in Script Properties -> CONFIG (JSON), see README.
 */

var SHEETS = {
  clicks: ['ts', 'product', 'click_id', 'fbclid', 'fbc', 'fbp', 'ip', 'ua', 'utm_source', 'utm_campaign', 'utm_content', 'utm_term', 'to_bot_ts'],
  starts: ['ts', 'product', 'user_key', 'tg_id', 'click_id', 'lead_status'],
  conversions: ['ts', 'product', 'event_id', 'click_id', 'event', 'value', 'currency', 'capi_status'],
  funnel: ['product', 'campaign', 'clicks', 'to_bot', 'bot_starts', 'start_rate', 'regs', 'deps', 'dep_sum'],
  log: ['ts', 'level', 'message']
};

var EVENT_MAP = { reg: 'CompleteRegistration', dep: 'Purchase', ftd: 'Purchase' };
var ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

var DEFAULT_TEXTS = {
  bot_welcome: '<b>Your welcome bonus is ready</b>\n\nTap the button below, sign up and make your first deposit to activate it.',
  bot_button: 'Get my bonus',
  bot_remind: 'Your bonus is still waiting for you, tap the button to claim it.',
  bot_photo: '' // optional banner image URL shown with the welcome message
};

// ---------- config ----------

var _cfg = null;
function cfg() {
  if (_cfg) return _cfg;
  var raw = PropertiesService.getScriptProperties().getProperty('CONFIG');
  if (!raw) throw new Error('Script property CONFIG is missing');
  _cfg = JSON.parse(raw);
  _cfg.graph_version = _cfg.graph_version || 'v21.0';
  _cfg.admin_ids = (_cfg.admin_ids || []).map(String);
  _cfg.products = _cfg.products || {};
  // secrets can live in their own Script Properties so nobody has to edit the JSON:
  // TOKEN_<product> = bot token, CAPI_<product> = Meta CAPI token
  var props = PropertiesService.getScriptProperties();
  Object.keys(_cfg.products).forEach(function (k) {
    var p = _cfg.products[k];
    p.bot_token = p.bot_token || props.getProperty('TOKEN_' + k) || '';
    p.capi_token = p.capi_token || props.getProperty('CAPI_' + k) || '';
  });
  return _cfg;
}

function product(key) {
  var p = cfg().products[key];
  if (!p) return null;
  p.key = key;
  return p;
}

function text(p, name) {
  return (p.texts && p.texts[name]) || DEFAULT_TEXTS[name];
}

// ---------- sheets ----------

function ss() {
  return SpreadsheetApp.getActiveSpreadsheet(); // the script is bound to the Google Sheet (Extensions -> Apps Script)
}

function sheet(name) {
  var book = ss();
  var sh = book.getSheetByName(name);
  if (!sh) {
    sh = book.insertSheet(name);
    sh.appendRow(SHEETS[name]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function findRow(sh, col, value) {
  if (!value) return 0;
  var hit = sh.getRange(2, col, Math.max(sh.getLastRow() - 1, 1), 1).createTextFinder(String(value)).matchEntireCell(true).findNext();
  return hit ? hit.getRow() : 0;
}

function rowObj(sh, name, row) {
  var vals = sh.getRange(row, 1, 1, SHEETS[name].length).getValues()[0];
  var o = { _row: row };
  SHEETS[name].forEach(function (h, i) { o[h] = vals[i]; });
  return o;
}

function now() { return new Date(); }

function log(level, message) {
  try { sheet('log').appendRow([now(), level, String(message).slice(0, 500)]); } catch (e) { console.error(e); }
}

function withLock(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// ---------- http out ----------

function tg(p, method, payload) {
  if (!p.bot_token) return null;
  var r = UrlFetchApp.fetch('https://api.telegram.org/bot' + p.bot_token + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) log('error', p.key + ' telegram ' + method + ' ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
  return r;
}

function sha256(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s).trim().toLowerCase(), Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function capi(p, eventName, eventId, click, extra, tgId) {
  if (!p.pixel_id || !p.capi_token) return '';
  var ud = {};
  if (click) {
    if (click.fbc) ud.fbc = String(click.fbc);
    if (click.fbp) ud.fbp = String(click.fbp);
    if (click.ip) ud.client_ip_address = String(click.ip);
    if (click.ua) ud.client_user_agent = String(click.ua);
  }
  if (tgId) ud.external_id = [sha256('tg:' + tgId)];
  var ev = {
    event_name: eventName, event_time: Math.floor(Date.now() / 1000), event_id: eventId,
    action_source: 'website', event_source_url: p.landing_url || '', user_data: ud
  };
  if (extra) ev.custom_data = extra;
  var body = { data: [ev] };
  if (p.test_event_code) body.test_event_code = p.test_event_code;
  var r = UrlFetchApp.fetch('https://graph.facebook.com/' + cfg().graph_version + '/' + p.pixel_id + '/events?access_token=' + encodeURIComponent(p.capi_token), {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
  });
  var code = r.getResponseCode();
  if (code !== 200) log('error', p.key + ' CAPI ' + eventName + ' ' + eventId + ' ' + code + ' ' + r.getContentText().slice(0, 300));
  return code;
}

function offerLink(p, subId) {
  return String(p.offer_url).replace('{click_id}', encodeURIComponent(subId));
}

function keyboard(p, subId) {
  return { inline_keyboard: [[{ text: text(p, 'bot_button'), url: offerLink(p, subId) }]] };
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- entry points ----------

function doGet(e) {
  var q = (e && e.parameter) || {};
  try {
    if (q.r === 'click') return json(saveClick(q));
    if (q.r === 'pb') return json(postback(q));
    if (q.r === 'stats') return json(statsApi(q));
    return json({ ok: true, service: 'mbr-bridge-beta' });
  } catch (err) {
    log('error', 'doGet ' + q.r + ' ' + err);
    return json({ ok: false });
  }
}

function doPost(e) {
  var q = (e && e.parameter) || {};
  if (q.r === 'tg') {
    // Telegram must get a plain 200. ContentService answers with a 302 redirect, Telegram counts it as an error,
    // re-sends the same update and holds every later message in a queue. HtmlService answers 200 directly.
    try {
      var p = product(q.p);
      if (p && (!p.webhook_secret || q.s === p.webhook_secret)) handleUpdate(p, JSON.parse(e.postData.contents));
    } catch (err) {
      log('error', 'tg ' + q.p + ' ' + err);
    }
    return HtmlService.createHtmlOutput('ok');
  }
  try {
    if (q.r === 'pb') {
      var body = {};
      try { body = JSON.parse(e.postData.contents); } catch (x) { body = {}; }
      for (var k in body) q[k] = body[k];
      return json(postback(q));
    }
    return json({ ok: false });
  } catch (err) {
    log('error', 'doPost ' + q.r + ' ' + err);
    return json({ ok: false });
  }
}

// ---------- click from the landing ----------

function saveClick(q) {
  var p = product(q.p);
  if (!p || !ID_RE.test(q.cid || '')) return { ok: false };
  return withLock(function () {
    var sh = sheet('clicks');
    var row = findRow(sh, 3, q.cid);
    if (row) {
      // second call from the same page (button click): fill fbp/fbc if they appeared, mark "went to bot"
      var c = rowObj(sh, 'clicks', row);
      if (!c.fbp && q.fbp) sh.getRange(row, 6).setValue(q.fbp);
      if (!c.fbc && q.fbc) sh.getRange(row, 5).setValue(q.fbc);
      if (q.go === '1' && !c.to_bot_ts) sh.getRange(row, 13).setValue(now());
      return { ok: true, updated: true };
    }
    sh.appendRow([now(), p.key, q.cid, q.fbclid || '', q.fbc || '', q.fbp || '', q.ip || '', (q.ua || '').slice(0, 400),
      q.utm_source || '', q.utm_campaign || '', q.utm_content || '', q.utm_term || '', q.go === '1' ? now() : '']);
    return { ok: true };
  });
}

function getClick(cid) {
  var sh = sheet('clicks');
  var row = findRow(sh, 3, cid);
  return row ? rowObj(sh, 'clicks', row) : null;
}

// ---------- telegram ----------

function handleUpdate(p, upd) {
  var cache = CacheService.getScriptCache();
  var dupKey = 'u:' + p.key + ':' + upd.update_id;
  if (upd.update_id && cache.get(dupKey)) return; // Telegram re-sent the same update
  if (upd.update_id) cache.put(dupKey, '1', 21600);

  var msg = upd.message || {};
  var chatId = msg.chat && msg.chat.id;
  var tgId = msg.from && msg.from.id;
  var t = String(msg.text || '').trim();
  if (!chatId || !tgId) return;

  var cmd = t.charAt(0) === '/' ? t.split(/[\s@]/)[0].toLowerCase() : '';
  if (ADMIN_COMMANDS[cmd]) {
    // admin commands are silent for everyone else
    if (isAdmin(tgId)) tg(p, 'sendMessage', { chat_id: chatId, text: ADMIN_COMMANDS[cmd](p), parse_mode: 'HTML', disable_web_page_preview: true });
    return;
  }

  var userKey = p.key + ':' + tgId;
  var starts = sheet('starts');

  if (t.indexOf('/start') !== 0) {
    var r0 = findRow(starts, 3, userKey);
    var sub0 = r0 ? (rowObj(starts, 'starts', r0).click_id || ('tg' + tgId)) : ('tg' + tgId);
    tg(p, 'sendMessage', { chat_id: chatId, text: text(p, 'bot_remind'), parse_mode: 'HTML', reply_markup: keyboard(p, sub0) });
    return;
  }

  var payload = (t.split(/\s+/)[1] || '').trim();
  var res = withLock(function () {
    var row = findRow(starts, 3, userKey);
    var known = row ? rowObj(starts, 'starts', row) : null;
    var cid = '';
    if (known && known.click_id) cid = String(known.click_id);       // first ad click keeps the attribution
    else if (ID_RE.test(payload)) cid = payload;
    if (!known) { starts.appendRow([now(), p.key, userKey, String(tgId), cid, '']); row = starts.getLastRow(); }
    else if (!known.click_id && cid) starts.getRange(row, 5).setValue(cid); // organic user later came from an ad
    var leadDone = known && String(known.lead_status) === '200';
    return { row: row, cid: cid, leadDone: leadDone };
  });

  var subId = res.cid || ('tg' + tgId);
  sendWelcome(p, chatId, subId);

  if (res.cid && !res.leadDone) {
    var click = getClick(res.cid);
    if (click && click.product === p.key) {
      var code = capi(p, p.lead_event || 'Lead', 'lead_' + res.cid, click, null, tgId);
      starts.getRange(res.row, 6).setValue(code || 'no_capi');
    } else {
      starts.getRange(res.row, 6).setValue('no_click');
    }
  }
}

function sendWelcome(p, chatId, subId) {
  var photo = text(p, 'bot_photo');
  if (photo) {
    var r = tg(p, 'sendPhoto', { chat_id: chatId, photo: photo, caption: text(p, 'bot_welcome'), parse_mode: 'HTML', reply_markup: keyboard(p, subId) });
    if (r && r.getResponseCode() === 200) return;
  }
  tg(p, 'sendMessage', { chat_id: chatId, text: text(p, 'bot_welcome'), parse_mode: 'HTML', reply_markup: keyboard(p, subId) });
}

// ---------- partner postback ----------

function postback(q) {
  if (!cfg().postback_secret || q.secret !== cfg().postback_secret) return { ok: false, reason: 'forbidden' };
  var event = String(q.event || '').toLowerCase();
  if (!EVENT_MAP[event]) return { ok: false, reason: 'event must be reg or dep' };
  var click = getClick(q.sub_id);
  if (!click) return { ok: false, reason: 'unknown sub_id' };
  var p = product(click.product);
  if (!p) return { ok: false, reason: 'unknown product' };

  var eventId = event + '_' + (q.tx || q.sub_id);
  var extra = null;
  if (EVENT_MAP[event] === 'Purchase') extra = { value: parseFloat(q.amount) || 0, currency: String(q.currency || 'USD').toUpperCase() };

  var conv = sheet('conversions');
  var row = withLock(function () {
    if (findRow(conv, 3, eventId)) return 0;
    conv.appendRow([now(), p.key, eventId, String(q.sub_id), event, extra ? extra.value : '', extra ? extra.currency : '', '']);
    return conv.getLastRow();
  });
  if (!row) return { ok: true, duplicate: true };

  var starts = sheet('starts');
  var sRow = findRow(starts, 5, q.sub_id);
  var tgId = sRow ? rowObj(starts, 'starts', sRow).tg_id : '';
  var code = capi(p, EVENT_MAP[event], eventId, click, extra, tgId);
  conv.getRange(row, 8).setValue(code || 'no_capi');
  return { ok: true, capi_status: code || null };
}

// ---------- stats ----------

function funnelRows(productKey, since) {
  var clicks = sheet('clicks').getDataRange().getValues().slice(1);
  var starts = sheet('starts').getDataRange().getValues().slice(1);
  var conv = sheet('conversions').getDataRange().getValues().slice(1);
  var started = {}, byCid = {};
  starts.forEach(function (r) { if (r[4]) started[r[4]] = true; });
  conv.forEach(function (r) {
    var o = byCid[r[3]] || (byCid[r[3]] = { regs: 0, deps: 0, sum: 0 });
    if (r[4] === 'reg') o.regs++; else { o.deps++; o.sum += Number(r[5]) || 0; }
  });
  var agg = {};
  clicks.forEach(function (r) {
    if (!r[2]) return;
    if (productKey && r[1] !== productKey) return;
    if (since && !(new Date(r[0]) >= since)) return;
    var k = r[1] + '|' + (r[9] || '-');
    var a = agg[k] || (agg[k] = { product: r[1], campaign: r[9] || '-', clicks: 0, to_bot: 0, bot_starts: 0, regs: 0, deps: 0, dep_sum: 0 });
    a.clicks++;
    if (r[12]) a.to_bot++;
    if (started[r[2]]) a.bot_starts++;
    var c = byCid[r[2]];
    if (c) { a.regs += c.regs; a.deps += c.deps; a.dep_sum += c.sum; }
  });
  return Object.keys(agg).map(function (k) { return agg[k]; }).sort(function (a, b) { return b.clicks - a.clicks; });
}

function statsApi(q) {
  if (!cfg().postback_secret || q.secret !== cfg().postback_secret) return { ok: false, reason: 'forbidden' };
  return { ok: true, rows: funnelRows(q.p || '') };
}

// ---------- admin commands in the bot ----------

var ADMIN_COMMANDS = {
  '/stats': function (p) { return statsText(p.key, null); },
  '/today': function (p) { return statsText(p.key, startOfToday()); },
  '/link': function (p) { return linkText(p); },
  '/help': function (p) { return helpText(p); }
};

function isAdmin(tgId) { return cfg().admin_ids.indexOf(String(tgId)) >= 0; }

function startOfToday() { var d = new Date(); d.setHours(0, 0, 0, 0); return d; }

function esc(v) { return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function pct(a, b) { return b ? Math.round(100 * a / b) + '%' : '0%'; }

function money(n) { return '$' + Math.round(n).toLocaleString('en-US'); }

function statsText(productKey, since) {
  var rows = funnelRows(productKey, since);
  var head = '<b>MBR Bridge · ' + esc(productKey) + '</b>\n' + (since ? 'Сегодня' : 'За всё время');
  if (!rows.length) return head + '\n\nКликов пока нет. Ссылка для рекламы: /link';
  var t = { clicks: 0, to_bot: 0, bot_starts: 0, regs: 0, deps: 0, dep_sum: 0 };
  rows.forEach(function (r) { for (var k in t) t[k] += r[k]; });
  var out = [head, '',
    'Клики на лендинге: <b>' + t.clicks + '</b>',
    'Нажали кнопку: <b>' + t.to_bot + '</b> (' + pct(t.to_bot, t.clicks) + ')',
    'Запустили бота: <b>' + t.bot_starts + '</b> (' + pct(t.bot_starts, t.clicks) + ' от кликов)',
    'Реги: <b>' + t.regs + '</b> (' + pct(t.regs, t.bot_starts) + ' от старта)',
    'Депы: <b>' + t.deps + '</b> (' + pct(t.deps, t.regs) + ' от регов) · ' + money(t.dep_sum),
    '', '<b>По кампаниям</b>'];
  rows.slice(0, 10).forEach(function (r) {
    out.push(esc(r.campaign) + ': ' + r.clicks + ' кл · ' + r.bot_starts + ' бот · ' + r.regs + ' рег · ' + r.deps + ' деп · ' + money(r.dep_sum));
  });
  if (rows.length > 10) out.push('…и ещё ' + (rows.length - 10) + ', полный список в таблице');
  return out.join('\n');
}

function webAppUrl() { return cfg().web_app_url || ScriptApp.getService().getUrl(); }

function linkText(p) {
  var land = p.landing_url || '';
  var ad = land ? land + (land.indexOf('?') >= 0 ? '&' : '?') + 'utm_source=fb&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&utm_term={{adset.name}}' : '';
  var pb = webAppUrl() + '?r=pb&secret=' + encodeURIComponent(cfg().postback_secret);
  return [
    '<b>Ссылка для рекламы FB</b>',
    ad ? '<code>' + esc(ad) + '</code>' : 'В CONFIG не указан landing_url',
    'Макросы {{...}} FB подставит сам, кампании будут видны в /stats.',
    '',
    '<b>Оффер</b>',
    '<code>' + esc(p.offer_url) + '</code>',
    'Вместо {click_id} бот подставляет сабку пользователя.',
    '',
    '<b>Постбэки для партнёрки</b>',
    'Рег:',
    '<code>' + esc(pb + '&sub_id={sub}&event=reg') + '</code>',
    'Деп:',
    '<code>' + esc(pb + '&sub_id={sub}&event=dep&amount={amount}&currency={currency}&tx={tx}') + '</code>',
    'В фигурные скобки ставим макросы своей партнёрки.'
  ].join('\n');
}

function helpText(p) {
  return [
    '<b>MBR Bridge · ' + esc(p.key) + '</b>',
    '',
    '/stats  воронка за всё время',
    '/today  воронка за сегодня',
    '/link  ссылка для рекламы и постбэки',
    '/help  эта подсказка',
    '',
    'Все данные в Google таблице, вкладка Dashboard.'
  ].join('\n');
}

/** Rewrites the "funnel" sheet. Run by a time trigger every 15 minutes (see setup). */
function refreshFunnel() {
  var sh = sheet('funnel');
  var rows = funnelRows('');
  sh.getRange(2, 1, Math.max(sh.getLastRow(), 2), SHEETS.funnel.length).clearContent();
  if (!rows.length) return;
  sh.getRange(2, 1, rows.length, SHEETS.funnel.length).setValues(rows.map(function (r) {
    return [r.product, r.campaign, r.clicks, r.to_bot, r.bot_starts, r.clicks ? r.bot_starts / r.clicks : 0, r.regs, r.deps, r.dep_sum];
  }));
}

// ---------- one-time setup (run from the editor) ----------

/** Creates the sheets and the 15-minute funnel trigger. */
function setup() {
  Object.keys(SHEETS).forEach(sheet);
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'refreshFunnel') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('refreshFunnel').timeBased().everyMinutes(15).create();
  Logger.log('sheets and trigger ready');
}

/** Points every product bot to this web app and sets the bot profile. Run after each new deployment. */
function setWebhooks() {
  var base = cfg().web_app_url || ScriptApp.getService().getUrl();
  Object.keys(cfg().products).forEach(function (key) {
    var p = product(key);
    var url = base + '?r=tg&p=' + encodeURIComponent(key) + (p.webhook_secret ? '&s=' + encodeURIComponent(p.webhook_secret) : '');
    var r = tg(p, 'setWebhook', { url: url, allowed_updates: ['message'], drop_pending_updates: true });
    tg(p, 'setMyCommands', { commands: [{ command: 'start', description: 'Get the bonus' }] });
    cfg().admin_ids.forEach(function (id) { // admins see their own menu
      tg(p, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(id) }, commands: [
        { command: 'stats', description: 'Воронка за всё время' }, { command: 'today', description: 'Воронка за сегодня' },
        { command: 'link', description: 'Ссылка для рекламы и постбэки' }, { command: 'help', description: 'Команды' }] });
    });
    Logger.log(key + ': ' + (r ? r.getContentText() : 'no token'));
  });
}

/** Shows Telegram's view of each webhook: last error, pending updates. */
function checkWebhooks() {
  Object.keys(cfg().products).forEach(function (key) {
    var p = product(key);
    var r = tg(p, 'getWebhookInfo', {});
    Logger.log(key + ': ' + (r ? r.getContentText().replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot***') : 'no token'));
  });
}
