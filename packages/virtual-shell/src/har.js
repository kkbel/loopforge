const { isDeepStrictEqual: same } = require("node:util");
const { BridgeError, check, scopeOf, localOrigin, json, redact } = require("./contract");

const mimeType = "application/json";
const headers = [{ name: "Content-Type", value: mimeType }];

function content(input) {
  check(input && /^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(input.mimeType) &&
    !input.encoding && typeof input.text === "string" && input.text.length <= 65536, "HAR_CONTENT_UNSUPPORTED");
  let parsed;
  try { parsed = JSON.parse(input.text); } catch { throw new BridgeError("HAR_CONTENT_UNSUPPORTED"); }
  return json(parsed, "HAR_CONTENT_UNSUPPORTED");
}

// Deliberately narrow HAR profile: bounded JSON APIs on approved local paths.
// Request and response headers, cookies and redirect destinations never cross.
class HarTape {
  #entries = [];
  #cursor = 0;
  #reading;
  #paths;

  /** @param {{origin:string, scope:import("./contract").ShellScope, paths:string[], replay?:object}} options */
  constructor({ origin, scope, paths, replay }) {
    this.origin = localOrigin(origin);
    this.scope = scopeOf(scope);
    check(Array.isArray(paths) && paths.length && paths.every(p => typeof p === "string" &&
      /^\/[A-Za-z0-9_./-]+$/.test(p) && new URL(p, origin).pathname === p), "HAR_INVALID_PATHS");
    this.#paths = new Set(paths);
    if (replay !== undefined) {
      const log = replay?.log;
      check(log?.version === "1.2" && same(log._scope, this.scope) &&
        log._origin === origin && Array.isArray(log.entries), "HAR_SCOPE_MISMATCH");
      for (const entry of log.entries) {
        check(entry?._sequence === this.#entries.length && entry._maskedInput === false, "HAR_REPLAY_MISMATCH");
        this.record(entry);
      }
    }
    this.#reading = replay !== undefined;
  }

  #request(input) {
    let url;
    try { url = new URL(input.url); } catch { throw new BridgeError("HAR_INVALID_REQUEST"); }
    const { method } = input;
    check(url.origin === this.origin && !url.username && !url.password && !url.hash &&
      this.#paths.has(url.pathname) && ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method),
      "ENV_SAFETY_BLOCKED");
    const queryString = [];
    let masked = false;
    for (const [name, value] of url.searchParams) {
      const safe = redact(value, name);
      if (safe !== value || safe === "[REDACTED]") masked = true;
      queryString.push({ name, value: safe });
    }
    url.search = "";
    for (const { name, value } of queryString) url.searchParams.append(name, value);
    const request = { method, url: url.href, httpVersion: "HTTP/1.1", queryString, headers: [], cookies: [],
      headersSize: -1, bodySize: -1 };
    if (input.postData !== undefined) {
      check(method !== "GET", "HAR_INVALID_REQUEST");
      const body = content(input.postData);
      const safe = redact(body);
      if (!same(body, safe)) masked = true;
      request.postData = { mimeType, text: JSON.stringify(safe) };
    }
    return { request, masked };
  }

  record({ request, response, time = 0, startedDateTime = new Date().toISOString() }) {
    check(!this.#reading, "HAR_REPLAY_READ_ONLY");
    const normalized = this.#request(request);
    const status = response?.status;
    check(Number.isInteger(status) && status >= 200 && status <= 599 && (status < 300 || status >= 400) &&
      Number.isFinite(time) && time >= 0 && Number.isFinite(Date.parse(startedDateTime)), "HAR_INVALID_RESPONSE");
    const text = status === 204 ? "" : JSON.stringify(redact(content(response.content)));
    const size = Buffer.byteLength(text);
    this.#entries.push({
      _sequence: this.#entries.length, _maskedInput: normalized.masked,
      startedDateTime: new Date(startedDateTime).toISOString(), time, request: normalized.request,
      response: { status, statusText: "", httpVersion: "HTTP/1.1", redirectURL: "", cookies: [], headers,
        content: { mimeType, text, size }, headersSize: -1, bodySize: size },
      cache: {}, timings: { send: 0, wait: time, receive: 0 }
    });
  }

  snapshot() {
    return { log: { version: "1.2", creator: { name: "LoopForge", version: "1" },
      _scope: this.scope, _origin: this.origin, entries: structuredClone(this.#entries) } };
  }

  match(input) {
    check(this.#reading, "HAR_NOT_REPLAYING");
    const entry = this.#entries[this.#cursor];
    check(entry, "HAR_REPLAY_EXHAUSTED");
    const { request, masked } = this.#request(input);
    check(!masked && !entry._maskedInput && same(entry.request, request), "HAR_REPLAY_MISMATCH");
    this.#cursor++;
    return structuredClone(entry.response);
  }

  async fulfill(route) {
    try {
      const request = route.request();
      const body = request.postData();
      const response = this.match({
        url: request.url(), method: request.method(),
        ...(body == null ? {} : { postData: { mimeType: request.headers()["content-type"], text: body } })
      });
      await route.fulfill({ status: response.status, contentType: mimeType, body: response.content.text });
    } catch (error) {
      await route.abort();
      throw error;
    }
  }

  assertComplete() {
    check(this.#reading && this.#cursor === this.#entries.length, "HAR_REPLAY_INCOMPLETE");
  }
}

module.exports = { HarTape };
