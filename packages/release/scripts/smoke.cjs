// Executed from the read-only release directory in a disposable offline container.
// The only inputs are the tarballs and the generated release metadata.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const { baseline, candidate } = read(join(__dirname,"inputs.json"));
const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()),"loopforge-test-"));
const tool = join(root,"tool");
const packageRoot = destination => join(destination,"node_modules","@kkbel","loopforge");
const installed = packageRoot(tool);
const bin = name => join(tool,"node_modules",".bin",name);
const checks = [];
const directory = dir => { fs.mkdirSync(dir,{recursive:true}); return dir; };
const write = (path,data) => fs.writeFileSync(path,JSON.stringify(data),{flag:"wx"});
const env = {...process.env, npm_config_cache:join(root,"npm-cache"), HOME:root};
const execute = (cmd,args,cwd=tool,options={}) => {
  const r = spawnSync(cmd,args,{cwd,encoding:"utf8",timeout:30000,env,...options});
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(`${cmd} ${args[0]} exited ${r.status}: ${(r.stderr || r.stdout).slice(0,1200)}`);
  return r.stdout.trim();
};
function install(artifact,destination=tool) {
  const file = join(__dirname,artifact.tarball);
  assert.equal(sha(fs.readFileSync(file)),artifact.sha256,"tarball checksum");
  execute("npm",["install","--offline","--ignore-scripts","--no-audit","--no-fund","--no-save",file],
    destination,{env:{...env,npm_config_cache:join(destination,"npm-cache")}});
  assert.deepEqual(read(join(packageRoot(destination),"manifest.json")),artifact.manifest);
  for (const name of ["loopforge","harness-rsi"]) {
    assert.equal(execute(join(destination,"node_modules",".bin",name),["--version"],destination),`harness-rsi ${artifact.manifest.version}`);
  }
  checks.push(`npm install --offline ${artifact.manifest.version}${destination!==tool ? " (clean project and cache)" : ""}`);
}

function project(framework) {
  const cwd = directory(join(root,framework));
  const state = join(root,framework+"-state");
  const config = {...env,LOOPFORGE_STATE_ROOT:state,LOOPFORGE_ARTIFACT_ROOT:join(state,"artifacts")};
  const call = (...args) => JSON.parse(execute(bin("loopforge"),[...args,"--json"],cwd,{env:config}));
  const dependency = framework === "vite" ? "vite" : "@dcloudio/uni-app";
  write(join(cwd,"package.json"),{name:framework,dependencies:{[dependency]:"*"},scripts:{build:"node -v"}});
  execute("git",["init","-q"],cwd);
  const init = call("init");
  assert.equal(init.profile.framework,framework);
  fs.appendFileSync(init.path,"custom: keep\n");
  const profile = fs.readFileSync(init.path);
  function verifyProfile() {
    const next = call("init");
    assert.equal(next.preserved,true);
    assert.deepEqual(fs.readFileSync(next.path),profile);
    assert.equal(call("detect").result.framework,framework);
    assert.equal(call("doctor").ok,true);
    return next.clients.files;
  }
  return {framework,cwd,config,call,verifyProfile};
}

function exerciseClients(project,files) {
  assert.equal(files.length,3);
  const runId = "protocol";
  for (const [i,file] of files.entries()) {
    const {command,args} = read(file);
    const rpc = [
      {method:"initialize",params:{protocolVersion:"2025-06-18"}},
      {method:"tools/list"},
      {method:"tools/call",params:{name:i===0 ? "harness_bootstrap" : "harness_collect_evidence",
        arguments:{runId,taskId:"smoke",correlationId:`trace-${i}`}}},
    ];
    const input = rpc.map((r,id)=>JSON.stringify({jsonrpc:"2.0",id,...r})).join("\n")+"\n";
    const lines = execute(command,args,project.cwd,{input,env:project.config});
    const results = lines.split("\n").map(JSON.parse).sort((a,b)=>a.id-b.id).map(r=>r.result);
    assert.equal(results[0].serverInfo.name,"loopforge");
    assert(results[1].tools.some(t=>t.name==="harness_bootstrap"));
    const data = JSON.parse(results[2].content[0].text);
    assert.equal(data.correlationId,`trace-${i}`);
    assert.equal(data.result.run.runId,runId);
    assert.equal(data.result.run.taskId,"smoke");
  }
}

