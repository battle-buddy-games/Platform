// CONFIG is declared in gateway-shared.js which is loaded first

// ---------------------------------------------------------------------------
// Sign-in loop-breaker (defense-in-depth; mitigates the F4 gateway/portal loop)
// ---------------------------------------------------------------------------
// The portal redirects the WHOLE page to gateway.html whenever the embedded
// platform iframe navigates there (the backend bounced an unauthenticated
// request to sign-in). If the platform session cookie cannot persist in this
// cross-origin iframe (third-party-cookie blocking / SameSite), that bounce can
// repeat forever: gateway -> OAuth -> portal -> iframe signin -> cookie lost ->
// iframe gateway.html -> portal redirects to gateway.html -> ...
//
// This guard counts CONSECUTIVE bounces -- bounces not separated by a proven success.
// If MAX_GATEWAY_BOUNCES whole-page redirects to gateway.html happen consecutively, we
// STOP auto-redirecting and show a terminal error instead of reloading -- so a cookie
// failure degrades to a visible error, never an infinite reload. The counter lives in
// SESSIONSTORAGE so it is per-tab/session, survives the navigations within one loop, and
// is cleared on a successful auth (authenticated platform content posts a non-gateway URL).
// Happy-path single redirects (bounces under threshold) are unaffected.
//
// WHY CONSECUTIVE, NOT A RATE (confirmed live defect, fixed 2026-09-16). This guard
// previously required MAX_GATEWAY_BOUNCES within a fixed 20 000 ms window measured from the
// FIRST bounce. One iteration of the loop being guarded is a whole OAuth round trip --
// portal -> gateway.html (which runs its own 5 s countdown) -> provider -> callback page
// (another countdown) -> portal -- so an iteration CANNOT complete in under ~20 s. Measured
// from production telemetry (`GatewayBounceDetected`, surface=web, 2026-09-10..2026-09-16):
// 26 bounce events, of which 23 reported "bounce 1/3" and 3 reported "2/3"; the breaker
// tripped ZERO times and `GatewaySignInLoopTripped` was never once emitted. Every real
// loop-iteration gap exceeded the window (20.8, 24.4, 28.5, 30.4, 34.4, 46.2, 51.5, 80.6,
// 98.7, 176.7 s); the only sub-window gaps (0.0, 0.1, 0.9 s) were double-fires inside a
// single page load. The rate window was therefore shorter than the minimum period of the
// loop it existed to break, making the terminal error UNREACHABLE by construction and the
// loop unbounded in practice.
//
// The condition being guarded is "N failures with no success in between", which is not a
// rate. So the counter is now consecutive, and time is used only to expire STALE state --
// measured from the PREVIOUS bounce (sliding), never from the first. A fixed start would
// re-introduce the same bug at a larger scale: a long enough loop would still outrun it.
// GATEWAY_BOUNCE_STALE_MS is ~5x the worst observed iteration gap above, and sessionStorage
// already scopes the counter to one tab session, so stale state cannot outlive the tab.
const SIGNIN_BOUNCE_KEY = 'bb_portal_gateway_bounce';
const MAX_GATEWAY_BOUNCES = 3;                   // trip on the 3rd CONSECUTIVE gateway.html redirect
const GATEWAY_BOUNCE_STALE_MS = 15 * 60 * 1000;  // forget the run if no bounce for 15 minutes
let signInLoopBroken = false;             // once tripped, suppress further redirects on this page

function clearGatewayBounceCounter() {
  signInLoopBroken = false;
  try { sessionStorage.removeItem(SIGNIN_BOUNCE_KEY); } catch (e) {}
}

// ---------------------------------------------------------------------------
// One-time sign-in token: single-use guard (confirmed live incident, 2026-09-12,
// user JacobKubakowski -- "OneTimeTokenFailure.AlreadyUsed" fired ~96s after first
// consumption, matching the blank-screen report at the exact same moment; a SECOND
// occurrence of the same fingerprint landed 2026-09-13 08:17 UTC, ~11 hours after
// the per-tab fix below shipped, proving that fix alone is insufficient)
// ---------------------------------------------------------------------------
// Root cause: loadTunnel() (initial page load) and refreshToNewAddress() (the
// tunnel-health-recovery retry path -- fires whenever a preceding health check saw
// the tunnel as unhealthy, which the Cloudflare quick-tunnel genuinely does from
// time to time) BOTH independently read `token` from window.location.search and,
// if present, build a fresh /auth/signin-token?token=... URL and set it as the
// iframe's src -- with nothing stopping both from doing this for the SAME token
// within one page load. The token is single-use server-side
// (OneTimeAuthTokenService.ValidateAndConsumeTokenWithDiagnosticsAsync marks it
// Used on first success), so the second submission is rejected outright and the
// iframe is left showing that rejection (or nothing useful) -- the reported
// "blank screen". A prior investigation (2026-09-10, see that commit's own doc
// comment on ValidateAndConsumeTokenWithDiagnosticsAsync) added server-side
// diagnostics for this exact "AlreadyUsed" pattern but did not fix the client-side
// double-submission that causes it.
//
// A per-tab, in-memory flag (the original fix here) only protects against the
// SAME tab racing itself -- it does nothing for two separate tabs/windows both
// loading the same OAuth-redirect URL (e.g. a double-click, a link opened twice,
// or a chat client's own link-preview crawler fetching the URL before the human
// does). The 2026-09-13 recurrence happened on a plain bookmark URL carrying no
// token at all, meaning the double-submission that produced it came from a
// DIFFERENT browser context than the one this page's own JS could see -- exactly
// the multi-tab/external-fetch gap. Upgraded to a cross-tab guard keyed by the
// TOKEN VALUE itself in localStorage (shared across every tab of the same
// browser, unlike sessionStorage): the first tab to claim a given token value
// wins; every other tab (or reload) sees it already claimed and falls back to a
// plain, tokenless URL, relying on the session cookie the winning tab's
// consumption already set. A short TTL bounds the stored entry so localStorage
// does not accumulate one entry per sign-in forever.
const SIGNIN_TOKEN_CLAIM_PREFIX = 'bb_portal_signin_token_claimed:';
const SIGNIN_TOKEN_CLAIM_TTL_MS = 5 * 60 * 1000; // 5 minutes -- well past any realistic multi-tab race

function pruneExpiredSignInTokenClaims() {
  try {
    const now = Date.now();
    const staleKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(SIGNIN_TOKEN_CLAIM_PREFIX)) continue;
      const claimedAt = parseInt(localStorage.getItem(key), 10);
      if (!claimedAt || (now - claimedAt) > SIGNIN_TOKEN_CLAIM_TTL_MS) {
        staleKeys.push(key);
      }
    }
    staleKeys.forEach(k => localStorage.removeItem(k));
  } catch (e) { /* localStorage unavailable (private mode, etc.) -- claim() below degrades safely */ }
}

// Returns the one-time token to use for THIS iframe load, or null if some tab of
// this browser (this one included, on an earlier call) has already claimed this
// exact token value. Call this instead of reading `token` from URLSearchParams
// directly at every /auth/signin-token construction site.
function claimSignInTokenOnce(token) {
  if (!token) return null;

  const storageKey = SIGNIN_TOKEN_CLAIM_PREFIX + token;
  try {
    pruneExpiredSignInTokenClaims();
    if (localStorage.getItem(storageKey) !== null) {
      console.warn('[Portal] One-time sign-in token already claimed by this browser (this tab or another) -- not resubmitting (would fail server-side as AlreadyUsed).');
      reportPortalDiagnostic('SignInTokenDoubleSubmitPrevented', 'Skipped a second /auth/signin-token submission for the same one-time token (cross-tab guard)');
      return null;
    }
    localStorage.setItem(storageKey, String(Date.now()));
  } catch (e) {
    // localStorage unavailable (private browsing, quota, disabled storage) -- cannot
    // enforce the cross-tab guard, but must not block sign-in over a diagnostics nicety.
    console.warn('[Portal] localStorage unavailable for sign-in token claim guard; proceeding without cross-tab protection:', e);
  }
  return token;
}

// ---------------------------------------------------------------------------
// Silent re-mint after a tunnel host change (2026-12-12)
// ---------------------------------------------------------------------------
// The platform is framed through a Cloudflare QUICK tunnel, whose hostname is random
// per restart -- so every platform update moves the origin and the browser stops
// sending the FPS.Auth cookie that belongs to the old host. The ticket is still
// valid (data-protection keys are shared SQLite); only the cookie is orphaned.
//
// The framed platform volunteers its auth state (js/portal-auth-state-signal.js emits
// { type: 'platform-auth-state', authenticated }). When it says "signed out" and this
// browser holds a remember token on THIS (stable, github.io) origin, the portal mints
// a fresh cookie on the current host by POSTing the token to /auth/signin-long-token
// in a hidden frame -- POST rather than the GET leg so the bearer token never reaches
// cloudflared's or nginx's request-line logs (class: CredentialInLoggedUrl).
//
// Bounded by construction: one attempt per host per REAUTH_GUARD_TTL_MS (sessionStorage),
// and the guard is only cleared by a proven authenticated signal. A host with no usable
// token, an expired token, or a failed POST degrades to the ordinary sign-in path.
const LONG_REMEMBER_TOKEN_KEY = 'bb_long_remember_token';
const REAUTH_GUARD_PREFIX = 'bb_portal_reauth_attempted:';
const REAUTH_GUARD_TTL_MS = 10 * 60 * 1000;
// Set by gateway.js when the backend redirects there with signedOut=1. A deliberate sign-out must
// never be undone by the silent path; it is cleared the moment a real authenticated session appears.
const REAUTH_SUPPRESSED_KEY = 'bb_portal_reauth_suppressed';
let silentReauthInFlight = false;

function readSavedLongToken() {
  try {
    const raw = localStorage.getItem(LONG_REMEMBER_TOKEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.token) return null;
    if (parsed.expiresAt) {
      const expires = new Date(parsed.expiresAt).getTime();
      if (!isNaN(expires) && expires <= Date.now()) {
        console.log('[Portal] Saved remember token has expired; a manual sign-in is required.');
        return null;
      }
    }
    return parsed.token;
  } catch (e) {
    return null;
  }
}

function postLongTokenForCookie(token) {
  return new Promise(function (resolve) {
    if (!tunnelBaseUrl) { resolve(false); return; }

    const frameName = 'bb-reauth-' + Date.now();
    const frame = document.createElement('iframe');
    frame.name = frameName;
    frame.style.display = 'none';
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    document.body.appendChild(frame);

    const form = document.createElement('form');
    form.method = 'POST';
    form.action = tunnelBaseUrl.replace(/\/$/, '') + '/auth/signin-long-token';
    form.target = frameName;
    form.style.display = 'none';

    function addField(name, value) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    addField('token', token);
    // Host-local target: the hidden frame must not pull the portal back in.
    addField('returnUrl', '/');
    document.body.appendChild(form);

    let settled = false;
    function finish() {
      if (settled) return;
      settled = true;
      try { form.remove(); } catch (e) { /* best-effort cleanup */ }
      try { frame.remove(); } catch (e) { /* best-effort cleanup */ }
      resolve(true);
    }

    frame.addEventListener('load', finish, { once: true });
    // Never hang the page on a silent attempt; the reload below is still safe.
    setTimeout(finish, 8000);

    try {
      form.submit();
    } catch (e) {
      console.warn('[Portal] Could not submit the silent re-authentication form:', e);
      finish();
    }
  });
}

async function attemptSilentReauth() {
  if (silentReauthInFlight) return;

  try {
    if (localStorage.getItem(REAUTH_SUPPRESSED_KEY)) {
      return; // The person signed out on purpose; do not undo it.
    }
  } catch (e) {
    // localStorage unavailable -- fall through; the in-flight flag still bounds this page.
  }

  const token = readSavedLongToken();
  if (!token) {
    // No remember token on this browser: nothing to re-mint with. The ordinary
    // sign-in affordance is the only correct path.
    return;
  }

  const guardKey = REAUTH_GUARD_PREFIX + (tunnelBaseUrl || '');
  try {
    const last = parseInt(sessionStorage.getItem(guardKey) || '0', 10);
    if (last && (Date.now() - last) < REAUTH_GUARD_TTL_MS) {
      return;
    }
    sessionStorage.setItem(guardKey, String(Date.now()));
  } catch (e) {
    // sessionStorage unavailable -- fall through; the in-flight flag still stops
    // a single page from looping.
  }

  silentReauthInFlight = true;
  reportPortalDiagnostic('PortalSilentReauthAttempted',
    'Re-minting the session cookie on the current host after a tunnel change | host=' + tunnelBaseUrl);

  try {
    await postLongTokenForCookie(token);
    // Reload the frame so it is served with the freshly minted cookie. The platform
    // posts its state again on load; an authenticated answer clears the guard.
    if (typeof refreshToNewAddress === 'function') {
      refreshToNewAddress(tunnelBaseUrl);
    }
  } finally {
    silentReauthInFlight = false;
  }
}

function handlePlatformAuthState(authenticated) {
  if (authenticated) {
    try { sessionStorage.removeItem(REAUTH_GUARD_PREFIX + (tunnelBaseUrl || '')); } catch (e) { /* ignore */ }
    // A proven session means any earlier deliberate sign-out is superseded.
    try { localStorage.removeItem(REAUTH_SUPPRESSED_KEY); } catch (e) { /* ignore */ }
    return;
  }

  attemptSilentReauth();
}

// Always-on diagnostic telemetry for the sign-in bounce loop (NOT gated behind debug mode --
// this is the exact failure signature reported for cross-origin iframe cookie loss, and there was
// previously no signal at all from a real user's session unless they had manually enabled debug
// mode). Reuses the existing always-on frontend-error pipeline (bufferFrontendError /
// sendFrontendErrors in gateway-shared.js -> POST api/FrontendError/log -> incident pipeline),
// so these show up in the Incident Explorer without any new backend endpoint.
// Third-party (partitioned) cookie availability for THIS document. `document.hasStorageAccess()`
// is the only API that answers this, and it is async, while diagnostics are buffered
// synchronously and flushed with sendBeacon. So the probe runs once at load and the resolved
// answer is cached for later reads; a diagnostic emitted before it resolves honestly reports
// 'unknown' rather than guessing. 'unsupported' means the browser has no such API.
let thirdPartyCookieState = 'unknown';
(function probeThirdPartyCookieAccess() {
  try {
    if (typeof document === 'undefined' || typeof document.hasStorageAccess !== 'function') {
      thirdPartyCookieState = 'unsupported';
      return;
    }
    document.hasStorageAccess()
      .then(function (granted) { thirdPartyCookieState = granted ? 'granted' : 'blocked'; })
      .catch(function () { thirdPartyCookieState = 'unknown'; });
  } catch (e) { thirdPartyCookieState = 'unknown'; }
})();

