const ERROR_CODE = "APP_PLACEHOLDER_NOT_ENABLED";
const EVIDENCE_LEVEL = "app-runtime-placeholder";

class AppPlaceholderRuntimeAdapter {
  constructor(options = {}) {
    // The adapter is intentionally hard-disabled until a real app runtime is
    // explicitly implemented and reviewed.
    this.enabled = false;
    this.name = options.name || "app-placeholder";
    this.state = "disabled";
  }

  status() {
    return {
      schemaVersion: "1.0",
      runtime: this.name,
      enabled: this.enabled,
      state: "disabled",
      evidenceLevel: EVIDENCE_LEVEL,
      errorCode: ERROR_CODE,
    };
  }

  async prepare() { return this._unavailable("prepare"); }
  async launch() { return this._unavailable("launch"); }
  async seedSession() { return this._unavailable("seedSession"); }
  async navigate() { return this._unavailable("navigate"); }
  async act() { return this._unavailable("act"); }
  async observe() { return this._unavailable("observe"); }
  async assert() { return this._unavailable("assert"); }
  async teardown() { return { ok: true, state: "disabled", evidenceLevel: EVIDENCE_LEVEL }; }

  _unavailable(operation) {
    if (this.enabled) {
      throw Object.assign(new Error("App runtime adapter is not configured"), { code: ERROR_CODE, operation });
    }
    this.state = "unavailable";
    return { ok: false, operation, state: this.state, evidenceLevel: EVIDENCE_LEVEL, errorCode: ERROR_CODE };
  }
}

function createAppPlaceholder(options) {
  return new AppPlaceholderRuntimeAdapter(options);
}

module.exports = { ERROR_CODE, EVIDENCE_LEVEL, AppPlaceholderRuntimeAdapter, createAppPlaceholder };
