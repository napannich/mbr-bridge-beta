// End-to-end scenarios for the Apps Script backend in the emulator: node test/run.js
const assert = require('assert');
const { createEnv } = require('./gas-emulator');

const config = {
  postback_secret: 'pb', admin_ids: ['42'],
  products: {
    brand_in: { bot_username: 'brandx_bot', bot_token: 'TX', pixel_id: '111', capi_token: 'CX', webhook_secret: 'hx',
      offer_url: 'https://x.example/?sub1={click_id}', landing_url: 'https://go.example/?p=brand_in', texts: { bot_button: 'Play X' } },
    diwa_in: { bot_username: 'diwa_bot', pixel_id: '222', webhook_secret: 'hd',
      offer_url: 'https://d.example/?s={click_id}', texts: { bot_button: 'Download' } },
    chan_et: { mode: 'channel', join: 'link', channel_id: -1001, channel_url: 'https://t.me/et_tips', bot_token: 'TC', pixel_id: '333', capi_token: 'CC',
      webhook_secret: 'hc', landing_url: 'https://go.example/?p=chan_et' },
    chan_req: { mode: 'channel', join: 'request', channel_id: -1002, bot_token: 'TC', pixel_id: '333', capi_token: 'CC', webhook_secret: 'hc',
      dm_button_url: 'https://x.example/?sub1={click_id}', texts: { join_dm: 'Welcome to the channel', dm_button: 'Get bonus' } },
    chan_bot: { mode: 'channel', join: 'bot', channel_id: -1003, channel_url: 'https://t.me/et_bot_ch', bot_token: 'TB', pixel_id: '333', capi_token: 'CC',
      webhook_secret: 'hb', offer_url: 'https://t.me/et_bot_ch', texts: { bot_button: 'Open channel' } }
  }
};

const metaEvents = [];
const tgSent = [];
const fail = { meta: 0, tgBlocked: new Set(), invite: false };
const env = createEnv({
  config,
  props: { TOKEN_diwa_in: 'TD', CAPI_diwa_in: 'CD' },
  fetchHandler(rec) {
    if (rec.url.includes('graph.facebook.com')) {
      if (fail.meta > 0) { fail.meta--; return { code: 500, body: { error: 'temporary' } }; }
      const e = rec.body.data[0];
      if (!e.user_data || (e.action_source === 'website' && !e.user_data.client_user_agent)) return { code: 400, body: { error: 'missing ua' } };
      metaEvents.push({ url: rec.url, ...e });
      return { code: 200, body: { events_received: 1 } };
    }
    if (rec.url.includes('api.telegram.org')) {
      tgSent.push(rec);
      if (rec.url.endsWith('/createChatInviteLink')) {
        if (fail.invite) return { code: 400, body: { ok: false, description: 'not enough rights' } };
        return { code: 200, body: { ok: true, result: { invite_link: 'https://t.me/+L_' + rec.body.name, name: rec.body.name } } };
      }
      if (rec.body && fail.tgBlocked.has(rec.body.chat_id)) return { code: 403, body: { ok: false, description: 'bot was blocked by the user' } };
      if (rec.url.endsWith('/sendPhoto') && String(rec.body.photo).includes('broken')) return { code: 400, body: { ok: false } };
      return { code: 200, body: { ok: true } };
    }
  }
});

const UA = 'Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile';
let uid = 1;
const results = [];
const check = (name, fn) => { try { fn(); results.push(['OK  ', name]); } catch (e) { results.push(['FAIL', name + ' -> ' + e.message]); } };
const click = (p, cid, extra = {}) => env.get({ r: 'click', p, cid, ua: UA, ip: '49.36.1.1', utm_campaign: 'c_' + cid, ...extra });
const tgMsg = (p, s, from, text) => env.post({ r: 'tg', p, s }, { update_id: uid++, message: { text, chat: { id: from }, from: { id: from } } });
const lastTg = token => tgSent.filter(x => x.url.includes('/bot' + token + '/sendMessage')).slice(-1)[0];
const leads = cid => metaEvents.filter(e => e.event_id === 'lead_' + cid);