function describeThirdPartyCookieState() {
  return thirdPartyCookieState;
}

function reportPortalDiagnostic(type, message) {
  try {
    if (typeof bufferFrontendError !== 'function') return;
    const currentSubpage = new URLSearchParams(window.location.search).get('subpage') || '/';
    // `navigator.cookieEnabled` reports FIRST-PARTY cookie availability only: it is `true` in
    // every browser that blocks third-party cookies, which is the exact condition this
    // telemetry exists to identify. Reported under a name that says what it actually measures
    // -- all 26 live `GatewayBounceDetected` events up to 2026-09-16 carried the old
    // `cookieEnabled=true`, including runs that were genuine third-party-cookie loops, so the
    // old field could not discriminate the failure and read as evidence against it.
    bufferFrontendError({
      Type: type,
      // `ua` goes LAST deliberately: IncidentScrubber.ScrubMessage truncates at 2048 chars, and
      // the UA is by far the longest field -- trailing position means a truncation can only ever
      // cost the raw string, never the structured flags in front of it. It is also the field the
      // scrubber MUTATES: its IPv4 rule matches a Chrome version quad, so `Chrome/131.0.0.0`
      // persists as `Chrome/<ip>` (verified against the live regexes, 2026-09-16). Browser
      // identity and every webview marker survive that; the version number does not -- which is
      // why `embeddedWebview` is precomputed here rather than derived from the stored string later.
      Message: message + ' | subpage=' + currentSubpage +
        ' | firstPartyCookies=' + navigator.cookieEnabled +
        ' | thirdPartyCookies=' + describeThirdPartyCookieState() +
        ' | embeddedWebview=' + describeEmbeddedWebview(describeUserAgent()) +
        ' | ua=' + describeUserAgent(),
      Source: 'portal.js',
      Timestamp: new Date().toISOString()
    });
  } catch (e) { /* never let diagnostics break the actual flow */ }
}

// Redirect the whole page to gateway.html, but stop and show a terminal error if
// we are bouncing too fast. Returns true if it tripped the breaker (no redirect).
function redirectToGatewayWithLoopGuard(gatewaySearch) {
  if (signInLoopBroken) {
    // Already tripped on this page load -- do nothing further.
    return true;
  }

  const now = Date.now();
  let count = 0;
  try {
    const raw = sessionStorage.getItem(SIGNIN_BOUNCE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Sliding staleness: measured from the PREVIOUS bounce, so a run of consecutive
      // bounces cannot expire mid-loop however long each iteration takes. `windowStart` is
      // read as a fallback so a counter persisted by the previous (fixed-window) build is
      // still honoured rather than silently discarded on the deploy that lands this.
      const last = typeof parsed?.lastBounceAt === 'number' ? parsed.lastBounceAt
                 : typeof parsed?.windowStart === 'number' ? parsed.windowStart
                 : null;
      if (last !== null && (now - last) <= GATEWAY_BOUNCE_STALE_MS) {
        count = parsed.count || 0;
      }
    }
  } catch (e) { /* corrupt/unavailable -> treat as a fresh run */ }

  count += 1;

  if (count >= MAX_GATEWAY_BOUNCES) {
    console.warn('[Portal] Sign-in bounce threshold reached (' + count +
      ' consecutive gateway.html redirects with no successful platform load in between) -- ' +
      'stopping auto-redirect to break the loop.');
    signInLoopBroken = true;
    reportPortalDiagnostic('GatewaySignInLoopTripped',
      'Sign-in bounce loop breaker tripped after ' + count + ' consecutive bounces');
    showSignInLoopError();
    return true;
  }

  try {
    sessionStorage.setItem(SIGNIN_BOUNCE_KEY, JSON.stringify({ count: count, lastBounceAt: now }));
  } catch (e) {}

  console.log('[Portal] Redirecting whole page to gateway.html (bounce ' + count + '/' + MAX_GATEWAY_BOUNCES + ')');
  reportPortalDiagnostic('GatewayBounceDetected', 'Portal bounced to gateway.html (bounce ' + count + '/' + MAX_GATEWAY_BOUNCES + ')');
  window.location.href = './gateway.html' + (gatewaySearch || '');
  return false;
}

// Best-effort resolution of the platform tunnel URL for the "open directly" action.
function resolvePortalTunnelUrl() {
  try {
    const fromParam = new URLSearchParams(window.location.search).get('tunnelUrl');
    if (fromParam) return fromParam.replace(/\/$/, '');
  } catch (e) {}
  try {
    if (window.CONFIG && window.CONFIG.cloudflareTunnels) {
      const tunnel = window.CONFIG.cloudflareTunnels.find(function (t) { return t.name === 'cloud'; });
      if (tunnel && tunnel.address) return tunnel.address.replace(/\/$/, '');
    }
  } catch (e) {}
  return null;
}

