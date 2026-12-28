const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

const invalid = code => Object.assign(new Error(code), { code });
const check = (value, code = "INVALID_CANDIDATE_PR") => { if (!value) throw invalid(code); };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const positive = n => Number.isSafeInteger(n) && n > 0;
const commit = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const safeRef = ref => typeof ref === "string" && /^[\w-][\w./-]{0,199}$/.test(ref) &&
  !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/");
const safeFile = file => safeRef(file) && !file.split("/").some(part => /^\.(git|github)?$/i.test(part));

// The public report is an allowlist, not JSON.stringify(candidate). It must
// be deterministic across a fresh same-result evaluation after a restart.
function planFor(policy, candidate, report) {
  const { repository, base, head, files } = policy;
  const { evaluation, digest, rollbackPointer, baselineMetrics } = report;
  check(candidate?.candidateId === report.candidateId && candidate.digest === digest &&
    candidate.parentVersion === rollbackPointer && candidate.status === "evaluated" &&
    hash(JSON.stringify(candidate.behavior)) === digest && isDeepStrictEqual(candidate.behavior.files, files) &&
    isDeepStrictEqual(candidate.evaluations.at(-1), evaluation), "CANDIDATE_DIGEST_MISMATCH");
  const { metrics } = evaluation;
  check(evaluation.passed === true && evaluation.baseline === false && !evaluation.criticalRegression &&
    ["quality", "cost", "resource"].every(key => Number.isFinite(metrics[key]) && metrics[key] >= 0),
  "CANDIDATE_EVALUATION_REQUIRED");
  const counts = ["replay", "holdout", "mutation"].map(key => {
    const gate = evaluation[key];
    check(gate.passed === true && !gate.criticalRegression && gate.sampleCount >= 3 &&
      gate.samples.length === gate.sampleCount && gate.samples.every(s => s.passed && !s.criticalRegression),
    "CANDIDATE_EVALUATION_REQUIRED");
    return `${gate.sampleCount}/${gate.sampleCount}`;
  });
  const summary = values => ["quality", "cost", "resource", "latency"]
    .filter(key => Number.isFinite(values?.[key]))
    .map(key => `${key}=${values[key]}`).join(", ") || "not measured";
  const pointer = rollbackPointer == null ? "no previous version (deactivate)" : `sha256:${hash(rollbackPointer)}`;
  const body = [
    "## LoopForge candidate review", "",
    `Behavior SHA-256: \`${digest}\``, "",
    ...files.map(file => `- \`${file.path}\` SHA-256: \`${file.sha256}\``), "",
    "| Frozen replay | Hidden holdout | Mutation | Critical regressions |",
    "| --- | --- | --- | --- |", `| ${counts.join(" | ")} | 0 |`, "",
    `Baseline: ${summary(baselineMetrics)}  `,
    `Candidate: ${summary(metrics)}  `,
    `Rollback pointer: \`${pointer}\``, "",
    "Review the final commit and the evidence scope before merging. Merging alone does not authorize promotion."
  ].join("\n");
  return { repository, base, head, title: `Review LoopForge candidate ${digest.slice(0, 12)}`, body };
}

// Public repositories need no credentials. For a private repository the
// operator can supply its own authenticated, read-only GET transport.
async function publicRead(route) {
  const response = await fetch(`https://api.github.com${route}`, {
    method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
    headers: { Accept: "application/vnd.github+json", "User-Agent": "LoopForge-candidate-review" }
  });
  if (!response.ok) throw invalid("GITHUB_READ_FAILED");
  return response.json();
}

