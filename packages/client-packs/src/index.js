const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const VERSION = '0.2';
const CLIENTS = ['codex','claude','workbuddy'];
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = file => Object.assign(new Error(`Preserved unmanaged or modified configuration: ${file}`), { code:'MCP_CONFIG_CONFLICT' });
function read(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch { throw Object.assign(new Error('Invalid configuration'), {code:'MCP_CONFIG_INVALID'}); }
}
function write(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const serialized = JSON.stringify(value,null,2)+'\n';
  if (!fs.existsSync(file) || fs.readFileSync(file,'utf8') !== serialized) fs.writeFileSync(file,serialized);
}
function server(options) {
  return {command:options.command || 'harness-rsi', args:[...(options.prefix || []),'mcp-server']};
}
function generateClientPacks(root = process.cwd(), options = {}) {
  const projectRoot = path.resolve(root);
  const files = CLIENTS.map(client => path.join(projectRoot,'.harness-rsi','clients',`${client}.json`));
  const packs = files.map((file,i) => {
    const client = CLIENTS[i];
    const prev = read(file);
    if (fs.existsSync(file)) {
      const original = {command:prev.command,args:prev.args};
      const legacy = prev.schemaVersion === '0.1' && JSON.stringify(prev.args) === '["mcp-server"]'
        && prev.sourceSha === crypto.createHash('sha256').update(`${client}:${prev.command}`).digest('hex');
      if (prev.managedBy !== 'loopforge' || prev.client !== client || (!legacy && prev.sourceSha !== sha(original))) throw conflict(file);
    }
    const spec = server(options);
    return {...prev, schemaVersion:VERSION, client, managedBy:'loopforge', sourceSha:sha(spec), ...spec};
  });
  if (!options.dryRun) files.forEach((file,i) => write(file,packs[i]));
  return {schemaVersion:VERSION, projectRoot, files};
}
function mergeMcpConfig(filePath, options = {}) {
  const file = path.resolve(filePath);
  const config = read(file);
  const servers = config.mcpServers === undefined ? {} : config.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw conflict(file);
  const marker = config['x-loopforge-managed'];
  if (Object.hasOwn(servers,'loopforge') || marker !== undefined) {
    if (servers.loopforge?.env?.LOOPFORGE_MANAGED !== '1' || marker?.sourceSha !== sha(servers.loopforge)) throw conflict(file);
  }
  const managed = {...server(options),env:{LOOPFORGE_MANAGED:'1'}};
  config.mcpServers = {...servers,loopforge:managed};
  config['x-loopforge-managed'] = {...marker,schemaVersion:VERSION,sourceSha:sha(managed)};
  if (!options.dryRun) write(file,config);
  return {path:file,config};
}
module.exports = { VERSION, CLIENTS, generateClientPacks, mergeMcpConfig };