// Terminal state shown when the bounce breaker trips. Built via DOM APIs (no inline
// handlers) and idempotent.
function showSignInLoopError() {
  if (document.getElementById('signInLoopError')) return;
  const tunnelUrl = resolvePortalTunnelUrl();

  const overlay = document.createElement('div');
  overlay.id = 'signInLoopError';
  overlay.setAttribute('style', 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#0f1117;z-index:2147483647;padding:24px;');

  const card = document.createElement('div');
  card.setAttribute('style', 'max-width:520px;text-align:center;color:#e6e6e6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;');

  const h1 = document.createElement('h1');
  h1.textContent = "Sign-in couldn't complete";
  h1.setAttribute('style', 'font-size:22px;margin:0 0 12px;');

  const p1 = document.createElement('p');
  p1.textContent = 'We kept getting sent back to the sign-in page. This usually means your browser is blocking third-party cookies for the embedded platform.';
  p1.setAttribute('style', 'font-size:15px;line-height:1.5;color:rgba(255,255,255,0.75);margin:0 0 8px;');

  const p2 = document.createElement('p');
  p2.textContent = 'Open the platform directly in its own tab, or allow third-party cookies for this site and retry.';
  p2.setAttribute('style', 'font-size:13px;line-height:1.5;color:rgba(255,255,255,0.55);margin:0 0 20px;');

  const actions = document.createElement('div');

  if (tunnelUrl) {
    const openLink = document.createElement('a');
    openLink.textContent = 'Open the platform directly';
    openLink.href = tunnelUrl;
    openLink.setAttribute('style', 'display:inline-block;margin:8px;padding:10px 20px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;');
    actions.appendChild(openLink);
  }

  const retryBtn = document.createElement('button');
  retryBtn.textContent = 'Retry sign-in';
  retryBtn.setAttribute('style', 'display:inline-block;margin:8px;padding:10px 20px;background:rgba(255,255,255,0.1);color:#fff;border:1px solid rgba(255,255,255,0.2);border-radius:8px;font-weight:600;cursor:pointer;');
  retryBtn.addEventListener('click', function () {
    clearGatewayBounceCounter();
    window.location.href = './gateway.html';
  });
  actions.appendChild(retryBtn);

  card.appendChild(h1);
  card.appendChild(p1);
  card.appendChild(p2);
  card.appendChild(actions);
  overlay.appendChild(card);

  try {
    (document.body || document.documentElement).appendChild(overlay);
  } catch (e) {
    console.error('[Portal] Failed to render sign-in loop error overlay:', e);
  }
}

// Get tunnel for environment
function getTunnelForEnvironment(envName) {
  // Map environment names to tunnel names
  const tunnelNameMap = {
    'develop': 'cloud',           // Keep "cloud" for develop to maintain existing naming
    'staging': 'staging-cloud',
    'test': 'test-cloud',
    'production': 'cloud'
  };
  
  const tunnelName = tunnelNameMap[envName] || 'cloud';
  let tunnel = CONFIG.cloudflareTunnels?.find(t => t.name === tunnelName);
  
  // Fallback: if production-cloud not found, try "cloud" for backward compatibility
  if (!tunnel && envName === 'production') {
    tunnel = CONFIG.cloudflareTunnels?.find(t => t.name === 'cloud');
  }
  
  return tunnel;
}

// Get preferred environment from localStorage, default to production
function getPreferredEnvironment() {
  try {
    const preferred = localStorage.getItem('preferredEnvironment');
    if (preferred && ['develop', 'staging', 'test', 'production'].includes(preferred)) {
      return preferred;
    }
  } catch (e) {
    console.warn('Failed to get preferred environment:', e);
  }
  return 'production';
}

// Get tunnel for preferred environment
function getTunnelForPreferredEnvironment() {
  const preferredEnv = getPreferredEnvironment();
  return getTunnelForEnvironment(preferredEnv);
}

// Load configuration from config.json
async function loadConfig() {
  try {
    const response = await fetch('./config.json?t=' + Date.now());
    if (!response.ok) {
      throw new Error(`Failed to load config: ${response.status} ${response.statusText}`);
    }
    CONFIG = await response.json();
    console.log('Configuration loaded:', CONFIG);
    return true;
  } catch (error) {
    console.error('Error loading configuration:', error);
    showError('Failed to load configuration', error.message);
    return false;
  }
}

// Independent GitHub-Actions-verified health signal. Used ONLY to anchor the offline-detection
// UI's "last confirmed online" timeline -- NOT for the 30-second direct tunnel poll in
// checkTunnelHealth(), which keeps polling the tunnel directly and is unaffected by this.
//
// UPDATED 2026-07-08: this used to read a static health-status.json committed by the (now
// retired) "Health Check (Portal)" workflow. That workflow is gone, so this now reads LIVE
// straight from the standalone battle-buddy-games/Status repo's own health-check.yml run
// history via the public, anonymous GitHub Actions API (the same API and workflow that repo's
// own portal.html renders at https://battle-buddy-games.github.io/Status/portal.html) -- no
// committed intermediate file, no staleness. `lastOnlineAt` is the completion time of the most
// recent run whose conclusion was "success"; `healthy` reflects the most recent completed run
// regardless of conclusion. Anonymous GitHub API requests are rate-limited to 60/hr per source
// IP; a rate-limited or failed fetch simply returns false and leaves HEALTH_STATUS null -- the
// showConnectionFailure() anchor logic below was already designed to tolerate this source being
// briefly unavailable and falls through to its localStorage/current-time fallbacks.
const HEALTH_STATUS_API_URL =
  'https://api.github.com/repos/battle-buddy-games/Status/actions/workflows/health-check.yml/runs?per_page=20';
let HEALTH_STATUS = null;

async function loadHealthStatus() {
  try {
    const response = await fetch(HEALTH_STATUS_API_URL, {
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (!response.ok) {
      console.warn('[Portal] Status repo Actions API not available:', response.status);
      return false;
    }
    const data = await response.json();
    const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    const completedRuns = runs.filter((r) => r.status === 'completed');
    const latestCompleted = completedRuns[0] || null;
    const latestSuccess = completedRuns.find((r) => r.conclusion === 'success') || null;

    if (!latestCompleted) {
      console.warn('[Portal] Status repo has no completed health-check runs yet');
      return false;
    }

    HEALTH_STATUS = {
      healthy: latestCompleted.conclusion === 'success',
      lastOnlineAt: latestSuccess ? latestSuccess.updated_at : null,
      lastCheckedAt: latestCompleted.updated_at,
      checkedUrl: 'https://battle-buddy-games.github.io/Status/portal.html'
    };
    return true;
  } catch (error) {
    console.warn('[Portal] Failed to load health status from Status repo Actions API:', error);
    return false;
  }
}

function showError(title, message) {
  const overlay = document.getElementById('loadingOverlay');
  overlay.innerHTML = `
    <div class="error-message">
      <h1>${title}</h1>
      <p>${message}</p>
      <p>Please ensure <code>config.json</code> exists and contains a valid tunnel configuration.</p>
      <button class="retry-button" onclick="location.reload()">Retry</button>
    </div>
  `;
}

let tunnelBaseUrl = '';
let currentIframePath = '/';
let isIframeCrossOrigin = false; // Track if iframe is cross-origin to avoid repeated access attempts
let isUpdatingUrl = false; // Flag to prevent update loops
let lastUrlUpdateTime = 0; // Track last URL update time for debouncing
let lastPostMessagePath = null; // Track last path from postMessage to prioritize it over src-attribute
let lastPostMessageTime = 0; // Track when last postMessage was received
let hasReceivedPostMessage = false; // Track if we've ever received a postMessage (indicates SPA with client-side routing)
const URL_UPDATE_DEBOUNCE_MS = 300; // Minimum time between URL updates
const POSTMESSAGE_PRIORITY_MS = 2000; // PostMessage updates take priority for 2 seconds

// Track iframe load state
let iframeLoadCompleted = false;

// Pathname of an in-frame route we KNOW rendered a failure page (Error.cshtml / AccessDenied).
// A failure route is not a destination: publishing it as the portal's own URL would make a reload
// -- or the framed-failure bar's own retry -- re-request the failure route instead of the page the
// person actually asked for. Set by handleFramedFailure, cleared when a retry is issued.
let framedFailureRoute = null;

// Loading timeout system - auto-retry and error display
let loadingTimeoutHandle = null;
let loadingRetryCount = 0;
const LOADING_TIMEOUT_MS = 10000; // 10 seconds before auto-retry
const LOADING_MAX_RETRIES = 1; // Retry once, then show error

// Periodic health check system (like gateway.js)
let healthCheckInterval = null;
let lastHealthyTunnelAddress = '';
const HEALTH_CHECK_INTERVAL_MS = 30000; // 30 seconds

// Helper function to update parent URL with iframe path
function updateParentUrl(iframePath, usePushState = false) {
  // Prevent update loops
  if (isUpdatingUrl) {
    return;
  }
  
  // Debounce URL updates to prevent flickering
  const now = Date.now();
  if (usePushState && (now - lastUrlUpdateTime) < URL_UPDATE_DEBOUNCE_MS) {
    return;
  }
  
  const newUrl = new URL(window.location.href);
  const currentSubpage = newUrl.searchParams.get('subpage') || '/';
  
  // Only update if the path actually changed
  if (iframePath === currentSubpage) {
    return;
  }
  
  isUpdatingUrl = true;
  
  // Update subpage query parameter with the iframe path for URL synchronization
  if (iframePath === '/') {
    newUrl.searchParams.delete('subpage');
  } else {
    newUrl.searchParams.set('subpage', iframePath);
  }
  // Remove hash if it exists
  newUrl.hash = '';
  
  // Use pushState to make URL changes visible in address bar, replaceState for initial load
  if (usePushState) {
    window.history.pushState({ iframePath: iframePath }, document.title, newUrl.toString());
    console.log('URL updated (pushState) to:', newUrl.toString());
    lastUrlUpdateTime = now;
  } else {
    window.history.replaceState({ iframePath: iframePath }, document.title, newUrl.toString());
    console.log('URL updated (replaceState) to:', newUrl.toString());
  }
  
  // Reset flag after a short delay
  setTimeout(() => {
    isUpdatingUrl = false;
  }, 100);
}

// Extract path from a full URL (handles both relative and absolute URLs)
function extractPathFromUrl(urlString) {
  try {
    // If it's a full URL, extract path + search + hash
    if (urlString.startsWith('http://') || urlString.startsWith('https://')) {
      const url = new URL(urlString);
      return url.pathname + url.search + url.hash;
    }
    // If it's relative to tunnel base, extract everything after the base
    if (tunnelBaseUrl && urlString.startsWith(tunnelBaseUrl)) {
      const path = urlString.substring(tunnelBaseUrl.length);
      return path || '/';
    }
    // If it's already a path, return it
    if (urlString.startsWith('/')) {
      return urlString;
    }
    return '/';
  } catch (e) {
    console.error('Error extracting path from URL:', e);
    return '/';
  }
}

// Toast notification system
function showToast(title, message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <div class="toast-title">${title}</div>
    <div class="toast-message">${message}</div>
  `;
  
  container.appendChild(toast);
  
  // Auto-remove after 5 seconds
  setTimeout(() => {
    toast.style.animation = 'slideInRight 0.3s ease-out reverse';
    setTimeout(() => {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }, 300);
  }, 5000);
}

// Apply page metadata from iframe to the portal document (for bookmarks/tabs)
function applyPageMeta(meta) {
  if (!meta) return;

  // Update document title
  if (meta.title) {
    document.title = meta.title;
  }

  // Update meta description
  if (meta.description) {
    let descEl = document.querySelector('meta[name="description"]');
    if (descEl) {
      descEl.setAttribute('content', meta.description);
    }
  }

  // Update Open Graph tags
  if (meta.ogTitle) {
    let el = document.querySelector('meta[property="og:title"]');
    if (el) el.setAttribute('content', meta.ogTitle);
  }
  if (meta.ogDescription) {
    let el = document.querySelector('meta[property="og:description"]');
    if (el) el.setAttribute('content', meta.ogDescription);
  }
  if (meta.ogImage) {
    let el = document.querySelector('meta[property="og:image"]');
    if (el) el.setAttribute('content', meta.ogImage);
  }

  // Update Twitter card tags
  if (meta.ogTitle) {
    let el = document.querySelector('meta[name="twitter:title"]');
    if (el) el.setAttribute('content', meta.ogTitle);
  }
  if (meta.ogDescription) {
    let el = document.querySelector('meta[name="twitter:description"]');
    if (el) el.setAttribute('content', meta.ogDescription);
  }
  if (meta.ogImage) {
    let el = document.querySelector('meta[name="twitter:image"]');
    if (el) el.setAttribute('content', meta.ogImage);
  }

  // Update favicon
  if (meta.favicon) {
    let iconEl = document.querySelector('link[rel="icon"]');
    if (iconEl) {
      iconEl.setAttribute('href', meta.favicon);
    }
    let appleIconEl = document.querySelector('link[rel="apple-touch-icon"]');
    if (appleIconEl) {
      appleIconEl.setAttribute('href', meta.favicon);
    }
  }
}

// Register all config tunnels with the service worker so it can track them
async function registerTunnelsWithServiceWorker() {
  if (!window.platformSW?.isInstalled()) return;

  try {
    const tunnels = CONFIG?.cloudflareTunnels;
    if (!tunnels || tunnels.length === 0) return;

    for (const tunnel of tunnels) {
      if (tunnel.name && tunnel.address) {
        await window.platformSW.registerTunnel(tunnel.name, tunnel.address);
      }
    }
    console.log(`[Portal] Registered ${tunnels.length} tunnels with service worker`);
  } catch (e) {
    console.warn('[Portal] Failed to register tunnels with service worker:', e);
  }
}

// 404 detection, config polling, and health checking
let pollingInterval = null;
let countdownInterval = null;

// loadTunnel() runs again on every retry, and iframe.onload fires again on every reload, so the
// bindings each pass creates must be released before the next one. Without this, every retry
// added another `message`/`popstate`/`online`/`offline` listener, another MutationObserver, and
// two more 1-second timers, none of which were ever removed -- after N retries a single platform
// postMessage was handled N times.
const tunnelWindowHandlers = { message: null, popstate: null, online: null, offline: null };
let iframeSrcObserver = null;
let srcCheckInterval = null;
let urlUpdateInterval = null;

function releaseTunnelTimers() {
  if (iframeSrcObserver) { iframeSrcObserver.disconnect(); iframeSrcObserver = null; }
  if (srcCheckInterval) { clearInterval(srcCheckInterval); srcCheckInterval = null; }
  if (urlUpdateInterval) { clearInterval(urlUpdateInterval); urlUpdateInterval = null; }
}

// Registers a window listener and keeps the reference so a later pass can remove it. Releasing
// the previous handler for the same type here means a bind can never silently stack, even if a
// future edit adds one without a matching explicit release.
function bindTunnelListener(type, handler) {
  const previous = tunnelWindowHandlers[type];
  if (previous) window.removeEventListener(type, previous);
  window.addEventListener(type, handler);
  tunnelWindowHandlers[type] = handler;
}

function releaseTunnelWindowListeners() {
  for (const type of Object.keys(tunnelWindowHandlers)) {
    const handler = tunnelWindowHandlers[type];
    if (handler) window.removeEventListener(type, handler);
    tunnelWindowHandlers[type] = null;
  }
}
let countdownSeconds = 10;
let isCountdownPaused = false;
let currentTunnelAddress = '';

// Connection failure retry system
let connectionFailureDetected = false;

// Platform updating staged countdown system
let updatingTimerInterval = null;
let updatingStartTime = null;       // When the updating flow started
let updatingElapsedSeconds = 0;     // How many seconds have elapsed
const UPDATING_STAGES = [
  { threshold: 0,    label: 'Platform Updating',         state: 'updating', barIndex: 0 },   // Fast: 0-2 min
  { threshold: 120,  label: 'Platform Updating',         state: 'updating', barIndex: 1 },   // Normal: 2-5 min
  { threshold: 300,  label: 'Platform Updating',         state: 'updating', barIndex: 2 },   // Slow: 5-15 min
  { threshold: 900,  label: 'Platform Updating',         state: 'warning',  barIndex: 3 },   // Concerning: 15-20 min
  { threshold: 1200, label: 'Possible Problem Detected', state: 'warning',  barIndex: 4 },   // Problem: 20+ min
  { threshold: 1800, label: 'Platform Offline',          state: 'offline',  barIndex: 4 },   // Offline: 30+ min
];

// Recent release info detected from config.json
let detectedRelease = null;
const RELEASE_RECENCY_MS = 2 * 60 * 60 * 1000; // Consider releases within 2 hours as "current" (deployments can take time)

// localStorage keys for persisting failure state across page refreshes
const LS_FAILURE_DETECTED_AT = 'portal_failureDetectedAt';
const LS_FAILURE_TUNNEL = 'portal_failureTunnel';

// localStorage key for the last time THIS BROWSER directly confirmed the tunnel was reachable
// (via checkTunnelHealth()'s 30s periodic poll -- see LAST-CONFIRMED-ONLINE ANCHOR FIX below).
const LS_LAST_LOCAL_SUCCESS_AT = 'portal_lastLocalSuccessAt';

// In-memory copy of the same signal for THIS page session. Not subject to
// getPersistedLastLocalSuccess()'s 2-hour ceiling: while a tab has been open and polling, its own
// most recent success is the tightest lower bound on "last known good" that exists.
let lastSessionSuccessAt = 0;

// How old a signal may be before it stops counting as evidence. 2 hours is the ceiling every
// other persisted signal here uses; the point is that an update that stopped being written is
// not a claim about the platform's current state (see the MAX-LAST-KNOWN-GOOD note below).
const SIGNAL_FRESHNESS_MS = 2 * 60 * 60 * 1000;

// Get the latest release from config.json (for timer anchoring when platform is offline)
function getLatestRelease() {
  if (!CONFIG || !CONFIG.releases || CONFIG.releases.length === 0) return null;

  const latest = CONFIG.releases[CONFIG.releases.length - 1];
  if (!latest || !latest.timestamp) return null;

  const releaseTime = new Date(latest.timestamp).getTime();
  if (isNaN(releaseTime)) return null;

  return latest;
}

// Check if the latest release is recent enough to show "deploying" messaging (vs generic offline)
function isReleaseRecent(release) {
  if (!release || !release.timestamp) return false;
  const releaseTime = new Date(release.timestamp).getTime();
  if (isNaN(releaseTime)) return false;
  return (Date.now() - releaseTime) <= RELEASE_RECENCY_MS;
}

// Render the recent updates timeline in the updating modal
function renderUpdatesTimeline() {
  const container = document.getElementById('recentUpdatesTimeline');
  const entriesEl = document.getElementById('timelineEntries');
  if (!container || !entriesEl) return;

  const releases = CONFIG && CONFIG.releases ? CONFIG.releases : [];
  if (releases.length === 0) {
    container.classList.add('hidden');
    return;
  }

  // Show most recent 5 releases, newest first
  const recent = releases.slice(-5).reverse();

  // The newest entry can be an update that is still rolling out, so "current" has to mean the
  // newest entry that is actually LIVE rather than simply index 0. Anything recorded after it is
  // in flight and is called out as such below.
  let currentVersion = null;
  for (let i = 0; i < recent.length; i++) {
    if (getReleaseStatus(recent[i]) === 'deployed') { currentVersion = recent[i].version; break; }
  }

  entriesEl.innerHTML = '';
  recent.forEach((release) => {
    const status = getReleaseStatus(release);
    const entry = document.createElement('div');
    entry.className = 'timeline-entry'
      + (release.version === currentVersion ? ' current' : '')
      + (status === 'deploying' ? ' deploying' : '');

    const dot = document.createElement('div');
    dot.className = 'timeline-dot';

    const body = document.createElement('div');
    body.className = 'timeline-body';

    const version = document.createElement('div');
    version.className = 'timeline-version';
    version.textContent = release.version || '';

    const title = document.createElement('div');
    title.className = 'timeline-title';
    title.textContent = release.title || '';
    title.title = release.title || '';

    const time = document.createElement('div');
    time.className = 'timeline-time';
    time.textContent = formatReleaseTime(release.timestamp);
    if (status === 'deploying') {
      time.textContent += ' · deploying now';
    } else if (status === 'failed') {
      time.textContent += ' · did not deploy';
    }

    body.appendChild(version);
    body.appendChild(title);
    body.appendChild(time);
    entry.appendChild(dot);
    entry.appendChild(body);
    entriesEl.appendChild(entry);
  });

  container.classList.remove('hidden');
}

// Update the "Last confirmed online" line in the offline-detection overlay.
//
// FIXED 2026-08-28: this previously read ONLY HEALTH_STATUS.lastOnlineAt (the independent
// GitHub-Actions health-check's own timestamp), completely bypassing the anchor-selection logic
// showConnectionFailure() already computes (the MORE RECENT of that external signal and this
// browser's own last successful checkTunnelHealth() poll -- see the "LAST-CONFIRMED-ONLINE ANCHOR
// FIX" comment above persistLastLocalSuccess()). The elapsed-timer countdown was correctly using
// the tighter/more-recent anchor via updatingStartTime, but this text line kept displaying the
// external check's own (potentially hours-stale, see the cron-cadence note in
// battle-buddy-games/Status's health-check.yml) timestamp regardless -- so a user could see an
// accurate elapsed timer right next to a wildly inflated "Last confirmed online: 5h ago" label,
// even when the platform had actually only been down for seconds. This is what produced the
// reported "Platform Offline -- Last confirmed online: 5h ago" while the platform was already back
// up: HEALTH_STATUS.lastOnlineAt was stale because the external check's real cadence lagged its
// declared 15-minute cron by hours, and this function had no fallback to a fresher local signal.
//
// Fix: prefer updatingStartTime (the anchor showConnectionFailure() already resolved to whichever
// signal is more recent) whenever the overlay is actively showing a failure; only fall back to the
// raw HEALTH_STATUS.lastOnlineAt when no anchor has been established yet (e.g. this function is
// called before any failure has ever been detected in this session).
function updateLastConfirmedOnlineDisplay() {
  const el = document.getElementById('lastConfirmedOnline');
  if (!el) return;

  // Same resolver showConnectionFailure() anchors the elapsed timer to, so this line and the
  // timer can never disagree -- and neither can quote a source that has stopped being produced
  // (2026-12-13: a raw HEALTH_STATUS.lastOnlineAt fallback here is what printed "Oct 27").
  const anchorMs = (connectionFailureDetected && updatingStartTime) ? updatingStartTime : null;
  const displayMs = anchorMs || resolveLastKnownOnline().at;

  if (!isNaN(displayMs) && displayMs) {
    el.textContent = 'Last confirmed online: ' + formatReleaseTime(displayMs);
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

// Format release timestamp for timeline display
function formatReleaseTime(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return '';

  const now = Date.now();
  const diff = now - date.getTime();

  if (diff < 60000) return 'Just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  if (diff < 172800000) return 'Yesterday';

  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Persist failure detection time to localStorage so the timer survives page refreshes
function persistFailureTime(timestamp, tunnelAddress) {
  try {
    localStorage.setItem(LS_FAILURE_DETECTED_AT, String(timestamp));
    if (tunnelAddress) localStorage.setItem(LS_FAILURE_TUNNEL, tunnelAddress);
  } catch (e) {
    // localStorage unavailable (private browsing, etc.)
  }
}

// Read persisted failure time from localStorage
function getPersistedFailureTime() {
  try {
    const raw = localStorage.getItem(LS_FAILURE_DETECTED_AT);
    if (!raw) return null;
    const ts = Number(raw);
    if (isNaN(ts) || ts <= 0) return null;
    // Ignore stale persisted failures older than 2 hours
    if (Date.now() - ts > 2 * 60 * 60 * 1000) {
      clearPersistedFailure();
      return null;
    }
    return ts;
  } catch (e) {
    return null;
  }
}

// Clear persisted failure state (called when platform comes back online)
function clearPersistedFailure() {
  try {
    localStorage.removeItem(LS_FAILURE_DETECTED_AT);
    localStorage.removeItem(LS_FAILURE_TUNNEL);
  } catch (e) {
    // Ignore
  }
}

// LAST-CONFIRMED-ONLINE ANCHOR FIX (2026-07-29): record every time THIS BROWSER's own
// checkTunnelHealth() poll succeeds. showConnectionFailure() previously anchored the
// "offline for X" elapsed timer EXCLUSIVELY to HEALTH_STATUS.lastOnlineAt -- the completion
// time of the most recent SUCCESSFUL run of the external battle-buddy-games/Status repo's
// health-check.yml workflow. That workflow's cron is declared as */15 minutes but GitHub
// Actions does not guarantee schedule-trigger cadence for a low-traffic repo; confirmed
// observed cadence on 2026-07-28/29 was 1-3+ hours between successful runs (root-caused
// alongside a real, still-ongoing platform.core.exe crash-loop -- see
// docs/living-docs/findings/platform-offline-45min-false-report-devops-engineer-2026-07-29.md).
// That gap alone can make lastOnlineAt read 45+ minutes stale even when the platform was only
// actually unreachable for seconds. This browser's own 30s heartbeat (checkTunnelHealth(),
// unaffected by the external check's cadence) is almost always a MUCH tighter, more recent
// "last known good" signal whenever this tab has been open for a while before a failure is
// detected -- showConnectionFailure() below now anchors to whichever of the two signals is
// more recent, not the external one unconditionally.
function persistLastLocalSuccess(timestamp) {
  lastSessionSuccessAt = timestamp;
  try {
    localStorage.setItem(LS_LAST_LOCAL_SUCCESS_AT, String(timestamp));
  } catch (e) {
    // localStorage unavailable (private browsing, etc.)
  }
}

function getPersistedLastLocalSuccess() {
  try {
    const raw = localStorage.getItem(LS_LAST_LOCAL_SUCCESS_AT);
    if (!raw) return null;
    const ts = Number(raw);
    if (isNaN(ts) || ts <= 0) return null;
    // Ignore stale entries older than 2 hours (matches getPersistedFailureTime's own ceiling) --
    // a signal that old is no longer meaningfully "more recent" than any real external check.
    if (Date.now() - ts > 2 * 60 * 60 * 1000) return null;
    return ts;
  } catch (e) {
    return null;
  }
}

// The independent health signal, but ONLY while the thing that produces it is still running.
//
// MAX-LAST-KNOWN-GOOD (2026-12-13). health-status.json's lastOnlineAt comes from the
// battle-buddy-games/Status repo's health-check.yml run history (see loadHealthStatus()). GitHub
// disables scheduled workflows in an inactive repository, and that is exactly what happened: the
// last run was 2026-10-27, so lastOnlineAt was frozen 47 days in the past and every offline modal
// reported "Last confirmed online: Oct 27" with a 67843-minute elapsed counter -- on a platform
// that had been serving a deploy an hour earlier. A stale producer is not evidence about the
// platform at all, so the freshness of the CHECK (lastCheckedAt) -- not the age of the success
// timestamp -- is what decides whether this source may be used.
function getFreshHealthStatusOnlineAt() {
  if (!HEALTH_STATUS || !HEALTH_STATUS.lastOnlineAt || !HEALTH_STATUS.lastCheckedAt) return NaN;
  const checkedAt = new Date(HEALTH_STATUS.lastCheckedAt).getTime();
  if (isNaN(checkedAt) || Date.now() - checkedAt > SIGNAL_FRESHNESS_MS) return NaN;
  const onlineAt = new Date(HEALTH_STATUS.lastOnlineAt).getTime();
  return isNaN(onlineAt) ? NaN : onlineAt;
}

// The most recent release config.json records as DEPLOYED. A successful deployment is proof the
// platform was serving at that moment, which makes it a hard lower bound on "last known good" --
// exactly what is needed when no health signal is fresh (fresh page load during an outage).
function getNewestDeployedReleaseAt() {
  const releases = CONFIG && CONFIG.releases ? CONFIG.releases : [];
  for (let i = releases.length - 1; i >= 0; i--) {
    const release = releases[i];
    if (!release || !release.timestamp || getReleaseStatus(release) !== 'deployed') continue;
    const at = new Date(release.timestamp).getTime();
    if (!isNaN(at)) return at;
  }
  return NaN;
}

// Resolve the best available "last known good" moment: the MOST RECENT of every signal that is
// still valid. Each candidate is a lower bound, so the newest one is never less accurate than the
// others -- and an implausibly old one simply loses instead of being displayed.
function resolveLastKnownOnline() {
  const candidates = [];
  if (lastSessionSuccessAt) {
    candidates.push({ at: lastSessionSuccessAt, source: "this tab's own last successful health check" });
  }
  const persisted = getPersistedLastLocalSuccess();
  if (persisted) {
    candidates.push({ at: persisted, source: "this browser's last successful health check" });
  }
  const healthStatus = getFreshHealthStatusOnlineAt();
  if (!isNaN(healthStatus)) {
    candidates.push({ at: healthStatus, source: 'health-status.json' });
  }
  const deployedAt = getNewestDeployedReleaseAt();
  if (!isNaN(deployedAt)) {
    candidates.push({ at: deployedAt, source: 'the most recent successful deployment' });
  }
  if (candidates.length === 0) return { at: NaN, source: null };
  candidates.sort((a, b) => b.at - a.at);
  return candidates[0];
}

// Health check for tunnel address using /api/HealthCheck/system (like gateway.js)
async function checkTunnelHealth(address) {
  if (!address) return false;

  const cleanBaseUrl = address.replace(/\/$/, '');
  const healthUrl = `${cleanBaseUrl}/api/HealthCheck/system`;

  // No console.error suppression here. It used to replace console.error for the duration of the
  // request and restore it in `finally`, which is wrong whenever two checks overlap: the second
  // captured the first's wrapper and the first restored the real logger, so the second then
  // reinstalled a dead filter permanently -- silently dropping later errors. It also suppressed
  // unrelated errors for as long as any check was in flight, and bought nothing: the catch below
  // already fails silently, and the browser logs a failed fetch itself regardless.
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

    const response = await fetch(healthUrl, {
      method: 'GET',
      headers: { 'Accept': 'application/json, text/plain, */*' },
      signal: controller.signal,
      mode: 'cors'
    });

    clearTimeout(timeoutId);
    return response.ok;
  } catch (e) {
    // Network error, timeout, or abort
    return false;
  }
}

// Get the current updating stage based on elapsed time
function getUpdatingStage(elapsed) {
  let stage = UPDATING_STAGES[0];
  for (let i = UPDATING_STAGES.length - 1; i >= 0; i--) {
    if (elapsed >= UPDATING_STAGES[i].threshold) {
      stage = UPDATING_STAGES[i];
      break;
    }
  }
  return stage;
}

// Format seconds as M:SS, switching to H:MM above an hour. The minute counter used to run
// unbounded, so a bad anchor rendered as the 67843:31 seen on 2026-12-13; that anchor is fixed
// above, and this keeps a genuinely long outage readable rather than a wall of minutes.
function formatCountdown(seconds) {
  if (seconds < 0) seconds = 0;
  const s = seconds % 60;
  const m = Math.floor(seconds / 60) % 60;
  const h = Math.floor(seconds / 3600);
  if (h > 0) return `${h}h ${m.toString().padStart(2, '0')}m`;
  return `${Math.floor(seconds / 60)}:${s.toString().padStart(2, '0')}`;
}

// Get the current stage index (0-5) based on elapsed time
function getUpdatingStageIndex(elapsed) {
  for (let i = UPDATING_STAGES.length - 1; i >= 0; i--) {
    if (elapsed >= UPDATING_STAGES[i].threshold) return i;
  }
  return 0;
}

// Update the staged updating UI (called every second by the timer)
function updateUpdatingUI() {
  if (!connectionFailureDetected) return;

  updatingElapsedSeconds++;
  const stageIndex = getUpdatingStageIndex(updatingElapsedSeconds);
  const stage = UPDATING_STAGES[stageIndex];

  const titleEl = document.getElementById('connectionFailureTitle');
  const messageEl = document.getElementById('connectionFailureMessage');
  const timeEl = document.getElementById('updatingTimeRemaining');
  const extraMsg = document.getElementById('updatingExtraMessage');
  const contentEl = document.querySelector('.updating-content');

  if (titleEl) titleEl.textContent = stage.label;

  // Update elapsed time in spinner (count UP)
  if (timeEl) timeEl.textContent = formatCountdown(updatingElapsedSeconds);
  updateLastConfirmedOnlineDisplay();

  // Update bar segments - mark completed and active
  const segments = document.querySelectorAll('.updating-steps-bar .bar-segment');
  const activeBarIndex = stage.barIndex;
  segments.forEach((seg, i) => {
    seg.classList.remove('active', 'completed');
    if (i < activeBarIndex) seg.classList.add('completed');
    else if (i === activeBarIndex) seg.classList.add('active');
  });

  // Update state classes
  if (contentEl) {
    contentEl.classList.remove('state-warning', 'state-offline');
    if (stage.state === 'warning') contentEl.classList.add('state-warning');
    if (stage.state === 'offline') contentEl.classList.add('state-offline');
  }

  // Update subtitle message
  if (messageEl) {
    if (stage.state === 'updating') {
      if (detectedRelease && isReleaseRecent(detectedRelease)) {
        const releaseLabel = detectedRelease.version || '';
        const releaseDesc = detectedRelease.title || '';
        messageEl.innerHTML = 'Deploying update' + (releaseLabel ? ' <strong>' + escapeHtml(releaseLabel) + '</strong>' : '')
          + (releaseDesc ? ' &mdash; ' + escapeHtml(releaseDesc) : '') + '. Please wait...';
      } else {
        messageEl.textContent = 'An update may be in progress. Retrying automatically...';
      }
    } else if (stage.state === 'warning') {
      messageEl.textContent = 'This is taking longer than expected.';
    } else if (stage.state === 'offline') {
      messageEl.textContent = 'The platform could not be reached.';
    }
  }

  // Show extra message for warning and offline states
  const platformNotice = 'The platform is hosted on powerful game servers and is not available at all times, '
    + 'however we aim to provide regular coverage most days. If you need better uptime let us know. '
    + 'Please check back soon or <a href="https://discord.gg/vMvjHWcR3k" target="_blank" rel="noopener">share feedback with us</a>.';

  if (extraMsg) {
    if (stage.state === 'warning' || stage.state === 'offline') {
      extraMsg.innerHTML = platformNotice;
      extraMsg.classList.remove('hidden');
      extraMsg.classList.toggle('offline', stage.state === 'offline');
    } else {
      extraMsg.classList.add('hidden');
    }
  }
}

// Poll config.json and check tunnel health for cloud service
// Note: This no longer updates the UI directly - the staged timer handles all UI updates
async function pollConfigAndHealth() {
  try {
    // Reload config
    const response = await fetch('./config.json?t=' + Date.now());
    if (!response.ok) {
      console.log('Failed to reload config');
      return false;
    }

    const newConfig = await response.json();
    CONFIG = newConfig;

    // Re-check for release info (may appear or change after config.json is updated mid-wait).
    // This is cosmetic messaging only ("Deploying update X") -- it does NOT re-anchor the
    // elapsed timer here. The timer only re-anchors when showConnectionFailure() itself runs
    // again (e.g. on a manual retry or a fresh page load) -- see that function's own doc comment
    // for the current anchor-selection logic (whichever of HEALTH_STATUS.lastOnlineAt or this
    // browser's own last local success is more recent).
    if (connectionFailureDetected) {
      const latestRelease = getLatestRelease();
      if (latestRelease && latestRelease.timestamp &&
          (!detectedRelease || latestRelease.version !== detectedRelease.version)) {
        detectedRelease = latestRelease;
        console.log('[Portal] New release detected during polling:', detectedRelease.version);
        renderUpdatesTimeline();
      }

      // Refresh the independent health signal too, so "Last confirmed online" stays current
      // if it was unavailable at the moment the failure was first detected.
      await loadHealthStatus();
      updateLastConfirmedOnlineDisplay();
    }

    const cloudTunnel = getTunnelForPreferredEnvironment() || newConfig.cloudflareTunnels?.find(t => t.name === 'cloud');

    if (!cloudTunnel || !cloudTunnel.address) {
      console.log('No cloud tunnel in config');
      return false;
    }

    const newAddress = cloudTunnel.address.replace(/\/$/, '');

    // If address changed, check health of the new address
    if (newAddress !== currentTunnelAddress && newAddress !== tunnelBaseUrl) {
      console.log(`New cloud tunnel address found: ${newAddress}`);

      const isHealthy = await checkTunnelHealth(newAddress);

      if (isHealthy) {
        console.log(`New cloud tunnel address is healthy: ${newAddress}`);

        if (connectionFailureDetected) {
          console.log('Auto-retrying with new healthy address');
          stopPolling();
          stopUpdatingTimer();
          refreshToNewAddress(newAddress);
          return true;
        } else {
          showToast('New Tunnel Found', 'A new tunnel address has been detected and is ready.', 'success');
          startCountdown(newAddress);
          return true;
        }
      } else {
        console.log(`New cloud tunnel address is not healthy yet: ${newAddress}`);
        return false;
      }
    } else if (newAddress === tunnelBaseUrl) {
      // Same address - check if it's now healthy
      const isHealthy = await checkTunnelHealth(newAddress);
      if (isHealthy && connectionFailureDetected) {
        console.log('Current tunnel address is now healthy - retrying');
        stopPolling();
        stopUpdatingTimer();
        retryConnection();
        return true;
      }
    }

    return false;
  } catch (error) {
    console.error('Error polling config:', error);
    return false;
  }
}

// Start polling specifically for cloud address (used when connection fails)
function startPollingForCloudAddress() {
  if (pollingInterval) return; // Already polling

  console.log('Starting cloud address polling...');

  // Poll every 10 seconds - the staged timer handles UI so no flickering
  pollingInterval = setInterval(async () => {
    const foundHealthy = await pollConfigAndHealth();
    if (foundHealthy) {
      stopPolling();
    }
  }, 10000);

  // Also poll immediately
  pollConfigAndHealth();
}

// Stop polling
function stopPolling() {
  if (pollingInterval) {
    clearInterval(pollingInterval);
    pollingInterval = null;
  }
}

// =====================================================================
// PERIODIC HEALTH CHECK SYSTEM (ported from gateway.js)
// Proactively detects outages and config.json tunnel address changes
// =====================================================================

// Perform a periodic health check: reload config.json and check tunnel health
async function performPeriodicHealthCheck() {
  // Don't run health checks if we're already in failure/recovery mode
  if (connectionFailureDetected) return;

  // Don't run if tunnel isn't loaded yet
  if (!tunnelBaseUrl) return;

  try {
    // 1. Reload config.json to detect tunnel address changes
    const response = await fetch('./config.json?t=' + Date.now());
    if (!response.ok) {
      console.log('[Health Check] Failed to reload config.json');
      return;
    }

    const newConfig = await response.json();
    CONFIG = newConfig;

    const cloudTunnel = getTunnelForPreferredEnvironment() || newConfig.cloudflareTunnels?.find(t => t.name === 'cloud');
    if (!cloudTunnel || !cloudTunnel.address) {
      console.log('[Health Check] No cloud tunnel in config');
      return;
    }

    const newAddress = cloudTunnel.address.replace(/\/$/, '');

    // 2. Check if tunnel address changed in config.json
    if (newAddress !== tunnelBaseUrl) {
      console.log(`[Health Check] Tunnel address changed: ${tunnelBaseUrl} -> ${newAddress}`);

      // Verify the new address is healthy before switching
      const isHealthy = await checkTunnelHealth(newAddress);
      if (isHealthy) {
        console.log('[Health Check] New tunnel address is healthy, starting countdown');
        persistLastLocalSuccess(Date.now());
        showToast('Tunnel Address Changed', 'A new tunnel address has been detected. Switching...', 'info');
        startCountdown(newAddress);
      } else {
        console.log('[Health Check] New tunnel address not healthy yet, will retry next cycle');
      }
      return;
    }

    // 3. Address hasn't changed - check health of current tunnel
    const isHealthy = await checkTunnelHealth(tunnelBaseUrl);
    if (!isHealthy) {
      console.log('[Health Check] Current tunnel is unhealthy');
      lastHealthyTunnelAddress = tunnelBaseUrl;
      showConnectionFailure('Platform Offline', 'The platform is currently offline — an update may be in progress. Searching for a new address...');
    } else {
      // Record this browser's own successful reachability check -- see the
      // LAST-CONFIRMED-ONLINE ANCHOR FIX doc comment on persistLastLocalSuccess() above.
      persistLastLocalSuccess(Date.now());
    }

  } catch (error) {
    console.warn('[Health Check] Error during periodic health check:', error);
  }
}

// Start periodic health checks
function startPeriodicHealthChecks() {
  stopPeriodicHealthChecks(); // Clear any existing interval

  console.log(`[Health Check] Starting periodic health checks every ${HEALTH_CHECK_INTERVAL_MS / 1000}s`);

  // Run first periodic health check after 10s (immediate check already happens in iframe.onload)
  setTimeout(() => {
    performPeriodicHealthCheck();
  }, 10000);

  // Then run periodically
  healthCheckInterval = setInterval(() => {
    performPeriodicHealthCheck();
  }, HEALTH_CHECK_INTERVAL_MS);
}

// Stop periodic health checks
function stopPeriodicHealthChecks() {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
}

// Stop the staged updating timer
function stopUpdatingTimer() {
  if (updatingTimerInterval) {
    clearInterval(updatingTimerInterval);
    updatingTimerInterval = null;
  }
}

// Show the staged "Platform Updating" overlay and start the countdown
function showConnectionFailure(title, message) {
  if (connectionFailureDetected) return; // Already showing
  if (typeof trackGatewayEvent === 'function') trackGatewayEvent('portal_tunnel_failed', { error: title });

  connectionFailureDetected = true;

  // Kept for the cosmetic "Deploying update X" message text only (see below) -- NOT used to
  // anchor the elapsed timer. Anchoring to the deploy timestamp was the bug: it made the "elapsed"
  // duration wrong whenever the platform had been running fine for a while since the last release
  // before actually going down.
  detectedRelease = getLatestRelease();

  // Determine timer start time -- "last confirmed online": the MOST RECENT valid signal wins.
  // Candidates, all lower bounds on "last known good":
  //   1. this tab's own last successful checkTunnelHealth() poll (no age ceiling -- it is the
  //      tightest signal available while a tab has been open and polling),
  //   2. this browser's last successful check from localStorage (2h ceiling),
  //   3. health-status.json, but only while its producer is still running (see
  //      getFreshHealthStatusOnlineAt -- a disabled workflow freezes it, which is what produced
  //      a 47-day-old anchor on 2026-12-13),
  //   4. the most recent release config.json records as deployed -- proof the platform was
  //      serving then, which is what saves a fresh page load during an outage.
  // Persisted failure time (2h ceiling) is the fallback when none of the above exists, and the
  // current time the last resort.
  const resolved = resolveLastKnownOnline();
  const lastOnlineAt = resolved.at;
  const lastOnlineSource = resolved.source;

  if (!isNaN(lastOnlineAt)) {
    updatingStartTime = lastOnlineAt;
    updatingElapsedSeconds = Math.max(0, Math.floor((Date.now() - lastOnlineAt) / 1000));
    persistFailureTime(lastOnlineAt, tunnelBaseUrl);
    console.log('[Portal] Timer anchored to ' + lastOnlineSource + ' (' + updatingElapsedSeconds + 's elapsed)');
  } else {
    // No health status available — check localStorage for persisted failure time
    const persisted = getPersistedFailureTime();
    if (persisted) {
      updatingStartTime = persisted;
      updatingElapsedSeconds = Math.max(0, Math.floor((Date.now() - persisted) / 1000));
      console.log('[Portal] Timer restored from persisted failure time (' + updatingElapsedSeconds + 's elapsed)');
    } else {
      // First detection — start fresh and persist
      updatingStartTime = Date.now();
      updatingElapsedSeconds = 0;
      persistFailureTime(updatingStartTime, tunnelBaseUrl);
      console.log('[Portal] No health status or persisted time — starting timer fresh');
    }
  }

  // Always hide the loading overlay when showing connection failure
  // This prevents "Loading platform..." from covering the updating modal
  // (e.g., when user refreshes during an update and the iframe never loads)
  const loadingOverlay = document.getElementById('loadingOverlay');
  if (loadingOverlay) loadingOverlay.classList.add('hidden');

  const overlay = document.getElementById('connectionFailureOverlay');
  const titleEl = document.getElementById('connectionFailureTitle');
  const messageEl = document.getElementById('connectionFailureMessage');
  const timeEl = document.getElementById('updatingTimeRemaining');
  const extraMsg = document.getElementById('updatingExtraMessage');
  const contentEl = document.querySelector('.updating-content');
  const retryNowBtn = document.getElementById('retryNowBtn');

  if (!overlay) return;

  // Determine initial stage from elapsed time
  const initialStage = getUpdatingStage(updatingElapsedSeconds);

  // Reset to appropriate state
  overlay.classList.remove('hidden');
  if (contentEl) {
    contentEl.classList.remove('state-warning', 'state-offline');
    if (initialStage.state === 'warning') contentEl.classList.add('state-warning');
    if (initialStage.state === 'offline') contentEl.classList.add('state-offline');
  }
  if (titleEl) titleEl.textContent = initialStage.label;
  if (messageEl) messageEl.textContent = 'An update may be in progress. Retrying automatically...';
  // Show elapsed time (count up)
  if (timeEl) timeEl.textContent = formatCountdown(updatingElapsedSeconds);
  if (extraMsg) { extraMsg.classList.add('hidden'); extraMsg.classList.remove('offline'); }
  updateLastConfirmedOnlineDisplay();

  // Set bar segments to match current elapsed position
  const activeBarIndex = initialStage.barIndex;
  document.querySelectorAll('.updating-steps-bar .bar-segment').forEach((seg, i) => {
    seg.classList.remove('active', 'completed');
    if (i < activeBarIndex) seg.classList.add('completed');
    else if (i === activeBarIndex) seg.classList.add('active');
  });

  // Update subtitle with release info if detected and recent
  if (detectedRelease && isReleaseRecent(detectedRelease)) {
    console.log('[Portal] Recent release detected:', detectedRelease);
    if (messageEl) {
      const releaseLabel = detectedRelease.version || '';
      const releaseDesc = detectedRelease.title || '';
      messageEl.innerHTML = 'Deploying update' + (releaseLabel ? ' <strong>' + escapeHtml(releaseLabel) + '</strong>' : '')
        + (releaseDesc ? ' &mdash; ' + escapeHtml(releaseDesc) : '') + '. Please wait...';
    }
  }

  // Populate recent updates timeline
  renderUpdatesTimeline();

  // Setup retry button
  if (retryNowBtn) {
    retryNowBtn.onclick = () => {
      retryConnection();
    };
  }

  // Start the 1-second UI update timer
  stopUpdatingTimer();
  updatingTimerInterval = setInterval(updateUpdatingUI, 1000);

  // Start background polling for healthy tunnel (every 10 seconds - no UI flickering)
  startPollingForCloudAddress();
}

// Retry connection
function retryConnection() {
  // Stop polling and updating timer
  stopPolling();
  stopUpdatingTimer();
  clearLoadingTimeout();

  // Hide failure overlay
  const overlay = document.getElementById('connectionFailureOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
  }

  // Reset flags and clear persisted failure state
  connectionFailureDetected = false;
  iframeLoadCompleted = false;
  loadingRetryCount = 0;
  clearPersistedFailure();

  // Show loading overlay
  const loadingOverlay = document.getElementById('loadingOverlay');
  if (loadingOverlay) {
    loadingOverlay.classList.remove('hidden');
  }

  // Reload the tunnel
  loadTunnel();
}

// Countdown timer for refresh
function startCountdown(newAddress) {
  stopPolling(); // Stop polling once we found a valid address
  currentTunnelAddress = newAddress;
  
  const overlay = document.getElementById('countdownOverlay');
  const secondsElement = document.getElementById('countdownSeconds');
  const pauseBtn = document.getElementById('pauseCountdownBtn');
  const refreshNowBtn = document.getElementById('refreshNowBtn');
  
  if (!overlay || !secondsElement) return;
  
  overlay.classList.remove('hidden');
  countdownSeconds = 10;
  isCountdownPaused = false;
  secondsElement.textContent = countdownSeconds;
  pauseBtn.textContent = 'Pause';
  
  // Clear any existing countdown
  if (countdownInterval) {
    clearInterval(countdownInterval);
  }
  
  // Setup pause button
  pauseBtn.onclick = () => {
    isCountdownPaused = !isCountdownPaused;
    pauseBtn.textContent = isCountdownPaused ? 'Resume' : 'Pause';
  };
  
  // Setup refresh now button
  refreshNowBtn.onclick = () => {
    refreshToNewAddress(newAddress);
  };
  
  // Start countdown
  countdownInterval = setInterval(() => {
    if (!isCountdownPaused) {
      countdownSeconds--;
      secondsElement.textContent = countdownSeconds;
      
      if (countdownSeconds <= 0) {
        clearInterval(countdownInterval);
        countdownInterval = null;
        refreshToNewAddress(newAddress);
      }
    }
  }, 1000);
}

// Both initial sign-in and recovery can hand off a one-time token. Scrub it
// after selecting the iframe destination so refresh/bookmarks cannot replay it.
function cleanPortalBookmarkUrl(returnUrl) {
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete('token');
  cleanUrl.searchParams.delete('returnUrl');
  cleanUrl.searchParams.delete('tunnelUrl');
  if (returnUrl && returnUrl !== '/') {
    cleanUrl.searchParams.set('subpage', returnUrl);
  } else {
    cleanUrl.searchParams.delete('subpage');
  }
  cleanUrl.hash = '';
  window.history.replaceState({ iframePath: returnUrl }, document.title, cleanUrl.toString());
}

// Refresh iframe to new address while preserving subpage
function refreshToNewAddress(newAddress) {
  // Hide connection failure overlay if showing
  const failureOverlay = document.getElementById('connectionFailureOverlay');
  if (failureOverlay) {
    failureOverlay.classList.add('hidden');
  }

  // Hide countdown overlay if showing
  const countdownOverlay = document.getElementById('countdownOverlay');
  if (countdownOverlay) {
    countdownOverlay.classList.add('hidden');
  }

  // Stop polling and updating timer
  stopPolling();
  stopUpdatingTimer();

  // Reset connection failure flag and clear persisted state
  connectionFailureDetected = false;
  clearPersistedFailure();

  // Get current subpage from URL
  const urlParams = new URLSearchParams(window.location.search);
  const subpagePath = urlParams.get('subpage') || urlParams.get('returnUrl') || '/';
  // claimSignInTokenOnce: null if loadTunnel() (or an earlier call to this same
  // function) already consumed this token this page load -- see the guard's own
  // doc comment above for why this must never resubmit the same token twice.
  const token = claimSignInTokenOnce(urlParams.get('token'));

  // Update tunnel base URL
  tunnelBaseUrl = newAddress;
  currentTunnelAddress = newAddress;

  // Build new URL
  const iframe = document.getElementById('tunnelFrame');
  let targetUrl;

  if (token) {
    // Use /auth/signin-token for one-time tokens from OAuth flow
    const authUrl = new URL(`${tunnelBaseUrl}/auth/signin-token`);
    authUrl.searchParams.set('token', token);
    authUrl.searchParams.set('returnUrl', subpagePath);
    targetUrl = authUrl.toString();
  } else {
    targetUrl = `${tunnelBaseUrl}${subpagePath}`;
  }
  
  // Reset load state flags
  iframeLoadCompleted = false;
  loadingRetryCount = 0;
  clearLoadingTimeout();

  // Reload iframe
  iframe.src = targetUrl;
  currentIframePath = subpagePath;
  cleanPortalBookmarkUrl(subpagePath);

  // Start loading timeout for the new address
  startLoadingTimeout();

  showToast('New Address Found', 'Connecting to new cloud address...', 'success');

  // Show loading overlay
  const loadingOverlay = document.getElementById('loadingOverlay');
  if (loadingOverlay) {
    loadingOverlay.classList.remove('hidden');
  }
}

function updateUrlFromIframe() {
  // Skip if we're currently updating to prevent loops
  if (isUpdatingUrl) {
    return;
  }
  
  try {
    const iframe = document.getElementById('tunnelFrame');
    if (!iframe || !iframe.contentWindow) {
      console.log('updateUrlFromIframe: iframe not available');
      return;
    }

    // Try to get iframe location (may fail due to cross-origin restrictions)
    let iframePath = '/';
    let pathSource = 'unknown';
    
    // Always try direct location access first (even if previously marked as cross-origin)
    // Sometimes cross-origin restrictions can be inconsistent
    try {
      // This will throw if cross-origin
      const iframeLocation = iframe.contentWindow.location;
      iframePath = iframeLocation.pathname + iframeLocation.search + iframeLocation.hash;
      pathSource = 'direct-access';
      
      // Reset cross-origin flag if we successfully accessed it
      if (isIframeCrossOrigin) {
        console.log('Successfully accessed iframe location (no longer cross-origin)');
        isIframeCrossOrigin = false;
      }
      
      // Check if iframe navigated to gateway.html
      if (iframePath.includes('gateway.html') || iframeLocation.href.includes('gateway.html')) {
        // Preserve URL params (e.g. ?link=google&returnUrl=...) when redirecting
        const gatewaySearch = iframeLocation.search || '';
        console.log('Iframe navigated to gateway.html, redirecting whole page' + (gatewaySearch ? ' with params: ' + gatewaySearch : ''));
        redirectToGatewayWithLoopGuard(gatewaySearch);
        return;
      }
    } catch (e) {
      // Cross-origin restriction - can't access iframe location directly
      // Mark as cross-origin to avoid future attempts
      const wasCrossOrigin = isIframeCrossOrigin;
      isIframeCrossOrigin = true;
      // Only log once to reduce console noise
      if (!wasCrossOrigin) {
        console.log('Cannot access iframe location (cross-origin):', e.message);
        console.log('Note: For SPAs with client-side routing, URL updates require postMessage from iframe content');
      }
    }
    
    // If cross-origin or direct access failed, try fallback methods
    if (isIframeCrossOrigin || pathSource === 'unknown') {
      // For cross-origin SPAs that send postMessages, src-attribute is unreliable
      // Once we've received postMessages, ignore src-attribute entirely for cross-origin iframes
      if (isIframeCrossOrigin && hasReceivedPostMessage) {
        // This is a cross-origin SPA that uses postMessage - src-attribute will always be wrong
        // For SPAs, the src stays at the base URL even when client-side routing changes the route
        console.log('Ignoring src-attribute update (cross-origin SPA uses postMessage)');
        return;
      }
      
      // Check if we recently received a postMessage update - if so, prioritize it over src-attribute
      const timeSincePostMessage = Date.now() - lastPostMessageTime;
      if (lastPostMessagePath !== null && timeSincePostMessage < POSTMESSAGE_PRIORITY_MS) {
        // Recent postMessage update - don't override with src-attribute
        console.log(`Ignoring src-attribute update (postMessage took priority ${timeSincePostMessage}ms ago): ${lastPostMessagePath}`);
        return;
      }
      
      try {
        const iframeSrc = iframe.src;
        if (iframeSrc) {
          const extractedPath = extractPathFromUrl(iframeSrc);
          pathSource = 'src-attribute';
          if (extractedPath && extractedPath !== currentIframePath) {
            // Only use src-attribute if it matches the last postMessage path or if no recent postMessage
            if (lastPostMessagePath === null || extractedPath === lastPostMessagePath || timeSincePostMessage >= POSTMESSAGE_PRIORITY_MS) {
              iframePath = extractedPath;
              // Continue to update URL below
            } else {
              // src-attribute conflicts with recent postMessage - trust postMessage
              console.log(`Ignoring src-attribute update (conflicts with postMessage): ${extractedPath} vs ${lastPostMessagePath}`);
              return;
            }
          } else {
            // For cross-origin SPAs, src doesn't change, so we can't detect URL changes this way
            // Return early - we'll rely on postMessage or other methods
            return;
          }
        } else {
          return;
        }
      } catch (srcError) {
        console.log('Could not extract path from iframe src:', srcError);
        return;
      }
    }

    // A known failure route is not a destination -- see framedFailureRoute's own comment.
    if (framedFailureRoute && pathnameOf(iframePath) === framedFailureRoute) {
      return;
    }

    // Update parent URL if path changed - use query parameter instead of hash
    // Only update if there's an actual meaningful change
    if (iframePath !== currentIframePath) {
      console.log(`URL change detected (source: ${pathSource}): ${currentIframePath} -> ${iframePath}`);
      currentIframePath = iframePath;
      updateParentUrl(iframePath, true);
    }
  } catch (error) {
    console.error('Error updating URL from iframe:', error);
  }
}

// Start the loading timeout - auto-retries after LOADING_TIMEOUT_MS, shows error after max retries
function startLoadingTimeout() {
  clearLoadingTimeout();
  loadingTimeoutHandle = setTimeout(() => {
    if (iframeLoadCompleted || connectionFailureDetected) return;

    if (loadingRetryCount < LOADING_MAX_RETRIES) {
      loadingRetryCount++;
      console.log(`[Portal] Loading timeout (${LOADING_TIMEOUT_MS / 1000}s) - auto-retry #${loadingRetryCount}`);

      // The original src may contain an already-consumed one-time sign-in token.
      // Retry the requested page with the session cookie, never the handoff URL.
      const iframe = document.getElementById('tunnelFrame');
      if (iframe && iframe.src && tunnelBaseUrl) {
        const requestedPath = new URL(window.location.href).searchParams.get('subpage') || '/';
        iframeLoadCompleted = false;
        // Do not insert about:blank: its load event would cancel the watchdog
        // and hide the overlay before the actual platform request completes.
        iframe.src = `${tunnelBaseUrl}${requestedPath}`;
        currentIframePath = requestedPath;
        startLoadingTimeout();
      } else {
        showLoadingError('no-tunnel');
      }
    } else {
      // Max retries exhausted - show error with manual retry button
      console.log('[Portal] Loading timeout after retry - showing error');
      showLoadingError('timeout');
    }
  }, LOADING_TIMEOUT_MS);
}