function createGitHubPromotionGate({
  repository, repositoryId, base, head, headSha, reviewerIds, files,
  read = publicRead, createPullRequest
} = {}) {
  check(typeof repository === "string" && /^[\w-]+\/[\w-][\w.-]*$/.test(repository) &&
    positive(repositoryId) && safeRef(base) && safeRef(head) && head !== base &&
    (headSha === undefined || commit(headSha)) && Array.isArray(reviewerIds) && reviewerIds.length &&
    reviewerIds.every(positive) && Array.isArray(files) && files.length && files.length <= 20 &&
    files.every(file => safeFile(file?.path) && /^[a-f0-9]{64}$/.test(file.sha256)) &&
    new Set(files.map(file => file.path)).size === files.length && typeof read === "function" &&
    (createPullRequest === undefined || typeof createPullRequest === "function"), "INVALID_GITHUB_POLICY");
  const trusted = new Set(reviewerIds);
  const policy = { repository, base, head, files: files.map(({path,sha256}) => ({path,sha256})) };
  const plan = (candidate, report) => planFor(policy, candidate, report);
  const prefix = `https://github.com/${repository}/pull/`;
  const route = `/repos/${repository}`;
  function numberOf(url) {
    const number = typeof url === "string" && url.startsWith(prefix) && Number(url.slice(prefix.length));
    check(positive(number) && url === prefix + number);
    return number;
  }
  const get = async suffix => {
    try { return await read(`${route}/${suffix}`); }
    catch { throw invalid("GITHUB_READ_FAILED"); }
  };
  function matchesRepo(repo) {
    return repo?.id === repositoryId && repo.full_name === repository;
  }
  function checkPull(pr, number, plan) {
    check(pr?.number === number && pr.html_url === prefix + number && matchesRepo(pr.base?.repo) &&
      matchesRepo(pr.head?.repo) && pr.base.ref === base && pr.head.ref === head &&
      commit(pr.head.sha) && positive(pr.user?.id) && (!headSha || headSha === pr.head.sha),
    "CANDIDATE_PR_MISMATCH");
    check(typeof pr.body === "string" && pr.body.replaceAll("\r\n", "\n").trimEnd() === plan.body &&
      pr.changed_files === policy.files.length, "CANDIDATE_DIGEST_MISMATCH");
  }

  async function verify(url, report, candidate) {
    const number = numberOf(url);
    const expected = plan(candidate, report);
    const pull = `pulls/${number}`;
    const pr = await get(pull);
    checkPull(pr, number, expected);
    const changed = await get(`${pull}/files?per_page=100`);
    check(Array.isArray(changed) && changed.length === policy.files.length, "CANDIDATE_DIGEST_MISMATCH");
    for (const file of policy.files) {
      const match = changed.find(item => item.filename === file.path);
      check(["added", "modified"].includes(match?.status) && commit(match.sha), "CANDIDATE_DIGEST_MISMATCH");
      const blob = await get(`git/blobs/${match.sha}`);
      check(blob?.sha === match.sha && blob.encoding === "base64" && typeof blob.content === "string" &&
        hash(Buffer.from(blob.content, "base64")) === file.sha256, "CANDIDATE_DIGEST_MISMATCH");
    }
    const merged = pr.merged === true && pr.state === "closed";
    const open = pr.merged === false && pr.state === "open";
    const pending = { approved: false, merged, digest: report.digest, headSha: pr.head.sha, readyToMerge:false };
    if ((!merged && !open) || pr.draft !== false) return { ...pending, reason:"CANDIDATE_PR_NOT_READY" };
    const revisions = new Set([pr.head.sha]);
    let branch;
    if (merged) {
      check(commit(pr.merge_commit_sha) && Number.isFinite(Date.parse(pr.merged_at)), "CANDIDATE_MERGE_INVALID");
      branch = await get(`commits/${encodeURIComponent(base)}`);
      check(commit(branch?.sha), "CANDIDATE_MERGE_INVALID");
      if (branch.sha !== pr.merge_commit_sha) {
        const comparison = await get(`compare/${pr.merge_commit_sha}...${branch.sha}?per_page=1`);
        check(comparison?.status === "ahead" && comparison.merge_base_commit?.sha === pr.merge_commit_sha,
          "CANDIDATE_MERGE_INVALID");
      }
      revisions.add(pr.merge_commit_sha);
      revisions.add(branch.sha);
    }
    // Verify the reviewed revision, the actual merge (including squash),
    // and the current destination. Reject symlinks and later reversions.
    for (const sha of revisions) {
      const tree = await get(`git/trees/${sha}?recursive=1`);
      check(tree?.truncated === false && Array.isArray(tree.tree), "CANDIDATE_MERGE_INVALID");
      for (const file of changed) {
        const entry = tree.tree.find(item => item.path === file.filename);
        check(entry?.type === "blob" && ["100644", "100755"].includes(entry.mode) &&
          entry.sha === file.sha, "CANDIDATE_MERGE_INVALID");
      }
    }
    const approval = await latestApproval(get, pull, pr, trusted);
    if (!approval) return { ...pending, reason:"CANDIDATE_PR_APPROVAL_REQUIRED" };
    const current = await get(pull);
    checkPull(current, number, expected);
    check(current.merged === pr.merged && current.state === pr.state && current.draft === false &&
      current.head.sha === pr.head.sha && current.user.id === pr.user.id &&
      current.base.sha === pr.base.sha && current.updated_at === pr.updated_at, "CANDIDATE_PR_STALE");
    if (open) {
      // Only a clean, non-draft PR is ready. This observation never authorizes
      // promotion. The operator must merge with a head-SHA precondition.
      const readyToMerge = current.mergeable === true && current.mergeable_state === "clean";
      return { ...pending, approved: true, readyToMerge, reviewId: approval.id,
        ...(readyToMerge ? {} : { reason:"CANDIDATE_PR_NOT_READY" }) };
    }
    check(current.merge_commit_sha === pr.merge_commit_sha && current.merged_at === pr.merged_at &&
      (await get(`commits/${encodeURIComponent(base)}`)).sha === branch.sha, "CANDIDATE_PR_STALE");
    return { approved: true, merged: true, digest: report.digest,
      headSha: pr.head.sha, mergeSha: pr.merge_commit_sha, reviewId: approval.id };
  }

  const gate = { plan, verify };
  // The caller must explicitly install a publisher. A scenario cannot turn
  // the read transport into a write, choose a repository, approve or merge.
  if (createPullRequest) gate.submit = async (candidate, report) => {
    const { repository: _, ...body } = plan(candidate, report);
    let result;
    try { result = await createPullRequest(`${route}/pulls`, body); }
    catch { throw invalid("GITHUB_SUBMISSION_FAILED"); }
    const url = result?.html_url ?? result?.url;
    numberOf(url);
    return { url };
  };
  return Object.freeze(gate);
}

