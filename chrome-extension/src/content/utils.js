// ============================================================
// NutEgg Content Script — Shared Utilities
// ============================================================
//
// Utility functions used by multiple extractors. Loaded first
// via manifest.json so all extractors can reference them.

/**
 * fetch() with an abort timeout. Some endpoints (e.g. YouTube's timedtext
 * API for certain signed URLs) stall without answering — extraction must
 * never hang on them. Rejects with an AbortError on timeout.
 */
function fetchWithTimeout(url, opts = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...opts, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Capture contexts are passed explicitly, so an obsolete task never acquires
// the signal or page identity of a newer task in the same document.
function capturePageKey(value) {
  return NutEggPageIdentity.capturePageKey(value);
}
function syncCaptureNavigation(force = false) {
  const state = window.__nuteggNavigationState;
  if (!state) return;
  const key = capturePageKey(window.location.href);
  if (force || key !== state.key) {
    state.key = key;
    state.generation++;
    window.__nuteggCaptureState?.active?.context.abort('stale');
  }
}
if (typeof window !== 'undefined' && !window.__nuteggNavigationState) {
  const initialUrl =
    typeof performance !== 'undefined' ? performance.getEntriesByType?.('navigation')?.[0]?.name : null;
  window.__nuteggNavigationState = {
    generation: 0,
    key: capturePageKey(window.location.href),
    initialUrl: initialUrl || window.location.href,
  };
  window.addEventListener?.('yt-navigate-start', () => syncCaptureNavigation(true));
  for (const event of ['popstate', 'hashchange', 'pageshow'])
    window.addEventListener?.(event, () => syncCaptureNavigation());
  window.navigation?.addEventListener('currententrychange', () => syncCaptureNavigation());
}
/**
 * Owns one attempt's document, canonical URL, navigation generation and deadline.
 * Pass explicitly to every async helper; check after awaits and before DOM changes.
 * wait() races cancellation but does not cancel underlying work. Call dispose() in finally.
 * Full contract: docs/content-extractor-contributing.md
 */
function createCaptureContext({ requestId, expectedUrl, attempt = 0, deadline = Date.now() + 20000 } = {}) {
  const controller = new AbortController();
  const url = expectedUrl || window.location.href;
  syncCaptureNavigation();
  const generation = window.__nuteggNavigationState?.generation;
  const captureDocument = document;
  const abort = (code = 'cancelled') => {
    const error = Object.assign(new Error(code), { name: 'AbortError', code });
    controller.abort(error);
  };
  let navigationTimer;
  const pollNavigation = () => {
    syncCaptureNavigation();
    if (!controller.signal.aborted) navigationTimer = setTimeout(pollNavigation, 100);
  };
  navigationTimer = setTimeout(pollNavigation, 100);
  const timer = setTimeout(() => abort('timeout'), Math.max(1, deadline - Date.now()));
  const context = {
    requestId,
    startedAt: Date.now(),
    url,
    deadline,
    attempt,
    signal: controller.signal,
    abort,
    isCurrent() {
      return (
        document === captureDocument &&
        capturePageKey(window.location.href) === capturePageKey(url) &&
        window.__nuteggNavigationState?.generation === generation
      );
    },
    check() {
      if (!context.isCurrent()) abort('stale');
      if (typeof validateCaptureFrames === 'function') validateCaptureFrames(context);
      if (Date.now() >= deadline && !controller.signal.aborted) abort('timeout');
      if (controller.signal.aborted) throw controller.signal.reason;
    },
    async wait(promise) {
      let listener;
      try {
        context.check();
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            listener = () => reject(controller.signal.reason);
            controller.signal.addEventListener('abort', listener, { once: true });
          }),
        ]);
      } finally {
        if (listener) controller.signal.removeEventListener('abort', listener);
        // Also observe a rejection if cancellation won before it was awaited.
        Promise.resolve(promise).catch(() => {});
      }
    },
    dispose() {
      clearTimeout(timer);
      clearTimeout(navigationTimer);
    },
  };
  controller.signal.addEventListener(
    'abort',
    () => {
      if (requestId) {
        try {
          chrome.runtime.sendMessage({ action: 'chinese-content-cancel', requestId })?.catch?.(() => {});
        } catch {}
      }
    },
    { once: true }
  );
  return context;
}

async function captureFetchText(url, opts = {}, timeoutMs = 8000, context) {
  context?.check();
  const controller = new AbortController();
  const abort = () => controller.abort();
  context?.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(1, Math.min(timeoutMs, (context?.deadline || Infinity) - Date.now())));
  try {
    const response = await fetch(url, { ...opts, signal: controller.signal });
    const text = await response.text();
    context?.check();
    return { ok: response.ok, status: response.status, text };
  } finally {
    clearTimeout(timer);
    context?.signal.removeEventListener('abort', abort);
  }
}

var CAPTURE_INERT_DOCUMENTS = new WeakMap();

