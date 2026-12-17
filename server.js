import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRIORITIES = ['low', 'medium', 'high'];
const MAX_TITLE = 200;

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function validateFields(body, { partial }) {
  const errors = [];
  const out = {};
  if (body.title !== undefined || !partial) {
    if (typeof body.title !== 'string' || body.title.trim() === '' || body.title.length > MAX_TITLE) {
      errors.push(`title: непустая строка до ${MAX_TITLE} символов`);
    } else {
      out.title = body.title.trim();
    }
  }
  if (body.priority !== undefined) {
    if (!PRIORITIES.includes(body.priority)) errors.push(`priority: одно из ${PRIORITIES.join(', ')}`);
    else out.priority = body.priority;
  }
  if (body.done !== undefined) {
    if (typeof body.done !== 'boolean') errors.push('done: boolean');
    else out.done = body.done;
  }
  if (body.updatedAt !== undefined) {
    if (!isIso(body.updatedAt)) errors.push('updatedAt: ISO-дата');
    else out.updatedAt = body.updatedAt;
  }
  if (body.createdAt !== undefined && !partial) {
    if (!isIso(body.createdAt)) errors.push('createdAt: ISO-дата');
    else out.createdAt = body.createdAt;
  }
  return { errors, out };
}

function createStore(dataFile) {
  let queue = Promise.resolve();

  async function load() {
    try {
      const parsed = JSON.parse(await fs.readFile(dataFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function save(tasks) {
    await fs.mkdir(path.dirname(dataFile), { recursive: true });
    const tmp = `${dataFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(tasks, null, 2));
    await fs.rename(tmp, dataFile);
  }

  function mutate(fn) {
    const run = queue.then(async () => {
      const tasks = await load();
      const result = await fn(tasks);
      if (result.changed) await save(tasks);
      return result.value;
    });
    queue = run.catch(() => {});
    return run;
  }

  return { list: () => queue.then(load), mutate };
}

export function createApp({
  dataFile = path.join(__dirname, 'data', 'tasks.json'),
  publicDir = path.join(__dirname, 'public')
} = {}) {
  const app = express();
  const store = createStore(dataFile);

  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(publicDir, {
    setHeaders(res, filePath) {
      if (path.basename(filePath) === 'sw.js') res.set('Cache-Control', 'no-cache');
    }
  }));

  app.get('/api/tasks', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(await store.list());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/tasks', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (typeof body.id !== 'string' || body.id.trim() === '' || body.id.length > 100) {
        return res.status(400).json({ error: 'id: непустая строка до 100 символов' });
      }
      const { errors, out } = validateFields(body, { partial: false });
      if (errors.length) return res.status(400).json({ error: errors.join('; ') });

      const result = await store.mutate((tasks) => {
        const existing = tasks.find((t) => t.id === body.id);
        if (existing) return { changed: false, value: { status: 200, task: existing } };
        const now = new Date().toISOString();
        const task = {
          id: body.id,
          title: out.title,
          priority: out.priority || 'medium',
          done: out.done || false,
          createdAt: out.createdAt || now,
          updatedAt: out.updatedAt || now
        };
        tasks.push(task);
        return { changed: true, value: { status: 201, task } };
      });
      res.status(result.status).json(result.task);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/tasks/:id', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { errors, out } = validateFields(body, { partial: true });
      if (errors.length) return res.status(400).json({ error: errors.join('; ') });

      const task = await store.mutate((tasks) => {
        const existing = tasks.find((t) => t.id === req.params.id);
        if (!existing) return { changed: false, value: null };
        Object.assign(existing, out);
        if (out.updatedAt === undefined) existing.updatedAt = new Date().toISOString();
        return { changed: true, value: existing };
      });
      if (!task) return res.status(404).json({ error: 'Задача не найдена' });
      res.json(task);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/tasks/:id', async (req, res, next) => {
    try {
      await store.mutate((tasks) => {
        const index = tasks.findIndex((t) => t.id === req.params.id);
        if (index === -1) return { changed: false, value: false };
        tasks.splice(index, 1);
        return { changed: true, value: true };
      });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed' || err.status === 400) {
      return res.status(400).json({ error: 'Некорректный JSON' });
    }
    console.error(err);
    if (res.headersSent) return res.end();
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT || 3000;
  createApp().listen(port, () => console.log(`http://localhost:${port}`));
}
