import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.mjs';
import { validateDefectRules } from '../src/defect-rules.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const errors = [];

function readJson(relativePath) {
  const absolutePath = path.join(root, relativePath);
  try {
    return JSON.parse(readFileSync(absolutePath, 'utf8'));
  } catch (error) {
    errors.push(`${relativePath}: ${error.message}`);
    return null;
  }
}

function assert(condition, message) {
  if (!condition) errors.push(message);
}

function checkNoSecretFields(value, location) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert(!['IMAGE_API_KEY', 'VISION_API_KEY', 'Authorization'].includes(key), `${location} contains forbidden field ${key}`);
    checkNoSecretFields(child, `${location}.${key}`);
  }
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
assert(nodeMajor === 24, `Node.js 24 is required, found ${process.versions.node}`);

const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const plugin = readJson('.zcode-plugin/plugin.json');
const mcp = readJson('.mcp.json');

if (pkg) {
  assert(pkg.type === 'module', 'package.json type must be module');
  assert(pkg.engines?.node === '>=24 <25', 'package.json must pin Node.js 24');
  assert(pkg.dependencies?.['@modelcontextprotocol/sdk'] === '1.32.2', 'MCP SDK must be pinned to 1.32.2');
  const entry = pkg.scripts?.['start:mcp']?.replace(/^node\s+/, '');
  assert(typeof entry === 'string' && entry.length > 0, 'start:mcp entry is missing');
  if (entry) assert(existsSync(path.join(root, entry)), `MCP entry does not exist: ${entry}`);
  checkNoSecretFields(pkg, 'package.json');
}

if (lock) {
  assert(lock.packages?.['node_modules/@modelcontextprotocol/sdk']?.version === '1.32.2', 'package-lock.json does not pin MCP SDK 1.32.2');
  checkNoSecretFields(lock, 'package-lock.json');
}

if (plugin) {
  assert(/^[a-z0-9][a-z0-9._-]{0,127}$/.test(plugin.name ?? ''), 'Invalid plugin name');
  assert(plugin.mcpServers === './.mcp.json', 'plugin.json must reference ./.mcp.json');
  checkNoSecretFields(plugin, 'plugin.json');
}

if (mcp) {
  const servers = mcp.mcpServers ?? {};
  assert(Object.keys(servers).length === 1, 'Exactly one MCP server must be declared');
  assert(Object.hasOwn(servers, 'image-flow'), 'MCP server image-flow is missing');
  const server = servers['image-flow'];
  assert(server?.type === 'stdio', 'MCP transport must be stdio');
  assert(server?.command === 'node', 'MCP server must use node');
  assert(Array.isArray(server?.args) && server.args.includes('${CLAUDE_PLUGIN_ROOT}/src/mcp-server.mjs'), 'MCP entry argument is invalid');
  checkNoSecretFields(mcp, '.mcp.json');
}

const mcpSource = readFileSync(path.join(root, 'src/mcp-server.mjs'), 'utf8');
const toolNames = [...mcpSource.matchAll(/registerTool\('([^']+)'/g)].map((match) => match[1]).sort();
assert(JSON.stringify(toolNames) === JSON.stringify(['resume', 'run', 'status', 'stop']), `MCP tools must be exactly run/status/resume/stop, found ${toolNames.join(',')}`);
assert(!/\.listen\s*\(/.test(mcpSource), 'MCP stdio server must not open a listening socket');

for (const name of ['default.json', 'fake.json']) {
  const relativePath = `config/${name}`;
  if (!existsSync(path.join(root, relativePath))) {
    errors.push(`${relativePath} is missing`);
    continue;
  }
  const config = readJson(relativePath);
  if (config) {
    checkNoSecretFields(config, relativePath);
    const expectedMode = name === 'default.json' ? 'https' : 'fake';
    assert(config.provider?.mode === expectedMode, `${relativePath} must use provider.mode=${expectedMode}`);
    const serialized = JSON.stringify(config);
    for (const legacyField of ['approved', 'approved_by', 'approval_scope', 'maxRequests', 'training_use_authorized', 'singleSample']) {
      assert(!serialized.includes(`"${legacyField}"`), `${relativePath} contains legacy authorization field ${legacyField}`);
    }
    try { validateConfig(config, { LOCALAPPDATA: path.join(root, '.validation-local') }); }
    catch (error) { errors.push(`${relativePath}: ${error.code ?? error.message}`); }
  }
}

const defectRuleSet = readJson('config/defect-rules.json');
if (defectRuleSet) {
  checkNoSecretFields(defectRuleSet, 'config/defect-rules.json');
  try { validateDefectRules(defectRuleSet); }
  catch (error) { errors.push(`config/defect-rules.json: ${error.code ?? error.message}`); }
}

function walk(relativePath) {
  const absolutePath = path.join(root, relativePath);
  if (!existsSync(absolutePath)) return;
  for (const entry of readdirSync(absolutePath, { withFileTypes: true })) {
    const child = path.join(relativePath, entry.name);
    if (entry.isDirectory()) walk(child);
    else if (/\.(?:mjs|json)$/.test(entry.name)) {
      const text = readFileSync(path.join(root, child), 'utf8');
      assert(!/(?:F:\\\\workflow-image|F:\/workflow-image)/i.test(text), `${child} references the old runtime project`);
    }
  }
}

walk('src');

if (errors.length) {
  console.error(errors.map((error) => `- ${error}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log('Validation passed');
}
