#!/usr/bin/env node
// Build a single npm tarball from an allowlist, never from an existing dist directory.
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const ts = require("typescript");
const { createManifest, packageIntegrity } = require("../packages/release/src/index.js");

const { values: args } = parseArgs({ options: {
  out:{type:"string"}, baseline:{type:"string"}, version:{type:"string"},
  "allow-dirty":{type:"boolean"}, "verify-docker":{type:"boolean"}, "verifier-sha":{type:"string"},
} });
const root = path.resolve(__dirname,"..");
const releasePackageName = "@kkbel/loopforge";
const run = (exe,argv) => execFileSync(exe,argv,{cwd:root,encoding:"utf8",windowsHide:true,maxBuffer:8*1024*1024}).trim();
const git = (...argv) => run("git",argv);
const read = file => JSON.parse(fs.readFileSync(file,"utf8"));
const json = (file,data) => fs.writeFileSync(file,JSON.stringify(data,null,2)+"\n",{flag:"wx"});
const sha = data => createHash("sha256").update(data).digest("hex");
const join = path.join;
const mkdir = dir => fs.mkdirSync(dir,{recursive:true});
const inside = (parent,child) => {
  const rel = path.relative(parent,child);
  return !path.isAbsolute(rel) && !rel.startsWith(".."+path.sep) && rel !== "..";
};
function walk(dir, callback) {
  for (const name of fs.readdirSync(dir).sort()) {
    const file = join(dir,name);
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink()) throw Error("Symlinks not allowed in release inputs");
    if (info.isDirectory()) walk(file,callback);
    else if (info.isFile()) callback(file);
    else throw Error("Non-regular release input");
  }
}
function scan(dir) {
  const hashes = {};
  walk(dir,file=>{
    const name = path.relative(dir,file).split(path.sep).join("/");
    const bytes = fs.readFileSync(file);
    if (/(^|\/)(\.env(?:\.|$)|\.git(?:\/|$)|\.docs(?:\/|$))|\.(?:pem|pfx|key)$/i.test(name) ||
        /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|gh[pousr]_\w{36}|(?:postgresql|mysql):\/\/[^/\s:@]+:[^@\s]+@/.test(bytes.toString("utf8"))) {
      throw Error(`Release secret scan blocked ${name}`);
    }
    hashes[name] = sha(bytes);
  });
  return hashes;
}

// Resolve external packages from the frozen toolchain even for an older commit.
function compile(source,compiled,packages) {
  // The verifier manifest pins the exact evaluator bytes. NodeNext can add
  // a strict-mode directive that the verifier's own CommonJS build omits.
  // Compile only from the archived sources, never copy a local dist.
  run(process.execPath,[require.resolve("typescript/bin/tsc"),"-p",join(source,"packages","verifier","tsconfig.json"),
    "--outDir",join(compiled,"verifier","src")]);
  const names = [];
  for (const folder of packages.filter(name=>name!=="verifier")) walk(join(source,"packages",folder,"src"),f=>{
    if (/\.[jt]s$/.test(f)) names.push(f);
  });
  const program = ts.createProgram(names,{
    allowJs:true, checkJs:false, declaration:true, noEmitOnError:true, skipLibCheck:true,
    target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.NodeNext, moduleResolution:ts.ModuleResolutionKind.NodeNext,
    rootDir:join(source,"packages"), outDir:compiled, types:["node"], typeRoots:[join(root,"node_modules","@types")],
    paths:{"ajv/*":[join(root,"packages","schemas","node_modules","ajv","*")]},
  });
  const result = program.emit();
  if (result.emitSkipped) throw Error(ts.formatDiagnostics(result.diagnostics,{
    getCanonicalFileName:s=>s, getCurrentDirectory:()=>root, getNewLine:()=>"\n",
  }));
}

function bundleExternal(name,base,deps,versions) {
  let dir = path.dirname(require.resolve(name,{paths:[base]}));
  while (!fs.existsSync(join(dir,"package.json")) || read(join(dir,"package.json")).name !== name) {
    if (dir===path.dirname(dir)) throw Error(`Cannot resolve ${name}`);
    dir=path.dirname(dir);
  }
  const pkg = read(join(dir,"package.json"));
  if (versions[name] && versions[name] !== pkg.version) throw Error(`Incompatible versions of ${name}`);
  if (versions[name]) return;
  versions[name] = pkg.version;
  const destination = join(deps,name);
  mkdir(destination);
  fs.cpSync(dir,destination,{recursive:true,filter:f=>!["node_modules",".git","test","tests",".github"].includes(path.basename(f))});
  for (const dep of Object.keys(pkg.dependencies || {})) bundleExternal(dep,dir,deps,versions);
}

