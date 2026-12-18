/**
 * MBR Bridge beta: backend on Google Apps Script + Google Sheets.
 *
 * Landing (GitHub Pages) -> ?r=click        : saves the ad click (fbclid, fbc, fbp, ua, utm)
 * Telegram bot webhook  -> POST ?r=tg&p=KEY : /start <click_id>, replies with the offer button, sends Lead to Meta
 * Partner postback      -> ?r=pb            : reg / dep -> CompleteRegistration / Purchase to Meta
 * Stats                 -> ?r=stats         : funnel by product and campaign (JSON), /stats in the bot for admins
 * Channel mode          -> ?r=join          : saves the click + returns a personal invite link to the brand's channel;
 *                          the bot (admin of the channel) sees who joined by which link and sends Subscribe to Meta
 *
 * All settings and tokens live in Script Properties -> CONFIG (JSON), see README.
 */

// New columns are only ever added at the end, so old rows and dashboard formulas keep working.
var SHEETS = {
  clicks: ['ts', 'product', 'click_id', 'fbclid', 'fbc', 'fbp', 'ip', 'ua', 'utm_source', 'utm_campaign', 'utm_content', 'utm_term', 'to_bot_ts', 'invite_link'],
  starts: ['ts', 'product', 'user_key', 'tg_id', 'click_id', 'lead_status', 'reminders', 'last_remind_ts', 'blocked', 'lead_tries'],
  conversions: ['ts', 'product', 'event_id', 'click_id', 'event', 'value', 'currency', 'capi_status', 'tries', 'event_time'],
  funnel: ['product', 'campaign', 'clicks', 'to_bot', 'bot_starts', 'start_rate', 'regs', 'deps', 'dep_sum', 'ftds', 'subs', 'unsubs', 'kind'],
  // one row per day and product, for the charts on the Dashboard. Subs here are joins from ads, organic ones are separate.
  daily: ['date', 'product', 'kind', 'clicks', 'taps', 'subs', 'unsubs', 'organic_subs', 'bot_starts', 'regs', 'deps', 'dep_sum'],
  joins: ['ts', 'product', 'user_key', 'tg_id', 'click_id', 'via', 'capi_status', 'left_ts', 'tries'],
  log: ['ts', 'level', 'message']
};

// What goes to Meta for each postback type. Override per product with "events" in CONFIG.
// ftd sends two events: Purchase (so ROAS counts every deposit) and FirstDeposit (a clean event to optimise on).
var DEFAULT_EVENTS = { reg: ['CompleteRegistration'], ftd: ['Purchase', 'FirstDeposit'], dep: ['Purchase'] };
var POSTBACK_TYPES = { reg: 1, ftd: 1, dep: 1 };
var ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
var MAX_TRIES = 4;               // CAPI attempts per event (first send + retries from the 15-minute job)
var MAX_EVENT_AGE = 7 * 86400;   // Meta rejects events older than 7 days
var REMINDERS_PER_RUN = 150;
var LATE_REMINDER_MS = 6 * 3600000; // a reminder more than 6 hours late is skipped

var DEFAULT_TEXTS = {
  bot_welcome: '<b>Your welcome bonus is ready</b>\n\nTap the button below, sign up and make your first deposit to activate it.',
  bot_button: 'Get my bonus',
  bot_remind: 'Your bonus is still waiting for you, tap the button to claim it.',
  bot_remind_1: '',   // first follow-up for people who opened the bot but did not sign up (falls back to bot_remind)
  bot_remind_2: '',   // second follow-up
  bot_photo: '',      // optional banner image URL shown with the welcome message
  join_dm: '',        // channel "request" mode: optional message the bot sends right after approving the join
  dm_button: ''       // its button text (the button links to dm_button_url)
};

// Hours after /start when people who still have no registration get a reminder. [] turns reminders off.
var DEFAULT_REMINDERS = [3, 24];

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
  // token_from / capi_from = take the secret of another product (several channels on one bot or one pixel)
  // CHID_<product> = channel id the script looked up itself from channel_url (see resolveChannel)
  Object.keys(_cfg.products).forEach(function (k) {
    var p = _cfg.products[k];
    p.bot_token = p.bot_token || props.getProperty('TOKEN_' + k) || (p.token_from ? props.getProperty('TOKEN_' + p.token_from) : '') || '';
    p.capi_token = p.capi_token || props.getProperty('CAPI_' + k) || (p.capi_from ? props.getProperty('CAPI_' + p.capi_from) : '') || '';
    if (p.mode === 'channel' && !p.channel_id) p.channel_id = props.getProperty('CHID_' + k) || '';
  });
  Object.keys(_cfg.products).forEach(function (k) { // a token written in one product block is shared by token_from
    var p = _cfg.products[k];
    if (!p.bot_token && p.token_from && _cfg.products[p.token_from]) p.bot_token = _cfg.products[p.token_from].bot_token || '';
    if (!p.capi_token && p.capi_from && _cfg.products[p.capi_from]) p.capi_token = _cfg.products[p.capi_from].capi_token || '';
  });
  return _cfg;
}

/** Products served by the same Telegram bot (one bot can be admin of several channels). */
function siblings(p) {
  return Object.keys(cfg().products).map(product).filter(function (x) { return p.bot_token && x.bot_token === p.bot_token; });
}

/** The product whose key goes into the bot's webhook: a product where people talk to the bot, if there is one. */
function primaryOf(p) {
  var s = siblings(p);
  if (!s.length) return p;
  return s.filter(function (x) { return !isChannel(x) || joinMode(x) === 'bot'; })[0] || s[0];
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

function eventNames(p, type) {
  var e = p.events && p.events[type] !== undefined ? p.events[type] : DEFAULT_EVENTS[type];
  return e ? [].concat(e).filter(Boolean) : [];
}

function reminderHours(p) {
  return (p.reminders !== undefined ? p.reminders : DEFAULT_REMINDERS).map(Number).filter(function (h) { return h > 0; });
}

// ---------- sheets ----------

function ss() {
  return SpreadsheetApp.getActiveSpreadsheet(); // the script is bound to the Google Sheet (Extensions -> Apps Script)
}

var _headersChecked = {};
function sheet(name) {
  var book = ss();
  var sh = book.getSheetByName(name);
  if (!sh) {
    sh = book.insertSheet(name);
    sh.appendRow(SHEETS[name]);
    sh.setFrozenRows(1);
  } else if (!_headersChecked[name]) {
    // an older version of the script made this sheet: add the new column names at the end.
    // Checked once per 6 hours, not on every click: each read of the sheet costs time when many people click at once.
    var cache = CacheService.getScriptCache(), ck = 'hdr_' + name + '_' + SHEETS[name].length;
    if (!cache.get(ck)) {
      var head = sh.getRange(1, 1, 1, SHEETS[name].length).getValues()[0];
      if (String(head[SHEETS[name].length - 1]) !== SHEETS[name][SHEETS[name].length - 1]) sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]);
      cache.put(ck, '1', 21600);
    }
  }
  _headersChecked[name] = true;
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
  if (r.getResponseCode() !== 200) {
    // the same error on every click (say the bot lost its admin rights) is written once per 10 minutes, not thousands of times
    var cache = CacheService.getScriptCache(), ck = 'err_' + p.key + '_' + method + '_' + r.getResponseCode();
    // 429 on invite links is the normal pace limit while the pool refills: it waits and retries, nothing to fix
    if (r.getResponseCode() === 429 && method === 'createChatInviteLink') return r;
    if (!cache.get(ck)) {
      cache.put(ck, '1', 600);
      log('error', p.key + ' telegram ' + method + ' ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
    }
  }
  return r;
}

