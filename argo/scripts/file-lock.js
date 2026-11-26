'use strict';

// Cross-process file lock (single-flight by convention). One holder at a time
// across OS processes; the lock is a regular file created with `wx`.
//
// A holder that crashes leaves the file behind. Two independent recovery paths
// reclaim it so a dead owner never blocks writers for the whole stale window:
//   1. Owner liveness: the holder writes its PID; an acquirer that finds the
//      PID is no longer alive (ESRCH) steals the lock immediately.
//   2. Wall-clock staleness: a lock whose mtime is older than `staleMs` is
//      stolen (covers owners we cannot probe, e.g. a foreign lock file).
// While held, the mtime is refreshed on a heartbeat (< staleMs) so a live but
// long-running holder is never mistaken for a crashed one and stolen mid-write.
// Used by the semantic-alignment lock and the canonical-graph write lock; the EA
// web service uses the same `<graph>.lock` convention so both writers serialize
// on the same file.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WAIT_MS = 10 * 60 * 1000;
const DEFAULT_STALE_MS = 15 * 60 * 1000;
const DEFAULT_POLL_MS = 250;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readOwnerPid(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process → dead. Any other error (e.g. EPERM: exists but
    // owned by another user) means it may still be alive → do not steal.
    if (error && error.code === 'ESRCH') return false;
    return true;
  }
}

async function withFileLock(lockPath, action, options = {}) {
  const waitMs = Number.isFinite(options.waitMs) && options.waitMs > 0 ? options.waitMs : DEFAULT_WAIT_MS;
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs > 0 ? options.staleMs : DEFAULT_STALE_MS;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS;
  // Refresh well inside the stale window so a live holder never looks stale.
  const heartbeatMs = Math.max(20, Math.floor(staleMs / 3));
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
      // Fast reclaim: the lock carries its owner PID, so a confirmed-dead owner
      // is reclaimed at once instead of waiting out the whole stale window.
      const ownerPid = readOwnerPid(lockPath);
      if (ownerPid !== null && !isProcessAlive(ownerPid)) {
        try { fs.unlinkSync(lockPath); } catch { /* raced with another stealer */ }
        continue;
      }
      let stale = false;
      try {
        stale = (Date.now() - fs.statSync(lockPath).mtimeMs) > staleMs;
      } catch {
        stale = true;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* raced with another stealer */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw typeof options.timeoutError === 'function'
          ? options.timeoutError()
          : new Error('FILE_LOCK_TIMEOUT');
      }
      await sleep(pollMs);
    }
  }
  let ownerWritten = false;
  let heartbeat = null;
  try {
    try { fs.writeSync(fd, String(process.pid)); ownerWritten = true; } catch { /* best-effort owner marker */ }
    heartbeat = setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
      } catch { /* lock replaced/released: nothing to refresh */ }
    }, heartbeatMs);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    return await action();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    try { fs.closeSync(fd); } catch { /* ignore */ }
    // Remove the lock only if it is still ours; never delete a lock that another
    // process legitimately reclaimed/recreated at the same path.
    let stillOurs = true;
    if (ownerWritten) {
      const currentPid = readOwnerPid(lockPath);
      if (currentPid !== null && currentPid !== process.pid) stillOurs = false;
    }
    if (stillOurs) {
      try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
    }
  }
}

module.exports = {
  withFileLock,
  sleep,
};
