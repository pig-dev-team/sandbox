const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const path = require('node:path');
const { registerApiTool } = require('./api-tool.cjs');
const { prepareApiSkillPrompt } = require('./api-skills.cjs');
const { Turn, id } = require('./turn.cjs');

const name = 'pigx-http';
const inject = ['agents', 'llm', 'sessionPersistence', 'userQuestions', 'tools', 'systemPrompt', 'skills'];
const digest = (text) => createHash('sha256').update(text).digest();
const sessionId = /^ses_[0-9a-f]{32}$/;

class HttpError extends Error {
  constructor(status) { super(); this.status = status; }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new HttpError(413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new HttpError(400); }
}

async function apply(ctx) {
  const cwd = process.cwd();
  const root = path.join(cwd, '.pigx-dsh');
  const titles = path.join(root, 'titles');
  await fs.mkdir(titles, { recursive: true, mode: 0o700 });
  const basic = Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
  const authorization = digest('Basic ' + basic);
  delete process.env.OPENCODE_SERVER_PASSWORD;

  const route = { provider: 'pigx', model: process.env.PIGX_MODEL_NAME };
  const limit = Number(process.env.PIGX_MODEL_RESPONSE_LIMIT || 0);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid PIGX_MODEL_RESPONSE_LIMIT');
  if (limit) route.maxTokens = limit;
  await ctx.llm.resolveCallConfig(route);

  registerApiTool(ctx);
  const clients = new Set();
  const active = new Map();
  const questions = new Map();
  const deleting = new Set();

  function publish(type, properties) {
    const wire = 'data: ' + JSON.stringify({ type, properties }) + '\n\n';
    for (const client of clients) {
      if (client.writableLength > 4 * 1024 * 1024) client.destroy();
      else client.write(wire);
    }
  }

  ctx.on('session/event', (session, event) => active.get(session.id)?.accept(event));
  ctx.on('agent/assistant-stream', ({ agent, frame }) => active.get(agent.session.id)?.stream(frame));
  ctx.on('user-questions/request', (request, next) => {
    const sessionID = request.agent?.session.id;
    const turn = active.get(sessionID);
    if (!turn) return next();
    const key = id('que');
    const items = request.questions;
    const properties = { id: key, sessionID, questions: items.map(q => ({
      question: q.question, header: q.header || '', options: q.options || [],
      multiple: q.multiSelect === true, custom: true,
    })) };
    return new Promise((resolve, reject) => {
      function close(type) {
        questions.delete(key);
        request.signal?.removeEventListener('abort', cancel);
        publish(type, properties);
      }
      function cancel() {
        close('question.rejected');
        reject(new Error('Question cancelled'));
      }
      questions.set(key, { sessionID, cancel, answer(values) {
        if (!Array.isArray(values) || values.length !== items.length) throw new HttpError(400);
        const answers = items.map((q, i) => {
          const input = values[i];
          if (!Array.isArray(input) || !input.length || (!q.multiSelect && input.length !== 1) ||
              !input.every(s => typeof s === 'string' && s.trim())) throw new HttpError(400);
          const labels = new Set((q.options || []).map(o => o.label));
          const selected = input.filter(s => labels.has(s));
          const custom = input.filter(s => !labels.has(s)).join('\n');
          return { id: q.id, selected, ...(custom ? { custom } : {}) };
        });
        close('question.replied');
        resolve({ answers });
      } });
      if (turn.cancelled || request.signal?.aborted) return cancel();
      request.signal?.addEventListener('abort', cancel, { once: true });
      publish('question.asked', properties);
    });
  });

  async function metadata(key) {
    let file;
    try {
      file = await fs.open(path.join(titles, key), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      if (!(await file.stat()).isFile()) throw new HttpError(404);
      return { id: key, title: await file.readFile('utf8') };
    }
    catch (error) { if (['ENOENT', 'ELOOP'].includes(error.code)) throw new HttpError(404); throw error; }
    finally { await file?.close(); }
  }

  function abort(key) {
    const turn = active.get(key);
    if (!turn) return;
    turn.cancelled = true;
    turn.agent?.cancel({ kind: 'user' });
    for (const q of questions.values()) if (q.sessionID === key) q.cancel();
  }

  async function prompt(key, body, res) {
    if (!Array.isArray(body?.parts) || !body.parts.length ||
        !body.parts.every(p => p?.type === 'text' && typeof p.text === 'string')) throw new HttpError(400);
    if (active.size || deleting.has(key)) throw new HttpError(409);
    const turn = new Turn(key, route.model, publish);
    active.set(key, turn);
    const disconnected = () => abort(key);
    res.once('close', disconnected);
    let handle;
    try {
      const saved = await ctx.sessionPersistence.stat(key);
      handle = saved
        ? await ctx.agents.resume({ resumeSessionId: key, agentOptions: route,
            setup: (_ctx, agent) => { agent.model.select(route); } })
        : await ctx.agents.create({ sessionId: key, meta: { cwd }, agentOptions: route });
      turn.agent = handle.agent;
      const content = await prepareApiSkillPrompt(ctx.skills, turn.agent, cwd,
        body.parts.map(p => ({ type: 'text', text: p.text })));
      if (!turn.cancelled) {
        turn.agent.followup({ role: 'user', id: turn.user.id, source: { kind: 'user' },
          content });
        do {
          await turn.agent.whenIdle();
        } while (await ctx.get('subagents')?.waitForTreeWork(turn.agent) || turn.agent.status !== 'idle');
      }
    } catch {
      turn.info.error = { name: 'APIError', data: {} };
    } finally {
      try {
        await handle?.dispose();
        await ctx.sessionPersistence.flush();
      } finally {
        for (const q of questions.values()) if (q.sessionID === key) q.cancel();
        active.delete(key);
        res.off('close', disconnected);
      }
    }
    return turn.finish();
  }

  async function finishRemoval(key) {
    const snapshot = await ctx.sessionPersistence.stat(key);
    if (snapshot) {
      const file = snapshot.location?.path;
      if (!file || !file.startsWith(path.join(root, 'sessions') + path.sep)) throw new HttpError(500);
      await fs.unlink(file);
    }
    await fs.unlink(path.join(titles, key + '.deleting'));
  }

  // Hide the title first. An interrupted delete must never revive an empty session.
  for (const entry of await fs.readdir(titles)) {
    if (entry.endsWith('.deleting')) {
      const key = entry.slice(0, -'.deleting'.length);
      if (sessionId.test(key)) await finishRemoval(key);
    }
  }

  async function remove(key) {
    if (active.has(key) || deleting.has(key)) throw new HttpError(409);
    deleting.add(key);
    try {
      await fs.rename(path.join(titles, key), path.join(titles, key + '.deleting'));
      await finishRemoval(key);
      return true;
    } finally { deleting.delete(key); }
  }

  async function dispatch(req, res) {
    if (!timingSafeEqual(authorization, digest(req.headers.authorization || ''))) throw new HttpError(401);
    const dir = req.headers['x-opencode-directory'];
    if (dir !== undefined && path.resolve(dir) !== cwd) throw new HttpError(403);
    const url = new URL(req.url, 'http://localhost');
    const method = req.method;
    if (method === 'GET' && url.pathname === '/global/health') return { healthy: true, runtime: 'dsh' };
    if (method === 'GET' && url.pathname === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      clients.add(res);
      res.write(': connected\n\n');
      const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
      res.on('close', () => { clients.delete(res); clearInterval(heartbeat); });
      return;
    }
    if (url.pathname === '/session' && method === 'POST') {
      const body = await readBody(req);
      if (!body || typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400);
      const key = id('ses');
      await fs.writeFile(path.join(titles, key), body.title, { flag: 'wx', mode: 0o600 });
      return { id: key, title: body.title };
    }
    if (url.pathname === '/session' && method === 'GET') {
      const result = [];
      const limit = Math.min(100, Number(url.searchParams.get('limit') || 100));
      for (const key of await fs.readdir(titles)) {
        if (!sessionId.test(key) || result.length >= limit) continue;
        let row;
        try { row = await metadata(key); } catch (e) { if (e.status === 404) continue; throw e; }
        if (row.title.includes(url.searchParams.get('search') || '')) result.push(row);
      }
      return result;
    }
    const [, resource, key, action, extra] = url.pathname.split('/');
    if (extra !== undefined) throw new HttpError(404);
    if (resource === 'question' && action === 'reply' && method === 'POST') {
      const body = await readBody(req);
      const q = questions.get(key);
      if (!q) throw new HttpError(404);
      q.answer(body?.answers);
      return true;
    }
    if (resource !== 'session' || !sessionId.test(key)) throw new HttpError(404);
    const body = action === 'message' && method === 'POST' ? await readBody(req) : undefined;
    const row = await metadata(key);
    if (action === undefined && method === 'GET') return row;
    if (action === undefined && method === 'DELETE') return remove(key);
    if (action === 'message' && method === 'POST') return prompt(key, body, res);
    if (action === 'abort' && method === 'POST') { abort(key); return true; }
    throw new HttpError(404);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const value = await dispatch(req, res);
      if (res.headersSent || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
        res.end('{}');
      }
    }
  });
  server.listen(4096, '0.0.0.0');
  ctx.on('dispose', () => {
    for (const key of active.keys()) abort(key);
    for (const client of clients) client.destroy();
    server.close();
  });
}

module.exports = { name, inject, apply };
