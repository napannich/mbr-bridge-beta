// Two real-life channels on one bot, set up the way a client launch looks: node test/channels.test.js
// Only channel_url is given, the script finds the channel ids itself; the second channel borrows the bot and the CAPI token.
const assert = require('assert');
const { createEnv } = require('./gas-emulator');

const config = {
  postback_secret: 'pb', admin_ids: ['42'],
  products: {
    demo: { bot_username: 'mbr_bridge_bot', webhook_secret: 'hd', offer_url: 'https://partner.example/?s={click_id}' },
    et_tips: { mode: 'channel', join: 'link', channel_url: 'https://t.me/yetips', token_from: 'demo', pixel_id: '900', webhook_secret: 'hd',
      landing_url: 'https://napannich.github.io/mbr-bridge-beta/?p=et_tips' },
    et_sport: { mode: 'channel', join: 'link', channel_url: 'https://t.me/Et_sport_news', token_from: 'demo', capi_from: 'et_tips', pixel_id: '900', webhook_secret: 'hd',
      landing_url: 'https://napannich.github.io/mbr-bridge-beta/?p=et_sport' }
  }
};
const props = { TOKEN_demo: 'TMB', CAPI_et_tips: 'CAPI1' };
const CH = { '@yetips': -100111, '@Et_sport_news': -100222 };
const rights = { '-100111': { status: 'administrator', can_invite_users: true }, '-100222': { status: 'member' } };
const meta = [];
const sent = [];
const env = createEnv({
  config, props,
  fetchHandler(rec) {
    if (rec.url.includes('graph.facebook.com')) { meta.push({ url: rec.url, ...rec.body.data[0] }); return { code: 200, body: { events_received: 1 } }; }
    if (!rec.url.includes('api.telegram.org')) return null;
    sent.push(rec);
    const m = rec.url.split('/').pop();
    if (m === 'getChat') {
      const id = CH[rec.body.chat_id] || (Object.values(CH).includes(Number(rec.body.chat_id)) ? Number(rec.body.chat_id) : 0);
      return id ? { code: 200, body: { ok: true, result: { id, title: 'T' + id } } } : { code: 400, body: { ok: false, description: 'chat not found' } };
    }
    if (m === 'getMe') return { code: 200, body: { ok: true, result: { id: 555 } } };
    if (m === 'getChatMemberCount') return { code: 200, body: { ok: true, result: 46172 } };
    if (m === 'getChatMember') return { code: 200, body: { ok: true, result: rights[String(rec.body.chat_id)] } };
    if (m === 'createChatInviteLink') return { code: 200, body: { ok: true, result: { invite_link: 'https://t.me/+L_' + rec.body.name } } };
    return { code: 200, body: { ok: true } };
  }
});
const UA = 'Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile';
const results = [];
const check = (name, fn) => { try { fn(); results.push(['OK  ', name]); } catch (e) { results.push(['FAIL', name + ' -> ' + e.message]); } };
const calls = m => sent.filter(x => x.url.endsWith('/' + m));
const member = (chat, user, from, to, link) => ({ update_id: Math.floor(Math.random() * 1e9), chat_member: { chat: { id: chat }, from: { id: user }, date: 1,
  old_chat_member: { status: from, user: { id: user } }, new_chat_member: { status: to, user: { id: user } }, invite_link: link } });