async function exerciseRun({framework,config,call},load) {
  const {ArtifactStore} = load("@loopforge/artifact-store");
  const {createManifest,sha256,verifyVerdict} = load("@loopforge/verifier");
  const store = await new ArtifactStore(config.LOOPFORGE_ARTIFACT_ROOT).init();
  const binding = {sourceSha:candidate.manifest.sourceSha,buildId:framework,evidenceLevel:"code-static"};
  const observed = {network:[{url:"/api",status:200}],bridge:[],dom:{title:framework},accessibility:{role:"main"}};
  const capture = {...binding,...observed,console:[],screenshot:Buffer.from(framework).toString("base64")};
  const {digest} = await store.put(JSON.stringify(capture));
  const input = {...binding,artifactDigests:[digest]};
  const manifest = createManifest({...input,expected:{...observed,visualSha:sha256(framework)}});
  const trust = directory(join(root,framework+"-trust"));
  write(join(trust,"manifest.json"),manifest);
  const {publicKey,privateKey} = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(join(trust,"signer.pem"),privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
  const runner = join(root,framework+"-operator.cjs");
  fs.writeFileSync(runner,`
    exports.resourceKinds=["port"];
    exports.run=({allocations})=>{
      if(!allocations.port) throw Error("No port");
      return ${JSON.stringify(input)};
    };`);
  Object.assign(config,{LOOPFORGE_RUNNER:runner,LOOPFORGE_TRUST_ROOT:trust,
    LOOPFORGE_VERIFIER_MANIFEST_SHA:manifest.manifestSha});
  assert.equal(call("bootstrap","--run","smoke","--scenario","capture").run.runId,"smoke");
  const {run} = call("run","--run","smoke");
  assert.equal(run.finalized,true);
  assert.equal(run.evidenceLevel,"code-static");
  assert.equal(run.result.verdict.verdict,"pass");
  assert.equal(verifyVerdict(run.result.verdict,publicKey),true);
  assert.equal(call("gc","--plan").plan.items.length,1);
  for (const action of ["quarantine","archive","delete"]) {
    assert.equal(call("gc","--apply","--owned-only").plan.items[0].action,action);
  }
  assert.deepEqual(call("gc","--plan").plan.items,[]);
  checks.push(`${framework}: init/detect/doctor/bootstrap/run (signed code-static)/gc, 3 MCP stdio clients`);
}

async function smoke() {
  directory(tool);
  write(join(tool,"package.json"),{private:true});
  const npm = execute("npm",["--version"]);
  if (baseline) {
    const clean = directory(join(root,"fresh"));
    write(join(clean,"package.json"),{private:true});
    install(candidate,clean);
  }
  install(baseline || candidate);
  const projects = ["vite","uni-app"].map(project);
  if (baseline) install(candidate);
  const load = createRequire(join(installed,"package.json"));
  const {ReleaseManager,compareVersion} = load("@loopforge/release");
  const manager = new ReleaseManager({root:join(root,"release-state")});
  assert.deepEqual(manager.verifyBundle(installed,candidate.manifest.manifestSha),{
    valid:true,packages:candidate.manifest.packages.length,
  });
  assert.equal(manager.checkCompatibility(candidate.manifest).compatible,true);
  assert.equal(manager.checkCompatibility(candidate.manifest,{nodeVersion:"18.0.0"}).compatible,false);
  assert.equal(sha(fs.readFileSync(join(installed,"node_modules/@loopforge/verifier/dist/evaluate.js"))),
    candidate.verifierSha,"installed evaluator digest");
  if (baseline) assert(compareVersion(candidate.manifest.version,baseline.manifest.version)>0);
  const packages = candidate.manifest.packages.filter(p=>p.name.startsWith("@loopforge/"));
  assert.equal(packages.length,candidate.workspacePackages);
  for (const {name,version} of packages) {
    const dir = join(installed,"node_modules",name);
    const pkg = read(join(dir,"package.json"));
    assert.equal(pkg.version,version);
    await import(pathToFileURL(join(dir,pkg.main)).href);
  }
  checks.push(`${packages.length} installed workspace entry points; installed package hashes, manifest and Node compatibility`);
  for (const fixture of projects) {
    exerciseClients(fixture,fixture.verifyProfile());
    await exerciseRun(fixture,load);
  }
  if (baseline) {
    install(baseline);
    for (const fixture of projects) fixture.verifyProfile();
    checks.push("upgrade and rollback preserved both user-edited profiles");
  }
  console.log(JSON.stringify({node:process.version,npm,checks}));
}
smoke().catch(error=>{console.error(error);process.exitCode=1;});
