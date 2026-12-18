// Minimal Google Apps Script emulator: enough of SpreadsheetApp, UrlFetchApp, CacheService,
// PropertiesService, LockService, ContentService, Utilities, ScriptApp to run Code.gs end to end.
const fs = require('fs');
const vm = require('vm');
const crypto = require('crypto');

function makeSheet(name) {
  const rows = [];
  const sh = {
    name, rows,
    appendRow(r) { rows.push(r.slice()); },
    getLastRow() { return rows.length; },
    setFrozenRows() {},
    getDataRange() { return { getValues: () => rows.map(r => r.slice()) }; },
    getRange(r, c, nr = 1, nc = 1) {
      return {
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) { const row = rows[r - 1 + i] || []; const o = []; for (let j = 0; j < nc; j++) o.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); out.push(o); }
          return out;
        },
        setValue(v) { while (rows.length < r) rows.push([]); rows[r - 1][c - 1] = v; },
        setValues(vals) { vals.forEach((vr, i) => { while (rows.length < r + i) rows.push([]); vr.forEach((v, j) => { rows[r - 1 + i][c - 1 + j] = v; }); }); },
        clearContent() { for (let i = 0; i < nr; i++) { const row = rows[r - 1 + i]; if (row) for (let j = 0; j < nc; j++) row[c - 1 + j] = ''; } },
        createTextFinder(text) {
          let whole = false;
          const f = {
            matchEntireCell(b) { whole = b; return f; },
            findNext() {
              for (let i = 0; i < nr; i++) {
                const row = rows[r - 1 + i]; if (!row) continue;
                for (let j = 0; j < nc; j++) {
                  const v = String(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]);
                  if (whole ? v === text : v.includes(text)) return { getRow: () => r + i };
                }
              }
              return null;
            }
          };
          return f;
        }
      };
    }
  };
  return sh;
}

function createEnv(opts) {
  const { config, fetchHandler } = opts;
  const sheets = {};
  const cache = {};
  const fetches = [];
  const triggers = [];
  const ctx = {
    console,
    Logger: { log: (...a) => ctx.__logs.push(a.join(' ')) },
    __logs: [],
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (k === 'CONFIG' ? ((opts.props || {}).CONFIG || JSON.stringify(config)) : ((opts.props || {})[k] || null)),
      setProperty: (k, v) => { opts.props = opts.props || {}; opts.props[k] = String(v); },
      deleteProperty: k => { if (opts.props) delete opts.props[k]; },
      getProperties: () => Object.assign({ CONFIG: JSON.stringify(config) }, opts.props || {})
    }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: n => sheets[n] || null,
        insertSheet: n => (sheets[n] = makeSheet(n))
      })
    },
    UrlFetchApp: {
      fetch(url, opts = {}) {
        const rec = { url, body: opts.payload ? JSON.parse(opts.payload) : null };
        fetches.push(rec);
        const res = fetchHandler(rec) || { code: 200, body: { ok: true } };
        return { getResponseCode: () => res.code, getContentText: () => JSON.stringify(res.body) };
      }
    },
    CacheService: { getScriptCache: () => ({ get: k => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    HtmlService: { createHtmlOutput: h => ({ html: h, json: () => ({ ok: true, status: 200, html: h }) }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: s => ({ _s: s, setMimeType() { return this; }, json() { return JSON.parse(this._s); } })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      getUuid: () => crypto.randomUUID(), sleep: ms => { ctx.__slept = (ctx.__slept || 0) + ms; },
      formatDate: (d, tz, f) => (f === 'yyyy-MM-dd' ? d.toISOString().slice(0, 10) : d.toISOString().replace(/[-:T]/g, '').slice(0, 10)),
      computeDigest: (alg, s) => Array.from(crypto.createHash('sha256').update(s, 'utf8').digest()).map(b => (b > 127 ? b - 256 : b))
    },
    Session: { getScriptTimeZone: () => 'Etc/UTC' },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      deleteTrigger() {},
      newTrigger: fn => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => triggers.push({ getHandlerFunction: () => fn }) }) }) }),
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/TEST/exec' })
    },
    Date, JSON, Math, String, Number, Object, Array, parseFloat, encodeURIComponent, decodeURIComponent, Error
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/../apps-script/Code.gs', 'utf8'), ctx);
  // reading the clicks sheet in a test = "a minute later": parked clicks are flushed first, like the 1-minute trigger does
  const view = new Proxy(sheets, { get(t, k) { if (k === 'clicks' && ctx.flushClicks) ctx.flushClicks(); return t[k]; } });
  return {
    ctx, sheets: view, raw: sheets, fetches, cache,
    get: q => ctx.doGet({ parameter: q }).json(),
    post: (q, body) => ctx.doPost({ parameter: q, postData: { contents: JSON.stringify(body) } }).json()
  };
}

module.exports = { createEnv };
