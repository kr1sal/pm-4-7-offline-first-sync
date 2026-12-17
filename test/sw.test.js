import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ORIGIN = 'http://localhost:3000';
const swSource = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const abs = (u) => new URL(typeof u === 'string' ? u : u.url, ORIGIN).href;

function createWorker(network) {
  const handlers = {};
  const stores = new Map();
  const fetched = [];
  const cacheApi = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      async put(req, res) { map.set(abs(req), res); },
      async match(req) { const h = map.get(abs(req)); return h ? h.clone() : undefined; },
      async addAll(urls) {
        const got = [];
        for (const u of urls) {
          const res = await fetchImpl({ url: abs(u) });
          if (!res.ok) throw new TypeError(`addAll failed: ${u}`);
          got.push([abs(u), res]);
        }
        for (const [k, v] of got) map.set(k, v);
      }
    };
  };
  const caches = {
    async open(n) { return cacheApi(n); },
    async keys() { return [...stores.keys()]; },
    async delete(n) { return stores.delete(n); },
    async match(req) { for (const m of stores.values()) { const h = m.get(abs(req)); if (h) return h.clone(); } return undefined; }
  };
  const fetchImpl = async (req) => { fetched.push(abs(req)); return network(abs(req)); };
  vm.runInNewContext(swSource, {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (t, f) => { handlers[t] = f; },
      skipWaiting() {},
      clients: { claim: async () => {} }
    },
    caches, fetch: fetchImpl, Response, URL, Promise
  });
  const lifecycle = async (type) => {
    const waits = [];
    handlers[type]({ waitUntil: (p) => waits.push(Promise.resolve(p)) });
    await Promise.all(waits);
  };
  const request = async (url, { method = 'GET', mode = 'cors' } = {}) => {
    const waits = [];
    let responded;
    handlers.fetch({
      request: { url: url.includes('://') ? url : ORIGIN + url, method, mode },
      waitUntil: (p) => waits.push(Promise.resolve(p)),
      respondWith: (p) => { responded = Promise.resolve(p); }
    });
    if (!responded) return null;
    const res = await responded;
    await Promise.all(waits);
    return res;
  };
  return { stores, fetched, lifecycle, request };
}

const ok = (b) => new Response(b);
const down = () => { throw new TypeError('offline'); };

test('install: кэшируется вся оболочка', async () => {
  const sw = createWorker((u) => ok(`file ${u}`));
  await sw.lifecycle('install');
  const keys = [...sw.stores.get('shell-v1').keys()].map((k) => k.replace(ORIGIN, ''));
  for (const p of ['/', '/index.html', '/styles.css', '/app.js', '/db.js', '/sync.js']) assert.ok(keys.includes(p), p);
});

test('activate: чистит старые кэши', async () => {
  const sw = createWorker((u) => ok(u));
  await sw.lifecycle('install');
  sw.stores.set('shell-v0', new Map());
  await sw.lifecycle('activate');
  assert.deepEqual([...sw.stores.keys()], ['shell-v1']);
});

test('/api/* не перехватывается и не кэшируется (данные хранит IndexedDB)', async () => {
  const sw = createWorker((u) => ok(u));
  assert.equal(await sw.request('/api/tasks'), null);
  assert.equal(await sw.request('/api/tasks/1', { method: 'DELETE' }), null);
  assert.equal(sw.stores.size, 0);
});

test('не-GET, чужой origin и chrome-extension не перехватываются', async () => {
  const sw = createWorker((u) => ok(u));
  assert.equal(await sw.request('/app.js', { method: 'POST' }), null);
  assert.equal(await sw.request('https://cdn.example.com/x.js'), null);
  assert.equal(await sw.request('chrome-extension://abc/x.js'), null);
});

test('оболочка открывается и перезагружается офлайн (F5)', async () => {
  let offline = false;
  const sw = createWorker((u) => (offline ? down() : ok(`file ${u}`)));
  await sw.lifecycle('install');
  offline = true;
  assert.match(await (await sw.request('/', { mode: 'navigate' })).text(), /file .*\/$/);
  assert.match(await (await sw.request('/app.js')).text(), /app\.js/);
  assert.match(await (await sw.request('/sync.js')).text(), /sync\.js/);
  assert.match(await (await sw.request('/anything', { mode: 'navigate' })).text(), /index\.html/);
});

test('статика Cache-First: не ходит в сеть, если файл в кэше', async () => {
  const sw = createWorker((u) => ok(u));
  await sw.lifecycle('install');
  const before = sw.fetched.length;
  await sw.request('/db.js');
  assert.equal(sw.fetched.length, before);
});

test('в sw.js нет вызовов IndexedDB', () => {
  assert.ok(!/indexedDB/.test(swSource));
});

test('все файлы оболочки существуют на диске', () => {
  const shell = [...swSource.match(/APP_SHELL = \[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const p of shell) {
    const file = p === '/' ? 'index.html' : p.slice(1);
    assert.ok(fs.existsSync(new URL(`../public/${file}`, import.meta.url)), p);
  }
});