// Clear the loading timeout
function clearLoadingTimeout() {
  if (loadingTimeoutHandle) {
    clearTimeout(loadingTimeoutHandle);
    loadingTimeoutHandle = null;
  }
}

// The path the person actually asked for, as recorded in the portal's own URL. Used as the
// recovery target when a failure page cannot tell us the path it failed to render.
function requestedSubpagePath() {
  try {
    return new URL(window.location.href).searchParams.get('subpage') || '/';
  } catch (e) {
    return '/';
  }
}

// Path portion only. The URL tracker reports path+search+hash while the failure signal reports
// path+search, so comparisons must not depend on which one produced the value.
function pathnameOf(value) {
  if (!value) return '';
  return String(value).split('?')[0].split('#')[0];
}

// ---- Consumer-side "how do I open this link" chooser --------------------------------
//
// The browser-vs-desktop decision belongs to whoever RECEIVED the link, not whoever built it, so it
// is offered here on the landing surface instead of in the platform's share panel. This page is a
// static GitHub Pages document with no server, so it composes the buddy:// link itself and assigns
// it to window.location.href on the visitor's click -- exactly the direct-navigation technique
// Views/ProtocolLaunch/Launch.cshtml uses. Routing through /protocol/launch instead would be wrong
// twice over: that controller is [Authorize] [StudioMemberOnly] (community and anonymous readers
// would get a 403), and a static page does not need a server round-trip to open a custom scheme.

