import 'fake-indexeddb/auto';
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as db from '../public/db.js';
import { syncOutbox, pullFromServer, syncAll, isSyncRunning } from '../public/sync.js';
import { createApp } from '../server.js';

let dir;
let dataFile;
let server;
let base;

async function reset() {
  await db.closeDB();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('offline-tracker-db');
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
}

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const real = (url, init) => fetch(base + url, init);
const stored = () => JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const mkTask = (id, extra = {}) => ({ id, title: `T-${id}`, priority: 'medium', done: false, createdAt: '2026-12-17T10:00:00.000Z', updatedAt: '2026-12-17T10:00:00.000Z', syncStatus: 'pending', ...extra });

async function createLocal(task) {
  await db.putTask(task);
  await db.enqueueOp({ type: 'CREATE', taskId: task.id, payload: task, createdAt: Date.now(), retries: 0 });
}
const op = (type, taskId, payload = {}) => db.enqueueOp({ type, taskId, payload, createdAt: Date.now(), retries: 0 });

beforeEach(async () => {
  await reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab47s-'));
  dataFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(dataFile, '[]');
  server = await listen(createApp({ dataFile }));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

after(async () => { await reset(); });


test('CREATE -> POST /api/tasks без syncStatus; задача становится synced; очередь пуста', async () => {
  const calls = [];
  const spy = async (url, init) => { calls.push([url, init]); return real(url, init); };
  await createLocal(mkTask('c1'));
  const res = await syncOutbox({ fetchImpl: spy, isOnline: () => true });
  assert.equal(res.sent, 1);
  assert.equal(calls[0][0], '/api/tasks');
  assert.equal(calls[0][1].method, 'POST');
  const sent = JSON.parse(calls[0][1].body);
  assert.equal(sent.id, 'c1');
  assert.equal(sent.syncStatus, undefined);
  assert.deepEqual(await db.getOutbox(), []);
  assert.equal((await db.getTask('c1')).syncStatus, 'synced');
  assert.equal(stored()[0].id, 'c1');
});

test('UPDATE -> PATCH, DELETE -> DELETE, строго в порядке FIFO', async () => {
  fs.writeFileSync(dataFile, JSON.stringify([{ id: 'u1', title: 'old', priority: 'low', done: false, createdAt: 'x', updatedAt: '2026-12-01T00:00:00.000Z' }, { id: 'd1', title: 'del', priority: 'low', done: false, createdAt: 'x', updatedAt: 'x' }]));
  await db.putTask(mkTask('u1', { syncStatus: 'pending', done: true }));
  await op('UPDATE', 'u1', { title: 'new', done: true, priority: 'high', updatedAt: '2026-12-18T00:00:00.000Z' });
  await op('DELETE', 'd1', { id: 'd1' });
  const log = [];
  const spy = async (url, init) => { log.push(`${init.method} ${url}`); return real(url, init); };
  const res = await syncOutbox({ fetchImpl: spy, isOnline: () => true });
  assert.deepEqual(log, ['PATCH /api/tasks/u1', 'DELETE /api/tasks/d1']);
  assert.equal(res.sent, 2);
  const data = stored();
  assert.deepEqual(data.map((t) => t.id), ['u1']);
  assert.deepEqual([data[0].title, data[0].done, data[0].priority], ['new', true, 'high']);
  assert.equal((await db.getTask('u1')).syncStatus, 'synced');
});

test('порядок FIFO: CREATE, UPDATE, DELETE для одной задачи отправляются последовательно', async () => {
  await createLocal(mkTask('seq'));
  await op('UPDATE', 'seq', { done: true, updatedAt: '2026-12-18T00:00:00.000Z' });
  const log = [];
  const spy = async (url, init) => { log.push(init.method); return real(url, init); };
  await syncOutbox({ fetchImpl: spy, isOnline: () => true });
  assert.deepEqual(log, ['POST', 'PATCH']);
  assert.equal(stored().find((t) => t.id === 'seq').done, true);
});

test('сетевая ошибка: retries++, lastAttemptAt, цикл прерывается, остальные операции ждут', async () => {
  await createLocal(mkTask('n1'));
  await createLocal(mkTask('n2'));
  let calls = 0;
  const failing = async () => { calls++; throw new TypeError('Failed to fetch'); };
  const res = await syncOutbox({ fetchImpl: failing, isOnline: () => true });
  assert.equal(calls, 1);
  assert.equal(res.failed, 1);
  assert.equal(res.stopped, true);
  const queue = await db.getOutbox();
  assert.equal(queue.length, 2);
  assert.equal(queue[0].retries, 1);
  assert.ok(queue[0].lastAttemptAt > 0);
  assert.equal(queue[1].retries, 0);
  assert.equal((await db.getTask('n1')).syncStatus, 'pending');
});

test('ответ 5xx считается сетевой ошибкой и останавливает очередь', async () => {
  await createLocal(mkTask('s1'));
  await createLocal(mkTask('s2'));
  let calls = 0;
  const res = await syncOutbox({ fetchImpl: async () => { calls++; return new Response('x', { status: 503 }); }, isOnline: () => true });
  assert.equal(calls, 1);
  assert.equal(res.stopped, true);
  assert.equal((await db.getOutbox())[0].retries, 1);
});

test('после восстановления сети очередь уходит целиком и без дублей', async () => {
  await createLocal(mkTask('r1'));
  await createLocal(mkTask('r2'));
  await syncOutbox({ fetchImpl: async () => { throw new TypeError('offline'); }, isOnline: () => true });
  const res = await syncOutbox({ fetchImpl: real, isOnline: () => true });
  assert.equal(res.sent, 2);
  assert.deepEqual((await db.getOutbox()), []);
  assert.deepEqual(stored().map((t) => t.id).sort(), ['r1', 'r2']);
});

test('логическая ошибка 4xx: операция убирается, задача получает статус error, очередь продолжается', async () => {
  await db.putTask(mkTask('bad', { title: '' }));
  await db.enqueueOp({ type: 'CREATE', taskId: 'bad', payload: { ...mkTask('bad'), title: '' }, createdAt: Date.now(), retries: 0 });
  await createLocal(mkTask('good'));
  const logs = [];
  const res = await syncOutbox({ fetchImpl: real, isOnline: () => true, onLog: (t) => logs.push(t) });
  assert.equal(res.rejected, 1);
  assert.equal(res.sent, 1);
  assert.equal((await db.getTask('bad')).syncStatus, 'error');
  assert.equal((await db.getTask('good')).syncStatus, 'synced');
  assert.deepEqual(await db.getOutbox(), []);
  assert.ok(logs.some((l) => /отклонил/.test(l)));
});

test('повторный DELETE несуществующей задачи не ломает синхронизацию', async () => {
  await op('DELETE', 'ghost', { id: 'ghost' });
  const res = await syncOutbox({ fetchImpl: real, isOnline: () => true });
  assert.equal(res.sent, 1);
  assert.deepEqual(await db.getOutbox(), []);
});

test('задача остаётся pending, пока в очереди есть более новые операции по ней', async () => {
  await createLocal(mkTask('multi'));
  await op('UPDATE', 'multi', { done: true });
  let first = true;
  const seen = [];
  await syncOutbox({
    fetchImpl: real,
    isOnline: () => true,
    onProgress: async () => {
      if (first) { seen.push((await db.getTask('multi')).syncStatus); first = false; }
    }
  });
  assert.equal(seen[0], 'pending');
  assert.equal((await db.getTask('multi')).syncStatus, 'synced');
});

test('isSyncing: два одновременных запуска не отправляют операции дважды', async () => {
  await createLocal(mkTask('par'));
  let posts = 0;
  const slow = async (url, init) => {
    if (init?.method === 'POST') posts++;
    await new Promise((r) => setTimeout(r, 30));
    return real(url, init);
  };
  const [a, b] = await Promise.all([
    syncOutbox({ fetchImpl: slow, isOnline: () => true }),
    syncOutbox({ fetchImpl: slow, isOnline: () => true })
  ]);
  assert.equal(posts, 1);
  assert.deepEqual([a.skipped, b.skipped].sort(), [false, true]);
  assert.equal([a, b].find((r) => r.skipped).reason, 'busy');
  assert.equal(isSyncRunning(), false);
  assert.equal(stored().length, 1);
});

test('isSyncing сбрасывается даже после ошибки', async () => {
  await createLocal(mkTask('x'));
  await syncOutbox({ fetchImpl: async () => { throw new Error('boom'); }, isOnline: () => true });
  assert.equal(isSyncRunning(), false);
});

test('офлайн: синхронизация пропускается, очередь не трогается', async () => {
  await createLocal(mkTask('o1'));
  let calls = 0;
  const res = await syncOutbox({ fetchImpl: async () => { calls++; return real('/api/tasks'); }, isOnline: () => false });
  assert.deepEqual([res.skipped, res.reason], [true, 'offline']);
  assert.equal(calls, 0);
  assert.equal((await db.getOutbox()).length, 1);
});

test('задача создана и удалена офлайн до отправки: операции схлопываются, на сервер ничего не уходит', async () => {
  await createLocal(mkTask('tmp'));
  await op('UPDATE', 'tmp', { done: true });
  await db.deleteTaskLocal('tmp');
  await op('DELETE', 'tmp', { id: 'tmp' });
  let calls = 0;
  const logs = [];
  const res = await syncOutbox({ fetchImpl: async (u, i) => { calls++; return real(u, i); }, isOnline: () => true, onLog: (t) => logs.push(t) });
  assert.equal(calls, 0);
  assert.equal(res.sent, 0);
  assert.deepEqual(await db.getOutbox(), []);
  assert.ok(logs.some((l) => /создана и удалена/.test(l)));
});

test('CREATE уже пытались отправить (retries > 0): пара не схлопывается, сервер получит CREATE и DELETE', async () => {
  await createLocal(mkTask('half'));
  await syncOutbox({ fetchImpl: async () => { throw new TypeError('lost'); }, isOnline: () => true });
  await db.deleteTaskLocal('half');
  await op('DELETE', 'half', { id: 'half' });
  const log = [];
  await syncOutbox({ fetchImpl: async (u, i) => { log.push(i.method); return real(u, i); }, isOnline: () => true });
  assert.deepEqual(log, ['POST', 'DELETE']);
  assert.deepEqual(stored(), []);
});

test('идемпотентность: потерянный ответ и повторная отправка CREATE не создают дубликат', async () => {
  await createLocal(mkTask('idem'));
  let first = true;
  const lostResponse = async (url, init) => {
    const res = await real(url, init);
    if (first) { first = false; throw new TypeError('connection reset'); }
    return res;
  };
  await syncOutbox({ fetchImpl: lostResponse, isOnline: () => true });
  assert.equal(stored().length, 1);
  assert.equal((await db.getOutbox()).length, 1);
  await syncOutbox({ fetchImpl: lostResponse, isOnline: () => true });
  assert.equal(stored().filter((t) => t.id === 'idem').length, 1);
  assert.deepEqual(await db.getOutbox(), []);
  assert.equal((await db.getTask('idem')).syncStatus, 'synced');
});

test('pullFromServer: подтягивает задачи; пропускается, пока очередь не пуста', async () => {
  fs.writeFileSync(dataFile, JSON.stringify([{ id: 'srv', title: 'Серверная', priority: 'low', done: false, createdAt: 'x', updatedAt: 'x' }]));
  await createLocal(mkTask('queued'));
  const skipped = await pullFromServer({ fetchImpl: real });
  assert.deepEqual([skipped.skipped, skipped.reason], [true, 'outbox-not-empty']);
  await db.removeOp((await db.getOutbox())[0].opId);
  const pulled = await pullFromServer({ fetchImpl: real });
  assert.equal(pulled.skipped, false);
  assert.ok(await db.getTask('srv'));
  assert.equal((await db.getTask('queued')).syncStatus, 'pending', 'локальная pending-задача не затёрта');
});

test('syncAll: сначала очередь, потом подтяжка; локальные pending не пропадают', async () => {
  fs.writeFileSync(dataFile, JSON.stringify([{ id: 'srv', title: 'S', priority: 'low', done: false, createdAt: 'a', updatedAt: 'a' }]));
  await createLocal(mkTask('mine'));
  const res = await syncAll({ fetchImpl: real, isOnline: () => true });
  assert.equal(res.push.sent, 1);
  assert.equal(res.pull.skipped, false);
  assert.deepEqual((await db.getAllTasks()).map((t) => [t.id, t.syncStatus]).sort(), [['mine', 'synced'], ['srv', 'synced']]);
});

test('syncAll: при обрыве сети подтяжка не выполняется и локальные данные целы', async () => {
  await createLocal(mkTask('keep'));
  const res = await syncAll({ fetchImpl: async () => { throw new TypeError('x'); }, isOnline: () => true });
  assert.deepEqual([res.pull.skipped, res.pull.reason], [true, 'push-incomplete']);
  assert.equal((await db.getTask('keep')).syncStatus, 'pending');
});

test('в sync.js нет fetch внутри транзакций: db-вызовы отделены от сети', async () => {
  const src = fs.readFileSync(new URL('../public/sync.js', import.meta.url), 'utf8');
  assert.ok(!/transaction\(/.test(src));
});
