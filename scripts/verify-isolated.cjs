#!/usr/bin/env node
// Operator-side replay of frozen evidence. No candidate code, repository,
// Docker socket, host environment or writable host directory enters the worker.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isDeepStrictEqual, parseArgs } = require("node:util");
const { join } = path;
const windows = process.platform === "win32";
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const die = code => { throw Object.assign(new Error(code),{verificationError:code}); };
const layerNames = ["console","network","bridge","dom","accessibility","visual"];

// Sent on stdin, not loaded from a mounted project or a mutable working tree.
function inContainer() {
  const fs = require("node:fs");
  const status = fs.readFileSync("/proc/self/status","utf8");
  const mounts = fs.readFileSync("/proc/self/mountinfo","utf8").split("\n").map(line=>line.split(" "));
  const targets = ["/","/verifier","/policy","/evidence","/public.pem","/binding.json"];
  const isolation = {
    readOnly:targets.every(dir=>mounts.some(fields=>fields[4]===dir && fields[5].split(",").includes("ro"))),
    noCapabilities:["CapEff","CapPrm","CapBnd"].every(key=>new RegExp(`^${key}:\\s*0+$`,"m").test(status)),
    noNewPrivileges:/^NoNewPrivs:\s*1$/m.test(status),
    nonRoot:process.getuid()!==0,
    noNetwork:fs.readdirSync("/sys/class/net").join(",")==="lo",
  };
  if (Object.values(isolation).some(v=>!v)) process.exit(3);
  const {Verifier} = require("/verifier/index.js");
  const binding = JSON.parse(fs.readFileSync("/binding.json","utf8"));
  const verifier = new Verifier({trustRoot:"/policy",artifactRoot:"/evidence",repoRoot:"/home/node",
    publicKey:fs.readFileSync("/public.pem"),manifestSha:process.argv[2]});
  process.stdout.write(JSON.stringify({isolation,verdict:verifier.run(binding)}));
}

function file(input, directory=false) {
  if (!input || /[,\r\n]/.test(input)) die("INVALID_INPUT");
  const resolved = fs.realpathSync(input);
  if (path.relative(path.resolve(input),resolved) || /[,\r\n]/.test(resolved)) die("UNSAFE_INPUT");
  const info = fs.lstatSync(resolved);
  if (directory ? !info.isDirectory() : !info.isFile()) die("INVALID_INPUT");
  return resolved;
}

function within(dir,target) {
  const relative = path.relative(dir,target);
  return !path.isAbsolute(relative) && relative!==".." && !relative.startsWith(`..${path.sep}`);
}

function bind(src,target) {
  if (windows) {
    const translated = spawnSync("wsl.exe",["--exec","wslpath","-a",src.replaceAll("\\","/")],
      {windowsHide:true,encoding:"utf8",timeout:10000});
    if (translated.status!==0 || !translated.stdout.startsWith("/")) die("WSL_PATH_UNAVAILABLE");
    src=translated.stdout.trim();
  }
  return ["--mount",`type=bind,source=${src},target=${target},readonly`];
}

function verify(options) {
  const pin = options["manifest-sha"];
  if (!/^[0-9a-f]{64}$/.test(pin ?? "")) die("EXTERNAL_MANIFEST_SHA_REQUIRED");
  const dist = file(options.dist,true);
  const policy = file(options.policy,true);
  const evidence = file(options.evidence,true);
  const publicKey = file(options["public-key"]);
  const binding = file(options.binding);
  for (const dir of [dist,policy,evidence]) {
    for (const other of [dist,policy,evidence,publicKey,binding]) {
      if (dir!==other && within(dir,other)) die("OVERLAPPING_MOUNTS");
    }
  }
  if (new Set([dist,policy,evidence,publicKey,binding]).size!==5) die("OVERLAPPING_MOUNTS");
  for (const [dir,allowed] of [[dist,["index.js","index.d.ts","evaluate.js","evaluate.d.ts"]],
    [policy,["manifest.json","signer.pem"]],[evidence,["manifests","objects"]]]) {
    if (fs.readdirSync(dir).some(entry=>!allowed.includes(entry))) die("UNEXPECTED_MOUNT_CONTENT");
  }
  for (const name of ["manifest.json","signer.pem"]) file(join(policy,name));
  for (const name of ["index.js","evaluate.js"]) file(join(dist,name));
  for (const name of ["manifests","objects"]) file(join(evidence,name),true);
  const pem = fs.readFileSync(publicKey,"utf8");
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----")) die("ED25519_PUBLIC_KEY_REQUIRED");
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType!=="ed25519") die("ED25519_PUBLIC_KEY_REQUIRED");
  const request = JSON.parse(fs.readFileSync(binding,"utf8"));
  const user = windows || process.getuid()===0 ? "1000:1000" : `${process.getuid()}:${process.getgid()}`;
  const args = ["run","--rm","--pull","never","--interactive","--network","none","--read-only",
    "--cap-drop","ALL","--security-opt","no-new-privileges=true","--user",user,
    "--workdir","/home/node","--pids-limit","96","--memory","512m","--cpus","1",
    ...bind(dist,"/verifier"),...bind(policy,"/policy"),...bind(evidence,"/evidence"),
    ...bind(publicKey,"/public.pem"),...bind(binding,"/binding.json"),
    "--entrypoint","node","node:22-bookworm","-",pin];
  const worker = spawnSync(windows ? "wsl.exe" : "docker",windows ? ["--exec","docker",...args] : args,
    {input:`(${inContainer.toString()})();`,encoding:"utf8",windowsHide:true,timeout:45000,maxBuffer:1024*1024});
  if (worker.status===3) die("ISOLATION_CHECK_FAILED");
  if (worker.status!==0) die("ISOLATED_WORKER_UNAVAILABLE");
  const {isolation,verdict} = JSON.parse(worker.stdout);
  const layers = verdict.layers && Object.fromEntries(layerNames.map(k=>[k,verdict.layers[k]===true]));
  const summary = {manifestSha:pin,isolation,layers,verdict:"fail",signed:false};
  if (verdict.verdict==="pass") {
    const {signature,...body} = verdict;
    if (body.signed!==true || body.manifestSha!==pin || !layers || !Object.values(layers).every(Boolean) ||
        !crypto.verify(null,Buffer.from(JSON.stringify(body)),key,Buffer.from(signature,"base64")) ||
        ["sourceSha","buildId","evidenceLevel"].some(k=>body[k]!==request[k]) ||
        !isDeepStrictEqual(body.artifactDigests,[...request.artifactDigests].sort())) die("INVALID_SEALED_VERDICT");
    Object.assign(summary,{verdict:"pass",signed:true,signatureVerified:true,evidenceLevel:body.evidenceLevel,
      captureCount:body.artifactDigests.length,verifierSha:body.verifierSha});
  } else {
    summary.errorCode=/^VERIFIER_[A-Z_]+$/.test(verdict.errorCode) ? verdict.errorCode : "VERIFIER_FAILED";
  }
  if (options.output) {
    const output = join(file(path.dirname(options.output),true),path.basename(options.output));
    if ([policy,evidence,dist].some(dir=>within(dir,output))) die("OUTPUT_OVERLAPS_INPUT");
    fs.writeFileSync(output,JSON.stringify(verdict)+"\n",{flag:"wx",mode:0o600});
  }
  return summary;
}