// cloneNode() in the live document copies autoplay/src, but not a player’s
// JavaScript-only mute state. Even a detached copy can start audible playback.
// Import into a document without a browsing context before removing active media.
function cloneCaptureText(element) {
  const owner = element.ownerDocument || document;
  let inert = CAPTURE_INERT_DOCUMENTS.get(owner);
  if (!inert) {
    inert = owner.implementation.createHTMLDocument('');
    CAPTURE_INERT_DOCUMENTS.set(owner, inert);
  }
  const clone = inert.importNode(element, true);
  clone.querySelectorAll('script,style,noscript,video,audio,iframe,object,embed').forEach(node => node.remove());
  return clone;
}

function extractText(element) {
  const clone = cloneCaptureText(element);
  clone
    .querySelectorAll('script, style, noscript, svg, img, video, audio, iframe, nav, footer')
    .forEach(el => el.remove());
  let text = clone.textContent || '';
  return text
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{3,}/g, '  ')
    .replace(/^\s+|\s+$/gm, '')
    .trim();
}

function getMeta(name) {
  return (
    document
      .querySelector(`meta[name="${name}"], meta[property="${name}"], meta[itemprop="${name}"]`)
      ?.getAttribute('content')
      ?.trim() || ''
  );
}

/**
 * Parse JSON-LD scripts on the page. If typeFilter is given, returns the first
 * matching object by @type (or type array). Otherwise returns the first JSON-LD object.
 */
function readJsonLd(typeFilter) {
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.textContent || '');
      const items = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (!typeFilter) return item;
        const itemType = item['@type'];
        if (Array.isArray(itemType) ? itemType.includes(typeFilter) : itemType === typeFilter) {
          return item;
        }
      }
    } catch {}
  }
  return null;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return text.substring(0, max) + '\n\n[...truncated]';
}

function estimateTime(text, sourceType) {
  if (sourceType === 'youtube') {
    // Try to get actual video duration
    const video = document.querySelector('video');
    if (video && typeof video.duration === 'number' && !isNaN(video.duration) && video.duration > 0) {
      return Math.ceil(video.duration / 60);
    }
    // Fallback: estimate from description + transcript word count
    const words = text.split(/\s+/).length;
    return Math.max(2, Math.ceil(words / 150)); // ~150 wpm for video content
  }
  if (sourceType === 'twitter') {
    const tweetCount = document.querySelectorAll('article[data-testid="tweet"]').length;
    return Math.max(1, tweetCount * 2); // ~2 min per tweet in a thread
  }
  // Generic/article: word count based
  const words = text.split(/\s+/).length;
  return Math.max(1, Math.ceil(words / 200)); // ~200 wpm reading speed
}

function readingTime(text) {
  const mins = Math.ceil(text.split(/\s+/).length / 200);
  return mins <= 1 ? '~1 min' : `~${mins} min`;
}

/** Poll until `getter` returns a truthy value (or null after `timeoutMs`). */
function waitFor(getter, timeoutMs, context) {
  return new Promise(resolve => {
    const deadline = Math.min(Date.now() + timeoutMs, context?.deadline || Infinity);
    let timer;
    const finish = value => {
      clearTimeout(timer);
      context?.signal.removeEventListener('abort', stopped);
      resolve(value);
    };
    const stopped = () => finish(null);
    context?.signal.addEventListener('abort', stopped, { once: true });
    const tick = () => {
      if (context?.signal.aborted || context?.isCurrent() === false) return finish(null);
      try {
        const value = getter();
        if (value) return finish(value);
      } catch {
        // Ignore temporary DOM lookup errors during page loading
      }
      if (Date.now() >= deadline) return finish(null);
      timer = setTimeout(tick, Math.min(100, deadline - Date.now()));
    };
    tick();
  });
}

/**
 * Extract a balanced JSON object/array starting at the first `{` or `[` at
 * or after `from`. String-aware, so braces/brackets inside string values
 * don't break the scan. Returns "" when unbalanced (truncated input).
 */
function extractBalanced(text, from) {
  const brace = text.indexOf('{', from);
  const bracket = text.indexOf('[', from);
  let start, open, close;
  if (brace === -1 && bracket === -1) return '';
  if (brace !== -1 && (bracket === -1 || brace < bracket)) {
    start = brace;
    open = '{';
    close = '}';
  } else {
    start = bracket;
    open = '[';
    close = ']';
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

/** Seconds → "MM:SS" or "H:MM:SS". */
function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** "[MM:SS]" / "[H:MM:SS]" → seconds, or -1. */
function parseTimestamp(ts) {
  const parts = ts.slice(1, -1).split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return -1;
}

function capturePause(ms, context) {
  return new Promise((resolve, reject) => {
    let timer;
    const stop = () => {
      clearTimeout(timer);
      context?.signal.removeEventListener('abort', stop);
      reject(context?.signal.reason);
    };
    try {
      context?.check();
    } catch (error) {
      reject(error);
      return;
    }
    context?.signal.addEventListener('abort', stop, { once: true });
    timer = setTimeout(
      () => {
        context?.signal.removeEventListener('abort', stop);
        resolve();
      },
      Math.max(0, Math.min(ms, (context?.deadline || Infinity) - Date.now()))
    );
  });
}
function addCaptureCoverage(capture, reason, counts) {
  capture.captureCoverage ||= { reasons: [] };
  if (!capture.captureCoverage.reasons.includes(reason)) capture.captureCoverage.reasons.push(reason);
  if (counts) Object.assign(capture.captureCoverage, counts);
  return capture;
}
