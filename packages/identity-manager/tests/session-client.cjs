// Run under a new Node process on each invocation. Only the key arrives on
// stdin. No session state is shared with the parent except via the local API.
const { readFileSync } = require('node:fs');
const { SessionManager } = require('../dist');

async function main() {
  const [stateRoot,origin] = process.argv.slice(2);
  const scope = {environment:'local-test',repoId:'sample',worktreeId:'trial',workerId:'one',productId:'demo'};
  const events = [];
  let storage;
  const provider = {
    provision({namespace}) { return { namespace,identityId:'example',tenantId:'local' }; },
    async inspect({namespace,signal}) {
      if (!storage) return {authenticated:false};
      const res = await fetch(`${origin}/protected`, {signal,headers:{
        cookie:`sid=${storage.cookies[0].value}`,
        'x-local-state':storage.localStorage.accessToken,
        'x-tab-state':storage.sessionStorage.tab
      }});
      if (!res.ok) return {authenticated:false,status:res.status};
      return {namespace,origin,identityId:'example',tenantId:'local',authenticated:true,
        protectedPage:true,expiresAt:new Date(Date.now()+60000).toISOString()};
    },
    bootstrap() { events.push('bootstrap'); },
    async login({signal}) {
      events.push('login');
      const res = await fetch(`${origin}/login`,{method:'POST',signal});
      storage = await res.json();
    },
    exportStorage() { events.push('export'); return storage; },
    importStorage(ctx,state) { events.push('import'); storage = state; },
    reset() { storage = undefined; }
  };
  const manager = new SessionManager({stateRoot,origin,provider,getStorageKey:()=>readFileSync(0)});
  const receipt = await manager.ensure(scope);
  process.stdout.write(JSON.stringify({receipt,events,pid:process.pid}));
}

main().catch(error=>{
  process.stderr.write(error.code ?? 'SESSION_CLIENT_FAILED');
  process.exitCode = 1;
});
