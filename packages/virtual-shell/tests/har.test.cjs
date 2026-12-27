const test = require("node:test");
const assert = require("node:assert/strict");
const { HarTape, startPreview } = require("../dist/index.js");

const scope = { environment: "isolated-test", repoId: "sample", productId: "one", worktreeId: "wt", workerId: "1" };
const origin = "http://127.0.0.1:3500";
const options = { origin, scope, paths: ["/api"] };
const json = value => ({ mimeType: "application/json", text: JSON.stringify(value) });
const get = { method: "GET", url: `${origin}/api?page=1` };
const post = { method: "POST", url: `${origin}/api`, postData: json({ item: 1 }) };
const reply = { status: 200, content: json({ ok: true }) };

test("captures a loopback HTTP response then fulfills a request offline, without credentials", async () => {
  const host = await startPreview({ scope });
  const input = { name: "auth.getSession", args: {} };
  const request = { method: "POST", url: `${host.origin}/call`, postData: json(input) };
  const config = { origin: host.origin, scope, paths: ["/call"] };
  const recorder = new HarTape(config);
  try {
    const response = await fetch(request.url, {
      method: request.method, body: request.postData.text,
      headers: { "Content-Type": "application/json", origin: host.origin }
    });
    recorder.record({ request, response: {
      status: response.status, content: { mimeType: response.headers.get("content-type"), text: await response.text() }
    } });
  } finally { host.close(); }
  const reader = new HarTape({ ...config, replay: recorder.snapshot() });
  const route = {
    request: () => ({
      url: () => request.url, method: () => "POST", postData: () => request.postData.text,
      headers: () => ({ "content-type": "application/json" })
    }),
    abort: assert.fail,
    fulfill: ({ status, body }) => {
      assert.equal(status, 200);
      assert.equal(JSON.parse(body).result.authenticated, true);
    }
  };
  await reader.fulfill(route);
  reader.assertComplete();
});

test("replay constrains scope, origin, path, query, body, order and request count", async () => {
  const recorder = new HarTape(options);
  recorder.record({ request: get, response: reply });
  recorder.record({ request: post, response: { status: 204 } });
  const replay = recorder.snapshot();
  assert.throws(() => new HarTape({ ...options, scope: { ...scope, productId: "other" }, replay }),
    { code: "HAR_SCOPE_MISMATCH" });
  const reader = new HarTape({ ...options, replay });
  for (const url of ["https://example.test/api", `${origin}/other`, `${origin}/api#fragment`]) {
    assert.throws(() => reader.match({ ...get, url }), { code: "ENV_SAFETY_BLOCKED" });
  }
  assert.throws(() => reader.match(post), { code: "HAR_REPLAY_MISMATCH" });
  assert.throws(() => reader.match({ ...get, url: `${origin}/api?page=2` }), { code: "HAR_REPLAY_MISMATCH" });
  assert.equal(reader.match(get).status, 200);
  assert.throws(() => reader.assertComplete(), { code: "HAR_REPLAY_INCOMPLETE" });
  assert.throws(() => reader.match({ ...post, postData: json({ item: 2 }) }), { code: "HAR_REPLAY_MISMATCH" });
  assert.equal(reader.match(post).status, 204);
  reader.assertComplete();
  let aborted = false;
  await assert.rejects(reader.fulfill({
    request: () => ({ postData: () => null, method: () => "GET", url: () => get.url }),
    abort: () => { aborted = true; }, fulfill: assert.fail
  }), { code: "HAR_REPLAY_EXHAUSTED" });
  assert.equal(aborted, true);
});

test("exports only redacted JSON; redirects, binary and sensitive input replays fail closed", () => {
  const recorder = new HarTape(options);
  recorder.record({
    request: { ...post, url: `${origin}/api?token=private`, postData: json({ password: "private" }),
      headers: [{ name: "Authorization", value: "private" }] },
    response: { ...reply, headers: [{ name: "Set-Cookie", value: "private" }],
      content: json({ data: { refreshToken: "private", email: "private", safe: true } }) }
  });
  const replay = recorder.snapshot();
  assert.doesNotMatch(JSON.stringify(replay), /private/);
  assert.ok(JSON.parse(replay.log.entries[0].response.content.text).data.safe);
  assert.throws(() => new HarTape({ ...options, replay }), { code: "HAR_REPLAY_MISMATCH" });
  assert.throws(() => recorder.record({ request: get, response: { status: 302 } }), { code: "HAR_INVALID_RESPONSE" });
  assert.throws(() => recorder.record({ request: get, response: {
    status: 200, content: { mimeType: "application/octet-stream", text: "binary" }
  } }), { code: "HAR_CONTENT_UNSUPPORTED" });
});