function sha256(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s).trim().toLowerCase(), Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function capi(p, eventName, eventId, click, extra, tgId, eventTime) {
  if (!p.pixel_id || !p.capi_token) return '';
  var ud = {};
  if (click) {
    if (click.fbc) ud.fbc = String(click.fbc);
    if (click.fbp) ud.fbp = String(click.fbp);
    if (click.ip) ud.client_ip_address = String(click.ip);
    if (click.ua) ud.client_user_agent = String(click.ua);
  }
  if (tgId) ud.external_id = [sha256('tg:' + tgId)];
  if (!ud.fbc && !ud.fbp && !ud.external_id) return 'no_user';
  // with a landing click the event is a website event; a user who found the bot on their own converts in "chat"
  var web = !!(click && click.ua);
  var ev = {
    event_name: eventName, event_time: eventTime || Math.floor(Date.now() / 1000), event_id: eventId,
    action_source: web ? 'website' : 'chat', user_data: ud
  };
  if (web) ev.event_source_url = p.landing_url || '';
  if (extra) ev.custom_data = extra;
  var body = { data: [ev] };
  if (p.test_event_code) body.test_event_code = p.test_event_code;
  var r;
  try {
    r = UrlFetchApp.fetch('https://graph.facebook.com/' + cfg().graph_version + '/' + p.pixel_id + '/events?access_token=' + encodeURIComponent(p.capi_token), {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
    });
  } catch (err) {
    log('error', p.key + ' CAPI ' + eventName + ' ' + eventId + ' network ' + err);
    return 'net_error';
  }
  var code = r.getResponseCode();
  if (code !== 200) {
    log('error', p.key + ' CAPI ' + eventName + ' ' + eventId + ' ' + code + ' ' + r.getContentText().slice(0, 300));
    var why = '';
    try { why = JSON.parse(r.getContentText()).error.message || ''; } catch (e) { why = ''; }
    alertOwner(p, 'capi_' + p.key, '🔴 <b>' + esc(p.key) + '</b>\nFB не принял событие ' + esc(eventName) + ' (код ' + code + ')' + (why ? ': ' + esc(why.slice(0, 200)) : '') + '\nПроверь пиксель и токен Conversions API. События повторятся сами, когда починим.');
  }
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
    if (q.r === 'join') return json(joinLink(q));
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

/**
 * One row per click id. A new click is parked in a fast buffer (one Script Property per click) instead of the sheet:
 * the visitor gets the answer in a fraction of a second even when many click at once, and the sheet is written
 * in one batch every minute by flushClicks. Later calls from the same page (button tap) update the parked click,
 * or the sheet row if it was already written. Everything else reads clicks through getClick, which sees both.
 */
var BUF = 'c_';
var BUF_MAX_FLUSH = 300;

function clickRow(p, q, inviteLink) {
  return [Date.now(), p.key, q.cid, q.fbclid || '', q.fbc || '', q.fbp || '', q.ip || '', (q.ua || '').slice(0, 400),
    q.utm_source || '', q.utm_campaign || '', q.utm_content || '', q.utm_term || '', q.go === '1' ? Date.now() : '', inviteLink || ''];
}

function sheetRow(a) {
  var r = a.slice();
  r[0] = new Date(r[0]);
  if (r[12]) r[12] = new Date(r[12]);
  return r;
}

function saveClick(q, inviteLink) {
  var p = product(q.p);
  if (!p || !ID_RE.test(q.cid || '')) return { ok: false };
  var cache = CacheService.getScriptCache();
  var props = PropertiesService.getScriptProperties();
  var mark = 'clk_' + q.cid, bkey = BUF + q.cid;
  // the page's first call is a brand new click id: one property of its own, no lock, so visitors never queue here
  if (q.go !== '1' && !cache.get(mark) && !props.getProperty(bkey)) {
    try {
      props.setProperty(bkey, JSON.stringify(clickRow(p, q, inviteLink)));
      cache.put(mark, '1', 21600);
      return { ok: true };
    } catch (e) { /* buffer full: the locked path below writes it to the sheet */ }
  }
  return withLock(function () {
    var buf = props.getProperty(bkey);
    if (buf) {
      var a = JSON.parse(buf);
      if (!a[4] && q.fbc) a[4] = q.fbc;
      if (!a[5] && q.fbp) a[5] = q.fbp;
      if (!a[6] && q.ip) a[6] = q.ip;
      if (q.go === '1' && !a[12]) a[12] = Date.now();
      if (inviteLink && !a[13]) a[13] = inviteLink;
      props.setProperty(bkey, JSON.stringify(a));
      return { ok: true, updated: true };
    }
    // already written to the sheet (or the cache forgot): find the row; a first call from the page is always new
    if (cache.get(mark) || q.go === '1') {
      var sh = sheet('clicks');
      var row = findRow(sh, 3, q.cid);
      if (row) {
        var c = rowObj(sh, 'clicks', row);
        if (!c.fbp && q.fbp) sh.getRange(row, 6).setValue(q.fbp);
        if (!c.fbc && q.fbc) sh.getRange(row, 5).setValue(q.fbc);
        if (!c.ip && q.ip) sh.getRange(row, 7).setValue(q.ip);
        if (q.go === '1' && !c.to_bot_ts) sh.getRange(row, 13).setValue(now());
        if (inviteLink && !c.invite_link) sh.getRange(row, 14).setValue(inviteLink);
        return { ok: true, updated: true };
      }
    }
    var fresh = clickRow(p, q, inviteLink);
    try {
      props.setProperty(bkey, JSON.stringify(fresh));
    } catch (e) { // buffer full (flush stopped?): straight to the sheet, nothing is lost
      sheet('clicks').appendRow(sheetRow(fresh));
    }
    cache.put(mark, '1', 21600);
    return { ok: true };
  });
}

/** Writes parked clicks to the sheet in one batch. Time trigger every minute (setup) and before every funnel refresh. */
function flushClicks() {
  var props = PropertiesService.getScriptProperties();
  return withLock(function () {
    var all = props.getProperties();
    var keys = Object.keys(all).filter(function (k) { return k.indexOf(BUF) === 0; });
    if (!keys.length) return 0;
    if (keys.length > 1500) alertOwner(primaryAny(), 'backlog', '⚠️ В очереди на запись ' + keys.length + ' кликов. Таблица не успевает, статистика отстаёт. Напиши, посмотрим нагрузку.');
    var bad = [], rows = [];
    keys.forEach(function (k) {
      var a = null;
      try { a = JSON.parse(all[k]); } catch (e) { a = null; }
      if (a && a.length === SHEETS.clicks.length) rows.push(a); else bad.push(k);
    });
    rows = rows.sort(function (x, y) { return x[0] - y[0]; }).slice(0, BUF_MAX_FLUSH);
    if (rows.length) {
      var sh = sheet('clicks');
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, SHEETS.clicks.length).setValues(rows.map(sheetRow));
    }
    rows.forEach(function (a) { props.deleteProperty(BUF + a[2]); });
    bad.forEach(function (k) { props.deleteProperty(k); });
    return rows.length;
  });
}

// ---------- channel mode: personal invite links ----------

function isChannel(p) { return p && p.mode === 'channel'; }
function joinMode(p) { return (p && p.join) || 'link'; }

/**
 * Landing asks for the visitor's own invite link to the channel. One link per click:
 * "link" mode = joins at once (member_limit 1, so a shared link works for one person only),
 * "request" mode = a join request the bot approves at once (it then knows the user before they are in).
 * The link's name is the click id, so the join is tied to the ad click.
 */
/** "@name" from channel_url like https://t.me/name, so the channel id does not have to be looked up by hand. */
function channelHandle(p) {
  var m = String(p.channel_url || '').match(/t\.me\/([A-Za-z0-9_]{4,})\/?$/);
  return m ? '@' + m[1] : '';
}

/** Finds the numeric channel id by its public @name once and keeps it in Script Properties (CHID_<product>). */
function resolveChannel(p) {
  if (!isChannel(p) || p.channel_id) return p && p.channel_id;
  var handle = channelHandle(p);
  if (!handle || !p.bot_token) return '';
  var r = tg(p, 'getChat', { chat_id: handle });
  var id = '';
  try { id = r && r.getResponseCode() === 200 ? String(JSON.parse(r.getContentText()).result.id) : ''; } catch (e) { id = ''; }
  if (id) {
    p.channel_id = id;
    PropertiesService.getScriptProperties().setProperty('CHID_' + p.key, id);
  }
  return id;
}

