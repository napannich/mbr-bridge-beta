// Landing check in a real browser: node test/landing.test.js <screenshot.png>
const http = require('http'); const fs = require('fs'); const path = require('path');
const { chromium, devices } = require('playwright');
const hits = [];
let joinDelay = 0, joinDead = false, noLink = false;
const root = path.join(__dirname, '..', 'docs');
const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/exec')) {
    const q = new URL(req.url, 'http://x').searchParams; hits.push(q);
    if (q.get('r') === 'join' && joinDead) { res.writeHead(500, { 'access-control-allow-origin': '*' }); return res.end('{}'); }
    const wait = q.get('r') === 'join' ? joinDelay : 0;
    return void setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(q.get('r') === 'join' ? (noLink ? JSON.stringify({ ok: false, reason: 'invite link failed', fallback: 'https://t.me/et_tips' }) : JSON.stringify({ ok: true, link: 'https://t.me/+TESTLINK_' + q.get('cid') })) : '{"ok":true}'); }, wait);
  }
  let f = req.url.split('?')[0]; if (f === '/') f = '/index.html';
  if (f === '/config.js') { const c = fs.readFileSync(path.join(root, 'config.js'), 'utf8').replace(/https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec/, 'http://localhost:8799/exec').replace('ip_lookup: true', 'ip_lookup: false')
    .replace('products: {', "products: { chan: { mode: 'channel', join: 'link', channel_url: 'https://t.me/et_tips', texts: { title: 'Ethiopia Tips', members: '48 210 subscribers', text: 'Daily tips', handle: 't.me/et_tips', logo: 'logo.png' } },"); res.writeHead(200, {'content-type': 'text/javascript'}); return res.end(c); }
  const p = path.join(root, f); if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {'content-type': 'text/html'}); res.end(fs.readFileSync(p));
}).listen(8799, async () => {
  const b = await chromium.launch(); const ctx = await b.newContext({ ...devices['iPhone 13'] }); const pg = await ctx.newPage();
  let nav = '';
  await pg.route('https://t.me/**', r => { nav = r.request().url(); r.fulfill({ status: 200, body: 'tg' }); });
  await pg.goto('http://localhost:8799/?fbclid=FBTEST123&utm_campaign=beta_test&utm_content=ad1');
  await pg.waitForTimeout(1200);
  if (process.argv[2]) await pg.screenshot({ path: process.argv[2] });
  const href = await pg.getAttribute('#go', 'href'); const title = await pg.title();
  const cookies = await ctx.cookies();
  await pg.click('#go'); await pg.waitForTimeout(800);
  const first = hits[0], second = hits[1];
  const ok = [
    ['title rendered', title === 'Your welcome bonus is waiting'],
    ['click sent on load', !!first && first.get('r') === 'click' && first.get('go') === '0'],
    ['fbclid + utm sent', first && first.get('fbclid') === 'FBTEST123' && first.get('utm_campaign') === 'beta_test' && first.get('utm_content') === 'ad1'],
    ['_fbc cookie built from fbclid', cookies.some(c => c.name === '_fbc' && decodeURIComponent(c.value).endsWith('.FBTEST123'))],
    ['bot deep link carries click id', /^https:\/\/t\.me\/mbr_bridge_bot\?start=[A-Za-z0-9_-]{16}$/.test(href) && href.endsWith(first.get('cid'))],
    ['button sends go=1 with same click id', !!second && second.get('go') === '1' && second.get('cid') === first.get('cid')],
    ['redirect to telegram after click', nav === href],
    ['channel mode: Telegram-style preview with members', await (async () => {
      hits.length = 0; nav = '';
      await pg.goto('http://localhost:8799/?p=chan&fbclid=FBCH1&utm_campaign=ch_test'); await pg.waitForTimeout(1300);
      if (process.argv[3]) await pg.screenshot({ path: process.argv[3] });
      return (await pg.getAttribute('body', 'class')) === 'ch' && (await pg.textContent('#members')) === '48 210 subscribers' && (await pg.textContent('#btntext')) === 'Join Channel';
    })()],
    ['channel mode: personal invite link from the backend on the button', await (async () => {
      const j = hits.find(h => h.get('r') === 'join');
      const href = await pg.getAttribute('#go', 'href');
      return !!j && j.get('fbclid') === 'FBCH1' && href === 'https://t.me/+TESTLINK_' + j.get('cid');
    })()],
    ['channel mode: tap goes to the personal link and marks the click', await (async () => {
      await pg.click('#go'); await pg.waitForTimeout(700);
      const g = hits.find(h => h.get('go') === '1');
      return nav.startsWith('https://t.me/+TESTLINK_') && !!g && g.get('r') === 'click';
    })()],
    ['channel mode: link asked right on page load, before any tap', await (async () => {
      hits.length = 0;
      await pg.goto('http://localhost:8799/?p=chan'); await pg.waitForTimeout(250);
      return hits.some(h => h.get('r') === 'join');
    })()],
    ['channel mode: slow backend (2.5 s), fast tap: button says Opening Telegram, then opens the personal link', await (async () => {
      hits.length = 0; nav = ''; joinDelay = 2500;
      await pg.goto('http://localhost:8799/?p=chan'); await pg.waitForTimeout(150);
      await pg.click('#go'); await pg.waitForTimeout(300);
      const label = await pg.textContent('#btntext').catch(() => '');
      await pg.waitForTimeout(3000); joinDelay = 0;
      return label === 'Opening Telegram…' && nav.startsWith('https://t.me/+TESTLINK_');
    })()],
    ['channel mode: backend down: after 7 s the visitor still lands in the public channel', await (async () => {
      hits.length = 0; nav = ''; joinDead = true;
      await pg.goto('http://localhost:8799/?p=chan'); await pg.waitForTimeout(200);
      await pg.click('#go'); await pg.waitForTimeout(7600); joinDead = false;
      return nav === 'https://t.me/et_tips';
    })()],
    ['channel mode: no personal link (bot not admin yet): tap goes to the public channel at once, no 7 s wait', await (async () => {
      hits.length = 0; nav = ''; noLink = true;
      await pg.goto('http://localhost:8799/?p=chan'); await pg.waitForTimeout(400);
      await pg.click('#go'); await pg.waitForTimeout(600); noLink = false;
      return nav === 'https://t.me/et_tips';
    })()],
    ['real ET pages render: both channels with title, members and avatar', await (async () => {
      const out = [];
      for (const k of ['yetips', 'etsport']) {
        await pg.goto('http://localhost:8799/?p=' + k); await pg.waitForTimeout(400);
        const img = await pg.evaluate(() => { const i = document.getElementById('logo'); return i.complete && i.naturalWidth > 100; });
        out.push(img && (await pg.textContent('#members')).includes('subscribers') && (await pg.textContent('#btntext')) === 'Join Channel');
      }
      return out.every(Boolean);
    })()],
    ['unknown product shows safe message', await (async () => { await pg.goto('http://localhost:8799/?p=nope'); return (await pg.textContent('body')).includes('not available'); })()]
  ];
  ok.forEach(([n, v]) => console.log(v ? 'OK  ' : 'FAIL', '|', n));
  await b.close(); srv.close(); process.exit(ok.every(x => x[1]) ? 0 : 1);
});