let consumerChooserDismissed = false;

// Buddy Desktop tags every request with a "BuddyDesktop/<version>" User-Agent token
// (Tools/buddy-desktop/main.js sets app.userAgentFallback, which also covers navigateTo's loadURL),
// and PortalAccessLockMiddleware keys off that same token. Inside the
// desktop app an "open in desktop" hand-off is meaningless, so the whole chooser stays hidden.
// Substring test deliberately identical to platform.service.cloud/wwwroot/js/portal-lock.js.
function isRunningInsideBuddyDesktop() {
  return navigator.userAgent.indexOf('BuddyDesktop') !== -1;
}

// The path to hand off. Mirrors the subpage / returnUrl / '/' precedence the rest of this file uses
// (see refreshToNewAddress), then reduces the result to a PATH ONLY:
//
//   - The arg validator on the desktop side rejects any '?', '#', or '\' anywhere, and a '//'
//     prefix, because those would let the link choose the resulting page's query, fragment, or
//     origin. Sending one anyway would be a silent no-op for the visitor, so query and fragment are
//     stripped here -- they still land on the right page, just without its tab state.
//   - The value is only ever PREFIXED onto the resolved tunnel base (never resolved against it), so
//     a subpage of "//evil.com" stays a path, never a host. This is the same property the shell
//     already relies on for every other subpage use.
function consumerSubpagePath() {
  let raw;
  try {
    const params = new URLSearchParams(window.location.search);
    raw = params.get('subpage') || params.get('returnUrl') || '/';
  } catch (e) {
    raw = '/';
  }
  const pathOnly = String(raw).split('?')[0].split('#')[0];
  if (!pathOnly || pathOnly.charAt(0) !== '/' || pathOnly.indexOf('//') === 0
      || pathOnly.indexOf('\\') !== -1) {
    return '/';
  }
  return pathOnly;
}

