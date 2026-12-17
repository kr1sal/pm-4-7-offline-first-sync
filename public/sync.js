import {
  getOutbox, removeOp, updateOp, getAllTasks, replaceAllSyncedTasks, markTaskSyncedIfIdle
} from './db.js';

let isSyncing = false;

export const isSyncRunning = () => isSyncing;

function defaultFetch(...args) {
  return fetch(...args);
}

function defaultOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function requestFor(op) {
  const json = { 'Content-Type': 'application/json' };
  switch (op.type) {
    case 'CREATE': {
      const { syncStatus, ...task } = op.payload;
      return ['/api/tasks', { method: 'POST', headers: json, body: JSON.stringify(task) }];
    }
    case 'UPDATE': {
      const { title, done, priority, updatedAt } = op.payload;
      const fields = Object.fromEntries(Object.entries({ title, done, priority, updatedAt }).filter(([, v]) => v !== undefined));
      return [`/api/tasks/${encodeURIComponent(op.taskId)}`, { method: 'PATCH', headers: json, body: JSON.stringify(fields) }];
    }
    case 'DELETE':
      return [`/api/tasks/${encodeURIComponent(op.taskId)}`, { method: 'DELETE' }];
    default:
      return null;
  }
}

async function squashFreshPairs(queue, log) {
  const fresh = (op) => op.retries === 0 && !op.lastAttemptAt;
  const dropIds = new Set();
  for (const op of queue) {
    if (op.type !== 'DELETE') continue;
    const related = queue.filter((o) => o.taskId === op.taskId);
    const create = related.find((o) => o.type === 'CREATE');
    if (create && related.every(fresh)) {
      for (const o of related) dropIds.add(o.opId);
      log(`Задача создана и удалена до отправки: ${related.length} операций убрано из очереди`);
    }
  }
  for (const id of dropIds) await removeOp(id);
  return queue.filter((o) => !dropIds.has(o.opId));
}

export async function syncOutbox({ onProgress, onLog, fetchImpl = defaultFetch, isOnline = defaultOnline } = {}) {
  const log = (text) => { if (onLog) onLog(text); };
  if (isSyncing) return { skipped: true, reason: 'busy', sent: 0, failed: 0, rejected: 0 };
  if (!isOnline()) return { skipped: true, reason: 'offline', sent: 0, failed: 0, rejected: 0 };

  isSyncing = true;
  const summary = { skipped: false, sent: 0, failed: 0, rejected: 0, stopped: false };
  try {
    let first = true;
    while (true) {
      let queue = await getOutbox();
      if (first) queue = await squashFreshPairs(queue, log);
      first = false;
      if (queue.length === 0) break;

      for (const op of queue) {
        const request = requestFor(op);
        if (!request) {
          await removeOp(op.opId);
          summary.rejected++;
          continue;
        }

        let response = null;
        try {
          response = await fetchImpl(request[0], request[1]);
        } catch {
          response = null;
        }

        if (!response || response.status >= 500) {
          await updateOp({ ...op, retries: op.retries + 1, lastAttemptAt: Date.now() });
          summary.failed++;
          summary.stopped = true;
          log(`Нет связи с сервером: операция ${op.type} осталась в очереди`);
          return summary;
        }

        await removeOp(op.opId);
        if (response.status >= 200 && response.status < 300) {
          summary.sent++;
          await markTaskSyncedIfIdle(op.taskId);
        } else if (op.type === 'DELETE' && response.status === 404) {
          summary.sent++;
        } else {
          summary.rejected++;
          await markTaskSyncedIfIdle(op.taskId, 'error');
          log(`Сервер отклонил операцию ${op.type} (код ${response.status})`);
        }
        if (onProgress) onProgress(op, response.status);
      }
    }
    return summary;
  } finally {
    isSyncing = false;
  }
}

export async function pullFromServer({ fetchImpl = defaultFetch } = {}) {
  if ((await getOutbox()).length > 0) return { skipped: true, reason: 'outbox-not-empty' };
  const response = await fetchImpl('/api/tasks');
  if (!response.ok) return { skipped: true, reason: `status-${response.status}` };
  const serverTasks = await response.json();
  const written = await replaceAllSyncedTasks(serverTasks);
  return { skipped: false, written };
}

export async function syncAll(options = {}) {
  const push = await syncOutbox(options);
  if (push.skipped || push.stopped) return { push, pull: { skipped: true, reason: 'push-incomplete' } };
  try {
    const pull = await pullFromServer(options);
    return { push, pull };
  } catch {
    return { push, pull: { skipped: true, reason: 'network' } };
  }
}

export async function pendingCount() {
  return (await getOutbox()).length;
}

export async function listTasksForUi() {
  const tasks = await getAllTasks();
  return tasks.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}