function build(temp,out,sourceSha,{dirty=false,version,worktreePin}={}) {
  const work = fs.mkdtempSync(join(temp,"build-"));
  const source = dirty ? root : join(work,"src");
  if (!dirty) {
    mkdir(source);
    const archive = join(work,"source.tar");
    git("archive","--format=tar","--output",archive,sourceSha,"package.json","pnpm-lock.yaml","packages","presets","LICENSE","SECURITY.md","README.md","docs");
    run("tar",["-xf",archive,"-C",source]);
  }
  const folders = fs.readdirSync(join(source,"packages")).filter(name=>fs.existsSync(join(source,"packages",name,"package.json"))).sort();
  const packages = folders.map(name=>read(join(source,"packages",name,"package.json")));
  const releaseVersion = version ?? read(join(source,"package.json")).version;
  if (!/^\d+\.\d+\.\d+$/.test(releaseVersion)) throw Error("Invalid release version");
  const compiled = join(work,"compiled");
  compile(source,compiled,folders);
  const stage = join(work,"package");
  const deps = join(stage,"node_modules");
  const versions = {};
  const directSpecs = new Map();
  for (const pkg of packages) versions[pkg.name] = pkg.name==="@loopforge/cli" ? releaseVersion : pkg.version;
  for (const [index,pkg] of packages.entries()) {
    const destination = join(deps,pkg.name);
    if (!/^@loopforge\/[a-z-]+$/.test(pkg.name)) throw Error("Unexpected workspace name");
    mkdir(destination);
    const dependencies = {};
    for (const [name,spec] of Object.entries(pkg.dependencies || {})) {
      if (!name.startsWith("@loopforge/") && directSpecs.get(name) !== spec) {
        bundleExternal(name,join(root,"packages",folders[index]),deps,versions);
        directSpecs.set(name,spec);
      }
      if (!versions[name]) throw Error(`Unresolved dependency ${name}`);
      dependencies[name]=versions[name];
    }
    const {name,type,main,types,exports} = pkg;
    json(join(destination,"package.json"),{name,version:versions[name],type,main,types,exports,dependencies});
    const dist = join(destination,path.dirname(main));
    fs.cpSync(join(compiled,folders[index],"src"),dist,{recursive:true});
    if (!fs.existsSync(join(destination,main))) throw Error(`Missing entry point ${name}`);
  }
  const manifest = createManifest({version:releaseVersion,sourceSha,minNode:"22.13.0",
    packages:Object.entries(versions).map(([name,version])=>({name,version,integrity:packageIntegrity(join(deps,name))}))});
  json(join(stage,"manifest.json"),manifest);
  json(join(stage,"package.json"),{name:releasePackageName,version:releaseVersion,private:false,license:read(join(root,"package.json")).license,
    repository:{type:"git",url:"https://github.com/kkbel/loopforge.git"},
    bin:{"harness-rsi":"bin/loopforge.cjs",loopforge:"bin/loopforge.cjs"},engines:{node:">=22.13.0"},
    dependencies:versions,bundleDependencies:Object.keys(versions)});
  mkdir(join(stage,"bin"));
  fs.writeFileSync(join(stage,"bin","loopforge.cjs"),`#!/usr/bin/env node\nrequire('@loopforge/cli').main().then(code=>{process.exitCode=code});\n`,{mode:0o755});
  const guides = ["acceptance","evolution","mcp","mini-program","project-adapters","release","resource-lifecycle","review-2",
    "seeding","session","development-sessions","supplement-implementation","verifier-isolation","virtual-shell","web-runner"];
  for (const file of ["LICENSE","README.md","SECURITY.md","presets","packages/verifier/README.md",
    ...guides.map(name=>`docs/${name}.md`)]) {
    if (fs.existsSync(join(source,file))) fs.cpSync(join(source,file),join(stage,file),{recursive:true});
  }
  const files = scan(stage);
  const verifierSha = files["node_modules/@loopforge/verifier/dist/evaluate.js"];
  if (!verifierSha || (worktreePin !== undefined && verifierSha !== worktreePin)) {
    throw Error("Packaged evaluator does not match the trusted verifier pin");
  }
  // npm.cmd requires a command interpreter. Run npm's JS entry directly on
  // Windows so paths (including the destination) never become shell input.
  const npmArgs = ["pack","--ignore-scripts","--pack-destination",out];
  if (process.platform === "win32") npmArgs.unshift(join(path.dirname(process.execPath),"node_modules","npm","bin","npm-cli.js"));
  const npmPack = execFileSync(process.platform === "win32" ? process.execPath : "npm",npmArgs,{
    cwd:stage,encoding:"utf8",windowsHide:true,maxBuffer:8*1024*1024
  }).trim().split(/\r?\n/).filter(Boolean).pop();
  if (!npmPack || !/\.tgz$/.test(npmPack)) throw Error("npm pack did not produce a tarball");
  const npmTarget = join(out,npmPack);
  const tarball = `loopforge-${releaseVersion}.tgz`;
  const target = join(out,tarball);
  if (fs.existsSync(target)) throw Error("Baseline and candidate must have distinct versions");
  fs.renameSync(npmTarget,target);
  const report = {tarball,sha256:sha(fs.readFileSync(target)),dirty,manifest,files:Object.keys(files).length,workspacePackages:folders.length,
    verifierSha,
    sourceLockSha256:sha(fs.readFileSync(join(source,"pnpm-lock.yaml")))};
  json(join(out,tarball+".json"),report);
  return report;
}