// Point the framed platform at a path, keeping the shell's own ?subpage= in sync so the address
// stays bookmarkable. Uses the same prefix-only composition as the rest of this file -- never
// new URL(path, tunnelBaseUrl), which would let "//host" resolve to a foreign origin.
function navigateConsumerFrameTo(path) {
  const iframe = document.getElementById('tunnelFrame');
  if (!iframe || !tunnelBaseUrl) return;
  iframe.src = tunnelBaseUrl + path;
  currentIframePath = path;
  updateParentUrl(path, true);
}

function wireConsumerChooser() {
  const chooser = document.getElementById('consumerChooser');
  if (!chooser) return;

  const desktopBtn = document.getElementById('consumerDesktopBtn');
  const dismissBtn = document.getElementById('consumerDismissBtn');
  const note = document.getElementById('consumerChooserNote');
  const fallback = document.getElementById('consumerChooserFallback');
  const downloadsLink = document.getElementById('consumerDownloadsLink');

  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => {
      consumerChooserDismissed = true;
      chooser.hidden = true;
    });
  }

  if (desktopBtn) {
    desktopBtn.addEventListener('click', () => {
      const deepLink = 'buddy://open?tool=portal&arg=' + encodeURIComponent(consumerSubpagePath());
      // Fire-and-forget. If no handler is registered -- Buddy Desktop not installed, or an older
      // build that predates this contract and ignores tool=portal -- the browser does nothing and
      // no error reaches us, so there is no failure branch to write here. The persistent fallback
      // text below is the only recovery affordance, mirroring the "Don't have Buddy?" link in
      // Views/ProtocolLaunch/Launch.cshtml.
      window.location.href = deepLink;
      if (note) note.hidden = true;
      if (fallback) fallback.hidden = false;
      desktopBtn.disabled = true;
    });
  }

  if (downloadsLink) {
    downloadsLink.addEventListener('click', (event) => {
      event.preventDefault();
      navigateConsumerFrameTo('/Dashboard/Index/Projects?tab=downloads');
    });
  }
}

// Reveal the chooser unless the visitor is already in the desktop app or has dismissed it. The
// chooser is position:fixed, so the shell's ?subpage= sync needs no repositioning of it.
function setupConsumerChooser() {
  const chooser = document.getElementById('consumerChooser');
  if (!chooser) return;
  if (consumerChooserDismissed) return;
  if (isRunningInsideBuddyDesktop()) return;
  chooser.hidden = false;
}

// Show loading error with retry button (replaces the spinner).
// Built with DOM APIs (never innerHTML) so the requested path -- which comes from the portal's own
// query string and is therefore user-controlled -- cannot be interpreted as markup.
function showLoadingError(failureKind) {
  clearLoadingTimeout();

  const requestedPath = requestedSubpagePath();
  const kind = failureKind || 'timeout';

  // Always-on telemetry. A hung or unreachable load used to leave NO trace anywhere: the person
  // saw a spinner then a dead end, and the studio only found out if they said so. Matches the
  // posture of FramedGatewayLoaded / GatewayBounceDetected. The kind distinguishes a watchdog
  // timeout from a hard network/DNS failure from a missing configuration.
  reportPortalDiagnostic('PortalLoadFailed/' + kind,
    'Platform did not render in time after ' + LOADING_MAX_RETRIES + ' retry/retries | requestedPath=' + requestedPath);
  if (typeof sendFrontendErrors === 'function') {
    try { sendFrontendErrors(); } catch (e) { /* best-effort flush */ }
  }

  const overlay = document.getElementById('loadingOverlay');
  if (!overlay) return;

  while (overlay.firstChild) overlay.removeChild(overlay.firstChild);

  const wrapper = document.createElement('div');
  wrapper.className = 'error-message';

  const heading = document.createElement('h1');
  heading.textContent = "This page couldn't be loaded";

  const body = document.createElement('p');
  body.textContent = 'The platform did not respond in time. This is usually temporary -- it may ' +
    'have been updating, or your connection may have dropped.';

  const askedFor = document.createElement('p');
  askedFor.className = 'requested-path';
  askedFor.textContent = 'You asked for: ' + requestedPath;

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'retry-button';
  retryBtn.textContent = 'Try again';
  retryBtn.addEventListener('click', function () { retryRequestedPage(requestedPath); });

  wrapper.appendChild(heading);
  wrapper.appendChild(body);
  wrapper.appendChild(askedFor);
  wrapper.appendChild(retryBtn);
  overlay.appendChild(wrapper);
  overlay.classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Framed platform-failure recovery
// ---------------------------------------------------------------------------
// The platform volunteers a `portal-failure` message (js/portal-failure-signal.js) when a framed
// request renders one of its failure pages -- Error.cshtml (unhandled exception) or
// Identity/AccessDenied (Forbid). Without that signal the portal cannot tell a failure page from
// real content: a cross-origin frame that renders Error.cshtml still fires `load`, so the loading
// overlay is hidden and the failure route is published to the address bar as though it were the
// page the person asked for. That is how a volunteer ended up reading a bare error card floating
// over a hero image inside a frame they could not tell was a frame.
//
// The affordance this adds is TOP-LEVEL (the portal's own chrome) and deliberately does NOT cover
// the frame. The platform's own failure page is legible, and for a denial it carries the account
// information the portal cannot know; a second competing full-page message would be worse than the
// one good one. What the portal adds is the thing the frame cannot do reliably: retry the path the
// person actually requested, taken from the portal's own URL.
function hideFramedFailureBar() {
  const bar = document.getElementById('framedFailureBar');
  if (bar) bar.remove();
}

// Re-request a path inside the frame. Never replays a sign-in token: a retry is a plain page
// request against the session cookie, exactly like the loading watchdog's own retry.
function retryRequestedPage(preferredPath) {
  hideFramedFailureBar();

  const path = preferredPath || requestedSubpagePath();
  const iframe = document.getElementById('tunnelFrame');
  if (!iframe || !tunnelBaseUrl) {
    window.location.reload();
    return;
  }

  // The retry replaces the failure page with the page they wanted, so the failure route must stop
  // being suppressed once the frame navigates.
  framedFailureRoute = null;

  reportPortalDiagnostic('FramedFailureRetry', 'Retrying framed failure | path=' + path);

  const overlay = document.getElementById('loadingOverlay');
  if (overlay) {
    while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    const label = document.createElement('p');
    label.textContent = 'Loading platform...';
    overlay.appendChild(spinner);
    overlay.appendChild(label);
    overlay.classList.remove('hidden');
  }

  // Reset the watchdog so the retry gets a full budget.
  loadingRetryCount = 0;
  iframeLoadCompleted = false;
  iframe.src = tunnelBaseUrl + path;
  currentIframePath = path;
  startLoadingTimeout();
}

// Render the top-level recovery bar. Idempotent: a repeated failure message does not stack bars.
function showFramedFailureBar(data, intendedPath) {
  if (document.getElementById('framedFailureBar')) return;

  const container = document.querySelector('.iframe-container') || document.body;
  if (!container) return;

  const kind = (data && data.kind) || 'unknown';
  const retryPath = intendedPath || (data && data.attemptedPath) || requestedSubpagePath();

  const bar = document.createElement('div');
  bar.id = 'framedFailureBar';
  bar.className = 'framed-failure-bar';
  bar.setAttribute('role', 'alert');

  const text = document.createElement('span');
  text.className = 'framed-failure-text';
  // Kind-specific copy. A not-found is not a fault -- the status is 404 and the page simply is not
  // there -- so "couldn't be loaded" would be the same mislabel the 404 status itself avoids.
  const failureText = {
    'access-denied': "You don't have access to that page.",
    'not-found': "That page doesn't exist."
  };
  text.textContent = failureText[kind] || "That page couldn't be loaded.";

  const detail = document.createElement('code');
  detail.className = 'framed-failure-path';
  detail.textContent = retryPath;

  const actions = document.createElement('span');
  actions.className = 'framed-failure-actions';

  // No retry when the framed page stated a retry cannot succeed (Error.cshtml emits
  // data-retryable="false" for a 404 -- retrying a path that does not exist is a loop, not a
  // recovery), and none for a refusal, which would just re-refuse. A page that says nothing about
  // retryability keeps the retry: `!== false` rather than a truthiness test, so `null`/`undefined`
  // preserve this bar's behaviour from before the attribute existed rather than inverting it.
  const retryAllowed = kind !== 'access-denied' && (!data || data.retryable !== false);
  if (retryAllowed) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'framed-failure-retry';
    retryBtn.textContent = 'Try again';
    retryBtn.addEventListener('click', function () { retryRequestedPage(retryPath); });
    actions.appendChild(retryBtn);
  }

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'framed-failure-dismiss';
  dismissBtn.textContent = 'Dismiss';
  dismissBtn.addEventListener('click', hideFramedFailureBar);
  actions.appendChild(dismissBtn);

  bar.appendChild(text);
  bar.appendChild(detail);
  bar.appendChild(actions);

  try {
    container.appendChild(bar);
  } catch (e) {
    console.error('[Portal] Failed to render framed-failure bar:', e);
  }
}

