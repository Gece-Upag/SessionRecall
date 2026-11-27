/**
 * Single source for the Codex marketplace identity, manifests and the portable
 * stdio bootstrap. The build script and the tests both import this module.
 */
export const marketplaceName = 'sessionrecall'
export const pluginName = 'sessionrecall'

/**
 * `node -e` bootstrap for the legacy-compatible MCP manifest.
 *
 * Codex launches legacy plugin stdio servers with the thread workspace as cwd,
 * which is exactly the trusted workspace this adapter needs, but it does not
 * expand plugin-root templates in that manifest. The runtime is therefore
 * located from the Codex home and the fixed marketplace/plugin/version cache
 * layout. No absolute user path is hardcoded, and both the manifest version and
 * Codex's `local` install directory are accepted.
 */
export function bootstrapSource(version) {
  return [
    "const fs=require('fs'),path=require('path'),os=require('os'),url=require('url');",
    `const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');`,
    `const base=path.join(home,'plugins','cache','${marketplaceName}','${pluginName}');`,
    `const versions=[${JSON.stringify(version)},'local'];`,
    'let file;',
    'for(const v of versions){const f=path.join(base,v,\'runtime\',\'server.js\');try{if(fs.statSync(f).isFile()){file=f;break}}catch{}}',
    `if(!file){process.stderr.write('sessionrecall: runtime not found under '+base+'; run npm run build:codex, then install the plugin again\\n');process.exit(1)}`,
    "import(url.pathToFileURL(file).href).catch(e=>{process.stderr.write('sessionrecall: '+String(e)+'\\n');process.exit(1)});",
  ].join('')
}

export function mcpConfig(version) {
  return {
    mcpServers: {
      [pluginName]: {
        command: 'node',
        args: ['-e', bootstrapSource(version)],
        env_vars: ['SESSIONRECALL_DATA_DIR', 'CODEX_HOME'],
      },
    },
  }
}

export function pluginManifest(version) {
  return {
    name: pluginName,
    version,
    description: 'Recover project task state and archived evidence across Codex sessions.',
    skills: './skills/',
    mcpServers: './.mcp.json',
    interface: {
      displayName: 'SessionRecall',
      shortDescription: 'Continue a saved task with its archived evidence in a new Codex session.',
      category: 'Productivity',
      capabilities: ['Read', 'Write'],
    },
    keywords: ['session', 'memory', 'task-state', 'handoff', 'tutorial'],
  }
}

export function marketplaceCatalog() {
  return {
    name: marketplaceName,
    interface: { displayName: 'SessionRecall' },
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: `./plugins/${pluginName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }
}

export const marketplacePath = '.agents/plugins/marketplace.json'