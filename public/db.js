const DB_NAME = 'offline-tracker-db';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('tasks')) {
        db.createObjectStore('tasks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'opId', autoIncrement: true });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error);
    };
  });
  return dbPromise;
}

export async function closeDB() {
  if (!dbPromise) return;
  const db = await dbPromise;
  db.close();
  dbPromise = null;
}

export async function runStore(storeName, mode, action) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = action(store);
    let result;
    req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || req.error);
  });
}

export const getAllTasks = () => runStore('tasks', 'readonly', (s) => s.getAll());
export const getTask = (id) => runStore('tasks', 'readonly', (s) => s.get(id));
export const putTask = (task) => runStore('tasks', 'readwrite', (s) => s.put(task));
export const deleteTaskLocal = (id) => runStore('tasks', 'readwrite', (s) => s.delete(id));

export const enqueueOp = (op) => runStore('outbox', 'readwrite', (s) => s.add(op));
export const getOutbox = () => runStore('outbox', 'readonly', (s) => s.getAll());
export const removeOp = (opId) => runStore('outbox', 'readwrite', (s) => s.delete(opId));
export const updateOp = (op) => runStore('outbox', 'readwrite', (s) => s.put(op));

async function multiStoreTx(action) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['tasks', 'outbox'], 'readwrite');
    let result;
    action(tx.objectStore('tasks'), tx.objectStore('outbox'), (value) => { result = value; });
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function replaceAllSyncedTasks(serverTasks) {
  return multiStoreTx((tasks, outbox, setResult) => {
    const localReq = tasks.getAll();
    const outboxReq = outbox.getAll();
    let pending = 2;
    const proceed = () => {
      if (--pending > 0) return;
      const local = localReq.result;
      const ops = outboxReq.result;
      const protectedIds = new Set(local.filter((t) => t.syncStatus !== 'synced').map((t) => t.id));
      for (const op of ops) if (op.type === 'DELETE') protectedIds.add(op.taskId);
      const serverIds = new Set(serverTasks.map((t) => t.id));
      let written = 0;
      for (const t of local) {
        if (t.syncStatus === 'synced' && !serverIds.has(t.id)) tasks.delete(t.id);
      }
      for (const t of serverTasks) {
        if (protectedIds.has(t.id)) continue;
        tasks.put({ ...t, syncStatus: 'synced' });
        written++;
      }
      setResult(written);
    };
    localReq.onsuccess = proceed;
    outboxReq.onsuccess = proceed;
  });
}

export function markTaskSyncedIfIdle(taskId, status = 'synced') {
  return multiStoreTx((tasks, outbox, setResult) => {
    const opsReq = outbox.getAll();
    opsReq.onsuccess = () => {
      const hasMore = opsReq.result.some((op) => op.taskId === taskId);
      if (hasMore) { setResult(false); return; }
      const taskReq = tasks.get(taskId);
      taskReq.onsuccess = () => {
        const task = taskReq.result;
        if (!task) { setResult(false); return; }
        tasks.put({ ...task, syncStatus: status });
        setResult(true);
      };
    };
  });
}