function dockerCheck(out) {
  const mount = process.platform==="win32" ? run("wsl.exe",["--exec","wslpath","-a",out.replace(/\\/g,"/")]) : out;
  const argv = ["run","--rm","--pull","never","--network","none","-v",`${mount}:/release:ro`,
    "node:22-bookworm","node","/release/smoke.cjs"];
  return JSON.parse(process.platform==="win32" ? run("wsl.exe",["--exec","docker",...argv]) : run("docker",argv));
}

if (!args.out) throw Error("Pass --out <new directory outside Git>");
const out = path.resolve(args.out);
if (inside(root,out) || inside(root,fs.realpathSync(path.dirname(out)))) throw Error("Output must be outside the repository");
const dirty = Boolean(git("status","--porcelain","--","packages","package.json","pnpm-lock.yaml","presets","scripts","docs","README.md","SECURITY.md"));
if (dirty && !args["allow-dirty"]) throw Error("Commit the release inputs first, or use --allow-dirty for a local rehearsal");
if (args.baseline && !/^[a-f0-9]{7,64}$/.test(args.baseline)) throw Error("Pass a Git commit SHA to --baseline");
if (args["verifier-sha"] !== undefined && !/^[a-f0-9]{64}$/.test(args["verifier-sha"])) throw Error("Invalid verifier SHA-256");
const parent = fs.realpathSync(tmpdir());
const temp = fs.mkdtempSync(join(parent,"lf-pack-"));
try {
  fs.mkdirSync(out,{mode:0o700});
  const candidate = build(temp,out,git("rev-parse","HEAD"),{dirty,version:args.version,worktreePin:args["verifier-sha"]});
  const baseline = args.baseline ? build(temp,out,git("rev-parse",`${args.baseline}^{commit}`)) : undefined;
  json(join(out,"inputs.json"),{candidate,baseline});
  const report = {
    tools:{node:process.version,tsc:ts.version,git:git("--version"),tar:run("tar",["--version"]).split("\n")[0],
      declaredPackageManager:read(join(root,"package.json")).packageManager,
      buildLockSha256:sha(fs.readFileSync(join(root,"pnpm-lock.yaml")))},
    candidate,baseline,verified:["source compilation","packaged files secret scan"],
    unverified:["registry publication","production deployment","native device execution"],
  };
  if (args["verifier-sha"]) report.verified.push("candidate evaluator matched external verifier pin");
  if (args["verify-docker"]) {
    fs.copyFileSync(join(root,"packages/release/scripts/smoke.cjs"),join(out,"smoke.cjs"));
    report.container=dockerCheck(out);
    report.verified.push(...report.container.checks);
  } else report.unverified.push("offline install and smoke");
  if (!baseline) report.unverified.push("package upgrade and rollback");
  if (dirty) report.unverified.push("clean Git source (uncommitted rehearsal)");
  json(join(out,"verification.json"),report);
  console.log(JSON.stringify({out,tarball:candidate.tarball,sha256:candidate.sha256,dirty,workspacePackages:candidate.workspacePackages,
    verified:report.verified,unverified:report.unverified},null,2));
} finally {
  if (path.dirname(fs.realpathSync(temp))===parent) fs.rmSync(temp,{recursive:true});
}
