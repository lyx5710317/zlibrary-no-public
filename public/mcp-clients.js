import { tr } from './i18n.js';
const mcpClients = {
  mcpServers: { name: tr('通用 JSON'), location: tr('客户端的 MCP 配置文件'),
    hint: tr('将 zlibrary 条目合并到客户端配置文件的 mcpServers 对象。') },
  qwenwork: { name: tr('千问办公'), location: tr('连接器 → 添加'), format: 'stdio', docs: 'https://qwenwork.cn/docs/features/connectors',
    hint: tr('在千问办公桌面端打开「连接器 → 添加 → 粘贴 JSON 配置」，导入后在「已安装」中启用 zlibrary。') },
  'qoder-cn': { name: 'Qoder', location: tr('设置 → MCP 服务'), docs: 'https://docs.qoder.cn/user-guide/guide-for-using-mcp',
    hint: tr('在 Qoder 打开「设置 → MCP 服务 → 我的服务 → 添加」。将 zlibrary 条目合并到 ~/.qoder-cn/mcp.json 的 mcpServers 对象。') },
  'kimi-code': { name: 'Kimi Code CLI', location: '~/.kimi-code/mcp.json', docs: 'https://github.com/MoonshotAI/kimi-code/blob/main/docs/zh/customization/mcp.md',
    hint: tr('将 zlibrary 条目合并到 ~/.kimi-code/mcp.json 的 mcpServers 对象，开启新会话并用 /mcp 查看。') },
  zcode: { name: tr('智谱 ZCode'), location: tr('设置 → MCP 服务器'), docs: 'https://zcode.z.ai/cn/docs/mcp-services',
    hint: tr('在智谱 ZCode 打开「设置 → MCP 服务器 → 新建 → JSON」。将配置粘贴到「完整配置」，保存后开启新会话。') },
  'trae-cn': { name: tr('TRAE 中国版'), location: tr('设置 → MCP'), docs: 'https://docs.trae.cn/ide_add-mcp-servers',
    hint: tr('在 TRAE 中国版打开「设置 → MCP → 添加 → 手动添加」，选择本地并粘贴配置。') },
  codebuddy: { name: tr('腾讯 CodeBuddy CLI'), location: '~/.codebuddy/.mcp.json', format: 'stdio', docs: 'https://www.tencentcloud.com/zh/document/product/1316/84438',
    hint: tr('将 zlibrary 条目合并到 ~/.codebuddy/.mcp.json 的 mcpServers 对象，再运行 codebuddy mcp get zlibrary 查看。') },
  'qwen-code': { name: 'Qwen Code', location: '~/.qwen/settings.json', docs: 'https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/mcp.md',
    hint: tr('将 zlibrary 条目合并到 ~/.qwen/settings.json 的 mcpServers 对象，再在 Qwen Code 输入 /mcp 查看。') },
  servers: { name: tr('VS Code（编辑器）'), location: 'MCP: Open User Configuration', format: 'servers', docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: tr('在 VS Code 的命令面板运行「MCP: Open User Configuration」。将 zlibrary 条目合并到 mcp.json 的 servers 对象。') },
  copilot: { name: 'VS Code Copilot', location: '~/.copilot/mcp-config.json', format: 'stdio', extra: { tools: ['*'] }, docs: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    hint: tr('将 zlibrary 条目合并到 ~/.copilot/mcp-config.json 的 mcpServers 对象。若已设置 COPILOT_HOME，则使用该目录下的 mcp-config.json。') },
  codex: { name: 'Codex（TOML）', location: '~/.codex/config.toml', format: 'toml', docs: 'https://learn.chatgpt.com/docs/extend/mcp?surface=app',
    hint: tr('将配置加入 ~/.codex/config.toml。同名服务已有配置时，请更新该段。保持 ZlibraryNo 运行，再在 Codex 中查看 MCP 连接。') },
  'claude-code': { name: 'Claude Code', location: '--mcp-config', format: 'stdio', docs: 'https://code.claude.com/docs/en/mcp',
    hint: tr('在本机保存为 zlibrary-mcp.json，用 claude --mcp-config zlibrary-mcp.json 启动 Claude Code，再输入 /mcp 查看。') },
  'ollama-codex': { name: 'Ollama + Codex', location: '~/.codex/config.toml', format: 'toml', docs: 'https://docs.ollama.com/integrations/codex',
    hint: tr('将配置加入 ~/.codex/config.toml，再运行 ollama launch codex。保持 ZlibraryNo 运行，Ollama 提供模型，Codex 连接书库工具。') },
};

function tomlString(value) {
  // JSON string escapes also work in TOML basic strings, with DEL explicitly escaped.
  return JSON.stringify(value).replace(/\x7f/g, '\\u007f');
}

function codexConfiguration({ command, args, env }) {
  const lines = [
    '[mcp_servers.zlibrary]',
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
  ];
  const variables = Object.entries(env || {});
  if (variables.length) {
    lines.push('', '[mcp_servers.zlibrary.env]');
    for (const [name, value] of variables) lines.push(`${tomlString(name)} = ${tomlString(value)}`);
  }
  return lines.join('\n');
}

function configurationText(server, client) {
  if (client.format === 'toml') return codexConfiguration(server);
  const typed = client.format === 'stdio' || client.format === 'servers';
  const root = client.format === 'servers' ? 'servers' : 'mcpServers';
  return JSON.stringify({ [root]: { zlibrary: typed ? { type: 'stdio', ...server, ...client.extra } : server } }, null, 2);
}

export { mcpClients, configurationText };