check('35 channel ids are found from channel_url and kept, tokens shared by token_from / capi_from', () => {
  const r = env.get({ r: 'join', p: 'et_tips', cid: 'ETTIPS000001', ua: UA, ip: '196.188.1.1', utm_campaign: 'tips_v1', fbc: 'fb.1.1.F1' });
  assert.ok(r.ok && r.link.includes('ETTIPS000001'), JSON.stringify(r));
  assert.strictEqual(props.CHID_et_tips, '-100111');
  assert.ok(calls('createChatInviteLink').slice(-1)[0].url.includes('/botTMB/'));
  const r2 = env.get({ r: 'join', p: 'et_sport', cid: 'ETSPRT000001', ua: UA, utm_campaign: 'sport_v1' });
  assert.ok(r2.ok); assert.strictEqual(props.CHID_et_sport, '-100222');
});
check('36 joins in two channels of one bot go to the right channel, Subscribe with the shared CAPI token', () => {
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9001, 'left', 'member', { invite_link: 'https://t.me/+L_ETTIPS000001', name: 'ETTIPS000001' }));
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100222, 9002, 'left', 'member', { invite_link: 'https://t.me/+L_ETSPRT000001', name: 'ETSPRT000001' }));
  const a = meta.find(e => e.event_id === 'sub_et_tips_9001'), b = meta.find(e => e.event_id === 'sub_et_sport_9002');
  assert.ok(a && b, 'both Subscribe sent');
  assert.strictEqual(a.event_name, 'Subscribe'); assert.strictEqual(a.user_data.fbc, 'fb.1.1.F1');
  assert.ok(a.url.includes('/900/events') && a.url.includes('CAPI1') && b.url.includes('CAPI1'));
  const rows = env.sheets.joins.rows.slice(1);
  assert.deepStrictEqual(rows.map(r => [r[1], r[4]]), [['et_tips', 'ETTIPS000001'], ['et_sport', 'ETSPRT000001']]);
});
check('37 one webhook for the shared bot, on the product people talk to; channel-only bots get no public commands', () => {
  env.ctx.setWebhooks();
  const hooks = calls('setWebhook');
  assert.strictEqual(hooks.length, 1);
  assert.ok(hooks[0].body.url.includes('p=demo'));
});
check('38 /stats from the shared bot shows every product; /check finds the missing admin right', () => {
  const k = sent.length;
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, { update_id: 5, message: { text: '/stats', chat: { id: 42 }, from: { id: 42 } } });
  const texts = sent.slice(k).filter(x => x.url.endsWith('/sendMessage')).map(x => x.body.text);
  assert.strictEqual(texts.length, 3);
  assert.ok(texts.some(t => t.includes('et_tips') && t.includes('Подписались: <b>1</b>')));
  const k2 = sent.length;
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, { update_id: 6, message: { text: '/check', chat: { id: 42 }, from: { id: 42 } } });
  const c = sent.slice(k2).filter(x => x.url.endsWith('/sendMessage')).map(x => x.body.text).join('\n');
  assert.ok(c.includes('🟢 <b>et_tips</b>') && c.includes('бот админ и может приглашать'), c);
  assert.ok(c.includes('🔴 <b>et_sport</b>') && c.includes('бот не админ канала'), c);
  assert.ok(c.includes('🔴 <b>demo</b>') && c.includes('нет pixel_id'));
});
check('39 people writing to a bot that only watches channels get no answer, admins still do', () => {
  const solo = createEnv({ config: { postback_secret: 'pb', admin_ids: ['42'], products: { only: { mode: 'channel', join: 'link', channel_id: -1, bot_token: 'TO', webhook_secret: 'w' } } },
    fetchHandler: rec => { sent.push(rec); return null; } });
  const k = sent.length;
  solo.post({ r: 'tg', p: 'only', s: 'w' }, { update_id: 1, message: { text: '/start', chat: { id: 7 }, from: { id: 7 } } });
  assert.strictEqual(sent.slice(k).filter(x => x.url.endsWith('/sendMessage') || x.url.endsWith('/sendPhoto')).length, 0);
  solo.post({ r: 'tg', p: 'only', s: 'w' }, { update_id: 2, message: { text: '/help', chat: { id: 42 }, from: { id: 42 } } });
  assert.strictEqual(sent.slice(k).filter(x => x.url.endsWith('/sendMessage')).length, 1);
  solo.ctx.setWebhooks();
  assert.deepStrictEqual(sent.filter(x => x.url.includes('/botTO/setMyCommands'))[0].body.commands, []);
});
check('40 unknown channel: click is still saved, visitor goes to the public channel', () => {
  const bad = createEnv({ config: { postback_secret: 'pb', products: { x: { mode: 'channel', join: 'link', channel_url: 'https://t.me/nochannel', bot_token: 'TT' } } },
    fetchHandler: () => ({ code: 400, body: { ok: false } }) });
  const r = bad.get({ r: 'join', p: 'x', cid: 'XXXXXXXX0001', ua: UA });
  assert.deepStrictEqual(r, { ok: false, reason: 'channel id unknown', fallback: 'https://t.me/nochannel' });
  assert.strictEqual(bad.sheets.clicks.rows.length, 2);
});