// Synthetic only. Keep the secret fixture ephemeral, and never touch a user's policy.
function selfTest(dist) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(join(parent,"lf-verifier-"));
  try {
    const {createManifest} = require(join(file(dist,true),"index.js"));
    const policy = join(root,"policy"), evidence = join(root,"evidence");
    const store = (file,data)=>fs.writeFileSync(file,JSON.stringify(data),{flag:"wx"});
    const observed = {network:[{url:"/sample",status:200}],bridge:[],dom:{title:"example"},accessibility:{role:"main"}};
    const binding = {sourceSha:"a".repeat(40),buildId:"fixture",evidenceLevel:"code-static"};
    const data = Buffer.from(JSON.stringify({...binding,...observed,console:[],screenshot:Buffer.from("sample").toString("base64")}));
    const digest = hash(data);
    binding.artifactDigests = [digest];
    const relativePath = `objects/${digest.slice(0,2)}/${digest.slice(2)}`;
    fs.mkdirSync(join(evidence,"objects",digest.slice(0,2)),{recursive:true});
    fs.mkdirSync(join(evidence,"manifests"));
    fs.mkdirSync(policy);
    fs.writeFileSync(join(evidence,relativePath),data);
    store(join(evidence,"manifests",`${digest}.json`),{digest,relativePath,size:data.length});
    const manifest = createManifest({...binding,expected:{...observed,visualSha:hash("sample")}});
    store(join(policy,"manifest.json"),manifest);
    const {privateKey,publicKey} = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(join(policy,"signer.pem"),privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
    const opts = {dist,policy,evidence,binding:join(root,"binding.json"),"public-key":join(root,"public.pem"),
      "manifest-sha":manifest.manifestSha};
    fs.writeFileSync(opts["public-key"],publicKey.export({type:"spki",format:"pem"}));
    store(opts.binding,binding);
    // A Linux root caller still runs the evaluator as an unprivileged UID.
    if (!windows && process.getuid()===0) fs.chownSync(join(policy,"signer.pem"),1000,1000);
    const good = verify(opts);
    assert.equal(good.signatureVerified,true);
    assert.equal(verify({...opts,"manifest-sha":"0".repeat(64)}).errorCode,"VERIFIER_MANIFEST_INVALID");
    const other = join(root,"wrong.pem");
    fs.writeFileSync(other,crypto.generateKeyPairSync("ed25519").publicKey.export({type:"spki",format:"pem"}));
    assert.equal(verify({...opts,"public-key":other}).errorCode,"VERIFIER_SIGNATURE_INVALID");
    fs.writeFileSync(join(evidence,relativePath),"{}");
    assert.equal(verify(opts).errorCode,"VERIFIER_ARTIFACT_MISMATCH");
    return {selfTest:"pass",isolation:good.isolation,checks:["signed code-static","wrong manifest pin","wrong public key","modified evidence"]};
  } finally {
    if (path.dirname(fs.realpathSync(root))===parent) fs.rmSync(root,{recursive:true});
  }
}

try {
  const {values} = parseArgs({options:{
    dist:{type:"string",default:join(__dirname,"../packages/verifier/dist")},
    policy:{type:"string"},evidence:{type:"string"},"public-key":{type:"string"},binding:{type:"string"},
    "manifest-sha":{type:"string"},output:{type:"string"},"self-test":{type:"boolean"},
  }});
  if (values["self-test"] && Object.keys(values).some(k=>!["dist","self-test"].includes(k))) die("SELF_TEST_ONLY");
  const result = values["self-test"] ? selfTest(values.dist) : verify(values);
  console.log(JSON.stringify(result));
  if (result.verdict==="fail") process.exitCode=1;
} catch (error) {
  // Docker, filesystem and assertion diagnostics can contain operator paths or input bytes.
  console.error(JSON.stringify({verdict:"unavailable",errorCode:error.verificationError ?? "VERIFICATION_INPUT_OR_RUNTIME_INVALID"}));
  process.exitCode=2;
}
