const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { ArtifactStore } = require("../../artifact-store/src");
const { LivePolicyVerifier, Verifier, createManifest, sha256, verifyVerdict } = require("../dist");

// Synthetic captures test binding and isolation, not browser acceptance.
async function fixture(t) {
  const temporary = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temporary,"lf-live-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)),temporary);
    fs.rmSync(root,{recursive:true,force:true});
  });
  const repoRoot = path.join(root,"repo"), stateRoot = path.join(root,"state");
  const trustRoot = path.join(root,"trust"), artifactRoot = path.join(stateRoot,"artifacts");
  const livePolicy = path.join(root,"policy.json");
  const manifest = path.join(trustRoot,"manifest.json");
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(trustRoot,{mode:0o700});
  const {publicKey,privateKey} = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(trustRoot,"signer.pem"),privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
  const identity = {productId:"blue",sourceSha:"a".repeat(40),buildId:"build-1",evidenceLevel:"h5-runtime"};
  const scenarios = {};
  for (const id of ["login","home"]) scenarios[id] = {
    route:`/#/${id}`,network:[{url:`/api/${id}`,status:200}],bridge:[],dom:{page:id},
    accessibility:{title:id},visualSha:sha256(`screen-${id}`)
  };
  const policy=createManifest({...identity,expected:{scenarios},artifactDigests:[]});
  fs.writeFileSync(livePolicy,JSON.stringify(policy));
  const options = {repoRoot,stateRoot,trustRoot,artifactRoot,livePolicy,livePolicySha:policy.manifestSha,publicKey};
  const store=await new ArtifactStore(artifactRoot).init();
  const put = async (id,overrides={},productId=identity.productId) => {
    const {route,visualSha,...layers}=scenarios[id];
    const capture={...identity,scenarioId:id,...layers,console:[],url:`http://127.0.0.1${route}`,
      screenshot:Buffer.from(`screen-${id}`).toString("base64"),...overrides};
    return (await store.put(JSON.stringify(capture),{productId})).digest;
  };
  const input={...identity,artifactDigests:[await put("login"),await put("home")]};
  return {root,store,policy,options,manifest,input,put,verifier:new LivePolicyVerifier(options)};
}

test("live policy fills only digests, supports identical restart, then replays with the unchanged worker",async t=>{
  const f=await fixture(t);
  const pin=f.verifier.validatePolicy();
  const first=f.verifier.run(f.input);
  assert.equal(first.verdict,"pass",JSON.stringify(first));
  assert.ok(verifyVerdict(first,f.options.publicKey));
  const frozen=JSON.parse(fs.readFileSync(f.manifest));
  assert.deepEqual(frozen,createManifest({...f.policy,...f.input}));
  assert.equal(first.manifestSha,frozen.manifestSha);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.options.livePolicy)),f.policy);
  // Mix canonical and macOS system-prefixed paths in the same request.
  const temporary=file=>process.platform==="darwin" ? file.replace(/^\/private(?=\/(?:var|tmp)\/)/,"") : file;
  const restarted=new LivePolicyVerifier({...f.options,trustRoot:temporary(f.options.trustRoot),
    artifactRoot:temporary(f.options.artifactRoot),livePolicy:temporary(f.options.livePolicy)});
  assert.equal(restarted.validatePolicy(),pin);
  assert.deepEqual(restarted.run({...f.input,artifactDigests:[...f.input.artifactDigests].reverse()}),first);
  const overlap=new LivePolicyVerifier({...f.options,stateRoot:temporary(f.options.trustRoot)});
  assert.equal(overlap.run(f.input).errorCode,"VERIFIER_TRUST_OVERLAP");
  const replay=new Verifier({...f.options,manifestSha:frozen.manifestSha}).run(f.input);
  assert.ok(verifyVerdict(replay,f.options.publicKey));
  assert.deepEqual(replay.artifactDigests,first.artifactDigests);
});

test("a caller cannot supply the oracle, move the pin, change identity or freeze an incomplete policy",async t=>{
  const f=await fixture(t);
  for (const change of [
    {expected:f.policy.expected},{manifestSha:f.policy.manifestSha},{livePolicySha:f.policy.manifestSha},
    {layers:{visual:true}},{productId:"other"},{sourceSha:"c".repeat(40)},{buildId:"other"},
    {evidenceLevel:"code-static"}
  ]) assert.equal(f.verifier.run({...f.input,...change}).errorCode,"VERIFIER_BINDING_MISMATCH");
  assert.equal(new LivePolicyVerifier({...f.options,manifestSha:f.policy.manifestSha}).run(f.input).errorCode,
    "VERIFIER_POLICY_CONFLICT");
  assert.equal(new LivePolicyVerifier({...f.options,productId:"other"}).run(f.input).errorCode,
    "VERIFIER_PRODUCT_MISMATCH");
  f.verifier.validatePolicy();
  for (const change of [
    {artifactDigests:f.input.artifactDigests},{expected:{scenarios:{}}},{productId:undefined},
    {expected:{scenarios:{home:{route:"/home"}}}},{evidenceLevel:"code-static"},{sourceSha:"bad"}
  ]) {
    const bad=createManifest({...f.policy,...change});
    fs.writeFileSync(f.options.livePolicy,JSON.stringify(bad));
    const verifier=new LivePolicyVerifier({...f.options,livePolicySha:bad.manifestSha});
    assert.throws(()=>verifier.validatePolicy(),/VERIFIER_LIVE_POLICY_INVALID/);
  }
  const replacement=createManifest({...f.policy,buildId:"other"});
  fs.writeFileSync(f.options.livePolicy,JSON.stringify(replacement));
  f.options.livePolicySha=replacement.manifestSha;
  assert.equal(f.verifier.run(f.input).errorCode,"VERIFIER_LIVE_POLICY_INVALID");
  assert.equal(fs.existsSync(f.manifest),false);
});