check('41 dashboard data: funnel marks channels, daily rows count clicks, taps, subs, organic and unsubs', () => {
  env.get({ r: 'click', p: 'et_tips', cid: 'ETTIPS000001', go: '1' });
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9003, 'left', 'member', null));
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100222, 9002, 'member', 'left', null));
  env.ctx.writeFunnel();
  const f = env.sheets.funnel.rows;
  assert.strictEqual(f[0][12], 'kind');
  const tips = f.find(r => r[0] === 'et_tips' && r[1] === 'tips_v1');
  assert.deepStrictEqual([tips[2], tips[3], tips[10], tips[11], tips[12]], [1, 1, 1, 0, 'channel']);
  assert.ok(f.some(r => r[0] === 'et_tips' && r[1] === 'organic' && r[10] === 1));
  const d = env.sheets.daily.rows;
  assert.deepStrictEqual([...d[0]], ['date', 'product', 'kind', 'clicks', 'taps', 'subs', 'unsubs', 'organic_subs', 'bot_starts', 'regs', 'deps', 'dep_sum']);
  const today = new Date().toISOString().slice(0, 10);
  const t = d.find(r => r[1] === 'et_tips'), sp = d.find(r => r[1] === 'et_sport');
  assert.deepStrictEqual([...t.slice(0, 8)], [today, 'et_tips', 'channel', 1, 1, 1, 0, 1]);
  assert.deepStrictEqual([...sp.slice(3, 8)], [1, 0, 1, 1, 0]);
});

check('42 one row per click whatever the order: tap before the link, page asking twice, 50 visitors in a row', () => {
  const rows = () => env.sheets.clicks.rows.slice(1);
  const n0 = rows().length;
  env.get({ r: 'click', p: 'et_tips', cid: 'ORDERtap0001', go: '1', ip: '196.1.1.1' });   // tap reached us first
  const a = env.get({ r: 'join', p: 'et_tips', cid: 'ORDERtap0001', ua: UA });
  const b = env.get({ r: 'join', p: 'et_tips', cid: 'ORDERtap0001', ua: UA });           // same page asks again
  assert.ok(a.ok && b.ok && a.link === b.link);
  const mine = rows().filter(r => r[2] === 'ORDERtap0001');
  assert.strictEqual(mine.length, 1);
  assert.ok(mine[0][12] && mine[0][13] === a.link && mine[0][6] === '196.1.1.1');
  const linksBefore = calls('createChatInviteLink').length;
  for (let i = 0; i < 50; i++) env.get({ r: 'join', p: 'et_sport', cid: 'BULK' + String(i).padStart(8, '0'), ua: UA });
  assert.strictEqual(rows().length, n0 + 51);
  assert.strictEqual(calls('createChatInviteLink').length, linksBefore + 50);
  // the tap later fills ip and marks the button on the row the join wrote
  env.get({ r: 'click', p: 'et_sport', cid: 'BULK00000007', go: '1', ip: '196.2.2.2' });
  const r7 = rows().find(r => r[2] === 'BULK00000007');
  assert.ok(r7[12] && r7[6] === '196.2.2.2' && String(r7[13]).includes('BULK00000007'));
});

