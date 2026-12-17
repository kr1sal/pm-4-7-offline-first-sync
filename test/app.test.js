import 'fake-indexeddb/auto';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import * as db from '../public/db.js';
import { createApp } from '../server.js';

const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/<script[^>]*src="\/app\.js"[^>]*><\/script>/, '');
const realFetch = globalThis.fetch;

let dir;
let dataFile;
let server;
let base;
let dom;
let doc;
let bootCount = 0;
const nav = { onLine: true };
let networkDown = false;

Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
globalThis.fetch = async (url, init) => {
  if (networkDown) throw new TypeError('Failed to fetch');
  return realFetch(typeof url === 'string' && url.startsWith('/') ? base + url : url, init);
};

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const stored = () => JSON.parse(fs.readFileSync(dataFile, 'utf8'));
const $ = (id) => doc.getElementById(id);
const rows = () => [...doc.querySelectorAll('#task-list > li')];
const rowByTitle = (t) => rows().find((li) => li.querySelector('.title').textContent === t);

async function resetDb() {
  await db.closeDB();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('offline-tracker-db');
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
}

async function boot() {
  dom = new JSDOM(html, { url: 'http://localhost:3000/' });
  doc = dom.window.document;
  globalThis.document = doc;
  globalThis.window = dom.window;
  await import(`../public/app.js?boot=${++bootCount}`);
  await settle();
}

