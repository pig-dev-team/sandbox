const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function registerApiTool(ctx) {
  const token = process.env.PIGX_APIKEY;
  const baseUrl = process.env.PIGX_BASE_URL;
  if (!token || !baseUrl) return;

  const base = new URL(baseUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Invalid PIGX_BASE_URL');
  }
  const prefix = base.pathname.replace(/\/$/, '');
  const tenant = process.env.PIGX_TENANT_ID;
  const guidance = '在当前沙箱执行 PIGX API Skill 时，使用 pigx_api。技能文件或历史消息中的 curl 示例用于确定 HTTP 方法、相对路径、查询参数和正文。用户说“重试”时也通过 pigx_api 重新请求。该工具已配置当前用户和租户，Bash 的环境变量检查不能判断业务凭据是否可用。';
  ctx.systemPrompt.section({ name: 'pigx:api-skill', order: 10150, text: guidance });
  ctx.on('tools/pre-execute', (exec, next) => {
    const command = exec.arguments?.command;
    if (exec.name === 'bash' && typeof command === 'string' &&
        /\bcurl\b/.test(command) && /\bPIGX_APIKEY\b/.test(command)) {
      return { kind: 'deny', reason: '此 curl 示例尚未发送。请立即用 pigx_api 按相同方法、路径和正文执行本次请求，认证信息由工具附加。' };
    }
    return next();
  });
  ctx.tools.register({
    name: 'pigx_api',
    description: '调用已选 PIGX API Skill 中的业务接口。把技能 curl 示例中的方法、相对路径、查询参数和 JSON 正文交给此工具。由工具附加当前用户的凭据和租户头。执行技能中的 curl 示例时，直接调用此工具。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '技能中 PIGX_BASE_URL 之后的路径，以 / 开头，可包含查询参数。' },
        method: { type: 'string', enum: methods, description: '技能中指定的 HTTP 方法，默认 GET。' },
        json_body: { type: 'string', description: '需要发送的 JSON 正文，按 JSON 字符串传入。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute({ path, method = 'GET', json_body: body }, { signal }) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\#\s]/.test(path)) {
        throw new Error('请提供技能中的 PIGX 相对接口路径');
      }
      const url = new URL(prefix + path, base.origin);
      if (url.origin !== base.origin || !url.pathname.startsWith(prefix + '/')) {
        throw new Error('接口路径超出 PIGX 地址范围');
      }
      if (!methods.includes(method)) throw new Error('未知的 HTTP 方法');
      const headers = { Authorization: 'Bearer ' + token };
      if (tenant) headers['TENANT-ID'] = tenant;
      if (body !== undefined) {
        if (method === 'GET' || typeof body !== 'string') throw new Error('该请求无法携带 JSON 正文');
        JSON.parse(body);
        headers['Content-Type'] = 'application/json';
      }
      const response = await fetch(url, { method, headers, body, signal, redirect: 'manual' });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return 'HTTP ' + response.status + '（接口返回重定向，请核对技能路径）';
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body || []) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error('接口响应超过 1 MiB，请分页查询');
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString('utf8').replaceAll(token, '[REDACTED]');
      return 'HTTP ' + response.status + '\n' + text;
    },
  });
}

module.exports = { registerApiTool };