check('1 click from landing is saved', () => {
  assert.deepStrictEqual(click('brand_in', 'AAAAAAAA0001', { fbclid: 'FB1', fbc: 'fb.1.1.FB1' }), { ok: true });
  assert.strictEqual(click('brand_in', 'AAAAAAAA0001', { fbp: 'fb.1.2.333', go: '1' }).updated, true);
  const row = env.sheets.clicks.rows[1];
  assert.strictEqual(row[5], 'fb.1.2.333'); assert.ok(row[12], 'to_bot_ts set');
});
check('2 /start with click id -> button with sub id + Lead with fbc/fbp/ua/ip', () => {
  tgMsg('brand_in', 'hx', 1001, '/start AAAAAAAA0001');
  const m = lastTg('TX').body;
  assert.strictEqual(m.parse_mode, 'HTML');
  assert.deepStrictEqual(m.reply_markup.inline_keyboard[0][0], { text: 'Play X', url: 'https://x.example/?sub1=AAAAAAAA0001' });
  const l = leads('AAAAAAAA0001'); assert.strictEqual(l.length, 1);
  const ud = l[0].user_data;
  assert.ok(ud.fbc && ud.fbp && ud.client_user_agent === UA && ud.client_ip_address === '49.36.1.1' && ud.external_id[0].length === 64);
  assert.ok(l[0].url.includes('/111/events') && l[0].url.includes('access_token=CX'));
});
check('3 Telegram re-sends the same update -> handled once', () => {
  const n = tgSent.length;
  const upd = { update_id: 999, message: { text: '/start AAAAAAAA0001', chat: { id: 1001 }, from: { id: 1001 } } };
  env.post({ r: 'tg', p: 'brand_in', s: 'hx' }, upd); env.post({ r: 'tg', p: 'brand_in', s: 'hx' }, upd);
  assert.strictEqual(tgSent.length, n + 1); assert.strictEqual(leads('AAAAAAAA0001').length, 1);
});
check('4 reg + first dep -> CompleteRegistration, then Purchase + FirstDeposit with value', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'reg' }).capi_status, 200);
  const r = env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '25', currency: 'usd', tx: 'T1' });
  assert.strictEqual(r.capi_status, 200); assert.strictEqual(r.event, 'ftd');
  const [d, f] = metaEvents.slice(-2);
  assert.strictEqual(d.event_name, 'Purchase'); assert.deepStrictEqual(d.custom_data, { value: 25, currency: 'USD' });
  assert.strictEqual(d.event_id, 'dep_T1'); assert.strictEqual(f.event_name, 'FirstDeposit'); assert.strictEqual(f.event_id, 'dep_T1_FirstDeposit');
  assert.ok(d.user_data.external_id, 'deposit linked to telegram user'); assert.strictEqual(d.action_source, 'website');
});
check('5 duplicate deposit postback ignored', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '25', tx: 'T1' }).duplicate, true);
});
check('6 wrong secrets are rejected', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'x', sub_id: 'AAAAAAAA0001', event: 'dep' }).reason, 'forbidden');
  const n = tgSent.length; tgMsg('brand_in', 'WRONG', 1001, '/start'); assert.strictEqual(tgSent.length, n);
  assert.strictEqual(env.get({ r: 'stats', secret: 'x' }).reason, 'forbidden');
});
check('7 iOS without pixel cookie still matched by fbc', () => {
  click('brand_in', 'AAAAAAAA0002', { fbclid: 'FB2', fbc: 'fb.1.1.FB2' });
  tgMsg('brand_in', 'hx', 1002, '/start AAAAAAAA0002');
  const ud = leads('AAAAAAAA0002')[0].user_data; assert.ok(ud.fbc && !ud.fbp);
});
check('8 organic /start, later from an ad -> attributed to the ad', () => {
  tgMsg('brand_in', 'hx', 1003, '/start');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('sub1=tg1003'));
  click('brand_in', 'AAAAAAAA0003', { fbc: 'fb.1.1.FB3' });
  tgMsg('brand_in', 'hx', 1003, '/start AAAAAAAA0003');
  assert.strictEqual(leads('AAAAAAAA0003').length, 1);
});
check('9 restart and random text keep the original sub id', () => {
  tgMsg('brand_in', 'hx', 1001, '/start');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0001'));
  tgMsg('brand_in', 'hx', 1001, 'hello');
  const m = lastTg('TX').body; assert.ok(m.text.includes('still waiting') && m.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0001'));
});
check('10 /start arrives before the click was saved -> sub id kept, Lead sent on next start', () => {
  tgMsg('brand_in', 'hx', 1004, '/start AAAAAAAA0004');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0004'));
  assert.strictEqual(leads('AAAAAAAA0004').length, 0);
  click('brand_in', 'AAAAAAAA0004', { fbc: 'fb.1.1.FB4' });
  tgMsg('brand_in', 'hx', 1004, '/start AAAAAAAA0004');
  assert.strictEqual(leads('AAAAAAAA0004').length, 1);
});
check('11 two products: own bot, pixel, offer; click id from one product does not count in the other', () => {
  click('diwa_in', 'DDDDDDDD0001', { fbc: 'fb.1.1.FBD' });
  tgMsg('diwa_in', 'hd', 1001, '/start DDDDDDDD0001'); // same person as in brandx, separate user per product
  assert.deepStrictEqual(lastTg('TD').body.reply_markup.inline_keyboard[0][0], { text: 'Download', url: 'https://d.example/?s=DDDDDDDD0001' });
  assert.ok(leads('DDDDDDDD0001')[0].url.includes('/222/events'));
  tgMsg('diwa_in', 'hd', 2001, '/start AAAAAAAA0005');
  click('brand_in', 'AAAAAAAA0005', {});
  assert.strictEqual(leads('AAAAAAAA0005').length, 0);
});
check('12 admin /stats in the bot and stats API', () => {
  tgMsg('brand_in', 'hx', 42, '/stats');
  assert.ok(lastTg('TX').body.text.includes('MBR Bridge · brand_in'));
  assert.ok(lastTg('TX').body.text.includes('Депы: <b>'));
  const n = tgSent.length; tgMsg('brand_in', 'hx', 7, '/stats'); assert.strictEqual(tgSent.length, n);
  const s = env.get({ r: 'stats', secret: 'pb', p: 'brand_in' }).rows;
  const r = s.find(x => x.campaign === 'c_AAAAAAAA0001');
  assert.deepStrictEqual(r, { product: 'brand_in', campaign: 'c_AAAAAAAA0001', clicks: 1, to_bot: 1, bot_starts: 1, regs: 1, ftds: 1, deps: 1, dep_sum: 25, subs: 0, unsubs: 0 });
});
check('13 funnel sheet refresh + setup + setWebhooks', () => {
  env.ctx.setup(); env.ctx.refreshFunnel();
  assert.ok(env.sheets.funnel.rows.length > 2);
  env.ctx.setWebhooks();
  const hooks = env.fetches.filter(f => f.url.endsWith('/setWebhook'));
  assert.strictEqual(hooks.length, 4, 'chan_et and chan_req share one bot, so one webhook for both');
  assert.strictEqual(hooks[0].body.url, 'https://script.google.com/macros/s/TEST/exec?r=tg&p=brand_in&s=hx');
  assert.strictEqual(hooks.filter(h => h.url.includes('/botTC/')).length, 1);
});
check('15 admin /today /link /help, silent for users', () => {
  tgMsg('brand_in', 'hx', 42, '/today');
  assert.ok(lastTg('TX').body.text.includes('Сегодня'));
  tgMsg('brand_in', 'hx', 42, '/link');
  const l = lastTg('TX').body.text;
  assert.ok(l.includes('https://go.example/?p=brand_in&amp;utm_source=fb&amp;utm_campaign={{campaign.name}}'));
  assert.ok(l.includes('r=pb&amp;secret=pb&amp;sub_id={sub}&amp;event=dep'));
  tgMsg('brand_in', 'hx', 42, '/help@brandx_bot');
  assert.ok(lastTg('TX').body.text.includes('/today'));
  const n = tgSent.length; tgMsg('brand_in', 'hx', 7, '/link'); assert.strictEqual(tgSent.length, n);
});
check('16 welcome banner, falls back to text if the image fails', () => {
  config.products.brand_in.texts.bot_photo = 'https://img.example/banner.jpg'; env.ctx._cfg = null;
  tgMsg('brand_in', 'hx', 3001, '/start AAAAAAAA0001');
  const ph = tgSent.filter(x => x.url.endsWith('/sendPhoto')).slice(-1)[0];
  assert.strictEqual(ph.body.photo, 'https://img.example/banner.jpg');
  assert.ok(ph.body.reply_markup.inline_keyboard[0][0].url.includes('AAAAAAAA0001'));
  config.products.brand_in.texts.bot_photo = 'https://img.example/broken.jpg'; env.ctx._cfg = null;
  const before = tgSent.length;
  tgMsg('brand_in', 'hx', 3002, '/start AAAAAAAA0001');
  const after = tgSent.slice(before).map(x => x.url.split('/').pop());
  assert.deepStrictEqual(after.filter(x => x !== 'getWebhookInfo'), ['sendPhoto', 'sendMessage']);
  delete config.products.brand_in.texts.bot_photo; env.ctx._cfg = null;
});
check('17 admins get their own command menu', () => {
  const m = env.fetches.filter(f => f.url.endsWith('/setMyCommands') && f.body.scope);
  assert.ok(m.length >= 1 && m[0].body.scope.chat_id === 42 && m[0].body.commands.some(c => c.command === 'link'));
});

check('18 second deposit is a plain Purchase, FTD counted once', () => {
  const n = metaEvents.length;
  const r = env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '40', currency: 'USD', tx: 'T2' });
  assert.strictEqual(r.event, 'dep');
  const evs = metaEvents.slice(n); assert.deepStrictEqual(evs.map(e => e.event_name), ['Purchase']);
  const s = env.get({ r: 'stats', secret: 'pb', p: 'brand_in' }).rows.find(x => x.campaign === 'c_AAAAAAAA0001');
  assert.strictEqual(s.ftds, 1); assert.strictEqual(s.deps, 2); assert.strictEqual(s.dep_sum, 65);
});
check('19 partner sends ftd and dep for the same transaction -> counted once', () => {
  click('brand_in', 'AAAAAAAA0006', { fbc: 'fb.1.1.FB6' }); tgMsg('brand_in', 'hx', 1006, '/start AAAAAAAA0006');
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0006', event: 'ftd', amount: '10', tx: 'T6' }).event, 'ftd');
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0006', event: 'dep', amount: '10', tx: 'T6' }).duplicate, true);
});
check('20 user who found the bot without an ad: reg/dep still tracked, sent as chat event', () => {
  tgMsg('brand_in', 'hx', 1010, '/start');
  const n = metaEvents.length;
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'tg1010', event: 'reg' }).capi_status, 200);
  const e = metaEvents[n];
  assert.strictEqual(e.action_source, 'chat'); assert.ok(e.user_data.external_id && !e.user_data.fbc && !e.event_source_url);
  const org = env.get({ r: 'stats', secret: 'pb', p: 'brand_in' }).rows.find(x => x.campaign === 'organic');
  assert.ok(org && org.bot_starts >= 1 && org.regs === 1);
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'tg999999', event: 'reg' }).reason, 'unknown sub_id');
});
check('21 Meta is down -> event kept, re-sent by the 15-minute job', () => {
  click('brand_in', 'AAAAAAAA0007', { fbc: 'fb.1.1.FB7' }); tgMsg('brand_in', 'hx', 1007, '/start AAAAAAAA0007');
  fail.meta = 1;
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0007', event: 'reg' }).capi_status, 500);
  const row = () => env.sheets.conversions.rows.find(r => r[2] === 'reg_AAAAAAAA0007');
  assert.strictEqual(row()[7], 500);
  env.ctx.retryCapi();
  assert.strictEqual(row()[7], 200); assert.strictEqual(row()[8], 2);
  const n = metaEvents.length; env.ctx.retryCapi(); assert.strictEqual(metaEvents.length, n, 'nothing left to retry');
});
check('22 failed Lead is retried too', () => {
  click('brand_in', 'AAAAAAAA0008', { fbc: 'fb.1.1.FB8' });
  fail.meta = 1; tgMsg('brand_in', 'hx', 1008, '/start AAAAAAAA0008');
  assert.strictEqual(leads('AAAAAAAA0008').length, 0);
  env.ctx.retryCapi();
  assert.strictEqual(leads('AAAAAAAA0008').length, 1);
});
check('23 reminders: 3h and 24h after start, only for people without reg, stop if blocked', () => {
  const st = env.sheets.starts.rows;
  const ago = h => new Date(Date.now() - h * 3600000);
  const r1 = st.find(r => r[3] === '1007'); // has reg -> never reminded
  const r2 = st.find(r => r[3] === '1008'); // no reg
  const r3 = st.find(r => r[3] === '1002'); // no reg, will block the bot
  st.forEach(r => { if (r !== st[0]) r[0] = new Date(); });
  r1[0] = ago(4); r2[0] = ago(4); r3[0] = ago(4);
  fail.tgBlocked.add(1002);
  const n = tgSent.length;
  env.ctx.sendReminders();
  const sent = tgSent.slice(n).filter(x => x.url.endsWith('/sendMessage')).map(x => x.body.chat_id).sort();
  assert.deepStrictEqual(sent, [1002, 1008]);
  const rem = tgSent.slice(n).find(x => x.body.chat_id === 1008).body;
  assert.ok(rem.text.includes('still waiting') && rem.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0008'));
  assert.strictEqual(r2[6], 1); assert.strictEqual(r3[8], 1);
  const m = tgSent.length; env.ctx.sendReminders(); assert.strictEqual(tgSent.length, m, 'second reminder waits for 24h');
  r2[0] = ago(25); r3[0] = ago(25);
  env.ctx.sendReminders();
  assert.deepStrictEqual(tgSent.slice(m).map(x => x.body.chat_id), [1008], 'blocked user skipped');
  const k = tgSent.length; r2[0] = ago(100); env.ctx.sendReminders(); assert.strictEqual(tgSent.length, k, 'only two reminders');
  // an old user nobody reminded (e.g. before this version): both windows missed -> no burst of messages
  tgMsg('brand_in', 'hx', 1013, '/start'); const r4 = st.find(r => r[3] === '1013'); r4[0] = ago(200);
  const j = tgSent.length; env.ctx.sendReminders(); env.ctx.sendReminders(); env.ctx.sendReminders();
  assert.strictEqual(tgSent.filter((x, i) => i >= j && x.body.chat_id === 1013 && x.url.endsWith('/sendMessage') && x.body.text.includes('still waiting')).length, 0);
  fail.tgBlocked.clear();
});
check('24 per-product events: send only FTD, skip repeat deposits; reminders off', () => {
  config.products.brand_in.events = { dep: [] }; config.products.brand_in.reminders = []; env.ctx._cfg = null;
  const n = metaEvents.length;
  const r = env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '5', tx: 'T3' });
  assert.strictEqual(r.ok, true); assert.strictEqual(r.capi_status, null); assert.strictEqual(metaEvents.length, n);
  tgMsg('brand_in', 'hx', 42, '/link'); assert.ok(lastTg('TX').body.text.includes('выключены'));
  delete config.products.brand_in.events; delete config.products.brand_in.reminders; env.ctx._cfg = null;
});
check('25 partner time is used if fresh, ignored if older than 7 days', () => {
  click('brand_in', 'AAAAAAAA0011', { fbc: 'fb.1.1.FB11' }); tgMsg('brand_in', 'hx', 1011, '/start AAAAAAAA0011');
  const t = Math.floor(Date.now() / 1000) - 7200;
  env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0011', event: 'reg', ts: String(t * 1000) });
  assert.strictEqual(metaEvents.slice(-1)[0].event_time, t);
  env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0011', event: 'dep', amount: '1', tx: 'T11', ts: '1500000000' });
  assert.ok(Math.abs(metaEvents.slice(-1)[0].event_time - Date.now() / 1000) < 5);
});
check('27 /start before the click was saved -> Lead goes out from the job, no second /start needed', () => {
  tgMsg('brand_in', 'hx', 1012, '/start AAAAAAAA0012');
  assert.strictEqual(leads('AAAAAAAA0012').length, 0);
  env.ctx.retryCapi(); assert.strictEqual(leads('AAAAAAAA0012').length, 0, 'still no click');
  click('brand_in', 'AAAAAAAA0012', { fbc: 'fb.1.1.FB12' });
  env.ctx.retryCapi(); assert.strictEqual(leads('AAAAAAAA0012').length, 1);
  env.ctx.retryCapi(); assert.strictEqual(leads('AAAAAAAA0012').length, 1);
});

