const {createHash, randomUUID} = require('node:crypto');
const {fail} = require('./storage');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso = value => typeof value==='string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;

// These hooks belong to a trusted browser supervisor. No process enumeration,
// PID signalling, profile reads, access tokens or page-provided process IDs.
async function observeProcess(provider,op,now) {
  const info = await op.call(()=>provider.browserProcess(op.ctx),'AUTH_BROWSER_PROCESS_UNVERIFIED');
  const startedAt = iso(info?.startedAt);
  if (!Number.isSafeInteger(info?.pid) || info.pid<1 ||
      !Number.isSafeInteger(startedAt) || startedAt<=0 || startedAt>now() ||
      typeof info.profileId!=='string' || !/^[\w.-]{1,160}$/.test(info.profileId) ||
      info.type!=='browser' || info.simulated) throw fail('AUTH_BROWSER_PROCESS_UNVERIFIED');
  return {pid:info.pid,startedAt,profileHash:digest(info.profileId)};
}

function validateTicket(prior,restartId) {
  const ticket=prior?.restart;
  if (!ticket || typeof restartId!=='string' || restartId!==ticket.id ||
      !/^[a-f0-9-]{36}$/.test(ticket.id) || !Number.isSafeInteger(ticket.browser?.pid) || ticket.browser.pid<1 ||
      !Number.isSafeInteger(ticket.browser.startedAt) || ticket.browser.startedAt<=0 ||
      ticket.browser.startedAt>prior.verifiedAt || !/^[0-9a-f]{64}$/.test(ticket.browser.profileHash) ||
      !/^[0-9a-f]{64}$/.test(ticket.sessionHash) || !Number.isSafeInteger(ticket.loginCount) || ticket.loginCount<1) {
    throw fail('AUTH_RESTART_TICKET_INVALID');
  }
}

async function confirmExit(provider,op,prior,current) {
  const old=prior.restart.browser;
  if (old.profileHash!==current.profileHash) throw fail('AUTH_BROWSER_PROFILE_MISMATCH');
  // A dedicated browser container may reuse PID 1. The start time and a
  // positive exit event for that exact previous incarnation are mandatory.
  if (current.startedAt<=prior.verifiedAt || current.startedAt<=old.startedAt) {
    throw fail('AUTH_BROWSER_RESTART_UNVERIFIED');
  }
  const expected={pid:old.pid,startedAt:new Date(old.startedAt).toISOString()};
  const exit=await op.call(()=>provider.confirmBrowserExit(op.ctx,expected),'AUTH_BROWSER_RESTART_UNVERIFIED');
  const stopped=iso(exit?.exitedAt);
  if (exit?.simulated || exit?.pid!==old.pid || iso(exit?.startedAt)!==old.startedAt ||
      !Number.isSafeInteger(stopped) || stopped<prior.verifiedAt || stopped>current.startedAt) {
    throw fail('AUTH_BROWSER_RESTART_UNVERIFIED');
  }
}

function proof(status,op,browser,previous,now) {
  const observedAt=iso(status?.observedAt);
  const code=status?.status ?? status?.statusCode;
  // Require an independently observed, fresh protected request. A visible
  // route or a valid browser storage snapshot alone is insufficient.
  if (status?.evidenceLevel!=='h5-runtime' || status.simulated || status.productId!==op.ctx.productId ||
      !Number.isInteger(code) || code<200 || code>=300 || !Number.isSafeInteger(observedAt) ||
      observedAt<browser.startedAt || observedAt>now || now-observedAt>120000 ||
      !Number.isSafeInteger(status.loginCount) || status.loginCount<1 ||
      typeof status.sessionRef!=='string' || !status.sessionRef.trim() || status.sessionRef.length>256) {
    throw fail('AUTH_BROWSER_INSPECTION_UNVERIFIED');
  }
  const sessionHash=digest([op.ctx.namespace,status.sessionRef]);
  if (previous && (previous.sessionHash!==sessionHash || previous.loginCount!==status.loginCount)) {
    throw fail('AUTH_SESSION_NOT_REUSED');
  }
  return {id:randomUUID(),browser,sessionHash,loginCount:status.loginCount};
}

module.exports={observeProcess,validateTicket,confirmExit,proof};