check('43 fast buffer: the visitor never waits on the sheet; minute flush writes real dates; join before flush still finds the click', () => {
  const rawRows = () => env.raw.clicks.rows.length;
  env.sheets.clicks; // flush whatever earlier tests left
  const before = rawRows();
  const r = env.get({ r: 'join', p: 'et_tips', cid: 'BUFFER000001', ua: UA, fbc: 'fb.1.9.BUF', utm_campaign: 'buf' });
  assert.ok(r.ok);
  assert.strictEqual(rawRows(), before, 'page load must not write the sheet');
  assert.ok(props.c_BUFFER000001, 'parked in the buffer');
  // joins within seconds, before any flush: Subscribe still carries the click's fbc
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9100, 'left', 'member', { invite_link: r.link, name: 'BUFFER000001' }));
  const ev = meta.find(e => e.event_id === 'sub_et_tips_9100');
  assert.ok(ev && ev.user_data.fbc === 'fb.1.9.BUF');
  assert.strictEqual(env.ctx.flushClicks(), 1);
  assert.strictEqual(rawRows(), before + 1);
  assert.ok(!props.c_BUFFER000001, 'buffer emptied');
  const row = env.raw.clicks.rows[before];
  assert.ok(row[0] instanceof env.ctx.Date || Object.prototype.toString.call(row[0]) === '[object Date]');
  assert.strictEqual(row[9], 'buf');
  // tap after the flush updates the sheet row
  env.get({ r: 'click', p: 'et_tips', cid: 'BUFFER000001', go: '1', ip: '196.3.3.3' });
  assert.strictEqual(env.raw.clicks.rows[before][6], '196.3.3.3');
  assert.ok(env.raw.clicks.rows[before][12]);
});
check('44 buffer full or broken: click goes straight to the sheet, broken entries are dropped, big backlog flushes in parts', () => {
  const ctx = env.ctx;
  const realProps = ctx.PropertiesService.getScriptProperties;
  ctx.PropertiesService.getScriptProperties = () => Object.assign({}, realProps(), { setProperty: k => { if (String(k).startsWith('c_')) throw new Error('quota'); } });
  const n = env.raw.clicks.rows.length;
  env.get({ r: 'join', p: 'et_tips', cid: 'FULLBUF00001', ua: UA });
  ctx.PropertiesService.getScriptProperties = realProps;
  assert.strictEqual(env.raw.clicks.rows.length, n + 1);
  assert.strictEqual(env.raw.clicks.rows[n][2], 'FULLBUF00001');
  props.c_BROKEN = '{oops';
  for (let i = 0; i < 320; i++) env.get({ r: 'click', p: 'et_sport', cid: 'BACKLOG' + String(i).padStart(5, '0') });
  assert.strictEqual(env.ctx.flushClicks(), 300);
  assert.ok(!props.c_BROKEN);
  assert.strictEqual(env.ctx.flushClicks(), 20);
  assert.strictEqual(Object.keys(props).filter(k => k.startsWith('c_')).length, 0);
});

