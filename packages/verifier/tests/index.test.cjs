const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { ArtifactStore } = require("../../artifact-store/src/index.js");
const { Verifier, createManifest, sha256, verifyManifest, verifyVerdict } = require("../dist/index.js");

async function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "loopforge-oracle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trustRoot = path.join(root, "operator");
  const artifactRoot = path.join(root, "evidence");
  fs.mkdirSync(trustRoot, { mode: 0o700 });
  const store = await new ArtifactStore(artifactRoot).init();
  const binding = { sourceSha: "a".repeat(40), buildId: "build-1", evidenceLevel: "code-static" };
  const expected = {
    network: [{ url: "/api", status: 200 }], bridge: [], dom: { title: "Hello" },
    accessibility: { role: "main" }, visualSha: sha256("fixture"),
  };
  const { visualSha, ...observed } = expected;
  const observation = {
    ...binding, ...observed, console: [], screenshot: Buffer.from("fixture").toString("base64"), ...overrides,
  };
  const { digest } = await store.put(JSON.stringify(observation));
  const input = { ...binding, artifactDigests: [digest] };
  const manifest = createManifest({ ...input, expected });
  const policyPath = path.join(trustRoot, "manifest.json");
  fs.writeFileSync(policyPath, JSON.stringify(manifest));
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(trustRoot, "signer.pem"), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const config = { trustRoot, artifactRoot, manifestSha: manifest.manifestSha };
  return { input, manifest, policyPath, publicKey, config, verifier: new Verifier(config), file: store.objectPath(digest) };
}

const claims = { console: true, network: true, bridge: true, dom: true, accessibility: true, visual: true };

test("a multi-page policy rejects reusing one scene, switching products or swapping routes",async t=>{
  const {input,policyPath,publicKey,config,file,manifest}=await fixture(t);
  const store=await new ArtifactStore(config.artifactRoot).init();
  const source=JSON.parse(fs.readFileSync(file));
  const binding={...input,productId:'one',evidenceLevel:'h5-runtime'};
  const scenarios={login:{...manifest.expected,route:'/login'},home:{...manifest.expected,route:'/home'}};
  async function check(changes={},productId='one') {
    const artifactDigests=[];
    for (const scenarioId of ['login','home']) {
      const record={...source,scenarioId,productId:'one',evidenceLevel:'h5-runtime',
        url:`http://127.0.0.1/${scenarioId}`,...(scenarioId==='home'?changes:{})};
      artifactDigests.push((await store.put(JSON.stringify(record),{productId:'one'})).digest);
    }
    const request={...binding,artifactDigests};
    const policy=createManifest({...request,expected:{scenarios}});
    fs.writeFileSync(policyPath,JSON.stringify(policy));
    return new Verifier({...config,publicKey,manifestSha:policy.manifestSha}).run({...request,productId});
  }
  const pass=await check();
  assert.deepEqual(pass.scenarios,['home','login']);
  assert.ok(verifyVerdict(pass,publicKey));
  assert.equal((await check({scenarioId:'login'})).errorCode,'VERIFIER_SCENARIO_MISMATCH');
  assert.equal((await check({productId:'other'})).errorCode,'VERIFIER_PRODUCT_MISMATCH');
  assert.equal((await check({},'two')).errorCode,'VERIFIER_BINDING_MISMATCH');
  assert.equal((await check({url:'http://127.0.0.1/login'})).layers.dom,false);
});

test("untrusted in-memory manifests and positive self-reports cannot authorize a verdict", () => {
  const manifest = createManifest();
  const verifier = new Verifier({ manifest, manifestSha: manifest.manifestSha });
  const verdict = verifier.run({
    sourceSha: "a".repeat(40), buildId: "build-1", artifactDigests: ["b".repeat(64)],
    evidenceLevel: "h5-runtime", layers: claims,
  });
  assert.equal(verdict.verdict, "fail");
  assert.equal(verdict.signed, false);
  const mutated = verifier.run({ test: { only: true } });
  assert.ok(mutated.failureCodes.includes("VERIFIER_MUTATION_DETECTED"));
  assert.ok(mutated.failureCodes.includes("VERIFIER_BINDING_MISSING"));
});

test("isolated evaluator seals a static capture, verifiable with the independent public key", async t => {
  const { verifier, input, publicKey, manifest } = await fixture(t);
  assert.equal(verifyManifest(manifest, manifest.manifestSha).valid, true);
  const verdict = verifier.run(input);
  assert.equal(verdict.verdict, "pass", JSON.stringify(verdict));
  assert.equal(verdict.evidenceLevel, "code-static");
  assert.equal(verifyVerdict(verdict, publicKey), true);
  assert.equal(verifyVerdict({ ...verdict, sourceSha: "other" }, publicKey), false);
  assert.deepEqual(verdict.layers, claims);
});

