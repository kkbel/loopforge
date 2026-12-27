const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { execFile } = require('node:child_process');

test('independent processes restore all three storage surfaces and recover after an HTTP 401',async t=>{
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'lf-restart-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const key = randomBytes(32);
  const fresh = ()=>randomBytes(24).toString('hex');
  let origin,session,logins = 0;
  const server = http.createServer((req,res)=>{
    if (req.url === '/login' && req.method === 'POST') {
      logins++;
      session = {cookie:fresh(),local:fresh(),tab:fresh()};
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({origin,
        cookies:[{name:'sid',value:session.cookie,domain:'127.0.0.1',httpOnly:true,path:'/'}],
        localStorage:{accessToken:session.local},sessionStorage:{tab:session.tab}}));
    }
    const valid = req.url === '/protected' && session && req.headers.cookie === `sid=${session.cookie}` &&
      req.headers['x-local-state'] === session.local && req.headers['x-tab-state'] === session.tab;
    res.writeHead(valid ? 200 : 401);
    res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  origin = `http://127.0.0.1:${server.address().port}`;
  const client = key => new Promise((resolve,reject)=>{
    const child = execFile(process.execPath,[path.join(__dirname,'session-client.cjs'),root,origin],
      {windowsHide:true,timeout:10000},(err,out,stderr)=>{
        if (err || stderr) return reject(new Error(stderr || 'SESSION_CLIENT_FAILED'));
        resolve(JSON.parse(out));
      });
    child.stdin.end(key);
  });
  const first = await client(key);
  assert.deepEqual(first.events,['bootstrap','login','export']);
  const file = path.join(root,'identities',first.receipt.namespace);
  const sealed = await fs.readFile(file,'utf8');
  assert.ok(JSON.parse(sealed).sealed.data);
  for (const secret of [...Object.values(session),key.toString('base64'),'accessToken']) {
    assert.equal(`${sealed}${JSON.stringify(first)}`.includes(secret),false);
  }
  await assert.rejects(client(randomBytes(32)),{message:'AUTH_STATE_INVALID'});
  const second = await client(key);
  assert.notEqual(first.pid,second.pid);
  assert.equal(second.receipt.reused,true);
  assert.equal(second.receipt.restored,true);
  assert.deepEqual(second.events,['import','export']);
  assert.equal(logins,1);
  assert.notEqual(JSON.parse(sealed).sealed.iv,JSON.parse(await fs.readFile(file,'utf8')).sealed.iv);
  session = undefined;
  const renewed = await client(key);
  assert.equal(renewed.receipt.renewed,true);
  assert.deepEqual(renewed.events,['import','bootstrap','login','export']);
  assert.equal(logins,2);
});