// Consume a `portal-failure` message from the framed platform.
function handleFramedFailure(data) {
  const kind = (data && data.kind) || 'unknown';
  const route = (data && data.route) || 'unknown';
  const attemptedPath = (data && data.attemptedPath) || '';

  // Remember which route must never be published, and resolve the intended target NOW. The iframe
  // URL tracker republishes the frame's own path a moment after this message, so reading the portal
  // URL later could target the failure route itself.
  framedFailureRoute = (route && route.charAt(0) === '/') ? pathnameOf(route) : null;
  const intendedPath = attemptedPath || requestedSubpagePath();

  // Durable telemetry: a framed failure must reach the incident store without the person reporting
  // it. Flushed immediately so it lands even if the retry tears this frame down.
  reportPortalDiagnostic('PortalFramedFailure',
    'Framed platform failure | kind=' + kind +
    ' | route=' + route +
    ' | attemptedPath=' + intendedPath +
    ' | retryable=' + !!(data && data.retryable));
  if (typeof sendFrontendErrors === 'function') {
    try { sendFrontendErrors(); } catch (e) { /* best-effort flush */ }
  }

  showFramedFailureBar(data, intendedPath);
}

async function loadTunnel() {
  const urlParams = new URLSearchParams(window.location.search);

  // Check for tunnelUrl parameter first (passed from gateway.html when "Prefer Portal" is checked)
  const tunnelUrlParam = urlParams.get('tunnelUrl');

  // Get current tunnel from config as fallback
  const configTunnel = getTunnelForPreferredEnvironment() || CONFIG.cloudflareTunnels?.find(t => t.name === 'cloud');
  const configTunnelUrl = configTunnel?.address?.replace(/\/$/, '');

  if (tunnelUrlParam) {
    const paramTunnelUrl = tunnelUrlParam.replace(/\/$/, '');

    // Check if tunnelUrl param differs from config - if so, it might be stale
    if (configTunnelUrl && paramTunnelUrl !== configTunnelUrl) {
      console.log('Tunnel URL parameter differs from config, verifying health...');
      console.log('  Parameter:', paramTunnelUrl);
      console.log('  Config:', configTunnelUrl);

      // Quick health check on the parameter URL
      const paramHealthy = await checkTunnelHealth(paramTunnelUrl);

      if (!paramHealthy) {
        console.log('Tunnel URL from parameter is not healthy, checking config URL...');
        showToast('Stale Tunnel URL', 'The bookmarked tunnel URL is outdated. Checking for current address...', 'info');

        // Check if config URL is healthy
        const configHealthy = await checkTunnelHealth(configTunnelUrl);

        if (configHealthy) {
          console.log('Config tunnel URL is healthy, using it instead');
          tunnelBaseUrl = configTunnelUrl;
          showToast('Using Current Tunnel', 'Switched to the current tunnel address from config.', 'success');
        } else {
          // Neither is healthy - use config anyway and let the retry mechanism handle it
          console.log('Neither tunnel URL is healthy, using config URL and relying on retry mechanism');
          tunnelBaseUrl = configTunnelUrl;
        }
      } else {
        // Parameter URL is healthy, use it
        tunnelBaseUrl = paramTunnelUrl;
        console.log('Using tunnel URL from parameter (verified healthy):', tunnelBaseUrl);
      }
    } else {
      // Parameter matches config or no config available - use parameter directly
      tunnelBaseUrl = paramTunnelUrl;
      console.log('Using tunnel URL from parameter:', tunnelBaseUrl);
    }
  } else {
    // Fall back to getting tunnel from config.json
    if (!configTunnel || !configTunnelUrl) {
      showError('Tunnel Not Configured', 'No cloud tunnel found in configuration.');
      return;
    }

    tunnelBaseUrl = configTunnelUrl;
    console.log('Using tunnel URL from config:', tunnelBaseUrl);
  }

  // Register all known tunnels with the service worker (if installed)
  registerTunnelsWithServiceWorker();

  // Proactive health check: if the tunnel is already down, skip iframe load
  // and go straight to the updating modal. This avoids showing "Loading platform..."
  // for 5+ seconds when the user refreshes or opens a new window during an update.
  const preloadHealthy = await checkTunnelHealth(tunnelBaseUrl);
  if (!preloadHealthy) {
    console.log('[Portal] Tunnel unhealthy on initial load, showing updating overlay immediately');
    lastHealthyTunnelAddress = tunnelBaseUrl;
    showConnectionFailure('Platform Offline', 'The platform is currently offline — an update may be in progress. Searching for a new address...');
    return;
  }

  const iframe = document.getElementById('tunnelFrame');

  // Get token from URL (token persistence not yet implemented). claimSignInTokenOnce
  // ensures this initial load and any later refreshToNewAddress() retry never both
  // submit the same one-time token -- see that guard's own doc comment.
  let token = claimSignInTokenOnce(urlParams.get('token'));
  // Check for subpage parameter first, then returnUrl, then default to '/'
  const subpagePath = urlParams.get('subpage');
  const returnUrl = subpagePath || urlParams.get('returnUrl') || '/';
  
  // Token storage removed - not yet implemented
  // Token is only used from URL parameter if present
  
  // Build URL - token is optional
  // If token exists, use authentication endpoint; otherwise load tunnel directly (no auth required)
  let targetUrl;
  if (token) {
    // Build authentication URL with token
    // Use /auth/signin-token for one-time tokens from OAuth flow (OneTimeAuthTokenService)
    // Note: /pr-auth/signin uses PrEnvironmentTokenService which is for a different token type
    const authUrl = new URL(`${tunnelBaseUrl}/auth/signin-token`);
    authUrl.searchParams.set('token', token);
    authUrl.searchParams.set('returnUrl', returnUrl);
    targetUrl = authUrl.toString();
    console.log('Loading tunnel with authentication:', targetUrl);
  } else {
    // No token - load tunnel directly without authentication (token is optional)
    targetUrl = `${tunnelBaseUrl}${returnUrl}`;
    console.log('Loading tunnel without authentication (token not required):', targetUrl);
  }
  
  iframe.src = targetUrl;
  const targetUrlObj = new URL(targetUrl);
  currentIframePath = targetUrlObj.pathname + targetUrlObj.search + targetUrlObj.hash;

  // Start loading timeout - will auto-retry if iframe does not load in time
  startLoadingTimeout();

  // Clean up URL for bookmarking:
  // - Remove token (security: one-time tokens shouldn't stay in address bar)
  // - Remove tunnelUrl (bookmarks should always use current tunnel from config.json)
  // - Remove returnUrl (only used during token exchange)
  // - Set subpage to the current iframe path (so bookmarks restore the correct page)
  cleanPortalBookmarkUrl(returnUrl);

  // Update currentIframePath to match
  currentIframePath = returnUrl;

  // Monitor iframe src changes (as fallback for cross-origin detection)
  let lastIframeSrc = targetUrl;
  let lastExtractedPath = extractPathFromUrl(targetUrl);
  
  function checkIframeSrcChange() {
    // Skip if we're currently updating to prevent loops
    if (isUpdatingUrl) {
      return;
    }
    
    // For cross-origin SPAs that send postMessages, ignore src changes
    // The src attribute doesn't change for client-side routing, so this would cause flickering
    if (isIframeCrossOrigin && hasReceivedPostMessage) {
      return;
    }
    
    const currentSrc = iframe.src;
    if (currentSrc && currentSrc !== lastIframeSrc) {
      lastIframeSrc = currentSrc;
      console.log('Iframe src changed to:', currentSrc);
      
      // Check if new src contains gateway.html
      if (currentSrc.includes('gateway.html')) {
        // Preserve URL params (e.g. ?link=google&returnUrl=...) when redirecting
        let gatewaySearch = '';
        try { gatewaySearch = new URL(currentSrc).search || ''; } catch (e) {}
        console.log('Iframe src contains gateway.html, redirecting whole page' + (gatewaySearch ? ' with params: ' + gatewaySearch : ''));
        redirectToGatewayWithLoopGuard(gatewaySearch);
        return;
      }
      
      // Extract path from iframe src and update parent URL
      const extractedPath = extractPathFromUrl(currentSrc);
      if (extractedPath && extractedPath !== lastExtractedPath && extractedPath !== currentIframePath) {
        lastExtractedPath = extractedPath;
        currentIframePath = extractedPath;
        updateParentUrl(extractedPath, true);
        console.log('URL updated from iframe src change:', extractedPath);
      }
    }
  }
  
  releaseTunnelTimers();

  iframeSrcObserver = new MutationObserver(() => {
    checkIframeSrcChange();
  });
  
  // Start observing iframe src attribute changes
  iframeSrcObserver.observe(iframe, {
    attributes: true,
    attributeFilter: ['src']
  });
  
  // Also poll for src changes periodically (in case MutationObserver misses some)
  // Reduced frequency to prevent flickering
  srcCheckInterval = setInterval(checkIframeSrcChange, 1000);

  // Function to check if iframe navigated to gateway.html and redirect whole page
  function checkForSignInRedirect() {
    try {
      const iframe = document.getElementById('tunnelFrame');
      if (!iframe || !iframe.contentWindow) return false;
      
      // Skip direct location access if we already know it's cross-origin
      if (!isIframeCrossOrigin) {
        try {
          // Try to access iframe location (may fail due to cross-origin)
          const iframeLocation = iframe.contentWindow.location;
          const iframePath = iframeLocation.pathname;
          const iframeUrl = iframeLocation.href;
          
          // Check if iframe navigated to gateway.html
          if (iframePath.includes('gateway.html') || iframeUrl.includes('gateway.html')) {
            // Preserve URL params (e.g. ?link=google&returnUrl=...) when redirecting
            const gatewaySearch = iframeLocation.search || '';
            console.log('Iframe navigated to gateway.html, redirecting whole page' + (gatewaySearch ? ' with params: ' + gatewaySearch : ''));
            redirectToGatewayWithLoopGuard(gatewaySearch);
            return true;
          }
        } catch (e) {
          // Cross-origin restriction - can't access iframe location directly
          // Mark as cross-origin to avoid future attempts
          isIframeCrossOrigin = true;
          // We'll rely on postMessage or other detection methods
        }
      }
      
      // Fallback: check iframe src for gateway.html
      if (isIframeCrossOrigin) {
        const iframeSrc = iframe.src;
        if (iframeSrc && iframeSrc.includes('gateway.html')) {
          // Preserve URL params (e.g. ?link=google&returnUrl=...) when redirecting
          let gatewaySearch = '';
          try { gatewaySearch = new URL(iframeSrc).search || ''; } catch (e) {}
          console.log('Iframe src contains gateway.html, redirecting whole page' + (gatewaySearch ? ' with params: ' + gatewaySearch : ''));
          redirectToGatewayWithLoopGuard(gatewaySearch);
          return true;
        }
      }
    } catch (error) {
      console.error('Error checking for sign-in redirect:', error);
    }
    return false;
  }

  // Hide loading overlay when iframe loads
  iframe.onload = () => {
    console.log('Tunnel loaded successfully');
    if (typeof trackGatewayEvent === 'function') trackGatewayEvent('portal_tunnel_connected', { tunnelUrl: tunnelBaseUrl });

    iframeLoadCompleted = true;
    clearLoadingTimeout();

    // Reset connection failure flag if it was set (successful load clears failure state)
    if (connectionFailureDetected) {
      connectionFailureDetected = false;
      clearPersistedFailure();
      stopUpdatingTimer();
      const failureOverlay = document.getElementById('connectionFailureOverlay');
      if (failureOverlay) {
        failureOverlay.classList.add('hidden');
      }
    }

    // Check if iframe navigated to gateway.html
    if (checkForSignInRedirect()) {
      return; // Page is redirecting, don't continue
    }

    // Hide loading overlay
    const overlay = document.getElementById('loadingOverlay');
    setTimeout(() => {
      if (overlay) {
        overlay.classList.add('hidden');
      }
    }, 500);

    // Try to update URL from iframe location immediately
    // Use a small delay to ensure iframe content is fully loaded
    setTimeout(() => {
      updateUrlFromIframe();

      // For cross-origin iframes, request initial URL via postMessage
      if (isIframeCrossOrigin && iframe.contentWindow) {
        try {
          iframe.contentWindow.postMessage({ type: 'get-url' }, '*');
        } catch (e) {
          // Ignore errors - iframe might not accept messages
        }
      }

      // Send portal info to iframe so it can rewrite links for portal-aware right-click behavior
      if (iframe.contentWindow) {
        try {
          const portalBaseUrl = window.location.origin + window.location.pathname.replace(/\/[^/]*$/, '');
          iframe.contentWindow.postMessage({
            type: 'portal-info',
            portalBaseUrl: portalBaseUrl,
            portalPageUrl: window.location.origin + window.location.pathname
          }, '*');
        } catch (e) {
          // Ignore errors
        }
      }
    }, 100);

    // Run an immediate health check to catch 502/Bad Gateway responses
    // (Cloudflare 502 pages still trigger iframe.onload as valid HTML)
    checkTunnelHealth(tunnelBaseUrl).then(isHealthy => {
      if (!isHealthy && !connectionFailureDetected) {
        console.log('[Portal] Iframe loaded but tunnel is unhealthy (likely 502) - showing updating overlay');
        lastHealthyTunnelAddress = tunnelBaseUrl;
        showConnectionFailure();
      }
    });

    // Start periodic health checks now that iframe has loaded successfully
    startPeriodicHealthChecks();

    // Set up periodic URL updates and sign-in detection (for cross-origin iframes)
    urlUpdateInterval = setInterval(() => {
      if (checkForSignInRedirect()) {
        clearInterval(urlUpdateInterval);
        clearInterval(srcCheckInterval);
        return; // Page is redirecting, stop checking
      }

      // Skip URL updates if we're currently updating to prevent loops
      if (isUpdatingUrl) {
        return;
      }

      // For cross-origin SPAs that use postMessage, skip src-attribute based updates
      if (!(isIframeCrossOrigin && hasReceivedPostMessage)) {
        updateUrlFromIframe();
      }

      // For cross-origin iframes, try to request URL update via postMessage
      if (isIframeCrossOrigin && iframe.contentWindow) {
        try {
          const randomDelay = Math.random() * 500;
          setTimeout(() => {
            if (!isUpdatingUrl && iframe.contentWindow) {
              iframe.contentWindow.postMessage({ type: 'get-url' }, '*');
            }
          }, randomDelay);
        } catch (e) {
          // Ignore errors
        }
      }
    }, 1000);
  };

  // Handle iframe load errors (e.g., network failure, DNS resolution failure)
  iframe.onerror = () => {
    console.log('[Portal] Iframe load error detected');
    clearLoadingTimeout();
    if (!connectionFailureDetected) {
      showLoadingError('network');
    }
  };

  // Reset load state
  iframeLoadCompleted = false;

  // Listen for postMessage from iframe (if the iframe content supports it)
  releaseTunnelWindowListeners();
  bindTunnelListener('message', (event) => {
    // Verify origin for security (allow messages from tunnel or same origin)
    const isTunnelOrigin = tunnelBaseUrl && (event.origin === tunnelBaseUrl || event.origin.startsWith(tunnelBaseUrl));
    const isSameOrigin = event.origin === window.location.origin;
    
    if (!isTunnelOrigin && !isSameOrigin) {
      // Only warn if we have a tunnel base URL configured (to avoid noise during initialization)
      if (tunnelBaseUrl) {
        console.warn('Ignoring message from unauthorized origin:', event.origin);
      }
      return;
    }

    // A framed platform failure page announced itself (js/portal-failure-signal.js). This is
    // handled BEFORE the URL-change formats below, because those treat any message carrying a path
    // as a successful authenticated navigation: they clear the sign-in bounce budget and publish
    // the path to the address bar. A failure route is neither of those things.
    if (event.data && event.data.type === 'portal-failure') {
      handleFramedFailure(event.data);
      return;
    }

    // The framed platform volunteered its auth state (js/portal-auth-state-signal.js). A signed-out
    // answer after a tunnel host change is the orphaned-cookie case this portal can heal silently.
    if (event.data && event.data.type === 'platform-auth-state') {
      handlePlatformAuthState(event.data.authenticated === true);
      return;
    }

    // Handle localhost proxy requests from iframe (Chrome PNA blocks localhost fetch from cross-origin iframes)
    if (event.data && event.data.type === 'proxy-localhost-fetch') {
      const { requestId, url } = event.data;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      fetch(url, { mode: 'cors', signal: controller.signal })
        .then(r => { clearTimeout(timeout); return r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status)); })
        .then(text => {
          iframe.contentWindow.postMessage({ type: 'proxy-localhost-response', requestId, success: true, data: text }, '*');
        })
        .catch(err => {
          clearTimeout(timeout);
          iframe.contentWindow.postMessage({ type: 'proxy-localhost-response', requestId, success: false, error: err.message }, '*');
        });
      return;
    }

    // Handle URL update messages from iframe - support multiple message formats
    if (event.data) {
      let newPath = null;
      let messageType = null;
      
      // Format 1: { type: 'url-change', path: '/path' }
      if (event.data.type === 'url-change') {
        newPath = event.data.path || event.data.url || '/';
        messageType = 'url-change';
      }
      // Format 2: { type: 'navigation', path: '/path' }
      else if (event.data.type === 'navigation') {
        newPath = event.data.path || event.data.url || '/';
        messageType = 'navigation';
      }
      // Format 3: { path: '/path' } (simple format)
      else if (event.data.path) {
        newPath = event.data.path;
        messageType = 'simple-path';
      }
      // Format 4: { url: '/path' } (alternative simple format)
      else if (event.data.url && typeof event.data.url === 'string') {
        // Extract path from full URL if needed
        try {
          const urlObj = new URL(event.data.url, tunnelBaseUrl || window.location.origin);
          newPath = urlObj.pathname + urlObj.search + urlObj.hash;
        } catch {
          newPath = event.data.url;
        }
        messageType = 'simple-url';
      }
      
      if (newPath) {
        // Normalize path (ensure it starts with /)
        if (!newPath.startsWith('/')) {
          newPath = '/' + newPath;
        }

        // A known failure route is not a successful authenticated navigation: it must not clear the
        // sign-in bounce budget, and it must not become the portal's own URL (see framedFailureRoute).
        if (framedFailureRoute && pathnameOf(newPath) === framedFailureRoute) {
          return;
        }

        // Check if navigating to gateway.html
        if (newPath.includes('gateway.html') || (event.data.url && event.data.url.includes('gateway.html'))) {
          // Preserve URL params (e.g. ?link=google&returnUrl=...) when redirecting
          let gatewaySearch = '';
          try {
            const sourceUrl = event.data.url || newPath;
            if (sourceUrl.includes('?')) {
              gatewaySearch = sourceUrl.substring(sourceUrl.indexOf('?'));
            }
          } catch (e) {}
          console.log('PostMessage detected gateway.html navigation, redirecting whole page' + (gatewaySearch ? ' with params: ' + gatewaySearch : ''));
          redirectToGatewayWithLoopGuard(gatewaySearch);
          return;
        }

        // Reached here => the platform iframe posted a real (non-gateway) navigation,
        // i.e. authenticated content is running. That is our cross-origin success
        // signal: clear the sign-in bounce counter so a later genuine sign-in gets a
        // fresh budget.
        clearGatewayBounceCounter();

        // Apply page metadata for bookmarks/tabs (always, even if path unchanged)
        if (event.data.meta) {
          applyPageMeta(event.data.meta);
        }

        // Only update URL if path changed and we're not already updating
        if (newPath !== currentIframePath && !isUpdatingUrl) {
          console.log(`URL change detected from postMessage (${messageType}): ${currentIframePath} -> ${newPath}`);
          hasReceivedPostMessage = true; // Mark that we've received postMessages (indicates SPA)
          lastPostMessagePath = newPath;
          lastPostMessageTime = Date.now();
          currentIframePath = newPath;
          updateParentUrl(newPath, true);
        }
      }
    }
  });

  // Handle browser back/forward buttons
  bindTunnelListener('popstate', (event) => {
    // Prevent handling popstate during URL updates to avoid loops
    if (isUpdatingUrl) {
      return;
    }
    
    // Read the path from query parameter or history state
    const urlParams = new URLSearchParams(window.location.search);
    const subpagePath = urlParams.get('subpage') || '/';
    const pathToNavigate = (event.state && event.state.iframePath) || subpagePath;
    
    // Only navigate if the path actually changed
    if (pathToNavigate === currentIframePath) {
      return;
    }
    
    // Set flag to prevent other update mechanisms from interfering
    isUpdatingUrl = true;
    
    // Navigate iframe to the path from history
    const iframe = document.getElementById('tunnelFrame');
    if (iframe && iframe.contentWindow) {
      try {
        const targetUrl = new URL(pathToNavigate, tunnelBaseUrl);
        
        // For cross-origin iframes, we can't check location, so just update src
        if (isIframeCrossOrigin) {
          if (iframe.src !== targetUrl.toString()) {
            iframe.src = targetUrl.toString();
            currentIframePath = pathToNavigate;
          }
        } else {
          // For same-origin, we can check and update location directly
          try {
            if (iframe.contentWindow.location.href !== targetUrl.toString()) {
              iframe.contentWindow.location.href = targetUrl.toString();
              currentIframePath = pathToNavigate;
            }
          } catch (e) {
            // If access fails, mark as cross-origin and use src fallback
            isIframeCrossOrigin = true;
            if (iframe.src !== targetUrl.toString()) {
              iframe.src = targetUrl.toString();
              currentIframePath = pathToNavigate;
            }
          }
        }
      } catch (e) {
        console.error('Error navigating iframe from history:', e);
      }
    }
    
    // Reset flag after navigation
    setTimeout(() => {
      isUpdatingUrl = false;
    }, 200);
  });

  // Timeout fallback - if iframe doesn't load within 5 seconds, run an immediate health check
  setTimeout(() => {
    if (!iframeLoadCompleted && !connectionFailureDetected) {
      console.log('[Portal] Initial load timeout (5s) - running immediate health check');
      performPeriodicHealthCheck();
    }
  }, 5000);

  // Monitor for network connectivity issues
  bindTunnelListener('online', () => {
    showToast('Connection Restored', 'Network connection restored. Running health check...', 'info');
    // Run an immediate health check when coming back online
    performPeriodicHealthCheck();
  });

  bindTunnelListener('offline', () => {
    if (!connectionFailureDetected) {
      showConnectionFailure('Connection Lost', 'Network connection has been lost. Please check your internet connection.');
    }
  });
}

