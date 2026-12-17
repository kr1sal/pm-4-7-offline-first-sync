import 'fake-indexeddb/auto';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as db from '../public/db.js';

async function reset() {
  await db.closeDB();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('offline-tracker-db');
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
}

beforeEach(reset);

const task = (id, extra = {}) => ({ id, title: id, priority: 'medium', done: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', syncStatus: 'synced', ...extra });

test('БД создаёт два object store: tasks (keyPath id) и outbox (autoIncrement opId)', async () => {
  const conn = await db.openDB();
  assert.deepEqual([...conn.objectStoreNames].sort(), ['outbox', 'tasks']);
  const tx = conn.transaction(['tasks', 'outbox']);
  assert.equal(tx.objectStore('tasks').keyPath, 'id');
  assert.equal(tx.objectStore('outbox').keyPath, 'opId');
  assert.equal(tx.objectStore('outbox').autoIncrement, true);
});

test('openDB возвращает одно и то же соединение', async () => {
  assert.equal(await db.openDB(), await db.openDB());
});

test('tasks: putTask, getAllTasks, getTask, deleteTaskLocal', async () => {
  await db.putTask(task('a'));
  await db.putTask(task('b'));
  assert.deepEqual((await db.getAllTasks()).map((t) => t.id).sort(), ['a', 'b']);
  assert.equal((await db.getTask('a')).title, 'a');
  await db.putTask(task('a', { title: 'changed' }));
  assert.equal((await db.getAllTasks()).length, 2);
  assert.equal((await db.getTask('a')).title, 'changed');
  await db.deleteTaskLocal('a');
  assert.equal(await db.getTask('a'), undefined);
  await db.deleteTaskLocal('missing');
});

test('outbox: enqueueOp присваивает возрастающие opId, getOutbox отдаёт FIFO', async () => {
  const ids = [];
  for (const type of ['CREATE', 'UPDATE', 'DELETE']) ids.push(await db.enqueueOp({ type, taskId: 't', payload: {}, createdAt: Date.now(), retries: 0 }));
  assert.ok(ids[0] < ids[1] && ids[1] < ids[2]);
  assert.deepEqual((await db.getOutbox()).map((o) => o.type), ['CREATE', 'UPDATE', 'DELETE']);
});

test('outbox: removeOp и updateOp', async () => {
  const a = await db.enqueueOp({ type: 'CREATE', taskId: 'a', payload: {}, retries: 0 });
  const b = await db.enqueueOp({ type: 'UPDATE', taskId: 'a', payload: {}, retries: 0 });
  const [first] = await db.getOutbox();
  await db.updateOp({ ...first, retries: 3 });
  assert.equal((await db.getOutbox())[0].retries, 3);
  assert.equal((await db.getOutbox()).length, 2);
  await db.removeOp(a);
  assert.deepEqual((await db.getOutbox()).map((o) => o.opId), [b]);
});

test('replaceAllSyncedTasks: добавляет серверные, помечает synced', async () => {
  const written = await db.replaceAllSyncedTasks([{ id: 's1', title: 'S1' }, { id: 's2', title: 'S2' }]);
  assert.equal(written, 2);
  const all = await db.getAllTasks();
  assert.deepEqual(all.map((t) => [t.id, t.syncStatus]).sort(), [['s1', 'synced'], ['s2', 'synced']]);
});

test('replaceAllSyncedTasks: pending-задачи не перезатираются и не удаляются', async () => {
  await db.putTask(task('local', { syncStatus: 'pending', title: 'Моя локальная' }));
  await db.putTask(task('edited', { syncStatus: 'pending', title: 'Локальная правка', done: true }));
  await db.replaceAllSyncedTasks([{ id: 'edited', title: 'Серверная версия', done: false }, { id: 'srv', title: 'Серверная' }]);
  const byId = Object.fromEntries((await db.getAllTasks()).map((t) => [t.id, t]));
  assert.equal(byId.local.title, 'Моя локальная');
  assert.equal(byId.edited.title, 'Локальная правка');
  assert.equal(byId.edited.done, true);
  assert.equal(byId.srv.syncStatus, 'synced');
});

test('replaceAllSyncedTasks: удаляет synced-задачи, которых больше нет на сервере', async () => {
  await db.putTask(task('old-synced'));
  await db.replaceAllSyncedTasks([{ id: 'x', title: 'X' }]);
  assert.equal(await db.getTask('old-synced'), undefined);
  assert.ok(await db.getTask('x'));
});

test('replaceAllSyncedTasks: не воскрешает задачи с отложенным DELETE', async () => {
  await db.enqueueOp({ type: 'DELETE', taskId: 'dead', payload: { id: 'dead' }, retries: 0 });
  await db.replaceAllSyncedTasks([{ id: 'dead', title: 'Ещё на сервере' }, { id: 'alive', title: 'A' }]);
  assert.equal(await db.getTask('dead'), undefined);
  assert.ok(await db.getTask('alive'));
});

test('markTaskSyncedIfIdle: synced, если в очереди нет операций по задаче', async () => {
  await db.putTask(task('m', { syncStatus: 'pending' }));
  assert.equal(await db.markTaskSyncedIfIdle('m'), true);
  assert.equal((await db.getTask('m')).syncStatus, 'synced');
});

test('markTaskSyncedIfIdle: остаётся pending, если есть более новая операция', async () => {
  await db.putTask(task('m', { syncStatus: 'pending' }));
  await db.enqueueOp({ type: 'UPDATE', taskId: 'm', payload: {}, retries: 0 });
  assert.equal(await db.markTaskSyncedIfIdle('m'), false);
  assert.equal((await db.getTask('m')).syncStatus, 'pending');
});

test('markTaskSyncedIfIdle: удалённая задача не воскрешается', async () => {
  assert.equal(await db.markTaskSyncedIfIdle('ghost'), false);
  assert.equal(await db.getTask('ghost'), undefined);
});

test('markTaskSyncedIfIdle: можно выставить статус error', async () => {
  await db.putTask(task('e', { syncStatus: 'pending' }));
  await db.markTaskSyncedIfIdle('e', 'error');
  assert.equal((await db.getTask('e')).syncStatus, 'error');
});

test('db.js не вызывает fetch (нет сети внутри транзакций)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../public/db.js', import.meta.url), 'utf8');
  assert.ok(!/\bfetch\s*\(/.test(src));
});