async function commandFixture(t, evidenceLevel = "code-static", extraExpected = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "loopforge-command-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trustRoot = path.join(root, "operator");
  const artifactRoot = path.join(root, "evidence");
  fs.mkdirSync(trustRoot, { mode: 0o700 });
  const store = await new ArtifactStore(artifactRoot).init();
  const binding = { sourceSha: "c".repeat(40), buildId: "verify-1", evidenceLevel, productId: "web" };
  const observation = { ...binding, kind: "command", command: "npm run verify", exitCode: 0, status: "passed",
    ...(evidenceLevel === "h5-runtime" ? {url: "http://127.0.0.1/home"} : {}) };
  const { digest } = await store.put(JSON.stringify(observation), {productId: binding.productId});
  const input = { ...binding, artifactDigests: [digest] };
  const manifest = createManifest({
    ...input,
    expected: { type: "command", command: "npm run verify", exitCode: 0, ...extraExpected },
  });
  fs.writeFileSync(path.join(trustRoot, "manifest.json"), JSON.stringify(manifest));
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(trustRoot, "signer.pem"), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  const verifier = new Verifier({ trustRoot, artifactRoot, manifestSha: manifest.manifestSha });
  return { verifier, input, publicKey, store, observation };
}

test("isolated evaluator verifies a trusted command receipt without UI layers", async t => {
  const { verifier, input, publicKey, store, observation } = await commandFixture(t);
  const verdict = verifier.run(input);
  assert.equal(verdict.verdict, "pass", JSON.stringify(verdict));
  assert.deepEqual(verdict.layers, { command: true });
  assert.equal(verifyVerdict(verdict, publicKey), true);
  const tampered = await store.put(JSON.stringify({ ...observation, command: "npm test" }));
  const failed = verifier.run({ ...input, artifactDigests: [tampered.digest] });
  assert.equal(failed.errorCode, "VERIFIER_BINDING_MISMATCH");
});

for (const [level, extra] of [
  ["h5-runtime", {}],
  ["code-static", {scenarios: {home: {route: "/home"}}}],
]) {
  test(`rejects ${level} command receipts with runtime or scenario expectations before signing`, async t => {
    const { verifier, input, publicKey } = await commandFixture(t, level, extra);
    const result = verifier.run(input);
    assert.equal(result.verdict, "fail");
    assert.equal(result.errorCode, "VERIFIER_MANIFEST_INVALID");
    assert.equal(result.signed, false);
    assert.equal(result.signature, undefined);
    assert.equal(verifyVerdict(result, publicKey), false);
  });
}

test("wrong origin, absent objects and tampering fail even with all positive claims", async t => {
  const { verifier, input, file } = await fixture(t);
  for (const change of [
    { sourceSha: "b".repeat(40) }, { buildId: "other" }, { evidenceLevel: "mini-runtime" }, { artifactDigests: ["a".repeat(64)] },
  ]) {
    assert.equal(verifier.run({ ...input, ...change, layers: claims }).errorCode, "VERIFIER_BINDING_MISMATCH");
  }
  fs.writeFileSync(file, "{}");
  assert.equal(verifier.run({ ...input, layers: claims }).errorCode, "VERIFIER_ARTIFACT_MISMATCH");
  fs.unlinkSync(file);
  assert.equal(verifier.run({ ...input, layers: claims }).signed, false);
  const mismatched = await fixture(t, { buildId: "foreign" });
  assert.equal(mismatched.verifier.run(mismatched.input).errorCode, "VERIFIER_BINDING_MISMATCH");
});

test("the evaluator recomputes every layer from bytes, not reported flags", async t => {
  for (const [layer, change] of Object.entries({
    console: { console: [{ level: "error", message: "bad" }] },
    network: { network: [{ url: "/api", status: 500 }] },
    bridge: { bridge: [{ method: "unexpected" }] },
    dom: { dom: { title: "other" } },
    accessibility: { accessibility: {} },
    visual: { screenshot: Buffer.from("changed").toString("base64") },
  })) {
    const { verifier, input } = await fixture(t, change);
    const verdict = verifier.run({ ...input, layers: claims });
    assert.equal(verdict.signed, false);
    assert.deepEqual(verdict.layers, { ...claims, [layer]: false });
  }
});

test("policy cannot come from a writable project, the store, or an unpinned replacement", async t => {
  const { verifier, config, input, manifest, policyPath } = await fixture(t);
  for (const key of ["repoRoot", "artifactRoot"]) {
    assert.equal(new Verifier({ ...config, [key]: config.trustRoot }).run(input).errorCode, "VERIFIER_TRUST_OVERLAP");
  }
  const replacement = createManifest({ ...manifest, expected: { ...manifest.expected, dom: {} } });
  fs.writeFileSync(policyPath, JSON.stringify(replacement));
  assert.equal(verifier.run({ ...input, manifestSha: replacement.manifestSha }).errorCode, "VERIFIER_MANIFEST_INVALID");
});

test("baseline commit file digests are checked before the evaluator runs", async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "loopforge-baseline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const file = path.join(root, "baseline.txt");
  fs.writeFileSync(file, "baseline");
  execFileSync("git", ["-C", root, "add", "baseline.txt"]);
  execFileSync("git", ["-C", root, "-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "baseline"]);
  const commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const digest = sha256("baseline");
  assert.equal(require("../dist").verifyBaseline(root, { baselineCommitSha: commit, baselineFiles: { "baseline.txt": digest } }).valid, true);
  fs.writeFileSync(file, "tampered");
  assert.equal(require("../dist").verifyBaseline(root, { baselineCommitSha: commit, baselineFiles: { "baseline.txt": digest } }).valid, false);
  assert.equal(require("../dist").verifyBaseline(root, { baselineCommitSha: commit, baselineFiles: { "baseline.txt": sha256("tampered") } }).valid, false);
  fs.unlinkSync(file);
  assert.equal(require("../dist").verifyBaseline(root, { baselineCommitSha: commit, baselineFiles: { "baseline.txt": digest } }).valid, false);
});