check('45 link pool: made ahead by the minute job through Telegram limits, clicks take a ready link, joins by pool links are tied to the click', () => {
  // Telegram answers 429 on every 7th call, like at a real burst
  let n429 = 0;
  const pe = createEnv({
    config: { postback_secret: 'pb', products: {
      demo: { bot_username: 'b', webhook_secret: 'w' },
      ch: { mode: 'channel', join: 'link', channel_id: -100500, token_from: 'demo', pixel_id: '1', link_pool: 25, webhook_secret: 'w' },
      off: { mode: 'channel', join: 'link', channel_id: -100600, token_from: 'demo', link_pool: 0 } } },
    props: { TOKEN_demo: 'TP', CAPI_ch: 'C1' },
    fetchHandler(rec) {
      if (rec.url.includes('graph.facebook.com')) return { code: 200, body: { events_received: 1 } };
      if (rec.url.endsWith('/createChatInviteLink')) {
        if (++n429 % 7 === 0) return { code: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 5 } } };
        return { code: 200, body: { ok: true, result: { invite_link: 'https://t.me/+' + rec.body.name, name: rec.body.name } } };
      }
      return null;
    }
  });
  const made = pe.ctx.refillPools();
  assert.strictEqual(made, 25);
  assert.ok(pe.ctx.__slept >= 5000, 'waited out the 429');
  const pool = JSON.parse(pe.ctx.PropertiesService.getScriptProperties().getProperty('pool_ch'));
  assert.strictEqual(pool.length, 25);
  assert.ok(pool.every(e => /^https:\/\/t\.me\/\+p_[0-9a-f]{12}$/.test(e.l)));
  const before = pe.fetches.filter(f => f.url.endsWith('/createChatInviteLink')).length;
  const r1 = pe.get({ r: 'join', p: 'ch', cid: 'POOLclick001', ua: UA, fbc: 'fb.1.1.P1', utm_campaign: 'pool' });
  const r2 = pe.get({ r: 'join', p: 'ch', cid: 'POOLclick002', ua: UA, fbc: 'fb.1.1.P2', utm_campaign: 'pool' });
  assert.ok(r1.ok && r2.ok && r1.link !== r2.link && r1.link === pool[0].l);
  assert.strictEqual(pe.fetches.filter(f => f.url.endsWith('/createChatInviteLink')).length, before, 'no Telegram call while the visitor waits');
  const name = l => l.split('+')[1];
  const join = (uid, l) => pe.post({ r: 'tg', p: 'demo', s: 'w' }, { update_id: uid, chat_member: { chat: { id: -100500 }, from: { id: uid }, date: 1,
    old_chat_member: { status: 'left', user: { id: uid } }, new_chat_member: { status: 'member', user: { id: uid } }, invite_link: { invite_link: l, name: name(l) } } });
  join(7001, r1.link);                                   // cache knows the link
  pe.cache['lnk_' + r2.link] = null;                     // cache forgot: found among parked clicks
  join(7002, r2.link);
  const j = pe.sheets.joins.rows.slice(1);
  assert.ok(j.every(r => r[5] === 'link' && String(r[6]) === '200'), 'both sent to Meta: ' + JSON.stringify(j.map(r => r[6])));
  assert.strictEqual(j[0][4], 'POOLclick001'); assert.strictEqual(j[1][4], 'POOLclick002');
  // after the flush, a forgotten link is found in the clicks sheet
  const r3 = pe.get({ r: 'join', p: 'ch', cid: 'POOLclick003', ua: UA });
  pe.ctx.flushClicks(); pe.cache['lnk_' + r3.link] = null;
  join(7003, r3.link);
  assert.strictEqual(pe.sheets.joins.rows.slice(1).find(r => r[3] === '7003')[4], 'POOLclick003');
  // stale pool links are skipped, a pool turned off makes links on demand
  const props = pe.ctx.PropertiesService.getScriptProperties();
  props.setProperty('pool_ch', JSON.stringify([{ l: 'https://t.me/+old', t: Date.now() - 8 * 86400000 }, { l: 'https://t.me/+p_aaaaaaaaaaaa', t: Date.now() }]));
  assert.strictEqual(pe.get({ r: 'join', p: 'ch', cid: 'POOLclick004', ua: UA }).link, 'https://t.me/+p_aaaaaaaaaaaa');
  assert.strictEqual(pe.get({ r: 'join', p: 'off', cid: 'POOLclick005', ua: UA }).link, 'https://t.me/+POOLclick005');
  assert.ok(!props.getProperty('pool_off'));
});
check('46 pool refill stops quietly when the bot is not admin (no endless retries)', () => {
  let calls = 0;
  const pe = createEnv({ config: { postback_secret: 'pb', products: { c: { mode: 'channel', join: 'link', channel_id: -1, bot_token: 'T' } } },
    fetchHandler: rec => { if (rec.url.endsWith('/createChatInviteLink')) { calls++; return { code: 403, body: { ok: false } }; } return null; } });
  assert.strictEqual(pe.ctx.refillPools(), 0);
  assert.strictEqual(calls, 1);
});