function joinLink(q) {
  var p = product(q.p);
  if (!isChannel(p) || joinMode(p) === 'bot') return { ok: false, reason: 'not a channel product' };
  if (!ID_RE.test(q.cid || '')) return { ok: false };
  // the link is made first and outside the lock, so many visitors at once do not wait for each other on Telegram
  var cache = CacheService.getScriptCache();
  var link = cache.get('inv_' + q.cid) || '';
  if (!link) {
    if (!p.channel_id) resolveChannel(p);
    if (p.channel_id) {
      // a ready link from the pool: no Telegram call while the visitor waits, and no Telegram rate limit at peaks
      link = popPoolLink(p);
      if (!link) link = newInviteLink(p, String(q.cid).slice(0, 32)); // pool empty: make one now, named by the click id
      if (!link && wasWorking(p)) alertOwner(p, 'nolink_' + p.key, '🔴 <b>' + esc(p.key) + '</b>\nЗапас ссылок пуст и новые не создаются. Люди уходят в публичный канал, подписки не привязываются к рекламе. Проверь /check.');
      if (link) {
        cache.put('inv_' + q.cid, link, 21600);
        cache.put('lnk_' + link, q.cid, 21600);
      }
    } else {
      log('error', p.key + ' channel id unknown, check channel_url and that the bot is in the channel');
    }
  }
  var saved = saveClick(q, link);
  if (!saved.ok) return saved;
  if (!link) return { ok: false, reason: p.channel_id ? 'invite link failed' : 'channel id unknown', fallback: p.channel_url || '' };
  return { ok: true, link: link };
}

// ---------- pool of ready invite links ----------
// Telegram allows only a burst of about a dozen createChatInviteLink calls, then answers 429 for a few seconds.
// So links are made ahead of time by the 1-minute job (refillPools) and a click only takes one from the pool.
// Pool links are named p_<random>; which click took a link is kept in the cache and in the clicks sheet (invite_link).

var POOL_SIZE = 80;                 // links kept ready per channel, override with "link_pool" in CONFIG
var POOL_LINK_DAYS = 6;             // a link lives 7 days, older pool links are dropped and replaced
var POOL_REFILL_MS = 45000;         // time the 1-minute job may spend making links
var POOL_NAME_RE = /^p_[0-9a-f]{12}$/; // click ids from the page are 16 characters, so they never look like this

function poolKey(p) { return 'pool_' + p.key; }
function poolSize(p) { return p.link_pool !== undefined ? Number(p.link_pool) : POOL_SIZE; }

function newInviteLink(p, name, retry) {
  var payload = { chat_id: p.channel_id, name: name, expire_date: Math.floor(Date.now() / 1000) + 7 * 86400 };
  if (joinMode(p) === 'request') payload.creates_join_request = true; else payload.member_limit = 1;
  var r = tg(p, 'createChatInviteLink', payload);
  if (!r) return '';
  var body = {};
  try { body = JSON.parse(r.getContentText()); } catch (e) { body = {}; }
  if (r.getResponseCode() === 200 && body.result) return body.result.invite_link || '';
  if (retry && r.getResponseCode() === 429) return { wait: ((body.parameters && body.parameters.retry_after) || 3) * 1000 };
  return '';
}

function readPool(props, p) {
  try { return JSON.parse(props.getProperty(poolKey(p)) || '[]'); } catch (e) { return []; }
}

/** Takes the oldest fresh link from the channel's pool. Short lock: only a read and a write of one property. */
function popPoolLink(p) {
  if (!poolSize(p)) return '';
  var props = PropertiesService.getScriptProperties();
  return withLock(function () {
    var pool = readPool(props, p), fresh = Date.now() - POOL_LINK_DAYS * 86400000, link = '';
    var n = pool.length;
    while (pool.length && !link) { var e = pool.shift(); if (e.t > fresh) link = e.l; }
    if (pool.length !== n) props.setProperty(poolKey(p), JSON.stringify(pool));
    return link;
  });
}

/** 1-minute job: tops every channel's pool up to its size, waiting out Telegram's rate limit when it hits it. */
function refillPools() {
  var t0 = Date.now(), made = 0;
  var props = PropertiesService.getScriptProperties();
  Object.keys(cfg().products).forEach(function (k) {
    var p = product(k);
    if (!isChannel(p) || joinMode(p) === 'bot' || !poolSize(p)) return;
    if (!p.channel_id) resolveChannel(p);
    if (!p.channel_id || !p.bot_token) return;
    var have = readPool(props, p).length, fresh = [];
    while (have + fresh.length < poolSize(p) && Date.now() - t0 < POOL_REFILL_MS) {
      var name = 'p_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
      var res = newInviteLink(p, name, true);
      if (res && res.wait) { Utilities.sleep(Math.min(res.wait, 15000)); continue; }
      if (!res) { // bot is not admin or the channel is gone: /check shows why
        if (wasWorking(p)) alertOwner(p, 'links_' + p.key, '🔴 <b>' + esc(p.key) + '</b>\nЛичные ссылки перестали создаваться (бот потерял права в канале?). Запас: ' + have + '. Когда он кончится, подписки перестанут привязываться к рекламе. Проверь /check.');
        break;
      }
      markWorking(p);
      fresh.push({ l: res, t: Date.now() });
      if (fresh.length % 10 === 0) { addToPool(props, p, fresh); have += fresh.length; made += fresh.length; fresh = []; }
    }
    if (fresh.length) { addToPool(props, p, fresh); made += fresh.length; }
  });
  return made;
}

function addToPool(props, p, links) {
  withLock(function () {
    var fresh = Date.now() - POOL_LINK_DAYS * 86400000;
    var pool = readPool(props, p).filter(function (e) { return e.t > fresh; }).concat(links);
    props.setProperty(poolKey(p), JSON.stringify(pool));
  });
}

/** Which click took a pool link: cache first, then parked clicks, then the clicks sheet (column invite_link). */
function clickByLink(url) {
  if (!url) return '';
  var hit = CacheService.getScriptCache().get('lnk_' + url);
  if (hit) return hit;
  var all = PropertiesService.getScriptProperties().getProperties();
  for (var k in all) if (k.indexOf(BUF) === 0 && all[k].indexOf(url) >= 0) return k.slice(BUF.length);
  var sh = sheet('clicks');
  var row = findRow(sh, 14, url);
  return row ? String(rowObj(sh, 'clicks', row).click_id || '') : '';
}

/** Any product with a bot token: used to send alerts that are not about one channel. */
function primaryAny() {
  var ks = Object.keys(cfg().products);
  for (var i = 0; i < ks.length; i++) { var p = product(ks[i]); if (p.bot_token) return p; }
  return product(ks[0]);
}

/** One minute job: parked clicks to the sheet, then fresh invite links into the pools. */
function everyMinute() {
  [flushClicks, refillPools].forEach(function (fn) {
    try { fn(); } catch (err) {
      log('error', 'job ' + fn.name + ' ' + err);
      alertOwner(primaryAny(), 'job_' + fn.name, '⚠️ Минутная задача ' + fn.name + ' упала: ' + esc(String(err).slice(0, 200)));
    }
  });
}

// ---------- alerts to the owner in Telegram ----------
// Sent by the bot to "alert_ids" from CONFIG (default: the first admin id). Each kind of alert at most once per hour,
// so a broken channel does not turn into a stream of messages.

function alertIds() {
  var c = cfg();
  var ids = c.alert_ids && c.alert_ids.length ? c.alert_ids : c.admin_ids.slice(0, 1);
  return ids.map(String);
}

function alertOwner(p, kind, text, ttl) {
  try {
    var cache = CacheService.getScriptCache();
    var ck = 'alert_' + kind;
    if (ttl !== 0 && cache.get(ck)) return false;
    if (ttl !== 0) cache.put(ck, '1', ttl || 3600);
    alertIds().forEach(function (id) {
      tg(p, 'sendMessage', { chat_id: Number(id), text: text, parse_mode: 'HTML', disable_web_page_preview: true });
    });
    return true;
  } catch (e) { return false; }
}

