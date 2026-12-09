const { randomUUID } = require('node:crypto');

function id(prefix) {
  return prefix + '_' + randomUUID().replaceAll('-', '');
}

function modelError(reason) {
  // pi-ai can return just "401 <provider body>". Only forward the numeric prefix.
  const prefix = /^([45]\d{2})(?:\s|$)/.exec(reason.error?.message || '');
  const status = reason.error?.status ?? (prefix ? Number(prefix[1]) : undefined);
  let name = 'APIError';
  if (reason.kind === 'aborted') name = 'MessageAbortedError';
  else if (reason.kind === 'max-tokens') name = 'MessageOutputLengthError';
  else if (reason.error?.code === 'CONTEXT_WINDOW_EXCEEDED') name = 'ContextOverflowError';
  else if (reason.error?.code === 'AUTH' || status === 401 || status === 403) name = 'ProviderAuthError';
  return { name, data: Number.isInteger(status) ? { statusCode: status } : {} };
}

// PIGX closes SSE when the POST finishes. Its final snapshot must contain every part
// with the same IDs used for incremental updates.
class Turn {
  constructor(sessionID, model, publish) {
    this.sessionID = sessionID;
    this.publish = publish;
    this.parts = new Map();
    this.tools = new Map();
    this.blocks = new Map();
    this.user = { id: id('msg'), role: 'user', sessionID };
    this.model = model;
    this.publish('message.updated', { info: this.user });
    this.beginStep();
  }

  beginStep() {
    this.info = { id: id('msg'), role: 'assistant', parentID: this.user.id, sessionID: this.sessionID,
      modelID: this.model, time: { created: Date.now() } };
    this.publish('message.updated', { info: this.info });
  }

  part(type, fields) {
    const part = { id: id('prt'), messageID: this.info.id, sessionID: this.sessionID, type, ...fields };
    this.parts.set(part.id, part);
    return part;
  }

  block(index, type) {
    if (!this.blocks.has(index)) {
      const part = this.part(type, { text: '' });
      this.blocks.set(index, part);
      this.publish('message.part.updated', { part });
    }
    return this.blocks.get(index);
  }

  stream(frame) {
    if (frame.type === 'start') this.blocks.clear();
    const chunk = frame.chunk;
    if (frame.type !== 'chunk' || !['text-delta', 'reasoning-delta'].includes(chunk.type)) return;
    const part = this.block(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning');
    part.text += chunk.text;
    this.publish('message.part.delta', { sessionID: this.sessionID, messageID: this.info.id,
      partID: part.id, field: 'text', delta: chunk.text });
  }

  accept({ type, data }) {
    if (type === 'step/start' && this.stepSeen) this.beginStep();
    if (type === 'step/start') this.stepSeen = true;
    if (type === 'assistant/message') {
      data.message.content.forEach((block, index) => {
        if (block.type === 'text' || block.type === 'reasoning') {
          const part = this.block(index, block.type);
          part.text = block.text;
          this.publish('message.part.updated', { part });
        }
      });
      if (data.usage) {
        const u = data.usage;
        const cache = { read: u.cacheReadTokens || 0, write: u.cacheWriteTokens || 0 };
        this.info.tokens = { input: u.inputTokens, output: u.outputTokens, cache,
          total: u.totalTokens ?? (u.inputTokens + u.outputTokens + cache.read + cache.write) };
        this.info.time.completed = Date.now();
        this.publish('message.updated', { info: this.info });
      }
    } else if (type === 'tool/call') {
      let input;
      try { input = JSON.parse(data.arguments); } catch { input = {}; }
      const tool = data.name === 'ask_user_question' ? 'question' : data.name;
      const part = this.part('tool', { tool, callID: data.callId, state: { status: 'running', input } });
      this.tools.set(data.callId, part);
      this.publish('message.part.updated', { part });
    } else if (type === 'tool/result') {
      const msg = data.message;
      const part = this.tools.get(msg.toolCallId);
      if (!part) return;
      part.state.status = msg.isError ? 'error' : 'completed';
      part.state.output = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      this.publish('message.part.updated', { part });
    } else if (type === 'llm/retry') {
      this.publish('session.status', { sessionID: this.sessionID, status: {
        type: 'retry', attempt: data.retry, next: Date.now() + (data.delayMs || 0) } });
    } else if (type === 'turn/end') {
      this.ended = true;
      if (data.reason.kind !== 'completed') this.info.error = modelError(data.reason);
    }
  }

  finish() {
    if (this.cancelled) this.info.error = modelError({ kind: 'aborted' });
    if (!this.ended && !this.info.error) this.info.error = modelError({});
    this.info.time.completed = Date.now();
    this.publish('message.updated', { info: this.info });
    return { info: this.info, parts: Array.from(this.parts.values()) };
  }
}

module.exports = { Turn, id };