check('47 sheet menu: one pixel and one CAPI token onto several channels without touching anything else', () => {
  const ctx = env.ctx;
  props.c_KEEPME000001 = '[1]';
  const done = ctx.applyPixel(['et_tips', ' et_sport', 'nope'], 'px 777', 'NEWCAPI', 'TEST123');
  assert.deepStrictEqual([...done], ['et_tips', 'et_sport']);
  const conf = JSON.parse(ctx.PropertiesService.getScriptProperties().getProperty('CONFIG'));
  assert.strictEqual(conf.products.et_tips.pixel_id, '777');
  assert.strictEqual(conf.products.et_sport.test_event_code, 'TEST123');
  assert.strictEqual(props.CAPI_et_tips, 'NEWCAPI');
  assert.strictEqual(ctx.product('et_sport').capi_token, 'NEWCAPI');
  assert.strictEqual(props.c_KEEPME000001, '[1]', 'parked clicks untouched');
  assert.throws(() => ctx.applyPixel(['et_tips'], 'abc'));
  delete props.c_KEEPME000001;
});

check('48 alerts: owner hears at once when the client adds the bot, cuts its rights or removes it; second admin is not disturbed', () => {
  let linkOk = true, capiCode = 200;
  const out = [];
  const ae = createEnv({
    config: { postback_secret: 'pb', admin_ids: ['42', '77'], products: {
      demo: { bot_username: 'b', webhook_secret: 'w' },
      ch: { mode: 'channel', join: 'link', channel_url: 'https://t.me/clientchan', token_from: 'demo', pixel_id: '5', link_pool: 3, webhook_secret: 'w' },
      idle: { mode: 'channel', join: 'link', channel_id: -300, token_from: 'demo', link_pool: 3 } } },
    props: { TOKEN_demo: 'TA', CAPI_ch: 'CA' },
    fetchHandler(rec) {
      if (rec.url.includes('graph.facebook.com')) return capiCode === 200 ? { code: 200, body: { events_received: 1 } } : { code: capiCode, body: { error: { message: 'Invalid OAuth access token' } } };
      if (rec.url.endsWith('/sendMessage')) { out.push(rec.body); return null; }
      if (rec.url.endsWith('/getChat')) return { code: 400, body: { ok: false } };
      if (rec.url.endsWith('/createChatInviteLink')) {
        if (!linkOk || rec.body.chat_id === -300) return { code: 403, body: { ok: false } };
        return { code: 200, body: { ok: true, result: { invite_link: 'https://t.me/+' + rec.body.name } } };
      }
      return null;
    }
  });
  const P = () => ae.ctx.PropertiesService.getScriptProperties();
  let uid = 1;
  const role = (chat, status, extra) => ae.post({ r: 'tg', p: 'demo', s: 'w' }, { update_id: uid++, my_chat_member: { chat, from: { id: 1 }, date: 1,
    old_chat_member: { status: 'left', user: { id: 555, is_bot: true } }, new_chat_member: Object.assign({ status, user: { id: 555, is_bot: true } }, extra || {}) } });
  const CH = { id: -100777, type: 'channel', title: 'Client <Chan>', username: 'ClientChan' };
  // client adds the bot with the right: id is learned from the update, a link is made, owner gets the good news
  role(CH, 'administrator', { can_invite_users: true });
  assert.strictEqual(P().getProperty('CHID_ch'), '-100777');
  assert.strictEqual(JSON.parse(P().getProperty('pool_ch')).length, 1);
  assert.strictEqual(P().getProperty('OK_ch'), '1');
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].chat_id, 42);
  assert.ok(out[0].text.startsWith('✅') && out[0].text.includes('Client &lt;Chan&gt;') && out[0].text.includes('<b>ch</b>'));
  // rights cut, then bot removed: both reported at once (no hourly throttle on role changes)
  role(CH, 'administrator', { can_invite_users: false });
  role(CH, 'left');
  assert.ok(out[1].text.startsWith('⚠️') && out[1].text.includes('Add Subscribers'));
  assert.ok(out[2].text.startsWith('🔴') && out[2].text.includes('убрали'));
  // unknown channel and a plain group chat
  role({ id: -100999, type: 'channel', title: 'Other' }, 'administrator', { can_invite_users: true });
  assert.ok(out[3].text.startsWith('❔'));
  role({ id: 5, type: 'private' }, 'member');
  assert.strictEqual(out.length, 4);
  // links stop on a channel that worked: one alert per hour; a channel that never worked stays quiet
  linkOk = false;
  ae.ctx.refillPools(); ae.ctx.refillPools();
  const links = out.filter(m => m.text.includes('перестали создаваться'));
  assert.strictEqual(links.length, 1);
  assert.ok(links[0].text.includes('<b>ch</b>'));
  assert.ok(!out.some(m => m.text.includes('<b>idle</b>')));
  // pool empty and no link for a visitor: alert, visitor still gets the public channel
  P().setProperty('pool_ch', '[]');
  const r = ae.get({ r: 'join', p: 'ch', cid: 'ALERTclick01', ua: UA, fbc: 'fb.1.1.A' });
  assert.strictEqual(r.fallback, 'https://t.me/clientchan');
  assert.strictEqual(out.filter(m => m.text.includes('Запас ссылок пуст')).length, 1);
  // FB rejects the event: alert with the reason, once
  capiCode = 400; linkOk = true;
  const r2 = ae.get({ r: 'join', p: 'ch', cid: 'ALERTclick02', ua: UA, fbc: 'fb.1.1.B' });
  const join = u => ae.post({ r: 'tg', p: 'demo', s: 'w' }, { update_id: uid++, chat_member: { chat: { id: -100777 }, from: { id: u }, date: 1,
    old_chat_member: { status: 'left', user: { id: u } }, new_chat_member: { status: 'member', user: { id: u } }, invite_link: { invite_link: r2.link, name: r2.link.split('+')[1] } } });
  join(8101); join(8102);
  const fb = out.filter(m => m.text.includes('FB не принял'));
  assert.strictEqual(fb.length, 1);
  assert.ok(fb[0].text.includes('Subscribe') && fb[0].text.includes('400') && fb[0].text.includes('Invalid OAuth'));
  assert.ok(out.every(m => m.chat_id === 42), 'only the owner gets alerts');
});
check('49 alert_ids in CONFIG overrides who gets alerts', () => {
  const out = [];
  const ae = createEnv({ config: { postback_secret: 'pb', admin_ids: ['42'], alert_ids: ['900', '901'], products: { c: { mode: 'channel', join: 'link', channel_id: -1, bot_token: 'T' } } },
    fetchHandler: rec => { if (rec.url.endsWith('/sendMessage')) out.push(rec.body.chat_id); return null; } });
  ae.post({ r: 'tg', p: 'c' }, { update_id: 1, my_chat_member: { chat: { id: -1, type: 'channel', title: 'C' }, new_chat_member: { status: 'kicked', user: { id: 5 } } } });
  assert.deepStrictEqual(out, [900, 901]);
});

check('50 a channel admin\'s own invite link (named by its admin) is organic, not an ad click', () => {
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9501, 'left', 'member', { invite_link: 'https://t.me/+ClientOwn', name: 'promo_1' }));
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9502, 'left', 'member', { invite_link: 'https://t.me/+NoName' }));
  env.post({ r: 'tg', p: 'demo', s: 'hd' }, member(-100111, 9503, 'left', 'member'));
  const rows = env.sheets.joins.rows.slice(1).filter(r => ['9501', '9502', '9503'].includes(String(r[3])));
  assert.strictEqual(rows.length, 3);
  assert.ok(rows.every(r => r[4] === ''), 'no click id');
  assert.deepStrictEqual(rows.map(r => r[5]), ['other link: promo_1', 'other link', 'organic']);
  assert.ok(!meta.some(e => ['sub_et_tips_9501', 'sub_et_tips_9502', 'sub_et_tips_9503'].includes(e.event_id)), 'no Subscribe to FB');
});

results.forEach(r => console.log(r[0], '|', r[1]));
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