/**
 * Telegram tells the bot when its own role in a channel changes: added as admin, rights changed, removed.
 * The owner hears about it at once: "can launch" when the client adds the bot, "traffic is not counted" when it is removed.
 */
function handleMyChatMember(hookProduct, u) {
  var chat = u.chat || {};
  if (chat.type && chat.type !== 'channel' && chat.type !== 'supergroup') return;
  var m = u.new_chat_member || {};
  var p = productByChat(chat.id);
  if (!p && chat.username) { // channel known only by its @name so far: remember its id
    var ps = cfg().products;
    for (var k in ps) {
      var x = product(k);
      if (isChannel(x) && !x.channel_id && channelHandle(x).toLowerCase() === '@' + String(chat.username).toLowerCase()) {
        x.channel_id = String(chat.id);
        PropertiesService.getScriptProperties().setProperty('CHID_' + k, String(chat.id));
        p = x; break;
      }
    }
  }
  var title = esc(chat.title || chat.username || chat.id);
  if (!p) {
    if (m.status === 'administrator') alertOwner(hookProduct, 'unknown_' + chat.id, '❔ Бота добавили админом в канал «' + title + '» (id ' + chat.id + '), которого нет в настройках.', 0);
    return;
  }
  var name = '<b>' + esc(p.key) + '</b> · ' + title;
  if (m.status === 'administrator' || m.status === 'creator') {
    if (m.status === 'administrator' && !m.can_invite_users) {
      alertOwner(p, 'rights_' + p.key, '⚠️ ' + name + '\nБот админ, но без права «Добавление подписчиков» (Add Subscribers). Личные ссылки не создаются, подписки не привязываются к рекламе.', 0);
      return;
    }
    var made = joinMode(p) === 'bot' ? 'skip' : newInviteLink(p, 'p_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12));
    if (made && made !== 'skip' && poolSize(p)) addToPool(PropertiesService.getScriptProperties(), p, [{ l: made, t: Date.now() }]);
    if (made) markWorking(p);
    alertOwner(p, 'rights_' + p.key, made
      ? '✅ ' + name + '\nБот админ канала, личные ссылки создаются. Запас ссылок наберётся за пару минут. /check покажет остальное.'
      : '⚠️ ' + name + '\nБот админ, право есть, но ссылка не создалась. Посмотри /check и вкладку log.', 0);
    return;
  }
  alertOwner(p, 'rights_' + p.key, '🔴 ' + name + '\nБота убрали из админов канала. Подписки с рекламы не считаются и в FB не уходят, люди попадают в канал по обычной ссылке.', 0);
}

/** Remembers that the channel worked at least once, so later failures are worth an alert (a channel never set up is not). */
function markWorking(p) {
  var cache = CacheService.getScriptCache();
  if (cache.get('okc_' + p.key)) return;
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('OK_' + p.key)) props.setProperty('OK_' + p.key, '1');
  cache.put('okc_' + p.key, '1', 21600);
}

function wasWorking(p) {
  return !!(CacheService.getScriptCache().get('okc_' + p.key) || PropertiesService.getScriptProperties().getProperty('OK_' + p.key));
}

function productByChat(chatId) {
  var ps = cfg().products;
  for (var k in ps) if (String(ps[k].channel_id) === String(chatId)) return product(k);
  return null;
}

var IN_STATUSES = { member: 1, administrator: 1, creator: 1 };
function isIn(m) { return !!m && (IN_STATUSES[m.status] || (m.status === 'restricted' && m.is_member)); }

/** Joined by one of our links (pool link or one named by the click id), or by any way after opening the bot ("bot" mode / organic).
 *  The channel's own invite links (made by its admins, e.g. "promo_1") are not ads: counted as organic, the link name is kept in via. */
function clickForJoin(p, link, tgId) {
  var via = joinMode(p) === 'request' ? 'request' : 'link';
  var name = link && link.name ? String(link.name) : '';
  if (name && POOL_NAME_RE.test(name)) { var pc = clickByLink(link.invite_link); if (pc) return { cid: pc, via: via }; }
  else if (name && ID_RE.test(name)) { var c = getClick(name); if (c && String(c.product) === p.key) return { cid: name, via: via }; }
  var starts = sheet('starts');
  var row = findRow(starts, 3, p.key + ':' + tgId);
  var cid = row ? String(rowObj(starts, 'starts', row).click_id || '') : '';
  if (cid) return { cid: cid, via: 'bot' };
  return { cid: '', via: name ? 'other link: ' + name.slice(0, 40) : (link && link.invite_link ? 'other link' : 'organic') };
}

/** One subscriber = one Subscribe to Meta, however many times they leave and come back. */
function recordJoin(p, tgId, cid, via) {
  var joins = sheet('joins');
  var userKey = p.key + ':' + tgId;
  var res = withLock(function () {
    var row = findRow(joins, 3, userKey);
    if (row) {
      var j = rowObj(joins, 'joins', row);
      if (j.left_ts) joins.getRange(row, 8).setValue(''); // came back: counted as subscribed again, no second event
      return null;
    }
    joins.appendRow([now(), p.key, userKey, String(tgId), cid || '', via, '', '', 1]);
    return { row: joins.getLastRow() };
  });
  if (!res) return null;
  var click = cid ? getClick(cid) : null;
  var status = 'no_click';
  if (click && click.product === p.key) status = capi(p, p.subscribe_event || 'Subscribe', 'sub_' + p.key + '_' + tgId, click, null, tgId) || 'no_capi';
  joins.getRange(res.row, 7).setValue(status);
  return status;
}

function recordLeave(p, tgId) {
  var joins = sheet('joins');
  var row = findRow(joins, 3, p.key + ':' + tgId);
  if (row) joins.getRange(row, 8).setValue(now());
}

function handleJoinRequest(r) {
  var p = productByChat(r.chat && r.chat.id);
  if (!p || !r.from) return;
  tg(p, 'approveChatJoinRequest', { chat_id: r.chat.id, user_id: r.from.id });
  var j = clickForJoin(p, r.invite_link, r.from.id);
  recordJoin(p, r.from.id, j.cid, j.via);
  // the personal link did its job: nobody else can use it
  if (r.invite_link && r.invite_link.invite_link && j.via === 'request') tg(p, 'revokeChatInviteLink', { chat_id: r.chat.id, invite_link: r.invite_link.invite_link });
  // within 5 minutes of a join request the bot may write to the person: optional welcome with a button
  var dm = text(p, 'join_dm');
  if (dm && r.user_chat_id) {
    var m = { chat_id: r.user_chat_id, text: dm, parse_mode: 'HTML' };
    if (p.dm_button_url) m.reply_markup = { inline_keyboard: [[{ text: text(p, 'dm_button') || 'Open', url: String(p.dm_button_url).replace('{click_id}', encodeURIComponent(j.cid || ('tg' + r.from.id))) }]] };
    tg(p, 'sendMessage', m);
  }
}

function handleChatMember(u) {
  var p = productByChat(u.chat && u.chat.id);
  var user = u.new_chat_member && u.new_chat_member.user;
  if (!p || !user || user.is_bot) return;
  var was = isIn(u.old_chat_member), now_ = isIn(u.new_chat_member);
  if (!was && now_) {
    var j = clickForJoin(p, u.invite_link, user.id);
    recordJoin(p, user.id, j.cid, j.via);
  } else if (was && !now_) {
    recordLeave(p, user.id);
  }
}

