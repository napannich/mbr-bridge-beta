// End-to-end scenarios for the Apps Script backend in the emulator: node test/run.js
const assert = require('assert');
const { createEnv } = require('./gas-emulator');

const config = {
  postback_secret: 'pb', admin_ids: ['42'],
  products: {
    xbet_in: { bot_username: 'xbet_bot', bot_token: 'TX', pixel_id: '111', capi_token: 'CX', webhook_secret: 'hx',
      offer_url: 'https://x.example/?sub1={click_id}', landing_url: 'https://go.example/?p=xbet_in', texts: { bot_button: 'Play X' } },
    diwa_in: { bot_username: 'diwa_bot', pixel_id: '222', webhook_secret: 'hd',
      offer_url: 'https://d.example/?s={click_id}', texts: { bot_button: 'Download' } }
  }
};

const metaEvents = [];
const tgSent = [];
const env = createEnv({
  config,
  props: { TOKEN_diwa_in: 'TD', CAPI_diwa_in: 'CD' },
  fetchHandler(rec) {
    if (rec.url.includes('graph.facebook.com')) {
      const e = rec.body.data[0];
      if (!e.user_data || (e.action_source === 'website' && !e.user_data.client_user_agent)) return { code: 400, body: { error: 'missing ua' } };
      metaEvents.push({ url: rec.url, ...e });
      return { code: 200, body: { events_received: 1 } };
    }
    if (rec.url.includes('api.telegram.org')) {
      tgSent.push(rec);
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
  assert.deepStrictEqual(click('xbet_in', 'AAAAAAAA0001', { fbclid: 'FB1', fbc: 'fb.1.1.FB1' }), { ok: true });
  assert.strictEqual(click('xbet_in', 'AAAAAAAA0001', { fbp: 'fb.1.2.333', go: '1' }).updated, true);
  const row = env.sheets.clicks.rows[1];
  assert.strictEqual(row[5], 'fb.1.2.333'); assert.ok(row[12], 'to_bot_ts set');
});
check('2 /start with click id -> button with sub id + Lead with fbc/fbp/ua/ip', () => {
  tgMsg('xbet_in', 'hx', 1001, '/start AAAAAAAA0001');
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
  env.post({ r: 'tg', p: 'xbet_in', s: 'hx' }, upd); env.post({ r: 'tg', p: 'xbet_in', s: 'hx' }, upd);
  assert.strictEqual(tgSent.length, n + 1); assert.strictEqual(leads('AAAAAAAA0001').length, 1);
});
check('4 reg + dep postbacks -> CompleteRegistration + Purchase with value', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'reg' }).capi_status, 200);
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '25', currency: 'usd', tx: 'T1' }).capi_status, 200);
  const d = metaEvents.slice(-1)[0];
  assert.strictEqual(d.event_name, 'Purchase'); assert.deepStrictEqual(d.custom_data, { value: 25, currency: 'USD' });
  assert.ok(d.user_data.external_id, 'deposit linked to telegram user');
});
check('5 duplicate deposit postback ignored', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'AAAAAAAA0001', event: 'dep', amount: '25', tx: 'T1' }).duplicate, true);
});
check('6 wrong secrets are rejected', () => {
  assert.strictEqual(env.get({ r: 'pb', secret: 'x', sub_id: 'AAAAAAAA0001', event: 'dep' }).reason, 'forbidden');
  const n = tgSent.length; tgMsg('xbet_in', 'WRONG', 1001, '/start'); assert.strictEqual(tgSent.length, n);
  assert.strictEqual(env.get({ r: 'stats', secret: 'x' }).reason, 'forbidden');
});
check('7 iOS without pixel cookie still matched by fbc', () => {
  click('xbet_in', 'AAAAAAAA0002', { fbclid: 'FB2', fbc: 'fb.1.1.FB2' });
  tgMsg('xbet_in', 'hx', 1002, '/start AAAAAAAA0002');
  const ud = leads('AAAAAAAA0002')[0].user_data; assert.ok(ud.fbc && !ud.fbp);
});
check('8 organic /start, later from an ad -> attributed to the ad', () => {
  tgMsg('xbet_in', 'hx', 1003, '/start');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('sub1=tg1003'));
  click('xbet_in', 'AAAAAAAA0003', { fbc: 'fb.1.1.FB3' });
  tgMsg('xbet_in', 'hx', 1003, '/start AAAAAAAA0003');
  assert.strictEqual(leads('AAAAAAAA0003').length, 1);
});
check('9 restart and random text keep the original sub id', () => {
  tgMsg('xbet_in', 'hx', 1001, '/start');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0001'));
  tgMsg('xbet_in', 'hx', 1001, 'hello');
  const m = lastTg('TX').body; assert.ok(m.text.includes('still waiting') && m.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0001'));
});
check('10 /start arrives before the click was saved -> sub id kept, Lead sent on next start', () => {
  tgMsg('xbet_in', 'hx', 1004, '/start AAAAAAAA0004');
  assert.ok(lastTg('TX').body.reply_markup.inline_keyboard[0][0].url.endsWith('AAAAAAAA0004'));
  assert.strictEqual(leads('AAAAAAAA0004').length, 0);
  click('xbet_in', 'AAAAAAAA0004', { fbc: 'fb.1.1.FB4' });
  tgMsg('xbet_in', 'hx', 1004, '/start AAAAAAAA0004');
  assert.strictEqual(leads('AAAAAAAA0004').length, 1);
});
check('11 two products: own bot, pixel, offer; click id from one product does not count in the other', () => {
  click('diwa_in', 'DDDDDDDD0001', { fbc: 'fb.1.1.FBD' });
  tgMsg('diwa_in', 'hd', 1001, '/start DDDDDDDD0001'); // same person as in xbet, separate user per product
  assert.deepStrictEqual(lastTg('TD').body.reply_markup.inline_keyboard[0][0], { text: 'Download', url: 'https://d.example/?s=DDDDDDDD0001' });
  assert.ok(leads('DDDDDDDD0001')[0].url.includes('/222/events'));
  tgMsg('diwa_in', 'hd', 2001, '/start AAAAAAAA0005');
  click('xbet_in', 'AAAAAAAA0005', {});
  assert.strictEqual(leads('AAAAAAAA0005').length, 0);
});
check('12 admin /stats in the bot and stats API', () => {
  tgMsg('xbet_in', 'hx', 42, '/stats');
  assert.ok(lastTg('TX').body.text.includes('MBR Bridge · xbet_in'));
  assert.ok(lastTg('TX').body.text.includes('Депы: <b>'));
  const n = tgSent.length; tgMsg('xbet_in', 'hx', 7, '/stats'); assert.strictEqual(tgSent.length, n);
  const s = env.get({ r: 'stats', secret: 'pb', p: 'xbet_in' }).rows;
  const r = s.find(x => x.campaign === 'c_AAAAAAAA0001');
  assert.deepStrictEqual(r, { product: 'xbet_in', campaign: 'c_AAAAAAAA0001', clicks: 1, to_bot: 1, bot_starts: 1, regs: 1, deps: 1, dep_sum: 25 });
});
check('13 funnel sheet refresh + setup + setWebhooks', () => {
  env.ctx.setup(); env.ctx.refreshFunnel();
  assert.ok(env.sheets.funnel.rows.length > 2);
  env.ctx.setWebhooks();
  const hooks = env.fetches.filter(f => f.url.endsWith('/setWebhook'));
  assert.strictEqual(hooks.length, 2);
  assert.strictEqual(hooks[0].body.url, 'https://script.google.com/macros/s/TEST/exec?r=tg&p=xbet_in&s=hx');
});
check('15 admin /today /link /help, silent for users', () => {
  tgMsg('xbet_in', 'hx', 42, '/today');
  assert.ok(lastTg('TX').body.text.includes('Сегодня'));
  tgMsg('xbet_in', 'hx', 42, '/link');
  const l = lastTg('TX').body.text;
  assert.ok(l.includes('https://go.example/?p=xbet_in&amp;utm_source=fb&amp;utm_campaign={{campaign.name}}'));
  assert.ok(l.includes('r=pb&amp;secret=pb&amp;sub_id={sub}&amp;event=dep'));
  tgMsg('xbet_in', 'hx', 42, '/help@xbet_bot');
  assert.ok(lastTg('TX').body.text.includes('/today'));
  const n = tgSent.length; tgMsg('xbet_in', 'hx', 7, '/link'); assert.strictEqual(tgSent.length, n);
});
check('16 welcome banner, falls back to text if the image fails', () => {
  config.products.xbet_in.texts.bot_photo = 'https://img.example/banner.jpg'; env.ctx._cfg = null;
  tgMsg('xbet_in', 'hx', 3001, '/start AAAAAAAA0001');
  const ph = tgSent.filter(x => x.url.endsWith('/sendPhoto')).slice(-1)[0];
  assert.strictEqual(ph.body.photo, 'https://img.example/banner.jpg');
  assert.ok(ph.body.reply_markup.inline_keyboard[0][0].url.includes('AAAAAAAA0001'));
  config.products.xbet_in.texts.bot_photo = 'https://img.example/broken.jpg'; env.ctx._cfg = null;
  const before = tgSent.length;
  tgMsg('xbet_in', 'hx', 3002, '/start AAAAAAAA0001');
  const after = tgSent.slice(before).map(x => x.url.split('/').pop());
  assert.deepStrictEqual(after.filter(x => x !== 'getWebhookInfo'), ['sendPhoto', 'sendMessage']);
  delete config.products.xbet_in.texts.bot_photo; env.ctx._cfg = null;
});
check('17 admins get their own command menu', () => {
  const m = env.fetches.filter(f => f.url.endsWith('/setMyCommands') && f.body.scope);
  assert.ok(m.length >= 1 && m[0].body.scope.chat_id === 42 && m[0].body.commands.some(c => c.command === 'link'));
});
check('14 bad input never crashes', () => {
  assert.strictEqual(env.get({ r: 'click', p: 'nope', cid: 'AAAAAAAA0009' }).ok, false);
  assert.strictEqual(env.get({ r: 'click', p: 'xbet_in', cid: '../x' }).ok, false);
  assert.strictEqual(env.post({ r: 'tg', p: 'xbet_in', s: 'hx' }, { update_id: 77 }).ok, true);
  assert.strictEqual(env.get({ r: 'pb', secret: 'pb', sub_id: 'nope', event: 'dep' }).reason, 'unknown sub_id');
  assert.strictEqual(env.get({}).ok, true);
});

results.forEach(r => console.log(r[0], '|', r[1]));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
