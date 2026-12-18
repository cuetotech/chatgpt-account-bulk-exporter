/*
 * ChatGPT Account Exporter
 * Version: 0.2.4
 * Run only in the DevTools console on https://chatgpt.com while signed in.
 * Read-only against ChatGPT: uses GET requests only.
 * All exported files are written locally through the browser File System Access API.
 * No credentials or conversation data are sent to third parties.
 *
 * Notes:
 * - ChatGPT's backend endpoints are undocumented and may change.
 * - Hidden system/developer messages and hidden reasoning content are excluded.
 * - Raw conversation JSON is preserved after that visibility filter; Markdown is a readable rendering.
 */
(() => {
  'use strict';

  const VERSION = '0.2.4';
  const GLOBAL_KEY = 'ChatGPTAccountExporter';
  const DB_NAME = 'ChatGPTAccountExporterDB';
  const DB_STORE = 'handles';
  const HANDLE_KEY = 'export-root';
  const RATE_LIMIT_KEY = 'rate-limit-state';
  const PAGE_LIMIT = 100;
  const PROJECT_LIMIT = 50;
  const REQUEST_GAP_MS = 30000;
  const FALLBACK_INTERVAL_MS = 62000;
  const INITIAL_BACKOFF_MS = 120000;
  const PACING_POLICY_VERSION = 4;
  const RATE_LIMIT_BUFFER_MS = 5000;
  const MAX_REQUEST_INTERVAL_MS = 15 * 60 * 1000;
  const MAX_RATE_LIMIT_EVENTS_WITHOUT_RECOVERY = 5;
  const RATE_LIMIT_RECOVERY_SUCCESSES = 20;
  // Restore throughput gradually, never below the original normal interval.
  // A rejected recovery step raises a persistent conservative lower bound.
  const RECOVERY_INTERVAL_FACTOR = 0.85;
  const RATE_LIMIT_CIRCUIT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
  const MAX_PAGES = 10000;
  const MAX_PROJECTS = 5000;
  const MAX_CONVERSATIONS = 100000;
  const ROOT = location.origin;

  if (!/^(chatgpt\.com|chat\.openai\.com)$/.test(location.hostname)) {
    console.error('[ChatGPT Exporter] Open chatgpt.com, sign in, and run this script there.');
    return;
  }

  if (window[GLOBAL_KEY] && window[GLOBAL_KEY].version === VERSION) {
    console.info('[ChatGPT Exporter] Already loaded. Use the panel or window.ChatGPTAccountExporter.');
    return;
  }
  if (window[GLOBAL_KEY] && window[GLOBAL_KEY].destroy) {
    if (window[GLOBAL_KEY].status?.().running) {
      console.error('[ChatGPT Exporter] Stop the previous exporter and let it finish saving before loading this version.');
      return;
    }
    try { window[GLOBAL_KEY].destroy(); } catch (_) {}
  }

  const state = {
    token: null,
    accountId: null,
    accountLabel: null,
    userLabel: null,
    directory: null,
    inventory: null,
    manifest: null,
    running: false,
    paused: false,
    stopRequested: false,
    rateLimitPauseRequested: false,
    lastError: null,
    lastScan: null,
    rateLimiter: {
      policyVersion: PACING_POLICY_VERSION,
      fallbackLatched: false,
      minIntervalMs: REQUEST_GAP_MS,
      lastRequestAt: 0,
      nextAllowedAt: 0,
      total429: 0,
      throttleStreak: 0,
      successesSince429: 0,
      recoverySuccesses: 0,
      recoveryFloorMs: REQUEST_GAP_MS,
      recoveryFromMs: 0,
      pacingRevision: 0,
      last429At: null,
      lastRetryAfterMs: 0,
      updatedAt: null
    },
    counts: { rootActive: 0, rootArchived: 0, projects: 0, projectConversations: 0, unique: 0 }
  };

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const safeText = value => String(value == null ? '' : value);
  const isoNow = () => new Date().toISOString();
  const clamp = (value, min, max) => Math.max(min, Math.min(max, Number(value) || min));

  function rateLimiterSnapshot() {
    return { ...state.rateLimiter, updatedAt: isoNow() };
  }

  function normalizeRateLimiterSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    const adaptive = snapshot.policyVersion === PACING_POLICY_VERSION;
    const previousInterval = Number(snapshot.minIntervalMs) || REQUEST_GAP_MS;
    const last429 = Date.parse(snapshot.last429At || '');
    const nextAllowedAt = Math.max(0, Number(snapshot.nextAllowedAt) || 0);
    const fallbackLatched = !!snapshot.fallbackLatched ||
      Number(snapshot.total429) > 0 || Number(snapshot.throttleStreak) > 0 ||
      Number.isFinite(last429) || previousInterval >= FALLBACK_INTERVAL_MS ||
      nextAllowedAt > Date.now();
    // Upgrade conservatively: never shorten an existing protected interval
    // or count pre-upgrade successes as evidence for a new recovery step.
    const recoveryFloorMs = adaptive
      ? clamp(snapshot.recoveryFloorMs, REQUEST_GAP_MS, MAX_REQUEST_INTERVAL_MS)
      : REQUEST_GAP_MS;
    const minIntervalMs = adaptive
      ? clamp(Math.max(previousInterval, recoveryFloorMs), REQUEST_GAP_MS, MAX_REQUEST_INTERVAL_MS)
      : fallbackLatched
        ? clamp(previousInterval, FALLBACK_INTERVAL_MS, MAX_REQUEST_INTERVAL_MS)
        : Math.max(REQUEST_GAP_MS, clamp(previousInterval, REQUEST_GAP_MS, MAX_REQUEST_INTERVAL_MS));
    const recovered = Number.isFinite(last429) &&
      Date.now() - last429 >= RATE_LIMIT_CIRCUIT_COOLDOWN_MS && nextAllowedAt <= Date.now();
    const previousRecovery = adaptive ? Number(snapshot.recoveryFromMs) || 0 : 0;
    return {
      ...snapshot,
      policyVersion: PACING_POLICY_VERSION,
      fallbackLatched,
      minIntervalMs,
      lastRequestAt: Math.max(0, Number(snapshot.lastRequestAt) || 0),
      nextAllowedAt,
      total429: Math.max(0, Number(snapshot.total429) || 0),
      throttleStreak: recovered ? 0 : Math.max(0, Number(snapshot.throttleStreak) || 0),
      successesSince429: recovered ? 0 : Math.max(0, Number(snapshot.successesSince429) || 0),
      recoverySuccesses: adaptive && minIntervalMs > recoveryFloorMs
        ? Math.floor(clamp(snapshot.recoverySuccesses, 0, RATE_LIMIT_RECOVERY_SUCCESSES - 1)) : 0,
      recoveryFloorMs,
      recoveryFromMs: previousRecovery > minIntervalMs
        ? clamp(previousRecovery, minIntervalMs, MAX_REQUEST_INTERVAL_MS) : 0,
      pacingRevision: adaptive ? Math.max(0, Math.floor(Number(snapshot.pacingRevision) || 0)) : 0,
      lastRetryAfterMs: Math.max(0, Number(snapshot.lastRetryAfterMs) || 0),
      last429At: Number.isFinite(last429) ? new Date(last429).toISOString() : null
    };
  }

  async function restoreRateLimiter() {
    let fromDb = null;
    try { fromDb = await dbGet(RATE_LIMIT_KEY); } catch (_) {}
    const fromManifest = state.manifest?.rate_limit || null;
    const candidates = [fromDb, fromManifest, state.rateLimiter.updatedAt ? state.rateLimiter : null]
      .map(normalizeRateLimiterSnapshot).filter(Boolean);
    if (!candidates.length) return;
    const stamp = value => Date.parse(value.updatedAt || '') || 0;
    // A newer throttle epoch wins. Within that epoch, a persisted pacing
    // revision proves a recovery transition; older slower checkpoints must
    // not undo it. Cooldowns and dispatch timestamps are still max-merged.
    candidates.sort((a, b) => a.total429 - b.total429 ||
      a.pacingRevision - b.pacingRevision || stamp(a) - stamp(b));
    const latest = candidates[candidates.length - 1];
    const maxField = key => Math.max(...candidates.map(x => Number(x[key]) || 0));
    const last429 = Math.max(...candidates.map(x => Date.parse(x.last429At || '') || 0));
    const sameRevision = candidates.filter(x => x.total429 === latest.total429 &&
      x.pacingRevision === latest.pacingRevision);
    const recoveryFloorMs = maxField('recoveryFloorMs');
    const minIntervalMs = Math.max(recoveryFloorMs, latest.pacingRevision > 0
      ? Math.max(...sameRevision.map(x => x.minIntervalMs))
      : maxField('minIntervalMs'));
    state.rateLimiter = {
      ...state.rateLimiter,
      ...latest,
      fallbackLatched: candidates.some(x => x.fallbackLatched),
      minIntervalMs,
      recoveryFloorMs,
      recoverySuccesses: minIntervalMs !== latest.minIntervalMs ? 0 : latest.recoverySuccesses,
      recoveryFromMs: latest.recoveryFromMs > minIntervalMs ? latest.recoveryFromMs : 0,
      pacingRevision: maxField('pacingRevision'),
      lastRequestAt: maxField('lastRequestAt'),
      nextAllowedAt: maxField('nextAllowedAt'),
      total429: maxField('total429'),
      last429At: last429 ? new Date(last429).toISOString() : null
    };
  }

  async function persistRateLimiter({ cooldown = false } = {}) {
    state.rateLimiter.pacingRevision += 1;
    const snapshot = rateLimiterSnapshot();
    state.rateLimiter.updatedAt = snapshot.updatedAt;
    let persisted = false;
    try { await dbPut(RATE_LIMIT_KEY, snapshot); persisted = true; } catch (_) {}
    if (state.manifest) {
      state.manifest.rate_limit = snapshot;
      // Cooldown decisions are also committed to the archive immediately.
      if (cooldown || !persisted) {
        try {
          await saveManifest();
          persisted = true;
        } catch (error) { log(`Could not save pacing state in manifest: ${error.message}`); }
      }
    }
    if (!persisted) {
      throw Object.assign(new Error('Cannot persist request pacing state. Export stopped to preserve rate-limit protection.'), { code: 'RATE_LIMIT_PAUSE' });
    }
  }

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return mins ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const log = (...args) => {
    console.log('[ChatGPT Exporter]', ...args);
    appendLog(args.map(safeText).join(' '));
  };

  function appendLog(line) {
    const el = panel?.shadowRoot?.querySelector('#log');
    if (!el) return;
    const row = document.createElement('div');
    row.textContent = `${new Date().toLocaleTimeString()}  ${line}`;
    el.appendChild(row);
    while (el.childNodes.length > 250) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  function updateStatus(message, percent = null) {
    const status = panel?.shadowRoot?.querySelector('#status');
    const bar = panel?.shadowRoot?.querySelector('#bar');
    const pct = panel?.shadowRoot?.querySelector('#pct');
    if (status) status.textContent = message;
    if (percent !== null && bar && pct) {
      const p = Math.max(0, Math.min(100, percent));
      bar.style.width = `${p}%`;
      pct.textContent = `${Math.round(p)}%`;
    }
  }

  function setButtons() {
    const root = panel?.shadowRoot;
    if (!root) return;
    const busy = state.running;
    root.querySelector('#scan').disabled = busy;
    root.querySelector('#export').disabled = busy;
    root.querySelector('#choose').disabled = busy;
    root.querySelector('#pause').disabled = !busy;
    root.querySelector('#stop').disabled = !busy;
    root.querySelector('#pause').textContent = state.paused ? 'Resume' : 'Pause';
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function dbGet(key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const req = tx.objectStore(DB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
    });
  }

  async function dbPut(key, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
    });
  }

  async function getStoredDirectory() {
    try { return await dbGet(HANDLE_KEY); } catch (_) { return null; }
  }

  async function chooseDirectory() {
    if (!window.showDirectoryPicker) {
      throw new Error('This browser does not support folder export. Use current Chrome or Edge.');
    }
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await dbPut(HANDLE_KEY, handle);
    state.directory = handle;
    state.inventory = null;
    state.lastScan = null;
    state.counts = { rootActive: 0, rootArchived: 0, projects: 0, projectConversations: 0, unique: 0 };
    const granted = await verifyPermission(handle, true);
    if (!granted) throw new Error('Write permission was not granted for the selected folder.');
    await loadManifest();
    updateStatus(`Folder selected: ${handle.name}`);
    log(`Output folder: ${handle.name}`);
    return handle;
  }

  async function verifyPermission(handle, readWrite) {
    const options = readWrite ? { mode: 'readwrite' } : {};
    if (await handle.queryPermission(options) === 'granted') return true;
    return (await handle.requestPermission(options)) === 'granted';
  }

  async function ensureDirectory() {
    if (!state.directory) state.directory = await getStoredDirectory();
    if (!state.directory) throw new Error('Choose an export folder first.');
    if (!(await verifyPermission(state.directory, true))) {
      throw new Error('Folder permission expired. Click Choose folder and select the export folder again.');
    }
    return state.directory;
  }

  async function getDir(parent, name) {
    return parent.getDirectoryHandle(name, { create: true });
  }

  async function writeFile(parent, name, content, mime = 'text/plain;charset=utf-8') {
    const handle = await parent.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(new Blob([content], { type: mime }));
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch (_) {}
      throw error;
    }
  }

  async function readJson(parent, name) {
    try {
      const handle = await parent.getFileHandle(name);
      const file = await handle.getFile();
      return JSON.parse(await file.text());
    } catch (error) {
      if (error && error.name === 'NotFoundError') return null;
      throw error;
    }
  }

  async function fileExists(parent, name) {
    try { await parent.getFileHandle(name); return true; }
    catch (_) { return false; }
  }

  async function loadManifest() {
    const root = await ensureDirectory();
    const existing = await readJson(root, 'manifest.json');
    state.manifest = existing && existing.schema === 'chatgpt-account-export-v1'
      ? existing
      : {
          schema: 'chatgpt-account-export-v1',
          exporter_version: VERSION,
          created_at: isoNow(),
          updated_at: isoNow(),
          account: {},
          inventory: { discovered: 0, exported: 0, failed: 0 },
          conversations: {},
          failures: []
        };
    await restoreRateLimiter();
    return state.manifest;
  }

  async function saveManifest() {
    const root = await ensureDirectory();
    state.manifest.updated_at = isoNow();
    state.manifest.exporter_version = VERSION;
    state.manifest.rate_limit = rateLimiterSnapshot();
    const entries = Object.values(state.manifest.conversations || {});
    state.manifest.inventory.exported = entries.filter(x => x.status === 'exported').length;
    state.manifest.inventory.failed = (state.manifest.failures || []).length;
    await writeFile(root, 'manifest.json', JSON.stringify(state.manifest, null, 2), 'application/json');
    try { await dbPut(RATE_LIMIT_KEY, state.manifest.rate_limit); } catch (_) {}
  }

  async function loadSavedInventory() {
    if (state.inventory) return true;
    const root = await ensureDirectory();
    const saved = await readJson(root, 'inventory.json');
    if (!saved || saved.schema !== 'chatgpt-account-inventory-v1' || !Array.isArray(saved.conversations)) return false;
    const savedAccountId = saved.account?.account_id || null;
    if (savedAccountId && state.accountId && savedAccountId !== state.accountId) {
      throw new Error('The selected export folder contains an inventory for a different ChatGPT account. Choose the original export folder or run a fresh scan in a separate folder.');
    }
    state.inventory = saved;
    const counts = saved.counts || {};
    state.counts = {
      rootActive: Number(counts.root_active) || 0,
      rootArchived: Number(counts.root_archived) || 0,
      projects: Number(counts.projects) || 0,
      projectConversations: Number(counts.project_conversations) || 0,
      unique: Number(counts.unique_conversations) || saved.conversations.length
    };
    state.lastScan = saved.scanned_at || null;
    log(`Loaded saved inventory from export folder: ${saved.conversations.length} conversations. No new inventory scan is needed.`);
    return true;
  }

  function parseJwt(token) {
    try {
      const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = part + '='.repeat((4 - part.length % 4) % 4);
      return JSON.parse(atob(padded));
    } catch (_) { return {}; }
  }

  function getDeviceId() {
    try {
      const cookie = document.cookie.split(';').map(x => x.trim()).find(x => x.startsWith('oai-did='));
      if (cookie) return decodeURIComponent(cookie.slice('oai-did='.length));
    } catch (_) {}
    for (const key of ['oai-did', 'oai-device-id']) {
      try { const value = localStorage.getItem(key); if (value) return value; } catch (_) {}
    }
    return null;
  }

  function authHeaders(projectId = null) {
    if (!state.token) throw new Error('Not authenticated. Run Check / Scan first.');
    const headers = new Headers({
      Authorization: `Bearer ${state.token}`,
      Accept: 'application/json'
    });
    if (state.accountId) headers.set('ChatGPT-Account-Id', state.accountId);
    const deviceId = getDeviceId();
    if (deviceId) headers.set('oai-device-id', deviceId);
    if (projectId) headers.set('ChatGPT-Project-Id', projectId);
    return headers;
  }

  async function refreshSession() {
    const response = await scheduledFetch(`${ROOT}/api/auth/session`, {
      method: 'GET', credentials: 'include', cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`Session request failed: HTTP ${response.status}`);
    const session = await response.json();
    if (!session || !session.accessToken) {
      throw new Error('No accessToken returned. Confirm you are signed in to ChatGPT in this tab.');
    }
    state.token = session.accessToken;
    const claims = parseJwt(state.token);
    const authClaim = claims['https://api.openai.com/auth'] || claims.auth || {};
    let accountCookie = null;
    try {
      const match = document.cookie.match(/(?:^|;\s*)_account=([^;]+)/);
      if (match) accountCookie = decodeURIComponent(match[1]);
    } catch (_) {}
    state.accountId = accountCookie || authClaim.chatgpt_account_id || claims.chatgpt_account_id || session.account?.account_id || null;
    state.userLabel = session.user?.email || session.user?.name || null;
    state.accountLabel = session.account?.name || authClaim.chatgpt_plan_type || session.account?.type || 'active account';

    if (!state.accountId) {
      try {
        const check = await scheduledFetch(`${ROOT}/backend-api/accounts/check/v4-2023-04-27`, {
          method: 'GET', credentials: 'include', cache: 'no-store', headers: authHeaders()
        });
        if (check.ok) {
          const data = await check.json();
          const accounts = Object.values(data.accounts || {});
          const selected = accounts.find(x => x?.is_default || x?.account?.is_default) || accounts[0];
          state.accountId = selected?.account?.account_id || selected?.account_id || null;
          state.accountLabel = selected?.account?.name || state.accountLabel;
        }
      } catch (error) { if (isOperationStop(error)) throw error; }
    }
    if (!state.accountId) state.accountId = session.account?.id || null;
    return {
      user: state.userLabel,
      account: state.accountLabel,
      account_id_present: !!state.accountId,
      token_present: !!state.token
    };
  }

  function effectiveIntervalMs() {
    return state.rateLimiter.minIntervalMs;
  }

  async function waitForRequestSlot() {
    while (true) {
      await waitWhilePaused();
      if (state.stopRequested) {
        throw Object.assign(new Error('Stop requested during request pacing.'), { code: 'EXPORT_STOP_REQUESTED' });
      }
      const lastRequestDue = state.rateLimiter.lastRequestAt
        ? state.rateLimiter.lastRequestAt + effectiveIntervalMs()
        : 0;
      const due = Math.max(lastRequestDue, state.rateLimiter.nextAllowedAt || 0);
      const remaining = due - Date.now();
      if (remaining <= 0) break;
      const limiter = state.rateLimiter;
      const recovery = limiter.minIntervalMs > limiter.recoveryFloorMs
        ? `; recovery ${limiter.recoverySuccesses}/${RATE_LIMIT_RECOVERY_SUCCESSES}` : '';
      updateStatus(`Adaptive pacing (${formatDuration(effectiveIntervalMs())}): next request in ${formatDuration(remaining)}${recovery}.`, null);
      await sleep(Math.min(1000, Math.max(250, remaining)));
    }
    state.rateLimiter.lastRequestAt = Date.now();
    await persistRateLimiter();
    if (state.stopRequested) throw Object.assign(new Error('Stop requested before request dispatch.'), { code: 'EXPORT_STOP_REQUESTED' });
    if (state.paused) {
      await waitWhilePaused();
      if (state.stopRequested) throw Object.assign(new Error('Stop requested before request dispatch.'), { code: 'EXPORT_STOP_REQUESTED' });
      state.rateLimiter.lastRequestAt = Date.now();
      await persistRateLimiter();
      if (state.stopRequested) throw Object.assign(new Error('Stop requested before request dispatch.'), { code: 'EXPORT_STOP_REQUESTED' });
    }
  }

  function parseRetryAfter(response) {
    const value = response.headers.get('Retry-After');
    if (value) {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
      const date = Date.parse(value);
      if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }
    return 60000;
  }

  async function registerRateLimit(response) {
    const serverWaitMs = parseRetryAfter(response);
    const limiter = state.rateLimiter;
    const previousInterval = limiter.minIntervalMs || REQUEST_GAP_MS;
    const firstFallback = !limiter.fallbackLatched;
    const streak = limiter.throttleStreak + 1;
    // If a reduced interval was followed by a 429, restore the last stable
    // interval and do not repeatedly test that rejected pace in this archive.
    const rejectedRecovery = limiter.recoveryFromMs > previousInterval;
    if (rejectedRecovery) {
      limiter.recoveryFloorMs = Math.max(limiter.recoveryFloorMs, limiter.recoveryFromMs);
    }
    const escalation = streak > 1 || (!firstFallback && !rejectedRecovery)
      ? Math.ceil(previousInterval * 1.5) : previousInterval;
    const nextInterval = clamp(Math.max(FALLBACK_INTERVAL_MS, escalation, limiter.recoveryFloorMs),
      FALLBACK_INTERVAL_MS, MAX_REQUEST_INTERVAL_MS);
    const now = Date.now();
    const circuitOpen = streak >= MAX_RATE_LIMIT_EVENTS_WITHOUT_RECOVERY;
    const backoffMs = circuitOpen
      ? RATE_LIMIT_CIRCUIT_COOLDOWN_MS
      : Math.min(MAX_REQUEST_INTERVAL_MS, INITIAL_BACKOFF_MS * (2 ** Math.min(streak - 1, 10)));
    limiter.fallbackLatched = true;
    limiter.minIntervalMs = nextInterval;
    limiter.total429 += 1;
    limiter.throttleStreak = streak;
    limiter.successesSince429 = 0;
    limiter.recoverySuccesses = 0;
    limiter.recoveryFromMs = 0;
    limiter.last429At = isoNow();
    limiter.lastRetryAfterMs = serverWaitMs;
    limiter.nextAllowedAt = Math.max(
      limiter.nextAllowedAt || 0,
      now + serverWaitMs + RATE_LIMIT_BUFFER_MS,
      now + backoffMs,
      now + nextInterval,
      (limiter.lastRequestAt || now) + nextInterval
    );
    await persistRateLimiter({ cooldown: true });
    return {
      firstFallback,
      rejectedRecovery,
      recoveryFloorMs: limiter.recoveryFloorMs,
      serverWaitMs,
      minIntervalMs: nextInterval,
      waitMs: Math.max(0, limiter.nextAllowedAt - Date.now()),
      circuitOpen
    };
  }

  async function registerSuccessfulRequest() {
    const limiter = state.rateLimiter;
    let circuitRecovered = false;
    if (limiter.throttleStreak > 0) {
      limiter.successesSince429 += 1;
      if (limiter.successesSince429 >= RATE_LIMIT_RECOVERY_SUCCESSES) {
        limiter.throttleStreak = 0;
        limiter.successesSince429 = 0;
        circuitRecovered = true;
      }
    }
    if (limiter.minIntervalMs <= limiter.recoveryFloorMs) {
      limiter.recoverySuccesses = 0;
      if (circuitRecovered) await persistRateLimiter({ cooldown: true });
      return;
    }
    limiter.recoverySuccesses += 1;
    if (limiter.recoverySuccesses < RATE_LIMIT_RECOVERY_SUCCESSES ||
        limiter.throttleStreak > 0 || limiter.nextAllowedAt > Date.now()) {
      if (circuitRecovered) await persistRateLimiter({ cooldown: true });
      return;
    }
    const previous = limiter.minIntervalMs;
    const reduced = Math.ceil(previous * RECOVERY_INTERVAL_FACTOR / 1000) * 1000;
    const next = Math.max(limiter.recoveryFloorMs, Math.min(previous - 1000, reduced));
    limiter.recoverySuccesses = 0;
    limiter.recoveryFromMs = previous;
    limiter.minIntervalMs = next;
    // Commit both copies immediately. A crash must not lose a cooldown or
    // silently resurrect the older, permanently latched v0.2.3 interval.
    await persistRateLimiter({ cooldown: true });
    log(`Adaptive recovery: ${formatDuration(previous)} -> ${formatDuration(next)} after ${RATE_LIMIT_RECOVERY_SUCCESSES} successful requests; minimum ${formatDuration(limiter.recoveryFloorMs)}. Saved pacing state.`);
  }

  async function resetRecoveryEvidence() {
    const limiter = state.rateLimiter;
    if (!limiter.recoverySuccesses && !limiter.successesSince429) return;
    limiter.recoverySuccesses = 0;
    limiter.successesSince429 = 0;
    await persistRateLimiter();
  }

  async function scheduledFetch(url, options) {
    while (true) {
      await waitForRequestSlot();
      let response;
      try { response = await fetch(url, options); }
      catch (error) { await resetRecoveryEvidence(); throw error; }
      if (response.status === 429) {
        const throttle = await registerRateLimit(response);
        if (throttle.circuitOpen) {
          throw Object.assign(new Error(`Repeated HTTP 429 responses. Export paused for at least ${formatDuration(throttle.waitMs)}; cooldown saved. No further requests will be sent by this run.`), { status: 429, code: 'RATE_LIMIT_PAUSE' });
        }
        const action = throttle.rejectedRecovery
          ? `restoring prior stable pacing; learned minimum ${formatDuration(throttle.recoveryFloorMs)}`
          : throttle.firstFallback ? 'switching to fallback pacing' : 'extending backoff';
        log(`HTTP 429: ${action}; server Retry-After ${formatDuration(throttle.serverWaitMs)}; waiting at least ${formatDuration(throttle.waitMs)} before retry; global interval ${formatDuration(throttle.minIntervalMs)}.`);
        // Retry the same request, only after the persisted global deadline.
        continue;
      }
      if (response.ok) await registerSuccessfulRequest();
      else await resetRecoveryEvidence();
      return response;
    }
  }

  async function apiJson(path, options = {}, retryAuth = true) {
    const projectId = options.projectId || null;
    const headers = authHeaders(projectId);
    if (options.headers) new Headers(options.headers).forEach((v, k) => headers.set(k, v));
    const response = await scheduledFetch(`${ROOT}${path}`, {
      method: 'GET', credentials: 'include', cache: 'no-store', headers
    });
    if (response.status === 401 && retryAuth) {
      log('Session expired; refreshing the access token.');
      await refreshSession();
      return apiJson(path, options, false);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 240);
      throw Object.assign(new Error(`HTTP ${response.status} for ${path}${detail ? `: ${detail}` : ''}`), { status: response.status });
    }
    return response.json();
  }

  async function apiWithRetry(path, options = {}, attempts = 8) {
    let lastError;
    for (let i = 0; i < attempts; i++) {
      try { return await apiJson(path, options); }
      catch (error) {
        lastError = error;
        if (isOperationStop(error)) throw error;
        if (error.status >= 400 && error.status < 500) throw error;
        if (i === attempts - 1) break;
        const delay = Math.min(60000, 10000 * (2 ** i));
        log(`Retry ${i + 1}/${attempts - 1} in ${Math.ceil(delay / 1000)}s: ${error.message}`);
        await sleep(delay);
      }
    }
    throw lastError || new Error('Request failed.');
  }

  function normalizeConversation(item, source, project = null, archived = null) {
    if (!item || !item.id) return null;
    const projectId = project?.id || item.gizmo_id || item.conversation_template_id || null;
    const projectName = project?.name || item.project_name || null;
    const slug = project?.short_url || projectId;
    const url = projectId
      ? `https://chatgpt.com/g/${encodeURIComponent(slug || projectId)}/c/${encodeURIComponent(item.id)}`
      : `https://chatgpt.com/c/${encodeURIComponent(item.id)}`;
    return {
      id: item.id,
      title: item.title || '(untitled)',
      create_time: item.create_time ?? null,
      update_time: item.update_time ?? null,
      is_archived: typeof item.is_archived === 'boolean' ? item.is_archived : archived,
      is_starred: item.is_starred ?? null,
      source,
      project_id: projectId,
      project_name: projectName,
      workspace_id: item.workspace_id || project?.workspace_id || state.accountId || null,
      url
    };
  }

  async function listRootConversations(archived) {
    const found = [];
    const seen = new Set();
    let offset = 0;
    for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
      const params = new URLSearchParams({ offset: String(offset), limit: String(PAGE_LIMIT), order: 'updated' });
      params.set('is_archived', String(archived));
      const page = await apiWithRetry(`/backend-api/conversations?${params.toString()}`);
      const items = Array.isArray(page.items) ? page.items : [];
      for (const item of items) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        found.push(normalizeConversation(item, archived ? 'root-archived' : 'root-active', null, archived));
      }
      if (!items.length) break;
      offset += items.length;
      const reportedLimit = Number(page.limit) || PAGE_LIMIT;
      if (Number.isFinite(page.total) && offset >= page.total) break;
      if (!Number.isFinite(page.total) && items.length < reportedLimit) break;
      if (offset > MAX_CONVERSATIONS) throw new Error('Root conversation listing exceeded the safety cap.');
      await sleep(200);
    }
    return found.filter(Boolean);
  }

  function extractSidebarItems(data) {
    const result = [];
    for (const item of (Array.isArray(data.items) ? data.items : [])) {
      const gizmo = item?.gizmo?.gizmo || item?.gizmo || item;
      if (gizmo?.id) result.push({ gizmo, item });
    }
    for (const gizmo of (Array.isArray(data.gizmos) ? data.gizmos : [])) {
      if (gizmo?.id) result.push({ gizmo, item: null });
    }
    return result;
  }

  function isOperationStop(error) {
    return error?.code === 'EXPORT_STOP_REQUESTED' || error?.code === 'RATE_LIMIT_PAUSE' || error?.status === 429;
  }

  async function listProjects() {
    const projects = new Map();
    let cursor = null;
    const cursors = new Set();
    for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
      const params = new URLSearchParams({ conversations_per_gizmo: '0', owned_only: 'false' });
      if (cursor !== null && cursor !== undefined && cursor !== '') params.set('cursor', String(cursor));
      let data;
      try {
        data = await apiWithRetry(`/backend-api/gizmos/snorlax/sidebar?${params.toString()}`);
      } catch (error) {
        if (isOperationStop(error)) throw error;
        if (pageNo === 0) {
          log(`Project sidebar owned_only=false failed (${error.message}); retrying owned_only=true.`);
          const fallback = new URLSearchParams({ conversations_per_gizmo: '0', owned_only: 'true' });
          data = await apiWithRetry(`/backend-api/gizmos/snorlax/sidebar?${fallback.toString()}`);
        } else throw error;
      }
      for (const { gizmo, item } of extractSidebarItems(data)) {
        if (!gizmo.id) continue;
        const record = {
          id: gizmo.id,
          name: gizmo.display?.name || gizmo.name || gizmo.title || gizmo.id,
          short_url: gizmo.short_url || gizmo.id,
          gizmo_type: gizmo.gizmo_type || null,
          workspace_id: gizmo.workspace_id || state.accountId || null,
          created_at: gizmo.created_at || null,
          updated_at: gizmo.updated_at || null,
          files: (item?.gizmo?.files || item?.files || []).map(f => ({ id: f.file_id || f.id, name: f.name || null, type: f.type || null, size: f.size || null })).filter(f => f.id)
        };
        projects.set(record.id, record);
      }
      const next = data.cursor ?? null;
      if (next === null || next === undefined || next === '') break;
      if (cursors.has(String(next))) throw new Error(`Project sidebar repeated cursor ${String(next)}.`);
      cursors.add(String(next));
      cursor = next;
      if (projects.size > MAX_PROJECTS) throw new Error('Project listing exceeded the safety cap.');
      await sleep(200);
    }
    return [...projects.values()];
  }

  async function listProjectConversations(project) {
    const found = [];
    const seen = new Set();
    let cursor = 0;
    const cursorSeen = new Set();
    for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
      const params = new URLSearchParams({ cursor: String(cursor), limit: String(PROJECT_LIMIT) });
      const page = await apiWithRetry(`/backend-api/gizmos/${encodeURIComponent(project.id)}/conversations?${params.toString()}`);
      const items = Array.isArray(page.items) ? page.items : [];
      for (const item of items) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        found.push(normalizeConversation(item, 'project', project, item.is_archived ?? null));
      }
      const hasCursor = Object.prototype.hasOwnProperty.call(page, 'cursor');
      const next = hasCursor ? page.cursor : null;
      if (hasCursor && (next === null || next === undefined || next === '')) break;
      if (!hasCursor) {
        const reportedLimit = Number(page.limit) || PROJECT_LIMIT;
        if (items.length < reportedLimit || !items.length) break;
        cursor = Number(cursor) + items.length;
      } else {
        if (String(next) === String(cursor) || cursorSeen.has(String(next))) {
          throw new Error(`Project ${project.name} repeated pagination cursor ${String(next)}.`);
        }
        cursorSeen.add(String(next));
        cursor = next;
      }
      if (!items.length) break;
      await sleep(200);
    }
    return found.filter(Boolean);
  }

  async function scanAccount() {
    if (state.running) throw new Error('An operation is already running.');
    state.running = true;
    state.paused = false;
    state.stopRequested = false;
    state.rateLimitPauseRequested = false;
    state.lastError = null;
    setButtons();
    try {
      await ensureDirectory();
      await loadManifest();
      updateStatus('Authenticating...', 0);
      const auth = await refreshSession();
      log(`Signed in${auth.user ? ` as ${auth.user}` : ''}; account: ${auth.account}; account ID ${auth.account_id_present ? 'resolved' : 'not exposed'}.`);

      const scanErrors = [];
      updateStatus('Listing active conversations...', 5);
      const active = await listRootConversations(false);
      state.counts.rootActive = active.length;
      log(`Root active conversations: ${active.length}`);

      updateStatus('Listing archived conversations...', 15);
      let archived = [];
      try { archived = await listRootConversations(true); }
      catch (error) { if (isOperationStop(error)) throw error; scanErrors.push({ stage: 'archived-root-list', error: error.message }); log(`Archived listing unavailable: ${error.message}`); }
      state.counts.rootArchived = archived.length;
      log(`Root archived conversations: ${archived.length}`);

      updateStatus('Listing projects and GPT workspaces...', 25);
      let projects = [];
      try {
        projects = await listProjects();
        if (!projects.length) {
          try {
            const fallbackParams = new URLSearchParams({ conversations_per_gizmo: '0', owned_only: 'true' });
            const fallbackData = await apiWithRetry(`/backend-api/gizmos/snorlax/sidebar?${fallbackParams.toString()}`);
            for (const { gizmo, item } of extractSidebarItems(fallbackData)) {
              if (!gizmo?.id || projects.some(p => p.id === gizmo.id)) continue;
              projects.push({
                id: gizmo.id, name: gizmo.display?.name || gizmo.name || gizmo.title || gizmo.id,
                short_url: gizmo.short_url || gizmo.id, gizmo_type: gizmo.gizmo_type || null,
                workspace_id: gizmo.workspace_id || state.accountId || null,
                created_at: gizmo.created_at || null, updated_at: gizmo.updated_at || null,
                files: (item?.gizmo?.files || item?.files || []).map(f => ({ id: f.file_id || f.id, name: f.name || null, type: f.type || null, size: f.size || null })).filter(f => f.id)
              });
            }
          } catch (fallbackError) { if (isOperationStop(fallbackError)) throw fallbackError; scanErrors.push({ stage: 'project-sidebar-fallback', error: fallbackError.message }); }
        }
      } catch (error) { if (isOperationStop(error)) throw error; scanErrors.push({ stage: 'project-sidebar', error: error.message }); log(`Project listing unavailable: ${error.message}`); }
      state.counts.projects = projects.length;
      log(`Projects / GPT spaces discovered: ${projects.length}`);

      const byId = new Map();
      for (const c of [...active, ...archived]) byId.set(c.id, c);
      let projectConversationCount = 0;
      for (let i = 0; i < projects.length; i++) {
        const project = projects[i];
        updateStatus(`Listing project ${i + 1}/${projects.length}: ${project.name}`, 25 + (projects.length ? 40 * (i + 1) / projects.length : 40));
        try {
          const conversations = await listProjectConversations(project);
          projectConversationCount += conversations.length;
          for (const c of conversations) {
            const existing = byId.get(c.id);
            byId.set(c.id, existing ? { ...existing, ...c, source: 'root+project' } : c);
          }
          log(`${project.name}: ${conversations.length} conversations`);
        } catch (error) {
          if (isOperationStop(error)) throw error;
          scanErrors.push({ stage: 'project-conversations', project_id: project.id, project_name: project.name, error: error.message });
          log(`Project listing failed for ${project.name}: ${error.message}`);
        }
      }

      if (state.stopRequested) throw Object.assign(new Error('Scan stopped before saving inventory. Existing inventory preserved.'), { code: 'EXPORT_STOP_REQUESTED' });
      const conversations = [...byId.values()].sort((a, b) => {
        const ta = typeof a.create_time === 'number' ? a.create_time : Date.parse(a.create_time || '') / 1000;
        const tb = typeof b.create_time === 'number' ? b.create_time : Date.parse(b.create_time || '') / 1000;
        return (ta || 0) - (tb || 0);
      });
      state.counts.projectConversations = projectConversationCount;
      state.counts.unique = conversations.length;
      state.inventory = {
        schema: 'chatgpt-account-inventory-v1',
        exporter_version: VERSION,
        scanned_at: isoNow(),
        account: { user: state.userLabel, label: state.accountLabel, account_id: state.accountId },
        counts: { root_active: active.length, root_archived: archived.length, projects: projects.length, project_conversations: projectConversationCount, unique_conversations: conversations.length },
        scan_status: scanErrors.length ? 'partial' : 'complete',
        scan_errors: scanErrors,
        projects,
        conversations
      };
      state.lastScan = isoNow();
      state.manifest = state.manifest || await loadManifest();
      state.manifest.account = state.inventory.account;
      state.manifest.inventory.discovered = conversations.length;
      const root = await ensureDirectory();
      await writeFile(root, 'inventory.json', JSON.stringify(state.inventory, null, 2), 'application/json');
      await writeFile(root, 'projects.json', JSON.stringify(projects, null, 2), 'application/json');
      await saveManifest();
      updateStatus(`${scanErrors.length ? 'Partial inventory' : 'Inventory complete'}: ${conversations.length} unique conversations`, 100);
      log(`Inventory saved. Unique conversations: ${conversations.length}; scan errors: ${scanErrors.length}.`);
      log('Inventory includes active root, archived root, and discovered project/GPT conversations.');
      return state.inventory;
    } finally {
      state.running = false;
      state.paused = false;
      setButtons();
    }
  }

  function shouldExcludeMessage(message) {
    if (!message) return true;
    const role = message.author?.role || message.role || '';
    if (role === 'system' || role === 'developer') return true;
    if (message.metadata?.is_visually_hidden_from_conversation === true) return true;
    const contentType = String(message.content?.content_type || '').toLowerCase();
    if (contentType === 'thoughts' || contentType === 'reasoning' || contentType === 'analysis' || contentType === 'chain_of_thought' || contentType.includes('thought_trace')) return true;
    return false;
  }

  function sanitizeConversation(data) {
    const copy = structuredClone(data);
    if (Array.isArray(copy.messages)) {
      copy.messages = copy.messages.filter(message => !shouldExcludeMessage(message));
    }
    if (copy.mapping && typeof copy.mapping === 'object') {
      for (const [nodeId, node] of Object.entries(copy.mapping)) {
        if (node?.message && shouldExcludeMessage(node.message)) {
          copy.mapping[nodeId] = { ...node, message: null };
        }
      }
    }
    return copy;
  }

  function getActiveBranch(data) {
    if (Array.isArray(data.messages)) return data.messages;
    const mapping = data.mapping;
    if (!mapping || typeof mapping !== 'object') return [];
    const current = data.current_node;
    if (current && mapping[current]) {
      const path = [];
      const visited = new Set();
      let id = current;
      while (id && mapping[id] && !visited.has(id)) {
        visited.add(id);
        const node = mapping[id];
        if (node.message && !shouldExcludeMessage(node.message)) path.push(node.message);
        id = node.parent;
      }
      return path.reverse();
    }
    const leaves = Object.entries(mapping).filter(([, n]) => n && Array.isArray(n.children) && n.children.length === 0 && n.message);
    if (leaves.length) {
      leaves.sort((a, b) => (toEpochSeconds(b[1].message?.create_time) || 0) - (toEpochSeconds(a[1].message?.create_time) || 0));
      const path = [];
      const visited = new Set();
      let id = leaves[0][0];
      while (id && mapping[id] && !visited.has(id)) {
        visited.add(id);
        const node = mapping[id];
        if (node.message && !shouldExcludeMessage(node.message)) path.push(node.message);
        id = node.parent;
      }
      return path.reverse();
    }
    return [];
  }

  function messageText(message) {
    const content = message?.content || {};
    const type = content.content_type || '';
    const parts = Array.isArray(content.parts) ? content.parts : null;
    if (parts) {
      return parts.map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.url === 'string') return `[URL: ${part.url}]`;
          if (typeof part.asset_pointer === 'string') return `[Attachment: ${part.asset_pointer}]`;
          return `[Structured content: ${JSON.stringify(part).slice(0, 1200)}]`;
        }
        return '';
      }).join('\n').trim();
    }
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (typeof content.summary === 'string') return content.summary;
    if (type === 'reasoning_recap' && typeof content.content === 'string') return content.content;
    if (type === 'code' && typeof content.text === 'string') return content.text;
    if (type === 'execution_output' && typeof content.text === 'string') return content.text;
    if (type === 'tether_browsing_display') {
      const summary = content.summary || '';
      const result = content.result || '';
      return [summary, typeof result === 'string' ? result : JSON.stringify(result)].filter(Boolean).join('\n\n');
    }
    if (type === 'thoughts') return '';
    if (Object.keys(content).length) return `[Non-text content (${type || 'unknown'}): ${JSON.stringify(content).slice(0, 1500)}]`;
    return '';
  }

  function toEpochSeconds(value) {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 1000000000) return n;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed / 1000 : null;
    }
    return null;
  }

  function makeMarkdown(data, meta) {
    const title = data.title || meta.title || '(untitled)';
    const created = toEpochSeconds(data.create_time ?? meta.create_time);
    const updated = toEpochSeconds(data.update_time ?? meta.update_time);
    const model = data.default_model_slug || '';
    const messages = getActiveBranch(data).filter(m => !shouldExcludeMessage(m));
    const frontmatter = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `id: ${JSON.stringify(meta.id)}`,
      `created: ${JSON.stringify(created ? new Date(created * 1000).toISOString() : '')}`,
      `updated: ${JSON.stringify(updated ? new Date(updated * 1000).toISOString() : '')}`,
      `model: ${JSON.stringify(model)}`,
      `project: ${JSON.stringify(meta.project_name || '')}`,
      `project_id: ${JSON.stringify(meta.project_id || '')}`,
      `url: ${JSON.stringify(meta.url)}`,
      `messages_visible: ${messages.length}`,
      '---',
      '',
      `# ${title.replace(/[\r\n]+/g, ' ')}`,
      ''
    ];
    const body = [];
    for (const message of messages) {
      const role = message.author?.role || message.role || 'unknown';
      const name = message.author?.name || '';
      const recipient = message.recipient && message.recipient !== 'all' ? ` -> ${message.recipient}` : '';
      const time = toEpochSeconds(message.create_time);
      const timestamp = time ? new Date(time * 1000).toISOString() : '';
      const msgModel = message.metadata?.model_slug || '';
      const label = `${role}${name ? ` (${name})` : ''}${recipient}`;
      body.push(`## ${label}`);
      if (timestamp || msgModel) body.push(`_${[timestamp, msgModel].filter(Boolean).join(' | ')}_`);
      body.push('');
      const text = messageText(message);
      body.push(text || '[No text content; see JSON export.]');
      body.push('');
    }
    return [...frontmatter, ...body].join('\n');
  }

  function sanitizeFilename(value, max = 90) {
    return safeText(value).normalize('NFKC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, max) || 'untitled';
  }

  function datePrefix(meta) {
    const seconds = toEpochSeconds(meta.create_time);
    return seconds ? new Date(seconds * 1000).toISOString().slice(0, 10) : 'undated';
  }

  function conversationPath(meta) {
    return `raw/${meta.id}.json`;
  }

  function markdownFilename(meta) {
    return `${datePrefix(meta)}_${sanitizeFilename(meta.title, 70)}_${meta.id.slice(0, 8)}.md`;
  }

  async function fetchPluralConversation(meta) {
    const projectId = meta.project_id || null;
    let data = await apiWithRetry(`/backend-api/conversations/${encodeURIComponent(meta.id)}?num_turns=100`, { projectId }, 8);
    if (Array.isArray(data.messages) && data.page_info?.has_previous_page) {
      let messages = [...data.messages];
      let pageInfo = data.page_info;
      let pageCount = 1;
      const cursors = new Set();
      while (pageInfo?.has_previous_page) {
        const before = pageInfo.start_cursor;
        if (!before || cursors.has(String(before))) {
          throw new Error(`Conversation ${meta.id}: pagination cursor repeated or missing.`);
        }
        cursors.add(String(before));
        const params = new URLSearchParams({ num_turns: '100', before: String(before) });
        const older = await apiWithRetry(`/backend-api/conversations/${encodeURIComponent(meta.id)}?${params.toString()}`, { projectId }, 8);
        const olderMessages = Array.isArray(older.messages) ? older.messages : [];
        if (!olderMessages.length) throw new Error(`Conversation ${meta.id}: older page returned no messages while has_previous_page=true.`);
        messages = [...olderMessages, ...messages];
        pageInfo = older.page_info || {};
        pageCount++;
        if (pageCount > 10000) throw new Error(`Conversation ${meta.id}: exceeded message pagination safety cap.`);
      }
      const seen = new Set();
      data.messages = messages.filter(m => {
        const id = m?.id;
        if (!id) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      data.page_info = { ...(data.page_info || {}), has_previous_page: false, has_next_page: false };
      data.export_pagination = { pages_retrieved: pageCount, complete: true };
    }
    if (!Array.isArray(data.messages) && !(data.mapping && typeof data.mapping === 'object')) {
      throw new Error(`Conversation ${meta.id}: plural endpoint returned an unrecognized response shape.`);
    }
    if (Array.isArray(data.messages) && data.page_info?.has_previous_page) {
      throw new Error(`Conversation ${meta.id}: export is incomplete; older message pages remain.`);
    }
    data.export_endpoint = 'current-paginated';
    return data;
  }

  async function fetchConversation(meta) {
    const projectId = meta.project_id || null;
    let legacyError = null;

    // Prefer the legacy mapping endpoint when available because it preserves alternate branches.
    try {
      const legacy = await apiWithRetry(`/backend-api/conversation/${encodeURIComponent(meta.id)}`, { projectId }, 8);
      if (Array.isArray(legacy.messages) || (legacy.mapping && typeof legacy.mapping === 'object')) {
        legacy.export_endpoint = legacy.mapping ? 'legacy-mapping' : 'legacy-flat';
        return sanitizeConversation(legacy);
      }
      legacyError = new Error('Legacy endpoint returned an unrecognized conversation shape.');
    } catch (error) {
      legacyError = error;
      if (isOperationStop(error)) throw error;
    }

    try {
      return sanitizeConversation(await fetchPluralConversation(meta));
    } catch (currentError) {
      if (isOperationStop(currentError)) throw currentError;
      throw new Error(`Legacy endpoint failed (${legacyError?.message || 'unknown'}); current endpoint failed (${currentError.message}).`);
    }
  }

  async function waitWhilePaused() {
    while (state.paused && !state.stopRequested) {
      updateStatus('Paused. Click Resume to continue, or Stop to end after the current item.', null);
      await sleep(500);
    }
  }

  async function exportAccount() {
    if (state.running) throw new Error('An operation is already running.');
    state.running = true;
    state.paused = false;
    state.stopRequested = false;
    state.rateLimitPauseRequested = false;
    state.lastError = null;
    setButtons();
    let exported = 0;
    let skipped = 0;
    let failed = 0;
    try {
      await ensureDirectory();
      await loadManifest();
      if (!state.token) await refreshSession();
      await loadSavedInventory();
      if (!state.inventory) {
        throw new Error('No saved inventory found. Choose the original export folder, or explicitly click Check / Scan to create a new inventory.');
      }
      await loadManifest();
      log(`Adaptive request pacing: ${formatDuration(effectiveIntervalMs())} between requests; learned minimum ${formatDuration(state.rateLimiter.recoveryFloorMs)}; all saved cooldowns retained.`);
      const root = await ensureDirectory();
      const rawDir = await getDir(root, 'raw');
      const mdDir = await getDir(root, 'markdown');
      const auditDir = await getDir(root, 'audit');
      const conversations = state.inventory.conversations || [];
      const total = conversations.length;
      if (!total) throw new Error('Inventory is empty. Run Scan account and inspect inventory.json.');
      state.manifest.account = state.inventory.account;
      state.manifest.inventory.discovered = total;
      state.manifest.inventory.started_at = state.manifest.inventory.started_at || isoNow();
      await writeFile(root, 'inventory.json', JSON.stringify(state.inventory, null, 2), 'application/json');
      await saveManifest();

      for (let i = 0; i < total; i++) {
        await waitWhilePaused();
        if (state.stopRequested) break;
        const meta = conversations[i];
        const prior = state.manifest.conversations[meta.id];
        const rawName = `${meta.id}.json`;
        const sameVersion = prior && prior.status === 'exported' && String(prior.update_time ?? '') === String(meta.update_time ?? '') && await fileExists(rawDir, rawName);
        if (sameVersion) {
          skipped++;
          updateStatus(`Skipping unchanged ${i + 1}/${total}: ${meta.title}`, (i + 1) / total * 100);
          continue;
        }
        updateStatus(`Exporting ${i + 1}/${total}: ${meta.title}`, i / total * 100);
        try {
          const data = await fetchConversation(meta);
          const jsonText = JSON.stringify(data, null, 2);
          const mdText = makeMarkdown(data, meta);
          const mdName = markdownFilename(meta);
          await writeFile(rawDir, rawName, jsonText, 'application/json');
          await writeFile(mdDir, mdName, mdText, 'text/markdown;charset=utf-8');
          const messageCount = Array.isArray(data.messages)
            ? data.messages.length
            : Object.values(data.mapping || {}).filter(n => n?.message && !shouldExcludeMessage(n.message)).length;
          state.manifest.conversations[meta.id] = {
            id: meta.id,
            title: meta.title,
            update_time: meta.update_time,
            create_time: meta.create_time,
            project_id: meta.project_id,
            project_name: meta.project_name,
            source: meta.source,
            url: meta.url,
            status: 'exported',
            raw_file: `raw/${rawName}`,
            markdown_file: `markdown/${mdName}`,
            message_count: messageCount,
            endpoint: data.export_endpoint || null,
            pagination: data.export_pagination || null,
            exported_at: isoNow()
          };
          state.manifest.failures = (state.manifest.failures || []).filter(f => f.id !== meta.id);
          exported++;
          await saveManifest();
          await writeFile(auditDir, 'latest-progress.json', JSON.stringify({
            updated_at: isoNow(), total, processed: i + 1, exported, skipped, failed, current_id: meta.id
          }, null, 2), 'application/json');
          log(`Exported ${i + 1}/${total}: ${meta.title} (${messageCount} visible messages)`);
        } catch (error) {
          if (error.code === 'RATE_LIMIT_PAUSE') {
            state.rateLimitPauseRequested = true;
            log(`Automatic rate-limit pause. Conversation was not marked failed. Cooldown persisted; ${total - i} conversations remain.`);
            break;
          }
          if (error.code === 'EXPORT_STOP_REQUESTED') {
            state.stopRequested = true;
            log('Stop completed during request pacing; current conversation was not marked failed.');
            break;
          }
          failed++;
          const failure = { id: meta.id, title: meta.title, update_time: meta.update_time, error: error.message, failed_at: isoNow() };
          state.manifest.failures = (state.manifest.failures || []).filter(f => f.id !== meta.id);
          state.manifest.failures.push(failure);
          state.manifest.conversations[meta.id] = {
            id: meta.id, title: meta.title, update_time: meta.update_time,
            project_id: meta.project_id, project_name: meta.project_name,
            source: meta.source, url: meta.url, status: 'failed', error: error.message,
            failed_at: isoNow()
          };
          await saveManifest();
          log(`FAILED ${meta.id}: ${error.message}`);
        }
      }

      const allFinished = exported + skipped === total;
      state.manifest.inventory.completed_at = allFinished ? isoNow() : null;
      state.manifest.inventory.last_run = { exported, skipped, failed, stopped: state.stopRequested, rate_limit_paused: state.rateLimitPauseRequested, processed: exported + skipped + failed };
      await saveManifest();
      const index = conversations.map(meta => ({
        ...meta,
        export_status: state.manifest.conversations[meta.id]?.status || 'pending',
        raw_file: state.manifest.conversations[meta.id]?.raw_file || null,
        markdown_file: state.manifest.conversations[meta.id]?.markdown_file || null
      }));
      await writeFile(root, 'index.json', JSON.stringify(index, null, 2), 'application/json');
      await writeFile(auditDir, 'failures.json', JSON.stringify(state.manifest.failures || [], null, 2), 'application/json');
      const remaining = conversations.filter(meta => {
        const entry = state.manifest.conversations[meta.id];
        return !(entry && entry.status === 'exported' && String(entry.update_time ?? '') === String(meta.update_time ?? ''));
      }).length;
      const finalStatus = state.rateLimitPauseRequested
        ? `Paused by rate-limit protection. ${remaining} remain; cooldown ${formatDuration(Math.max(0, state.rateLimiter.nextAllowedAt - Date.now()))}.`
        : state.stopRequested
          ? `Stopped safely. ${remaining} remain.`
          : `Run finished. Exported ${exported}; skipped ${skipped}; failed ${failed}; remaining ${remaining}.`;
      updateStatus(finalStatus, total ? ((total - remaining) / total) * 100 : 0);
      log(`Run finished. Exported ${exported}; skipped ${skipped}; failed ${failed}; remaining ${remaining}.`);
      if (state.rateLimitPauseRequested) log('Rate-limit protection opened the circuit. Wait for the persisted cooldown, then reload the script and resume with the same folder.');
      else log('To resume, choose the same folder and click Export / Resume. The saved inventory is reused.');
      return { exported, skipped, failed, remaining, stopped: state.stopRequested, rate_limit_paused: state.rateLimitPauseRequested };
    } catch (error) {
      // Authentication can hit the circuit breaker before the export loop.
      // Cooldown is already persisted; preserve the old archive unchanged.
      if (error.code === 'RATE_LIMIT_PAUSE' || error.code === 'EXPORT_STOP_REQUESTED') {
        state.rateLimitPauseRequested = error.code === 'RATE_LIMIT_PAUSE';
        state.lastError = error;
        log(error.message);
        updateStatus(error.message);
        return { exported, skipped, failed, stopped: true, rate_limit_paused: state.rateLimitPauseRequested };
      }
      throw error;
    } finally {
      state.running = false;
      state.paused = false;
      setButtons();
    }
  }

  function makePanel() {
    const host = document.createElement('div');
    host.id = 'chatgpt-account-exporter-panel';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { position: fixed; right: 18px; bottom: 18px; z-index: 2147483647; width: 360px; color: #111827; font: 13px/1.45 system-ui, sans-serif; }
        .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; box-shadow: 0 8px 30px #0002; overflow: hidden; }
        .head { display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:#111827; color:#fff; }
        .head strong { font-size:13px; }
        .head button { color:#fff; background:transparent; border:0; font-size:18px; cursor:pointer; }
        .body { padding:12px; display:grid; gap:9px; }
        .buttons { display:grid; grid-template-columns:1fr 1fr; gap:7px; }
        button.action { border:1px solid #cbd5e1; border-radius:7px; padding:8px 9px; background:#f8fafc; color:#111827; cursor:pointer; font-weight:600; }
        button.primary { background:#1d4ed8; border-color:#1d4ed8; color:#fff; }
        button.danger { color:#991b1b; border-color:#fecaca; background:#fff7f7; }
        button:disabled { opacity:.45; cursor:not-allowed; }
        #status { color:#334155; min-height:34px; }
        .track { height:7px; background:#e2e8f0; border-radius:9px; overflow:hidden; }
        #bar { height:100%; width:0%; background:#2563eb; transition:width .2s; }
        #pct { color:#64748b; text-align:right; font-size:11px; }
        #log { height:135px; overflow:auto; border:1px solid #e2e8f0; border-radius:7px; padding:6px; background:#f8fafc; color:#334155; font:11px/1.4 ui-monospace, monospace; }
        .note { color:#64748b; font-size:11px; }
      </style>
      <div class="wrap">
        <div class="card">
          <div class="head"><strong>ChatGPT Account Exporter v${VERSION}</strong><button id="close" title="Close">&times;</button></div>
          <div class="body">
            <div id="status">Choose a local export folder to begin.</div>
            <div class="track"><div id="bar"></div></div><div id="pct">0%</div>
            <div class="buttons">
              <button class="action" id="choose">Choose folder</button>
              <button class="action" id="scan">Check / Scan</button>
              <button class="action primary" id="export">Export / Resume</button>
              <button class="action" id="pause" disabled>Pause</button>
              <button class="action danger" id="stop" disabled>Stop</button>
              <button class="action" id="help">Help</button>
            </div>
            <div class="note">Read-only requests. Adaptive 30s+ pacing; HTTP 429 triggers saved backoff. Gradual recovery after 20 successful requests. Keep this tab open and in the foreground.</div>
            <div id="log"></div>
          </div>
        </div>
      </div>`;
    document.documentElement.appendChild(host);
    const s = shadow;
    s.querySelector('#close').addEventListener('click', () => host.remove());
    s.querySelector('#choose').addEventListener('click', async () => {
      try { await chooseDirectory(); } catch (e) { log(`Folder selection: ${e.message}`); updateStatus(e.message); }
    });
    s.querySelector('#scan').addEventListener('click', async () => {
      try { await scanAccount(); } catch (e) { state.lastError = e; log(`Scan error: ${e.message}`); updateStatus(`Scan error: ${e.message}`); }
    });
    s.querySelector('#export').addEventListener('click', async () => {
      try { await exportAccount(); } catch (e) { state.lastError = e; log(`Export error: ${e.message}`); updateStatus(`Export error: ${e.message}`); }
    });
    s.querySelector('#pause').addEventListener('click', () => {
      state.paused = !state.paused;
      setButtons();
      log(state.paused ? 'Pause requested; current conversation will finish first.' : 'Resuming.');
    });
    s.querySelector('#stop').addEventListener('click', () => {
      state.stopRequested = true;
      state.paused = false;
      log('Stop requested; current conversation will finish first.');
      setButtons();
    });
    s.querySelector('#help').addEventListener('click', () => {
      alert(`1. Choose the same export folder.
2. Click Export / Resume. If inventory.json already exists, it is loaded automatically; do not rescan unless you need a fresh inventory.

The normal interval is 30 seconds. Upgrades retain existing pacing and cooldowns. On HTTP 429, wait at least two minutes or Retry-After plus five seconds, whichever is longer, and use an interval of at least 62 seconds. Repeated throttling increases pacing and backoff, and five throttle events without recovery pause the run for at least six hours. After 20 consecutive successful requests at an elevated interval, reduce the interval by about 15%, never below 30 seconds or the learned minimum. A 429 after a reduction restores the previous stable interval as a persistent minimum to avoid repeated failed recovery attempts. Saved cooldown deadlines are never shortened. Run only one exporter at a time.

If interrupted, reload ChatGPT, paste this script again, choose the same folder, and Export / Resume. The saved inventory, progress, and rate-limit cooldown are restored.

The exporter only sends GET requests. It does not change chats. Hidden system/developer messages and hidden reasoning are excluded. Do not use proxies or IP rotation to bypass rate limits.`);
    });
    return host;
  }

  let panel = makePanel();
  state.directory = null;
  getStoredDirectory().then(handle => {
    if (handle) {
      state.directory = handle;
      updateStatus(`Previously selected folder: ${handle.name}. Click Choose folder to re-authorize if needed.`);
      log(`Found saved folder handle: ${handle.name}`);
    }
  }).catch(() => {});

  window[GLOBAL_KEY] = {
    version: VERSION,
    scan: scanAccount,
    export: () => exportAccount(),
    chooseFolder: chooseDirectory,
    pause: () => { state.paused = true; setButtons(); },
    resume: () => { state.paused = false; setButtons(); },
    stop: () => { state.stopRequested = true; state.paused = false; setButtons(); },
    status: () => ({
      version: VERSION,
      running: state.running,
      paused: state.paused,
      stop_requested: state.stopRequested,
      account: state.accountLabel,
      user: state.userLabel,
      account_id_present: !!state.accountId,
      folder: state.directory?.name || null,
      counts: state.counts,
      last_scan: state.lastScan,
      last_trial: state.manifest?.last_trial || null,
      rate_limit: {
        default_interval_ms: REQUEST_GAP_MS,
        fallback_interval_ms: FALLBACK_INTERVAL_MS,
        fallback_active: state.rateLimiter.minIntervalMs >= FALLBACK_INTERVAL_MS && state.rateLimiter.fallbackLatched,
        prior_throttling: state.rateLimiter.fallbackLatched,
        recovery_successes: state.rateLimiter.recoverySuccesses,
        recovery_successes_required: RATE_LIMIT_RECOVERY_SUCCESSES,
        learned_min_interval_ms: state.rateLimiter.recoveryFloorMs,
        prior_stable_interval_ms: state.rateLimiter.recoveryFromMs || null,
        min_request_interval_ms: state.rateLimiter.minIntervalMs,
        effective_request_interval_ms: effectiveIntervalMs(),
        next_request_at: Math.max(state.rateLimiter.nextAllowedAt || 0, state.rateLimiter.lastRequestAt ? state.rateLimiter.lastRequestAt + effectiveIntervalMs() : 0) > Date.now()
          ? new Date(Math.max(state.rateLimiter.nextAllowedAt || 0, state.rateLimiter.lastRequestAt ? state.rateLimiter.lastRequestAt + effectiveIntervalMs() : 0)).toISOString() : null,
        cooldown_until: state.rateLimiter.nextAllowedAt ? new Date(state.rateLimiter.nextAllowedAt).toISOString() : null,
        total_429: state.rateLimiter.total429,
        throttle_streak: state.rateLimiter.throttleStreak,
        last_429_at: state.rateLimiter.last429At
      },
      last_error: state.lastError?.message || null
    }),
    destroy: () => { try { panel?.remove(); } catch (_) {} }
  };

  log('Loaded. Choose the existing folder, then Export / Resume. Use Check / Scan only for a new inventory.');
  log('No token is printed or stored. All network requests target this ChatGPT origin.');
})();