function getClick(cid) {
  var buf = cid ? PropertiesService.getScriptProperties().getProperty(BUF + cid) : null;
  if (buf) {
    var a = sheetRow(JSON.parse(buf)), o = { _row: 0 };
    SHEETS.clicks.forEach(function (h, i) { o[h] = a[i]; });
    return o;
  }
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

  if (upd.chat_join_request) return handleJoinRequest(upd.chat_join_request);
  if (upd.chat_member) return handleChatMember(upd.chat_member);
  if (upd.my_chat_member) return handleMyChatMember(p, upd.my_chat_member);

  var msg = upd.message || {};
  var chatId = msg.chat && msg.chat.id;
  var tgId = msg.from && msg.from.id;
  var t = String(msg.text || '').trim();
  if (!chatId || !tgId) return;

  var cmd = t.charAt(0) === '/' ? t.split(/[\s@]/)[0].toLowerCase() : '';
  if (ADMIN_COMMANDS[cmd]) {
    // admin commands are silent for everyone else; a bot shared by several channels answers for all of them
    if (isAdmin(tgId)) {
      var family = cmd === '/help' ? [p] : siblings(p);
      if (!family.length) family = [p];
      var parts = cmd === '/check' ? [checkText(family)] : family.map(function (x) { return ADMIN_COMMANDS[cmd](x); });
      parts.forEach(function (part) {
        tg(p, 'sendMessage', { chat_id: chatId, text: part, parse_mode: 'HTML', disable_web_page_preview: true });
      });
    }
    return;
  }
  // a bot that only watches channels (link / request mode) does not talk to people
  if (isChannel(p) && joinMode(p) !== 'bot') {
    var talker = primaryOf(p);
    if (isChannel(talker) && joinMode(talker) !== 'bot') return;
    p = talker;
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
      starts.getRange(res.row, 10).setValue(1);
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

/**
 * Finds who a sub id belongs to: an ad click id, or "tg<telegram id>" for people who opened the bot without an ad.
 * Returns { product, click, tgId } or null.
 */
function resolveSub(sub) {
  sub = String(sub || '');
  if (!sub) return null;
  var starts = sheet('starts');
  var click = getClick(sub);
  if (click) {
    var sRow = findRow(starts, 5, sub);
    return { product: click.product, click: click, tgId: sRow ? rowObj(starts, 'starts', sRow).tg_id : '' };
  }
  var m = /^tg(\d{3,15})$/.exec(sub);
  if (!m) return null;
  var row = findRow(starts, 4, m[1]);
  if (!row) return null;
  var s = rowObj(starts, 'starts', row);
  return { product: s.product, click: null, tgId: s.tg_id };
}

/** Partner timestamp (unix seconds or ms) if it is sane, otherwise now. */
function eventTime(ts) {
  var nowSec = Math.floor(Date.now() / 1000);
  var t = Number(ts);
  if (!t) return nowSec;
  if (t > 1e12) t = Math.floor(t / 1000);
  return t <= nowSec + 60 && nowSec - t < MAX_EVENT_AGE ? Math.min(t, nowSec) : nowSec;
}

/** Sends every Meta event of one conversion row. Returns the worst status (200 only if all went through). */
function sendConversion(p, type, baseId, who, value, currency, when) {
  var names = eventNames(p, type);
  if (!names.length) return 'skipped';
  var extra = type === 'reg' ? null : { value: value, currency: currency };
  var status = 200;
  names.forEach(function (name, i) {
    var code = capi(p, name, i ? baseId + '_' + name : baseId, who.click, extra, who.tgId, when);
    if (code !== 200 && status === 200) status = code || 'no_capi';
  });
  return status;
}

function postback(q) {
  if (!cfg().postback_secret || q.secret !== cfg().postback_secret) return { ok: false, reason: 'forbidden' };
  var type = String(q.event || '').toLowerCase();
  if (!POSTBACK_TYPES[type]) return { ok: false, reason: 'event must be reg, ftd or dep' };
  var sub = String(q.sub_id || '');
  var who = resolveSub(sub);
  if (!who) return { ok: false, reason: 'unknown sub_id' };
  var p = product(who.product);
  if (!p) return { ok: false, reason: 'unknown product' };

  var value = 0, currency = '';
  if (type !== 'reg') {
    value = parseFloat(q.amount) || 0;
    currency = String(q.currency || p.currency || 'USD').toUpperCase();
  }
  // one key per registration, one key per deposit transaction: repeated postbacks never count twice
  var txKey = q.tx ? String(q.tx) : sub + '_' + value + '_' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
  var baseId = type === 'reg' ? 'reg_' + sub : 'dep_' + txKey;
  var when = eventTime(q.ts);

  var conv = sheet('conversions');
  var res = withLock(function () {
    if (findRow(conv, 3, baseId)) return null;
    // the first deposit of a user is the FTD, even if the partner only knows "dep"
    if (type === 'dep') {
      var all = conv.getDataRange().getValues();
      var had = all.some(function (r) { return String(r[3]) === sub && (r[4] === 'ftd' || r[4] === 'dep'); });
      if (!had) type = 'ftd';
    }
    conv.appendRow([now(), p.key, baseId, sub, type, type === 'reg' ? '' : value, currency, '', 1, when]);
    return { row: conv.getLastRow(), type: type };
  });
  if (!res) return { ok: true, duplicate: true };

  var status = sendConversion(p, res.type, baseId, who, value, currency, when);
  conv.getRange(res.row, 8).setValue(status);
  return { ok: true, event: res.type, capi_status: status === 'skipped' ? null : status };
}

// ---------- background job: retries and reminders ----------

function retryable(status) {
  var s = String(status);
  return s !== '' && s !== '200' && s !== 'no_capi' && s !== 'skipped' && s !== 'no_click' && s !== 'no_user' && !/^4\d\d$/.test(s);
}

/** Re-sends Meta events that failed for network or server reasons (5xx). 4xx means bad data, those are not retried. */
function retryCapi() {
  var sent = 0;
  var conv = sheet('conversions');
  var rows = conv.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    if (!retryable(r[7]) || (Number(r[8]) || 1) >= MAX_TRIES) continue;
    var when = Number(r[9]) || Math.floor(new Date(r[0]).getTime() / 1000);
    if (Date.now() / 1000 - when > MAX_EVENT_AGE - 3600) continue;
    var p = product(r[1]); var who = resolveSub(r[3]);
    if (!p || !who) continue;
    var status = sendConversion(p, r[4], r[2], who, Number(r[5]) || 0, r[6] || 'USD', when);
    conv.getRange(i + 1, 8, 1, 2).setValues([[status, (Number(r[8]) || 1) + 1]]);
    sent++;
  }
  var joins = sheet('joins');
  var jrows = joins.getDataRange().getValues();
  for (var k = 1; k < jrows.length; k++) {
    var jr = jrows[k];
    if (!jr[4] || !retryable(jr[6]) || (Number(jr[8]) || 1) >= MAX_TRIES) continue;
    var jp = product(jr[1]); var jc = getClick(jr[4]);
    if (!jp || !jc || jc.product !== jp.key) continue;
    var jt = Math.floor(new Date(jr[0]).getTime() / 1000);
    if (Date.now() / 1000 - jt > MAX_EVENT_AGE - 3600) continue;
    var jcode = capi(jp, jp.subscribe_event || 'Subscribe', 'sub_' + jp.key + '_' + jr[3], jc, null, jr[3], jt);
    joins.getRange(k + 1, 7).setValue(jcode || 'no_capi');
    joins.getRange(k + 1, 9).setValue((Number(jr[8]) || 1) + 1);
    sent++;
  }
  var starts = sheet('starts');
  var srows = starts.getDataRange().getValues();
  for (var j = 1; j < srows.length; j++) {
    var s = srows[j];
    // "no_click": /start came a moment before the landing saved the click, the Lead goes out once the click is there
    if (!s[4] || !(retryable(s[5]) || String(s[5]) === 'no_click') || (Number(s[9]) || 1) >= MAX_TRIES) continue;
    var sp = product(s[1]); var click = getClick(s[4]);
    if (!sp || !click || click.product !== sp.key) continue;
    if (Date.now() - new Date(s[0]).getTime() > (MAX_EVENT_AGE - 3600) * 1000) continue;
    var code = capi(sp, sp.lead_event || 'Lead', 'lead_' + s[4], click, null, s[3], Math.floor(new Date(s[0]).getTime() / 1000));
    starts.getRange(j + 1, 6).setValue(code || 'no_capi');
    starts.getRange(j + 1, 10).setValue((Number(s[9]) || 1) + 1);
    sent++;
  }
  return sent;
}

/** Follow-ups in the bot for people who opened it but have no registration yet. */
function sendReminders() {
  var starts = sheet('starts');
  var rows = starts.getDataRange().getValues();
  var regs = {};
  sheet('conversions').getDataRange().getValues().slice(1).forEach(function (r) { if (r[4] === 'reg' || r[4] === 'ftd') regs[r[3]] = true; });
  var joined = {}; // channel products: "done" means subscribed to the channel
  sheet('joins').getDataRange().getValues().slice(1).forEach(function (r) { joined[r[2]] = true; });
  var sent = 0, nowMs = Date.now();
  for (var i = 1; i < rows.length && sent < REMINDERS_PER_RUN; i++) {
    var s = rows[i];
    if (String(s[8]) === '1') continue;
    var p = product(s[1]);
    if (!p || !p.bot_token) continue;
    var hours = reminderHours(p);
    var done = Number(s[6]) || 0;
    if (done >= hours.length) continue;
    var sub = s[4] || ('tg' + s[3]);
    if (regs[sub] || joined[s[2]]) continue;
    var started = new Date(s[0]).getTime();
    var due = started + hours[done] * 3600000;
    if (nowMs < due) continue;
    if (nowMs - due > LATE_REMINDER_MS) { // missed window (old users, job was off): skip it quietly, never spam twice in a row
      starts.getRange(i + 1, 7).setValue(done + 1);
      continue;
    }
    var msg = text(p, 'bot_remind_' + (done + 1)) || text(p, 'bot_remind');
    var r = tg(p, 'sendMessage', { chat_id: Number(s[3]), text: msg, parse_mode: 'HTML', reply_markup: keyboard(p, sub) });
    var blocked = r && r.getResponseCode() === 403;
    starts.getRange(i + 1, 7, 1, 3).setValues([[done + 1, now(), blocked ? 1 : '']]);
    sent++;
  }
  return sent;
}

// ---------- stats ----------

function funnelRows(productKey, since) {
  flushClicks(); // clicks of the last minute are still parked: write them first so the numbers are complete
  var clicks = sheet('clicks').getDataRange().getValues().slice(1);
  var starts = sheet('starts').getDataRange().getValues().slice(1);
  var conv = sheet('conversions').getDataRange().getValues().slice(1);
  var joins = sheet('joins').getDataRange().getValues().slice(1);
  var started = {}, byCid = {};
  starts.forEach(function (r) { if (r[4]) started[r[4]] = true; });
  conv.forEach(function (r) {
    var o = byCid[r[3]] || (byCid[r[3]] = { product: r[1], ts: r[0], regs: 0, ftds: 0, deps: 0, sum: 0 });
    if (r[4] === 'reg') o.regs++;
    else { o.deps++; o.sum += Number(r[5]) || 0; if (r[4] === 'ftd') o.ftds++; }
  });
  var subsBy = {}, orgSubs = [];
  joins.forEach(function (r) {
    if (!r[4]) { orgSubs.push(r); return; }
    var o = subsBy[r[4]] || (subsBy[r[4]] = { subs: 0, unsubs: 0 });
    o.subs++; if (r[7]) o.unsubs++;
  });
  var empty = function (prod, camp) { return { product: prod, campaign: camp, clicks: 0, to_bot: 0, bot_starts: 0, regs: 0, ftds: 0, deps: 0, dep_sum: 0, subs: 0, unsubs: 0 }; };
  var add = function (a, c) { a.regs += c.regs; a.ftds += c.ftds; a.deps += c.deps; a.dep_sum += c.sum; };
  var addSubs = function (a, c) { a.subs += c.subs; a.unsubs += c.unsubs; };
  var agg = {};
  clicks.forEach(function (r) {
    if (!r[2]) return;
    if (productKey && r[1] !== productKey) return;
    if (since && !(new Date(r[0]) >= since)) return;
    var k = r[1] + '|' + (r[9] || '-');
    var a = agg[k] || (agg[k] = empty(r[1], r[9] || '-'));
    a.clicks++;
    if (r[12]) a.to_bot++;
    if (started[r[2]]) a.bot_starts++;
    if (byCid[r[2]]) add(a, byCid[r[2]]);
    if (subsBy[r[2]]) addSubs(a, subsBy[r[2]]);
  });
  // people who opened the bot without an ad click (sub id tg<id>)
  starts.forEach(function (r) {
    if (r[4] || (productKey && r[1] !== productKey) || (since && !(new Date(r[0]) >= since))) return;
    var a = agg[r[1] + '|organic'] || (agg[r[1] + '|organic'] = empty(r[1], 'organic'));
    a.bot_starts++;
    if (byCid['tg' + r[3]]) add(a, byCid['tg' + r[3]]);
  });
  // channel subscribers that came without an ad click
  orgSubs.forEach(function (r) {
    if ((productKey && r[1] !== productKey) || (since && !(new Date(r[0]) >= since))) return;
    var a = agg[r[1] + '|organic'] || (agg[r[1] + '|organic'] = empty(r[1], 'organic'));
    a.subs++; if (r[7]) a.unsubs++;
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
  '/check': function (p) { return checkText([p]); },
  '/help': function (p) { return helpText(p); }
};

var _botId = {};
function botId(p) {
  if (_botId[p.bot_token]) return _botId[p.bot_token];
  var r = tg(p, 'getMe', {});
  try { _botId[p.bot_token] = r && r.getResponseCode() === 200 ? JSON.parse(r.getContentText()).result.id : ''; } catch (e) { _botId[p.bot_token] = ''; }
  return _botId[p.bot_token];
}

function tgResult(r) {
  try { return r && r.getResponseCode() === 200 ? JSON.parse(r.getContentText()).result : null; } catch (e) { return null; }
}

/**
 * Launch check for every product: bot token, channel found, bot is admin with the right to invite,
 * pixel and CAPI token, test mode. Used by /check in the bot and by checkChannels() in the editor.
 */
function checkText(list) {
  var out = ['<b>Проверка перед запуском</b>'];
  list.forEach(function (p) {
    var lines = [];
    var ok = true;
    var bad = function (s) { ok = false; lines.push('❌ ' + s); };
    if (!p.bot_token) bad('нет токена бота (TOKEN_' + p.key + ' или token_from)');
    if (isChannel(p)) {
      if (!p.channel_id) resolveChannel(p);
      var chat = p.channel_id ? tgResult(tg(p, 'getChat', { chat_id: p.channel_id })) : null;
      if (!chat) bad('канал не найден: проверь channel_url ' + esc(p.channel_url || '—'));
      else {
        var count = tgResult(tg(p, 'getChatMemberCount', { chat_id: p.channel_id }));
        lines.push('✅ канал ' + esc(chat.title || '') + (count ? ' · ' + count + ' подписчиков' : ''));
        var me = botId(p);
        var mem = me ? tgResult(tg(p, 'getChatMember', { chat_id: p.channel_id, user_id: me })) : null;
        if (!mem || (mem.status !== 'administrator' && mem.status !== 'creator')) bad('бот не админ канала: добавить в админы');
        else if (mem.status === 'administrator' && !mem.can_invite_users) bad('у бота нет права «Добавление подписчиков» (Add Subscribers)');
        else lines.push('✅ бот админ и может приглашать');
      }
    }
    if (!p.pixel_id) bad('нет pixel_id');
    if (!p.capi_token) bad('нет токена Conversions API (CAPI_' + p.key + ' или capi_from)');
    else if (p.pixel_id) lines.push('✅ пиксель ' + esc(p.pixel_id) + ' и токен CAPI на месте');
    if (p.test_event_code) lines.push('⚠️ тестовый режим включён (test_event_code), перед запуском рекламы убрать');
    if (!p.landing_url) bad('нет landing_url');
    out.push('', (ok ? '🟢 ' : '🔴 ') + '<b>' + esc(p.key) + '</b>', lines.join('\n'));
  });
  return out.join('\n');
}

/** Same check from the Apps Script editor: run it and read the log. */
function checkChannels() {
  var seen = {};
  Object.keys(cfg().products).forEach(function (k) {
    var p = product(k);
    var fam = siblings(p);
    if (!fam.length) fam = [p];
    var id = fam.map(function (x) { return x.key; }).join(',');
    if (seen[id]) return;
    seen[id] = 1;
    Logger.log(checkText(fam).replace(/<[^>]+>/g, ''));
  });
}

function isAdmin(tgId) { return cfg().admin_ids.indexOf(String(tgId)) >= 0; }

function startOfToday() { var d = new Date(); d.setHours(0, 0, 0, 0); return d; }

function esc(v) { return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function pct(a, b) { return b ? Math.round(100 * a / b) + '%' : '0%'; }

function money(n) { return '$' + Math.round(n).toLocaleString('en-US'); }

function statsText(productKey, since) {
  var rows = funnelRows(productKey, since);
  var head = '<b>MBR Bridge · ' + esc(productKey) + '</b>\n' + (since ? 'Сегодня' : 'За всё время');
  if (!rows.length) return head + '\n\nКликов пока нет. Ссылка для рекламы: /link';
  var t = { clicks: 0, to_bot: 0, bot_starts: 0, regs: 0, ftds: 0, deps: 0, dep_sum: 0, subs: 0, unsubs: 0 };
  rows.forEach(function (r) { for (var k in t) t[k] += r[k]; });
  var p = product(productKey);
  if (isChannel(p)) {
    var outC = [head, '',
      'Клики на лендинге: <b>' + t.clicks + '</b>',
      'Нажали «вступить»: <b>' + t.to_bot + '</b> (' + pct(t.to_bot, t.clicks) + ')'];
    if (joinMode(p) === 'bot') outC.push('Запустили бота: <b>' + t.bot_starts + '</b> (' + pct(t.bot_starts, t.clicks) + ')');
    outC.push('Подписались: <b>' + t.subs + '</b> (' + pct(t.subs, t.clicks) + ' от кликов)',
      'Отписались: <b>' + t.unsubs + '</b> · в канале осталось <b>' + (t.subs - t.unsubs) + '</b> (' + pct(t.subs - t.unsubs, t.subs) + ')',
      '', '<b>По кампаниям</b>');
    rows.slice(0, 10).forEach(function (r) {
      outC.push(esc(r.campaign) + ': ' + r.clicks + ' кл · ' + r.subs + ' подп · ' + (r.subs - r.unsubs) + ' осталось');
    });
    if (rows.length > 10) outC.push('…и ещё ' + (rows.length - 10) + ', полный список в таблице');
    return outC.join('\n');
  }
  var out = [head, '',
    'Клики на лендинге: <b>' + t.clicks + '</b>',
    'Нажали кнопку: <b>' + t.to_bot + '</b> (' + pct(t.to_bot, t.clicks) + ')',
    'Запустили бота: <b>' + t.bot_starts + '</b> (' + pct(t.bot_starts, t.clicks) + ' от кликов)',
    'Реги: <b>' + t.regs + '</b> (' + pct(t.regs, t.bot_starts) + ' от старта)',
    'FTD: <b>' + t.ftds + '</b> (' + pct(t.ftds, t.regs) + ' от регов)',
    'Депы: <b>' + t.deps + '</b> · ' + money(t.dep_sum) + (t.ftds ? ' · ' + (t.deps / t.ftds).toFixed(1) + ' депа на игрока' : ''),
    '', '<b>По кампаниям</b>'];
  rows.slice(0, 10).forEach(function (r) {
    out.push(esc(r.campaign) + ': ' + r.clicks + ' кл · ' + r.bot_starts + ' бот · ' + r.regs + ' рег · ' + r.ftds + ' ftd · ' + money(r.dep_sum));
  });
  if (rows.length > 10) out.push('…и ещё ' + (rows.length - 10) + ', полный список в таблице');
  return out.join('\n');
}

function webAppUrl() { return cfg().web_app_url || ScriptApp.getService().getUrl(); }

function linkText(p) {
  var land = p.landing_url || '';
  var ad = land ? land + (land.indexOf('?') >= 0 ? '&' : '?') + 'utm_source=fb&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&utm_term={{adset.name}}' : '';
  var pb = webAppUrl() + '?r=pb&secret=' + encodeURIComponent(cfg().postback_secret);
  if (isChannel(p)) {
    var modes = { link: 'личная ссылка-приглашение на каждый клик, вступление сразу',
      request: 'личная ссылка с заявкой, бот одобряет её мгновенно' + (text(p, 'join_dm') ? ' и пишет приветствие' : ''),
      bot: 'сначала бот, в нём кнопка на канал' };
    return [
      '<b>Ссылка для рекламы FB</b>',
      ad ? '<code>' + esc(ad) + '</code>' : 'В CONFIG не указан landing_url',
      'Макросы {{...}} FB подставит сам, кампании будут видны в /stats.',
      '',
      '<b>Канал</b> ' + esc(p.channel_url || p.channel_id || '—'),
      'Режим: ' + esc(modes[joinMode(p)] || joinMode(p)),
      'Бот должен быть админом канала с правом «Добавление подписчиков» (Add Subscribers).',
      '',
      '<b>В FB уходит</b>',
      'подписка на канал → ' + esc(p.subscribe_event || 'Subscribe') + (joinMode(p) === 'bot' ? ', старт бота → ' + esc(p.lead_event || 'Lead') : '') + ', один раз на человека',
      'Отписки считаются в /stats, в FB не уходят.'
    ].join('\n');
  }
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
    'Деп (каждый, первый бот сам пометит как FTD):',
    '<code>' + esc(pb + '&sub_id={sub}&event=dep&amount={amount}&currency={currency}&tx={tx}') + '</code>',
    'В фигурные скобки ставим макросы своей партнёрки. tx обязателен, иначе два депа на одну сумму в один час склеятся.',
    '',
    '<b>В FB уходит</b>',
    'старт бота → ' + esc(p.lead_event || 'Lead') + ', рег → ' + esc(eventNames(p, 'reg').join(' + ') || 'ничего') +
      ', FTD → ' + esc(eventNames(p, 'ftd').join(' + ') || 'ничего') + ', повторный деп → ' + esc(eventNames(p, 'dep').join(' + ') || 'ничего'),
    'Напоминания в боте тем, кто не зарегался: ' + (reminderHours(p).length ? reminderHours(p).join(' ч и ') + ' ч' : 'выключены')
  ].join('\n');
}

function helpText(p) {
  return [
    '<b>MBR Bridge · ' + esc(p.key) + '</b>',
    '',
    '/stats  воронка за всё время',
    '/today  воронка за сегодня',
    '/link  ссылка для рекламы и постбэки',
    '/check  проверка перед запуском: канал, права бота, пиксель',
    '/help  эта подсказка',
    '',
    'Все данные в Google таблице, вкладка ' + (isChannel(p) ? '«Каналы».' : 'Dashboard.')
  ].join('\n');
}

/**
 * The 15-minute job (time trigger from setup): re-sends failed Meta events, sends bot reminders,
 * rewrites the "funnel" sheet. Each part is isolated so one failure does not stop the others.
 */
function refreshFunnel() {
  [flushClicks, retryCapi, sendReminders, writeFunnel].forEach(function (fn) {
    try { fn(); } catch (err) { log('error', 'job ' + fn.name + ' ' + err); }
  });
}

function writeFunnel() {
  var sh = sheet('funnel');
  var rows = funnelRows('');
  sh.getRange(2, 1, Math.max(sh.getLastRow(), 2), SHEETS.funnel.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, SHEETS.funnel.length).setValues(rows.map(function (r) {
    return [r.product, r.campaign, r.clicks, r.to_bot, r.bot_starts, r.clicks ? r.bot_starts / r.clicks : 0, r.regs, r.deps, r.dep_sum, r.ftds, r.subs, r.unsubs, kindOf(r.product)];
  }));
  writeDaily();
}

// "test": true in CONFIG keeps a product (our own test channel) out of the client dashboards
function kindOf(key) { var p = product(key); return p && p.test ? 'test' : isChannel(p) ? 'channel' : 'bot'; }

function dayKey(v) {
  var d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return '';
  var tz = (typeof Session !== 'undefined' && Session.getScriptTimeZone && Session.getScriptTimeZone()) || 'Etc/UTC';
  return Utilities.formatDate(d, tz, 'yyyy-MM-dd');
}

/** Rows per day and product: clicks, taps on the button, subscribers from ads and organic, unsubscribes, bot and money. */
function dailyRows() {
  flushClicks();
  var agg = {};
  var at = function (ts, prod) {
    var d = dayKey(ts); if (!d || !prod) return null;
    var k = d + '|' + prod;
    return agg[k] || (agg[k] = { date: d, product: prod, clicks: 0, taps: 0, subs: 0, unsubs: 0, organic_subs: 0, bot_starts: 0, regs: 0, deps: 0, dep_sum: 0 });
  };
  sheet('clicks').getDataRange().getValues().slice(1).forEach(function (r) {
    if (!r[2]) return;
    var a = at(r[0], r[1]); if (a) a.clicks++;
    if (r[12]) { var b = at(r[12], r[1]); if (b) b.taps++; }
  });
  sheet('joins').getDataRange().getValues().slice(1).forEach(function (r) {
    var a = at(r[0], r[1]); if (a) { if (r[4]) a.subs++; else a.organic_subs++; }
    if (r[7] && r[4]) { var b = at(r[7], r[1]); if (b) b.unsubs++; }
  });
  sheet('starts').getDataRange().getValues().slice(1).forEach(function (r) { var a = at(r[0], r[1]); if (a) a.bot_starts++; });
  sheet('conversions').getDataRange().getValues().slice(1).forEach(function (r) {
    var a = at(r[0], r[1]); if (!a) return;
    if (r[4] === 'reg') a.regs++; else if (r[4] === 'dep' || r[4] === 'ftd') { a.deps++; a.dep_sum += Number(r[5]) || 0; }
  });
  return Object.keys(agg).sort().map(function (k) { return agg[k]; });
}

function writeDaily() {
  var sh = sheet('daily');
  var rows = dailyRows();
  sh.getRange(2, 1, Math.max(sh.getLastRow(), 2), SHEETS.daily.length).clearContent();
  if (!rows.length) return;
  sh.getRange(2, 1, rows.length, SHEETS.daily.length).setValues(rows.map(function (r) {
    return [r.date, r.product, kindOf(r.product), r.clicks, r.taps, r.subs, r.unsubs, r.organic_subs, r.bot_starts, r.regs, r.deps, r.dep_sum];
  }));
}

// ---------- menu in the Google Sheet ----------
// Settings are changed from here, not in Project Settings: that page saves every property at once and, while ads run,
// would overwrite clicks parked in the buffer and the link pools. This menu changes only what it is asked to change.

function onOpen() {
  SpreadsheetApp.getUi().createMenu('MBR Bridge')
    .addItem('Подключить пиксель и CAPI', 'menuPixel')
    .addItem('Проверка перед запуском', 'menuCheck')
    .addItem('Обновить статистику сейчас', 'refreshFunnel')
    .addToUi();
}

/** Puts one pixel (and optionally a CAPI token and a test code) on the given products. Returns what was changed. */
function applyPixel(keys, pixelId, capiToken, testCode) {
  pixelId = String(pixelId || '').replace(/\D/g, '');
  if (!pixelId) throw new Error('pixel id: only digits');
  var props = PropertiesService.getScriptProperties();
  return withLock(function () {
    var conf = JSON.parse(props.getProperty('CONFIG'));
    var done = [];
    keys.forEach(function (k) {
      k = String(k).trim();
      var p = conf.products[k];
      if (!p) return;
      p.pixel_id = pixelId;
      if (testCode !== undefined) p.test_event_code = String(testCode || '').trim();
      done.push(k);
    });
    if (!done.length) throw new Error('no such products: ' + keys.join(', '));
    props.setProperty('CONFIG', JSON.stringify(conf));
    if (capiToken) {
      // one token property, the rest of the products read it through capi_from
      props.setProperty('CAPI_' + done[0], String(capiToken).trim());
      done.slice(1).forEach(function (k) {
        if (!conf.products[k].capi_from && !props.getProperty('CAPI_' + k)) conf.products[k].capi_from = done[0];
      });
      props.setProperty('CONFIG', JSON.stringify(conf));
    }
    _cfg = null;
    return done;
  });
}

function menuPixel() {
  var ui = SpreadsheetApp.getUi();
  var keys = Object.keys(cfg().products);
  var a = ui.prompt('Пиксель', 'Продукты через запятую. Есть: ' + keys.join(', '), ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return;
  var b = ui.prompt('Пиксель', 'ID пикселя (только цифры)', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return;
  var c = ui.prompt('Conversions API', 'Токен из Events Manager. Пусто = оставить как есть', ui.ButtonSet.OK_CANCEL);
  if (c.getSelectedButton() !== ui.Button.OK) return;
  var d = ui.prompt('Тестовый код', 'test_event_code для проверки в Events Manager. Пусто = боевой режим', ui.ButtonSet.OK_CANCEL);
  if (d.getSelectedButton() !== ui.Button.OK) return;
  try {
    var done = applyPixel(a.getResponseText().split(','), b.getResponseText(), c.getResponseText(), d.getResponseText());
    ui.alert('Готово: ' + done.join(', ') + '\n\n' + checkText(done.map(product)).replace(/<[^>]+>/g, ''));
  } catch (e) {
    ui.alert('Не сохранено: ' + e.message);
  }
}

function menuCheck() {
  var list = Object.keys(cfg().products).map(product);
  SpreadsheetApp.getUi().alert(checkText(list).replace(/<[^>]+>/g, ''));
}

// ---------- one-time setup (run from the editor) ----------

/** Creates the sheets and the 15-minute funnel trigger. */
function setup() {
  Object.keys(SHEETS).forEach(sheet);
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var h = t.getHandlerFunction();
    if (h === 'refreshFunnel' || h === 'flushClicks' || h === 'everyMinute') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('refreshFunnel').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('everyMinute').timeBased().everyMinutes(1).create();
  Logger.log('sheets and trigger ready');
}

/** Points every product bot to this web app and sets the bot profile. Run after each new deployment. */
function setWebhooks() {
  var base = cfg().web_app_url || ScriptApp.getService().getUrl();
  var done = {};
  Object.keys(cfg().products).forEach(function (k) {
    var p0 = product(k);
    if (isChannel(p0)) resolveChannel(p0);
    // one webhook per bot: products that share a bot share its webhook (the "primary" product's key)
    if (p0.bot_token && done[p0.bot_token]) return;
    if (p0.bot_token) done[p0.bot_token] = 1;
    var p = primaryOf(p0);
    var key = p.key;
    var url = base + '?r=tg&p=' + encodeURIComponent(key) + (p.webhook_secret ? '&s=' + encodeURIComponent(p.webhook_secret) : '');
    var r = tg(p, 'setWebhook', { url: url, allowed_updates: ['message', 'chat_member', 'chat_join_request', 'my_chat_member'], drop_pending_updates: true });
    // a bot that only watches channels has no public commands
    var watcher = isChannel(p) && joinMode(p) !== 'bot';
    tg(p, 'setMyCommands', { commands: watcher ? [] : [{ command: 'start', description: 'Get the bonus' }] });
    cfg().admin_ids.forEach(function (id) { // admins see their own menu
      tg(p, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(id) }, commands: [
        { command: 'stats', description: 'Воронка за всё время' }, { command: 'today', description: 'Воронка за сегодня' },
        { command: 'link', description: 'Ссылка для рекламы и постбэки' }, { command: 'check', description: 'Проверка перед запуском' },
        { command: 'help', description: 'Команды' }] });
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