test("invalid objects, changed metadata, duplicates and missing or simulated scenes fail before freezing",async t=>{
  const f=await fixture(t);
  const [login,home]=f.input.artifactDigests;
  const check=(artifactDigests,expected)=>{
    const result=f.verifier.run({...f.input,artifactDigests});
    assert.equal(result.errorCode,expected);
    assert.equal(result.signed,false);
    assert.equal(fs.existsSync(f.manifest),false);
  };
  for (const list of [[],[login,login],[null,home],["../../signer.pem",home]]) check(list,"VERIFIER_DIGEST_INVALID");
  check([login],"VERIFIER_SCENARIO_MISMATCH");
  check([login,"d".repeat(64)],"VERIFIER_EVIDENCE_INVALID");
  check([login,await f.put("login",{sample:2})],"VERIFIER_SCENARIO_MISMATCH");
  check([login,await f.put("home",{sample:2},"other")],"VERIFIER_PRODUCT_MISMATCH");
  for (const [change,error] of [
    [{simulated:true},"VERIFIER_SIMULATION"],[{sourceSha:"b".repeat(40)},"VERIFIER_BINDING_MISMATCH"],
    [{productId:"other"},"VERIFIER_PRODUCT_MISMATCH"],[{scenarioId:"extra"},"VERIFIER_SCENARIO_MISMATCH"],
    [{url:"http://127.0.0.1/#/login"},"VERIFIER_SCENARIO_MISMATCH"],[{screenshot:""},"VERIFIER_EVIDENCE_INVALID"]
  ]) check([login,await f.put("home",change)],error);
  const metadata=f.store.manifestPath(home);
  const raw=fs.readFileSync(metadata);
  fs.writeFileSync(metadata,JSON.stringify({...JSON.parse(raw),size:100000}));
  check([login,home],"VERIFIER_ARTIFACT_MISMATCH");
  fs.writeFileSync(metadata,raw);
  fs.writeFileSync(f.store.objectPath(home),"{}");
  check([login,home],"VERIFIER_ARTIFACT_MISMATCH");
});

test("an independently rejected capture stays frozen; a later favorable capture cannot overwrite it",async t=>{
  const f=await fixture(t);
  const bad=await f.put("home",{screenshot:Buffer.from("wrong").toString("base64")});
  const verdict=f.verifier.run({...f.input,artifactDigests:[f.input.artifactDigests[0],bad]});
  assert.equal(verdict.errorCode,"VERIFIER_LAYER_FAILED");
  assert.equal(verdict.layers.visual,false);
  assert.equal(verdict.signed,false);
  const original=fs.readFileSync(f.manifest);
  assert.equal(f.verifier.run(f.input).errorCode,"VERIFIER_MANIFEST_CONFLICT");
  assert.deepEqual(fs.readFileSync(f.manifest),original);
});

test("policy, signer, manifest and artifact paths reject overlaps and aliases",async t=>{
  const f=await fixture(t);
  const fail=(change,error)=>{
    const v=new LivePolicyVerifier({...f.options,...change});
    assert.equal(v.run(f.input).errorCode,error);
  };
  fail({livePolicy:"policy.json"},"VERIFIER_LIVE_POLICY_INVALID");
  for(const key of ["repoRoot","artifactRoot","stateRoot","trustRoot"]) {
    fail({livePolicy:path.join(f.options[key],"policy.json")},"VERIFIER_TRUST_OVERLAP");
  }
  fail({stateRoot:f.options.trustRoot},"VERIFIER_TRUST_OVERLAP");
  const alias=path.join(f.root,"alias");
  fs.symlinkSync(f.options.trustRoot,alias,"junction");
  fail({trustRoot:alias},"VERIFIER_UNSAFE_PATH");
  const parentAlias=path.join(f.root,"state-alias");
  fs.symlinkSync(f.options.stateRoot,parentAlias,"junction");
  fail({artifactRoot:path.join(parentAlias,"artifacts")},"VERIFIER_UNSAFE_PATH");
  fail({livePolicy:[f.options.repoRoot,"..","policy.json"].join(path.sep)},"VERIFIER_UNSAFE_PATH");
  const link=path.join(f.root,"link.json");
  for (const original of [f.options.livePolicy,path.join(f.options.trustRoot,"signer.pem"),
    f.store.objectPath(f.input.artifactDigests[0])]) {
    fs.linkSync(original,link);
    fail({},"VERIFIER_UNSAFE_PATH");
    fs.unlinkSync(link);
  }
  fs.writeFileSync(link,"original");
  fs.linkSync(link,f.manifest);
  fail({},"VERIFIER_UNSAFE_PATH");
  assert.equal(fs.readFileSync(link,"utf8"),"original");
});
