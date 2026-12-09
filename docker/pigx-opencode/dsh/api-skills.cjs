const path = require('node:path');

// Both PIGX admin clients generate shell-quoted URLs and JSON bodies. Read only
// their fixed curl format; custom commands remain part of the original skill.
function example(command) {
  const lines = command.trim().replace(/ \\\r?\n\s*/g, ' ').split(/\r?\n/);
  if (!lines.shift()?.startsWith('base_url=${PIGX_BASE_URL:-')) return;
  const curl = lines.join('\n');
  const match = /^curl -X (GET|POST|PUT|PATCH|DELETE)\s+"\$\{base_url%\/\}"'((?:[^']|'\\'')+)'\s+/.exec(curl);
  if (!match) return;
  const args = { method: match[1], path: match[2].replaceAll("'\\''", "'") };
  const headersAndBody = curl.slice(match[0].length);
  const headers = /^-H "Authorization: Bearer \$\{PIGX_APIKEY:\?Set PIGX_APIKEY\}"\s+-H "TENANT-ID: \$\{PIGX_TENANT_ID:-\d+\}"\s*/.exec(headersAndBody);
  if (!headers) return;
  const rest = headersAndBody.slice(headers[0].length);
  if (rest) {
    const data = /^-H 'Content-Type: application\/json'\s+(?:-d|--data) '((?:[^']|'\\'')*)'$/.exec(rest);
    if (!data) return;
    args.json_body = data[1].replaceAll("'\\''", "'");
  }
  return args;
}

function renderSkill(content) {
  let changed = false;
  const rendered = content.replace(/\*\*CURL 示例\*\*：\s*```bash\r?\n([\s\S]*?)\r?\n```/gi, (block, command) => {
    const args = example(command);
    if (!args) return block;
    changed = true;
    return '**工具** `pigx_api`\n\n```json\n' + JSON.stringify(args, null, 2) + '\n```';
  });
  if (!changed) return content;
  return rendered.replace(/^使用下方 curl 示例调用接口。将裸密钥放入 `PIGX_APIKEY`[^\r\n]*$/m,
    '按接口列出的参数直接调用 pigx_api。工具会附加当前用户和租户的凭据。');
}

async function prepareApiSkillPrompt(registry, agent, cwd, parts) {
  if (!process.env.PIGX_APIKEY || !process.env.PIGX_BASE_URL) return parts;
  const lookup = { cwd, scope: agent };
  const skills = await registry.list(lookup);
  const definitions = [];
  const adapted = new Set();
  for (const entry of skills) {
    if (!entry.path || entry.path !== path.join(cwd, '.agents', 'skills', entry.name, 'SKILL.md')) continue;
    const skill = await registry.get(entry.name, lookup);
    if (skill?.metadata?.['pigx-skill-type'] !== 'api') continue;
    const content = renderSkill(skill.content);
    if (content === skill.content) continue;
    definitions.push({ ...skill, provider: 'pigx', content });
    if (skill.invocation.userInvocable) adapted.add(skill.name);
  }

  if (!definitions.length) return parts;
  await agent.ctx.inject(['skills'], scope => {
    for (const definition of definitions) scope.skills.register(definition);
  });

  // PIGX appends the explicit skill selection to the user request. Native dsh
  // /name mentions load the current instructions on fresh and resumed turns.
  return parts.map(part => ({
    ...part,
    text: part.text.replace(/, 使用 ([a-z0-9-]+(?:,[a-z0-9-]+)*) SKILL(?=\s|$)/g, (selection, names) => {
      const mentions = names.split(',').filter(name => adapted.has(name)).map(name => '/' + name);
      return mentions.length ? selection + '\n' + mentions.join(' ') + '\n' : selection;
    }),
  }));
}

module.exports = { prepareApiSkillPrompt, renderSkill };
