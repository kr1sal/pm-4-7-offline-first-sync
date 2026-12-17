import { getTask, putTask, deleteTaskLocal, enqueueOp } from './db.js';
import { syncAll, pendingCount, listTasksForUi } from './sync.js';

const $ = (id) => document.getElementById(id);
const els = {
  net: $('net-status'),
  queue: $('queue-count'),
  syncNow: $('sync-now'),
  form: $('task-form'),
  title: $('task-title'),
  priority: $('task-priority'),
  list: $('task-list'),
  empty: $('empty'),
  log: $('log'),
  sw: $('sw-status')
};

const PRIORITY_LABELS = { low: 'Низкий', medium: 'Средний', high: 'Высокий' };
const BADGES = {
  synced: ['Синхронизировано', 'badge synced'],
  pending: ['Ожидает отправки', 'badge pending'],
  error: ['Ошибка отправки', 'badge error']
};
const LOG_LIMIT = 8;
const logEntries = [];

const isOnline = () => navigator.onLine !== false;

function plural(n, forms) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

function log(text) {
  const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  logEntries.unshift(`${time} - ${text}`);
  logEntries.length = Math.min(logEntries.length, LOG_LIMIT);
  els.log.replaceChildren(...logEntries.map((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    return li;
  }));
}

function renderNetwork() {
  const online = isOnline();
  els.net.textContent = online ? 'Онлайн' : 'Офлайн';
  els.net.className = online ? 'net online' : 'net offline';
}

function taskItem(task) {
  const li = document.createElement('li');
  li.className = task.done ? 'task done' : 'task';
  li.dataset.id = task.id;

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = task.done;
  checkbox.dataset.action = 'toggle';
  checkbox.setAttribute('aria-label', 'Выполнено');

  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = task.title;

  const priority = document.createElement('span');
  priority.className = `priority ${task.priority}`;
  priority.textContent = PRIORITY_LABELS[task.priority] || task.priority;

  const [badgeText, badgeClass] = BADGES[task.syncStatus] || BADGES.pending;
  const badge = document.createElement('span');
  badge.className = badgeClass;
  badge.textContent = badgeText;

  const del = document.createElement('button');
  del.type = 'button';
  del.dataset.action = 'delete';
  del.textContent = 'Удалить';

  li.append(checkbox, title, priority, badge, del);
  return li;
}

async function render() {
  const [tasks, queued] = await Promise.all([listTasksForUi(), pendingCount()]);
  els.list.replaceChildren(...tasks.map(taskItem));
  els.empty.hidden = tasks.length > 0;
  els.queue.textContent = `В очереди на отправку: ${queued}`;
}

async function runSync() {
  if (!isOnline()) {
    log('Офлайн: синхронизация невозможна');
    return;
  }
  const { push, pull } = await syncAll({ onLog: log });
  if (push.skipped && push.reason === 'busy') return;
  const total = push.sent + push.failed + push.rejected;
  if (total > 0) {
    const errors = push.failed + push.rejected;
    log(`Синхронизация: отправлено ${push.sent} ${plural(push.sent, ['операция', 'операции', 'операций'])}, ошибок ${errors}`);
  }
  if (!pull.skipped) log(`Данные с сервера получены (${pull.written})`);
  await render();
}

async function afterAction(type) {
  await render();
  if (isOnline()) {
    await runSync();
  } else {
    log(`Офлайн: операция ${type} добавлена в очередь`);
  }
}

async function addTask(title, priority) {
  const now = new Date().toISOString();
  const task = {
    id: crypto.randomUUID(),
    title,
    priority,
    done: false,
    createdAt: now,
    updatedAt: now,
    syncStatus: 'pending'
  };
  await putTask(task);
  await enqueueOp({ type: 'CREATE', taskId: task.id, payload: task, createdAt: Date.now(), retries: 0 });
  await afterAction('CREATE');
}

async function toggleTask(id) {
  const task = await getTask(id);
  if (!task) return;
  const updated = { ...task, done: !task.done, updatedAt: new Date().toISOString(), syncStatus: 'pending' };
  await putTask(updated);
  await enqueueOp({
    type: 'UPDATE',
    taskId: id,
    payload: { title: updated.title, done: updated.done, priority: updated.priority, updatedAt: updated.updatedAt },
    createdAt: Date.now(),
    retries: 0
  });
  await afterAction('UPDATE');
}

async function removeTask(id) {
  await deleteTaskLocal(id);
  await enqueueOp({ type: 'DELETE', taskId: id, payload: { id }, createdAt: Date.now(), retries: 0 });
  await afterAction('DELETE');
}

els.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const title = els.title.value.trim();
  if (!title) {
    els.title.focus();
    return;
  }
  els.title.value = '';
  await addTask(title, els.priority.value);
});

els.list.addEventListener('change', async (event) => {
  const target = event.target.closest('[data-action="toggle"]');
  const id = target?.closest('[data-id]')?.dataset.id;
  if (id) await toggleTask(id);
});

els.list.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action="delete"]');
  const id = target?.closest('[data-id]')?.dataset.id;
  if (id) await removeTask(id);
});

els.syncNow.addEventListener('click', runSync);

window.addEventListener('online', async () => {
  renderNetwork();
  log('Сеть восстановлена');
  await runSync();
});

window.addEventListener('offline', () => {
  renderNetwork();
  log('Сеть пропала: изменения сохраняются локально');
});

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    els.sw.textContent = 'Service Worker: не поддерживается';
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    els.sw.textContent = `Service Worker: активен (scope ${reg.scope})`;
  } catch (err) {
    els.sw.textContent = `Service Worker: ошибка регистрации (${err.message})`;
  }
}

renderNetwork();
await render();
registerServiceWorker();
if (isOnline()) await runSync();