async function latestApproval(get, pull, pr, trusted) {
  const latest = new Map();
  for (let page = 1; page <= 10; page++) {
    const reviews = await get(`${pull}/reviews?per_page=100&page=${page}`);
    check(Array.isArray(reviews) && reviews.length <= 100, "GITHUB_READ_FAILED");
    for (const review of reviews) {
      const user = review?.user;
      if (user?.type !== "User" || user.id === pr.user.id || !trusted.has(user.id)) continue;
      if (review.state === "COMMENTED" || review.state === "PENDING") continue;
      check(positive(review.id) && Number.isFinite(Date.parse(review.submitted_at)), "CANDIDATE_PR_STALE");
      latest.set(user.id, review);
    }
    if (reviews.length < 100) {
      const decisions = [...latest.values()];
      if (decisions.some(r => r.state === "CHANGES_REQUESTED")) return null;
      return decisions.find(r => r.state === "APPROVED" && r.commit_id === pr.head.sha &&
        Date.parse(r.submitted_at) >= Date.parse(pr.created_at) &&
        Date.parse(r.submitted_at) <= (pr.merged ? Date.parse(pr.merged_at) : Date.now()));
    }
  }
  throw invalid("GITHUB_READ_FAILED");
}

module.exports = { createGitHubPromotionGate };