// ---------- channel mode ----------
const subs = () => metaEvents.filter(e => e.event_name === 'Subscribe');
const tgCalls = m => tgSent.filter(x => x.url.endsWith('/' + m));
let mUpd = 500000;
const member = (chat, uid, oldS, newS, link) => ({ update_id: mUpd++, chat_member: { chat: { id: chat }, from: { id: uid },
  old_chat_member: { status: oldS, user: { id: uid } }, new_chat_member: { status: newS, user: { id: uid } }, ...(link ? { invite_link: link } : {}) } });
check('28 channel link mode: landing gets a personal one-person invite link, same link on repeat', () => {
  const r = env.get({ r: 'join', p: 'chan_et', cid: 'CCCCCCCC0001', ua: UA, ip: '196.1.1.1', fbc: 'fb.1.1.FBC1', utm_campaign: 'et_tips_1' });
  assert.deepStrictEqual(r, { ok: true, link: 'https://t.me/+L_CCCCCCCC0001' });
  const c = tgCalls('createChatInviteLink').slice(-1)[0].body;
  assert.ok(c.expire_date > Date.now() / 1000 + 6 * 86400, 'link dies by itself after a week');
  delete c.expire_date;
  assert.deepStrictEqual(c, { chat_id: -1001, name: 'CCCCCCCC0001', member_limit: 1 });
  const n = tgCalls('createChatInviteLink').length;
  assert.strictEqual(env.get({ r: 'join', p: 'chan_et', cid: 'CCCCCCCC0001', ua: UA, go: '1' }).link, 'https://t.me/+L_CCCCCCCC0001');
  assert.strictEqual(tgCalls('createChatInviteLink').length, n, 'no second link for the same click');
  assert.strictEqual(env.get({ r: 'join', p: 'brand_in', cid: 'CCCCCCCC0002', ua: UA }).ok, false, 'bot products have no invite links');
});
check('29 joined by the personal link -> one Subscribe with the click data; leave and come back = no second event', () => {
  env.post({ r: 'tg', p: 'chan_et', s: 'hc' }, member(-1001, 5001, 'left', 'member', { invite_link: 'https://t.me/+L_CCCCCCCC0001', name: 'CCCCCCCC0001' }));
  const e = subs(); assert.strictEqual(e.length, 1);
  assert.strictEqual(e[0].event_id, 'sub_chan_et_5001'); assert.ok(e[0].url.includes('/333/events'));
  assert.ok(e[0].user_data.fbc === 'fb.1.1.FBC1' && e[0].user_data.client_user_agent === UA && e[0].user_data.external_id);
  env.post({ r: 'tg', p: 'chan_et', s: 'hc' }, member(-1001, 5001, 'member', 'left'));
  const j = () => env.sheets.joins.rows.find(r => r[3] === '5001');
  assert.ok(j()[7], 'left time saved');
  env.post({ r: 'tg', p: 'chan_et', s: 'hc' }, member(-1001, 5001, 'left', 'member', { invite_link: 'https://t.me/+L_CCCCCCCC0001', name: 'CCCCCCCC0001' }));
  assert.strictEqual(subs().length, 1); assert.strictEqual(j()[7], '', 'back in the channel');
  const s1 = env.get({ r: 'stats', secret: 'pb', p: 'chan_et' }).rows.find(x => x.campaign === 'et_tips_1');
  assert.ok(s1.clicks === 1 && s1.to_bot === 1 && s1.subs === 1 && s1.unsubs === 0);
});
check('30 request mode: bot approves at once, sends Subscribe, closes the link, welcomes with a button', () => {
  const r = env.get({ r: 'join', p: 'chan_req', cid: 'RRRRRRRR0001', ua: UA, fbc: 'fb.1.1.FBR1', utm_campaign: 'req_1' });
  assert.ok(r.ok); assert.strictEqual(tgCalls('createChatInviteLink').slice(-1)[0].body.creates_join_request, true);
  const link = { invite_link: r.link, name: 'RRRRRRRR0001', creates_join_request: true };
  env.post({ r: 'tg', p: 'chan_req', s: 'hc' }, { update_id: 77001, chat_join_request: { chat: { id: -1002 }, from: { id: 6001 }, user_chat_id: 6001, invite_link: link } });
  assert.deepStrictEqual(tgCalls('approveChatJoinRequest').slice(-1)[0].body, { chat_id: -1002, user_id: 6001 });
  assert.strictEqual(tgCalls('revokeChatInviteLink').slice(-1)[0].body.invite_link, r.link);
  const dm = tgSent.filter(x => x.url.endsWith('/sendMessage') && x.body.chat_id === 6001).slice(-1)[0].body;
  assert.strictEqual(dm.text, 'Welcome to the channel');
  assert.deepStrictEqual(dm.reply_markup.inline_keyboard[0][0], { text: 'Get bonus', url: 'https://x.example/?sub1=RRRRRRRR0001' });
  assert.strictEqual(subs().filter(e => e.event_id === 'sub_chan_req_6001').length, 1);
  env.post({ r: 'tg', p: 'chan_req', s: 'hc' }, member(-1002, 6001, 'left', 'member', link)); // Telegram also reports the join
  assert.strictEqual(subs().filter(e => e.event_id === 'sub_chan_req_6001').length, 1, 'no double count');
});
check('31 bot mode: ad -> bot -> channel button; join is tied to the click by Telegram id; organic join counted, not sent', () => {
  click('chan_bot', 'BBBBBBBB0001', { fbc: 'fb.1.1.FBB1' });
  tgMsg('chan_bot', 'hb', 7001, '/start BBBBBBBB0001');
  assert.deepStrictEqual(lastTg('TB').body.reply_markup.inline_keyboard[0][0], { text: 'Open channel', url: 'https://t.me/et_bot_ch' });
  assert.strictEqual(leads('BBBBBBBB0001').length, 1);
  env.post({ r: 'tg', p: 'chan_bot', s: 'hb' }, member(-1003, 7001, 'left', 'member'));
  const e = subs().filter(x => x.event_id === 'sub_chan_bot_7001'); assert.strictEqual(e.length, 1); assert.strictEqual(e[0].user_data.fbc, 'fb.1.1.FBB1');
  const n = subs().length;
  env.post({ r: 'tg', p: 'chan_bot', s: 'hb' }, member(-1003, 7999, 'left', 'member'));
  assert.strictEqual(subs().length, n);
  assert.strictEqual(env.sheets.joins.rows.find(r => r[3] === '7999')[5], 'organic');
  const st = env.get({ r: 'stats', secret: 'pb', p: 'chan_bot' }).rows;
  assert.strictEqual(st.find(x => x.campaign === 'organic').subs, 1);
  assert.strictEqual(st.find(x => x.campaign === 'c_BBBBBBBB0001').subs, 1);
});
check('32 channel /stats and /link for admins', () => {
  tgMsg('chan_et', 'hc', 42, '/stats');
  const t = lastTg('TC').body.text; assert.ok(t.includes('Подписались: <b>1</b>') && t.includes('в канале осталось <b>1</b>'));
  tgMsg('chan_bot', 'hb', 42, '/link');
  const l = lastTg('TB').body.text; assert.ok(l.includes('сначала бот') && l.includes('Subscribe'));
});
check('33 channel bot mode: no reminder for people already in the channel; failed Subscribe retried', () => {
  click('chan_bot', 'BBBBBBBB0002', { fbc: 'fb.1.1.FBB2' }); tgMsg('chan_bot', 'hb', 7002, '/start BBBBBBBB0002');
  fail.meta = 1; env.post({ r: 'tg', p: 'chan_bot', s: 'hb' }, member(-1003, 7002, 'left', 'member'));
  assert.strictEqual(env.sheets.joins.rows.find(r => r[3] === '7002')[6], 500);
  env.ctx.retryCapi();
  assert.strictEqual(env.sheets.joins.rows.find(r => r[3] === '7002')[6], 200);
  const st = env.sheets.starts.rows.find(r => r[3] === '7002'); st[0] = new Date(Date.now() - 4 * 3600000);
  const k = tgSent.length; env.ctx.sendReminders();
  assert.strictEqual(tgSent.slice(k).filter(x => x.body.chat_id === 7002).length, 0);
});
check('34 webhooks listen to channel joins; invite failure falls back to the public channel', () => {
  env.ctx.setWebhooks();
  const h = env.fetches.filter(f => f.url.endsWith('/setWebhook')).slice(-1)[0];
  assert.deepStrictEqual(h.body.allowed_updates, ['message', 'chat_member', 'chat_join_request', 'my_chat_member']);
  fail.invite = true;
  const r = env.get({ r: 'join', p: 'chan_et', cid: 'CCCCCCCC0003', ua: UA });
  fail.invite = false;
  assert.deepStrictEqual(r, { ok: false, reason: 'invite link failed', fallback: 'https://t.me/et_tips' });
});
check('26 sheets made by the old version get the new columns', () => {
  env.sheets.funnel.rows[0] = ['product', 'campaign', 'clicks', 'to_bot', 'bot_starts', 'start_rate', 'regs', 'deps', 'dep_sum'];
  env.ctx._headersChecked = {};
  env.ctx.refreshFunnel();
  assert.strictEqual(env.sheets.funnel.rows[0][9], 'ftds');
  assert.ok(env.sheets.funnel.rows.some(r => r[1] === 'organic'));
});
check('14 bad input never crashes', () => {
  assert.strictEqual(env.get({ r: 'click', p: 'nope', cid: 'AAAAAAAA0009' }).ok, false);
  assert.strictEqual(env.get({ r: 'click', p: 'brand_in', cid: '../x' }).ok, false);
  assert.strictEqual(env.post({ r: 'tg', p: 'brand_in', s: 'hx' }, { update_id: 77 }).ok, true);
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'nope', event: 'dep' }).reason, 'unknown sub_id');
  assert.strictEqual(env.get({}).ok, true);
});

results.forEach(r => console.log(r[0], '|', r[1]));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