async function addTask(title, priority = 'medium') {
  $('task-title').value = title;
  $('task-priority').value = priority;
  $('task-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
}

async function toggle(title) {
  const cb = rowByTitle(title).querySelector('input[type="checkbox"]');
  cb.checked = !cb.checked;
  cb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
}

async function remove(title) {
  rowByTitle(title).querySelector('[data-action="delete"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
}

function goOffline() {
  nav.onLine = false;
  networkDown = true;
  dom.window.dispatchEvent(new dom.window.Event('offline'));
}

async function goOnline() {
  nav.onLine = true;
  networkDown = false;
  dom.window.dispatchEvent(new dom.window.Event('online'));
  await settle(120);
}

beforeEach(async () => {
  await resetDb();
  nav.onLine = true;
  networkDown = false;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab47a-'));
  dataFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(dataFile, JSON.stringify([
    { id: 'old-1', title: 'Старая 1', priority: 'high', done: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'old-2', title: 'Старая 2', priority: 'low', done: true, createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' }
  ]));
  server = await listen(createApp({ dataFile }));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  server.close();
  dom?.window.close();
  fs.rmSync(dir, { recursive: true, force: true });
  await resetDb();
});

test('старт онлайн: задачи с сервера, статус «Онлайн», очередь пуста, всё синхронизировано', async () => {
  await boot();
  assert.deepEqual(rows().map((li) => li.querySelector('.title').textContent), ['Старая 1', 'Старая 2']);
  assert.equal($('net-status').textContent, 'Онлайн');
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  for (const li of rows()) assert.equal(li.querySelector('.badge').textContent, 'Синхронизировано');
  assert.ok(rowByTitle('Старая 2').querySelector('input').checked);
});

test('онлайн: новая задача сразу уходит на сервер, бейдж «Синхронизировано»', async () => {
  await boot();
  await addTask('Онлайн-задача', 'high');
  await settle(200);
  assert.equal(rowByTitle('Онлайн-задача').querySelector('.badge').textContent, 'Синхронизировано');
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  const saved = stored().find((t) => t.title === 'Онлайн-задача');
  assert.equal(saved.priority, 'high');
  assert.equal(saved.syncStatus, undefined);
});

test('сценарий 1: офлайн, 2 новые задачи, галочка, удаление старой -> 4 операции; F5 ничего не теряет', async () => {
  await boot();
  goOffline();
  assert.equal($('net-status').textContent, 'Офлайн');
  await addTask('Новая A', 'high');
  await addTask('Новая B');
  await toggle('Новая A');
  await remove('Старая 1');

  assert.equal($('queue-count').textContent, 'В очереди на отправку: 4');
  assert.equal(rowByTitle('Новая A').querySelector('.badge').textContent, 'Ожидает отправки');
  assert.equal(rowByTitle('Новая B').querySelector('.badge').textContent, 'Ожидает отправки');
  assert.ok(rowByTitle('Новая A').querySelector('input').checked);
  assert.equal(rowByTitle('Старая 1'), undefined);
  assert.ok($('log').textContent.includes('Офлайн: операция CREATE добавлена в очередь'));
  assert.ok($('log').textContent.includes('Офлайн: операция DELETE добавлена в очередь'));
  assert.deepEqual(stored().map((t) => t.id).sort(), ['old-1', 'old-2'], 'сервер ничего не получил');

  dom.window.close();
  await boot();
  assert.equal($('net-status').textContent, 'Офлайн');
  assert.ok(rowByTitle('Новая A'));
  assert.ok(rowByTitle('Новая B'));
  assert.ok(rowByTitle('Новая A').querySelector('input').checked);
  assert.equal(rowByTitle('Старая 1'), undefined);
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 4');
  assert.equal(rowByTitle('Новая B').querySelector('.badge').textContent, 'Ожидает отправки');
});

test('сценарий 2: после возвращения сети очередь отправляется сама, статусы synced, сервер обновлён', async () => {
  await boot();
  goOffline();
  await addTask('Новая A', 'high');
  await addTask('Новая B');
  await toggle('Новая A');
  await remove('Старая 1');
  await goOnline();

  assert.equal($('net-status').textContent, 'Онлайн');
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  for (const li of rows()) assert.equal(li.querySelector('.badge').textContent, 'Синхронизировано', li.textContent);
  const data = stored();
  assert.deepEqual(data.map((t) => t.title).sort(), ['Новая A', 'Новая B', 'Старая 2']);
  assert.equal(data.find((t) => t.title === 'Новая A').done, true);
  assert.equal(data.find((t) => t.title === 'Новая B').done, false);
  assert.ok($('log').textContent.includes('Сеть восстановлена'));
  assert.match($('log').textContent, /Синхронизация: отправлено 4 операции, ошибок 0/);
});

test('создание и удаление офлайн до синхронизации не оставляет следа на сервере', async () => {
  await boot();
  goOffline();
  await addTask('Временная');
  await remove('Временная');
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 2');
  await goOnline();
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  assert.ok(!stored().some((t) => t.title === 'Временная'));
  assert.ok($('log').textContent.includes('создана и удалена'));
});

test('кнопка «Синхронизировать сейчас» отправляет очередь, если сеть вернулась без события online', async () => {
  await boot();
  goOffline();
  await addTask('Ручная');
  nav.onLine = true;
  networkDown = false;
  $('sync-now').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle(120);
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  assert.ok(stored().some((t) => t.title === 'Ручная'));
});

test('сервер упал при «онлайне»: задача остаётся в очереди и локально', async () => {
  await boot();
  networkDown = true;
  await addTask('При упавшем сервере');
  await settle(100);
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 1');
  assert.equal(rowByTitle('При упавшем сервере').querySelector('.badge').textContent, 'Ожидает отправки');
  networkDown = false;
  $('sync-now').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle(120);
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 0');
  assert.ok(stored().some((t) => t.title === 'При упавшем сервере'));
});

test('старт полностью офлайн: список рисуется из IndexedDB без сети', async () => {
  await boot();
  dom.window.close();
  nav.onLine = false;
  networkDown = true;
  await boot();
  assert.deepEqual(rows().map((li) => li.querySelector('.title').textContent), ['Старая 1', 'Старая 2']);
  assert.equal($('net-status').textContent, 'Офлайн');
});

test('загрузка с сервера не затирает локальные pending-задачи', async () => {
  await boot();
  goOffline();
  await addTask('Локальная pending');
  dom.window.close();
  nav.onLine = true;
  networkDown = true;
  await boot();
  assert.ok(rowByTitle('Локальная pending'));
  assert.equal($('queue-count').textContent, 'В очереди на отправку: 1');
});

test('заголовок вставляется как текст (без HTML), пустой заголовок игнорируется', async () => {
  await boot();
  await addTask('<img src=x onerror=alert(1)>');
  assert.equal(doc.querySelectorAll('#task-list img').length, 0);
  assert.ok(rowByTitle('<img src=x onerror=alert(1)>'));
  const count = rows().length;
  await addTask('   ');
  assert.equal(rows().length, count);
});

test('журнал показывает не более 8 последних событий с временем', async () => {
  await boot();
  goOffline();
  for (let i = 0; i < 10; i++) await addTask(`Задача ${i}`);
  const lines = [...doc.querySelectorAll('#log li')].map((li) => li.textContent);
  assert.equal(lines.length, 8);
  assert.match(lines[0], /^\d\d:\d\d - /);
});

test('index.html: шапка со статусом сети, счётчиком и кнопкой; app.js грузится как module', () => {
  const raw = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(raw, /<script type="module" src="\/app\.js">/);
  assert.match(raw, /id="net-status"/);
  assert.match(raw, /В очереди на отправку/);
  assert.match(raw, /Синхронизировать сейчас/);
});
