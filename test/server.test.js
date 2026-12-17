import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';

let dir;
let dataFile;
let server;
let base;

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const stored = () => JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const post = (body) => fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const patch = (id, body) => fetch(`${base}/api/tasks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const del = (id) => fetch(`${base}/api/tasks/${id}`, { method: 'DELETE' });
const task = (id, extra = {}) => ({ id, title: `Задача ${id}`, priority: 'high', done: false, updatedAt: '2026-12-17T10:00:00.000Z', ...extra });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab47-'));
  dataFile = path.join(dir, 'data', 'tasks.json');
  server = await listen(createApp({ dataFile }));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GET /api/tasks: пустой список, если файла ещё нет', async () => {
  const res = await fetch(`${base}/api/tasks`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test('POST: новая задача даёт 201 и сохраняется в tasks.json', async () => {
  const res = await post(task('a1'));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.id, 'a1');
  assert.equal(body.title, 'Задача a1');
  assert.equal(body.priority, 'high');
  assert.equal(body.done, false);
  assert.equal(body.updatedAt, '2026-12-17T10:00:00.000Z');
  assert.ok(body.createdAt);
  assert.deepEqual(stored().map((t) => t.id), ['a1']);
});

test('POST идемпотентен: тот же id даёт 200, запись не дублируется, исходные данные не меняются', async () => {
  await post(task('dup'));
  const second = await post(task('dup', { title: 'Другое название', done: true }));
  assert.equal(second.status, 200);
  const body = await second.json();
  assert.equal(body.title, 'Задача dup');
  assert.equal(body.done, false);
  assert.equal(stored().filter((t) => t.id === 'dup').length, 1);
});

test('POST: два одинаковых запроса подряд оставляют одну запись (сценарий 3)', async () => {
  const [a, b] = [await post(task('twice')), await post(task('twice'))];
  assert.deepEqual([a.status, b.status], [201, 200]);
  assert.equal(stored().filter((t) => t.id === 'twice').length, 1);
});

test('POST: 10 параллельных запросов с одним id дают ровно один 201 и одну запись', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => post(task('race'))));
  const statuses = results.map((r) => r.status).sort();
  assert.equal(statuses.filter((s) => s === 201).length, 1);
  assert.equal(statuses.filter((s) => s === 200).length, 9);
  assert.equal(stored().filter((t) => t.id === 'race').length, 1);
});

test('POST: параллельные разные задачи не теряются', async () => {
  const before = stored().length;
  await Promise.all(Array.from({ length: 15 }, (_, i) => post(task(`p${i}`))));
  assert.equal(stored().length, before + 15);
});

test('POST: лишние поля клиента (syncStatus) не сохраняются', async () => {
  await post({ ...task('clean'), syncStatus: 'pending', hack: 1 });
  const saved = stored().find((t) => t.id === 'clean');
  assert.equal(saved.syncStatus, undefined);
  assert.equal(saved.hack, undefined);
});

test('POST: значения по умолчанию', async () => {
  const res = await post({ id: 'min', title: '  Только название  ' });
  const body = await res.json();
  assert.equal(body.title, 'Только название');
  assert.equal(body.priority, 'medium');
  assert.equal(body.done, false);
});

test('POST: валидация даёт 400', async () => {
  for (const bad of [{}, { id: '', title: 'x' }, { id: 'v1' }, { id: 'v2', title: '   ' }, { id: 'v3', title: 'x', priority: 'urgent' }, { id: 'v4', title: 'x', done: 'yes' }, { id: 'v5', title: 'x', updatedAt: 'вчера' }, { id: 5, title: 'x' }, { id: 'v6', title: 'x'.repeat(201) }]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.ok(!stored().some((t) => t.id.startsWith('v')));
});

test('POST: некорректный JSON даёт 400', async () => {
  const res = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
});

test('GET /api/tasks возвращает все задачи', async () => {
  const list = await (await fetch(`${base}/api/tasks`)).json();
  assert.ok(list.length >= 3);
  assert.ok(list.some((t) => t.id === 'a1'));
});

test('PATCH: обновляет поля и сохраняет в файл', async () => {
  await post(task('upd'));
  const res = await patch('upd', { title: 'Новое', done: true, priority: 'low', updatedAt: '2026-12-18T00:00:00.000Z' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.title, body.done, body.priority, body.updatedAt], ['Новое', true, 'low', '2026-12-18T00:00:00.000Z']);
  assert.equal(stored().find((t) => t.id === 'upd').done, true);
});

test('PATCH: частичное обновление не трогает остальное; updatedAt ставится сервером при отсутствии', async () => {
  await post(task('part'));
  const body = await (await patch('part', { done: true })).json();
  assert.equal(body.title, 'Задача part');
  assert.equal(body.priority, 'high');
  assert.equal(body.done, true);
  assert.notEqual(body.updatedAt, '2026-12-17T10:00:00.000Z');
});

test('PATCH: id менять нельзя, лишние поля игнорируются', async () => {
  await post(task('keep'));
  const body = await (await patch('keep', { id: 'other', createdAt: '2000-01-01T00:00:00.000Z', done: true })).json();
  assert.equal(body.id, 'keep');
  assert.notEqual(body.createdAt, '2000-01-01T00:00:00.000Z');
});

test('PATCH: несуществующая задача даёт 404, плохие поля 400', async () => {
  assert.equal((await patch('nope', { done: true })).status, 404);
  await post(task('bad'));
  assert.equal((await patch('bad', { done: 'x' })).status, 400);
  assert.equal((await patch('bad', { title: '' })).status, 400);
});

test('DELETE: удаляет (204) и идемпотентен при повторе', async () => {
  await post(task('gone'));
  assert.equal((await del('gone')).status, 204);
  assert.ok(!stored().some((t) => t.id === 'gone'));
  assert.equal((await del('gone')).status, 204);
  assert.equal((await del('never-existed')).status, 204);
});

test('данные переживают перезапуск сервера', async () => {
  await post(task('persist'));
  server.close();
  server = await listen(createApp({ dataFile }));
  base = `http://127.0.0.1:${server.address().port}`;
  const list = await (await fetch(`${base}/api/tasks`)).json();
  assert.ok(list.some((t) => t.id === 'persist'));
});

test('статика: index.html, db.js, sync.js, app.js, sw.js; sw.js no-cache', async () => {
  for (const p of ['/', '/index.html', '/styles.css', '/app.js', '/db.js', '/sync.js', '/sw.js']) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200, p);
    await res.arrayBuffer();
  }
  assert.equal((await fetch(`${base}/sw.js`)).headers.get('cache-control'), 'no-cache');
});

test('стартовый data/tasks.json валиден и содержит примеры', () => {
  const sample = JSON.parse(fs.readFileSync(new URL('../data/tasks.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(sample) && sample.length >= 2);
  for (const t of sample) assert.ok(t.id && t.title && t.priority && typeof t.done === 'boolean' && t.updatedAt);
});
