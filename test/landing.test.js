// Landing check in a real browser: node test/landing.test.js <screenshot.png>
const http = require('http'); const fs = require('fs'); const path = require('path');
const { chromium, devices } = require('playwright');
const hits = [];
const root = path.join(__dirname, '..', 'docs');
const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/exec')) { hits.push(new URL(req.url, 'http://x').searchParams); res.writeHead(200, {'content-type': 'application/json'}); return res.end('{"ok":true}'); }
  let f = req.url.split('?')[0]; if (f === '/') f = '/index.html';
  if (f === '/config.js') { const c = fs.readFileSync(path.join(root, 'config.js'), 'utf8').replace(/https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec/, 'http://localhost:8799/exec').replace('ip_lookup: true', 'ip_lookup: false'); res.writeHead(200, {'content-type': 'text/javascript'}); return res.end(c); }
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
    ['unknown product shows safe message', await (async () => { await pg.goto('http://localhost:8799/?p=nope'); return (await pg.textContent('body')).includes('not available'); })()]
  ];
  ok.forEach(([n, v]) => console.log(v ? 'OK  ' : 'FAIL', '|', n));
  await b.close(); srv.close(); process.exit(ok.every(x => x[1]) ? 0 : 1);
});