// How many release entries the peek panel lists before summarising the rest.
const HISTORY_PANEL_LIMIT = 12;

// Space bar peeks at the release history. Holding space shows it, releasing puts it away.
function initSpaceBarHoldDetection() {
  document.addEventListener('keydown', function(e) {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;

    const target = e.target;
    // Space activates a focused button/link natively and scrolls the page elsewhere, so it is
    // only ours to take when the focus is on nothing interactive.
    const isInteractive = target.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT|BUTTON|A|SUMMARY)$/.test(target.tagName || '') ||
      (typeof target.closest === 'function' && target.closest('[role="button"]'));

    if (isInteractive) return;

    e.preventDefault(); // Prevent page scroll
    if (e.repeat) return; // Key held down: the panel is already up
    showHistoryPanel();
  });

  document.addEventListener('keyup', function(e) {
    if (e.key === ' ' || e.key === 'Spacebar') hideHistoryPanel();
  });

  // Space released while another window has focus never reaches us as a keyup, which would
  // leave the panel stuck on screen.
  window.addEventListener('blur', hideHistoryPanel);
}

function showHistoryPanel() {
  const historyPanel = document.querySelector('.history-panel');
  if (!historyPanel) return;

  renderHistoryPanel();
  historyPanel.style.display = 'block';
  historyPanel.setAttribute('aria-hidden', 'false');
}

function hideHistoryPanel() {
  const historyPanel = document.querySelector('.history-panel');
  if (!historyPanel) return;

  historyPanel.style.display = 'none';
  historyPanel.setAttribute('aria-hidden', 'true');
}

// Fill the peek panel from CONFIG.releases -- the same feed the "Recent Updates" timeline uses,
// which stops at five entries. Nothing here fetches; before CONFIG lands the panel says so.
function renderHistoryPanel() {
  const container = document.getElementById('historyContainer');
  if (!container) return;

  const releases = (CONFIG && Array.isArray(CONFIG.releases)) ? CONFIG.releases : [];

  while (container.firstChild) container.removeChild(container.firstChild);

  if (releases.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'No releases recorded yet';
    container.appendChild(empty);
    return;
  }

  // Newest first. "Current" is the newest entry that is actually LIVE rather than simply the
  // newest: anything recorded after it is still rolling out.
  const ordered = releases.slice().reverse();
  let currentVersion = null;
  for (const rel of ordered) {
    if (getReleaseStatus(rel) === 'deployed') { currentVersion = rel.version; break; }
  }

  const shown = ordered.slice(0, HISTORY_PANEL_LIMIT);

  for (const rel of shown) {
    const status = getReleaseStatus(rel);

    const entry = document.createElement('div');
    entry.className = 'history-entry'
      + (rel.version === currentVersion ? ' current' : '')
      + (status === 'deploying' ? ' deploying' : '')
      + (status === 'failed' ? ' failed' : '');

    const dot = document.createElement('span');
    dot.className = 'history-entry-dot';

    const body = document.createElement('div');
    body.className = 'history-entry-body';

    const version = document.createElement('div');
    version.className = 'history-entry-version';
    version.textContent = rel.version || 'unknown';

    let metaText = formatReleaseTime(rel.timestamp);
    if (status === 'deploying') metaText = metaText ? metaText + ' / deploying now' : 'deploying now';
    else if (status === 'failed') metaText = metaText ? metaText + ' / did not deploy' : 'did not deploy';

    const meta = document.createElement('div');
    meta.className = 'history-entry-meta';
    meta.textContent = metaText;

    body.appendChild(version);
    body.appendChild(meta);
    entry.appendChild(dot);
    entry.appendChild(body);
    container.appendChild(entry);
  }

  const hidden = ordered.length - shown.length;
  if (hidden > 0) {
    const more = document.createElement('div');
    more.className = 'history-empty';
    more.textContent = hidden + (hidden === 1 ? ' earlier update' : ' earlier updates');
    container.appendChild(more);
  }
}

// Close history panel with Escape key
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    const historyPanel = document.querySelector('.history-panel');
    if (historyPanel && historyPanel.style.display === 'block') {
      hideHistoryPanel();
    }
  }
});

// Initialize: Load config first, then load tunnel
window.addEventListener('DOMContentLoaded', async () => {
  initSpaceBarHoldDetection();
  wireConsumerChooser();   // pure-DOM wiring; independent of whether the tunnel resolves
  setupConsumerChooser();
  loadHealthStatus(); // fire-and-forget; offline-detection UI tolerates it not being ready yet
  const configLoaded = await loadConfig();
  if (configLoaded) {
    await loadTunnel();
  }
});

