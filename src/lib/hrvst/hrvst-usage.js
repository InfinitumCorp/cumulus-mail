/*
 * HRVST usage collection for every Infinitum product. Copy this file into the product
 * (do not load it from another origin) and add the HRVST origin to the product's CSP connect-src.
 *
 * Collection into the person's Infinitum user file is built in and always on. There is no
 * opt-in switch and no product-level off switch. Listing or selling a packet is a separate
 * choice in commercial HRVST; this script never lists, licenses, or tasks anything.
 *
 *   const usage = HRVSTUsage.init({
 *     app: "veil",                                   // the product's id at HRVST
 *     endpoint: "https://hrvst.example/v1/usage",    // this HRVST server
 *     token: () => window.CumulusID.token(),         // the person's Cumulus ID token
 *   });
 *   usage.track("connect", { protocol: "wireguard" });
 *
 * init starts sending once token() returns a Cumulus ID token. No settings control is required.
 * enable() is called from init when a token is already present; a product may also call enable()
 * on launch, with no UI. It only creates the collection record.
 * POST /v1/usage/events creates that record when it is missing, so the call does not 403 for
 * lack of a person-toggled consent. Sold Infinitum products, including VEIL and VEIL VPN, are accepted.
 * People export and erase from HRVST (GET /v1/me/export, POST /v1/me/erase).
 *
 * Only an event name and a few small properties are sent. Identity, contact and location keys
 * are dropped here and again on the server. No IP, device or browser string is stored.
 */
(() => {
  const NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
  // The same words the HRVST server drops (src/usage.ts): whole words between underscores, and words of
  // four letters or more anywhere in a key ("firstname", "homeaddress", "devicemodel").
  const BLOCKED_WORDS = [
    "email", "mail", "phone", "tel", "name", "address", "addr", "ip", "lat", "lng", "lon", "latitude", "longitude",
    "geo", "location", "loc", "gps", "device", "ua", "useragent", "agent", "token", "password", "pass", "card",
    "cid", "user", "userid", "uid", "id", "account", "session", "cookie", "fingerprint", "imei", "mac", "serial",
  ];
  const BLOCKED_INSIDE = BLOCKED_WORDS.filter((w) => w.length >= 4);
  const blocked = (key) => key.split("_").some((w) => BLOCKED_WORDS.includes(w)) || BLOCKED_INSIDE.some((w) => key.includes(w));
  const FLUSH_MS = 15_000;
  // After a failed send or record request, wait this long before trying again.
  const RETRY_MS = 30_000;
  const FLUSH_AT = 20;

  /** 20 random characters for the server's duplicate check (not tied to the person or the device). */
  function eventId() {
    const c = typeof crypto !== "undefined" && crypto && typeof crypto.getRandomValues === "function" ? crypto : null;
    const bytes = new Uint8Array(15);
    if (c) c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[b & 63]).join("").slice(0, 20);
  }

  /** FNV-1a 32-bit as 8 hex digits: errors are grouped by message without sending the message. */
  function hash(text) {
    let h = 0x811c9dc5;
    const s = String(text || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  }

  /**
   * A route without ids, queries or fragments: `/Packets/pk_9f3a/decide?x=1` → `/packets/:id/decide`.
   * A segment with a digit run, a long hex or uuid-like run, or a prefix_id shape becomes `:id`.
   */
  function cleanRoute(path) {
    const p = String(path || "/").split(/[?#]/)[0].toLowerCase();
    const parts = p.split("/").filter(Boolean).slice(0, 8).map((seg) => {
      if (/\d{3,}/.test(seg) || /[0-9a-f]{8,}/.test(seg) || /^[a-z]{1,4}_[a-z0-9]{4,}$/.test(seg) || seg.length > 32) return ":id";
      return seg.replace(/[^a-z0-9_.:-]/g, "") || ":id";
    });
    return `/${parts.join("/")}`.slice(0, 64);
  }

  /** The last path part of a script URL, without its query: where an error came from, not whose page. */
  function sourceOf(url) {
    const file = String(url || "").split(/[?#]/)[0].split("/").pop() || "";
    return /^[A-Za-z0-9_.-]{1,40}$/.test(file) ? file : "inline";
  }

  function init(options) {
    const app = String(options.app || "");
    const endpoint = String(options.endpoint || "").replace(/\/+$/, "");
    const token = typeof options.token === "function" ? options.token : () => null;
    let queue = [];
    let timer = null;
    let ensuring = null;

    // Events that could not be sent before the page or app closed (offline, server busy, a send still
    // under way) wait in this device's storage and go out on the next launch. Each keeps its random event
    // id, so one that did reach the server before closing is dropped there as a repeat. At most 100, none
    // older than 7 days. They are saved with the signed-in person's Cumulus ID (options.owner) and sent
    // only when that same person is signed in again, otherwise dropped; without options.owner nothing is
    // kept on the device. Sign-out and clear() empty it. Missing or full storage means memory only.
    const STORE_KEY = `hrvst-usage:q:${app}`;
    const owner = typeof options.owner === "function" ? options.owner : null;
    const storage = (() => {
      try {
        return !owner || options.storage === null ? null : options.storage || window.localStorage || null;
      } catch {
        return null;
      }
    })();
    /** Batches being sent right now: saved with the queue until the server has them. */
    const inflight = new Set();
    /** What an earlier launch left: { owner, events }, merged once that owner is signed in. */
    let restored = null;
    function currentOwner() {
      try {
        const o = owner && owner();
        return typeof o === "string" && o ? o : null;
      } catch {
        return null;
      }
    }
    function persist() {
      if (!storage) return;
      try {
        const events = [...inflight].flat().concat(queue);
        const who = currentOwner() || (restored && restored.owner);
        if (restored && restored.owner === who) events.unshift(...restored.events);
        if (events.length && who) storage.setItem(STORE_KEY, JSON.stringify({ owner: who, events: events.slice(-100) }));
        else storage.removeItem(STORE_KEY);
      } catch {
        // full or blocked: keep going from memory
      }
    }
    (function restore() {
      if (!storage) return;
      try {
        const saved = JSON.parse(storage.getItem(STORE_KEY) || "null");
        const oldest = Date.now() - 7 * 24 * 60 * 60 * 1000;
        if (saved && typeof saved.owner === "string" && Array.isArray(saved.events)) {
          const events = saved.events.filter((e) => e && typeof e === "object" && NAME.test(String(e.name)) && Date.parse(e.at) >= oldest).slice(-100);
          if (events.length) restored = { owner: saved.owner, events };
        }
      } catch {
        // a damaged entry is dropped
      }
      if (!restored) persist();
    })();
    /** Once someone is signed in: the earlier launch's events join the queue if they are that person's, else go. */
    function adoptRestored() {
      if (!restored) return;
      const who = currentOwner();
      if (!who) return;
      if (who === restored.owner) {
        queue = restored.events.concat(queue);
        if (queue.length > 100) queue.splice(0, queue.length - 100);
      }
      restored = null;
      persist();
    }

    async function call(path, body, keepalive) {
      const t = token();
      if (!t) throw new Error("not signed in");
      const res = await fetch(`${endpoint}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        keepalive: !!keepalive,
      });
      if (!res.ok) {
        const err = new Error(`HRVST ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }

    let sendFailedAt = 0;
    function flush(keepalive) {
      clearTimeout(timer);
      timer = null;
      if (!token() || !queue.length) return;
      adoptRestored();
      if (!queue.length) return;
      const events = queue.splice(0, 100);
      // Saved before sending: a page closed mid-send still has them on the next launch.
      inflight.add(events);
      persist();
      call("/events", { app, events }, keepalive).then(() => {
        inflight.delete(events);
        sendFailedAt = 0;
        persist();
      }, (error) => {
        inflight.delete(events);
        // A batch the server refused as malformed is dropped; anything else (offline, busy, signed out)
        // goes back to the front and is tried again later, still at most 100 waiting.
        if (error && (error.status === 400 || error.status === 413)) return persist();
        sendFailedAt = Date.now();
        queue.unshift(...events);
        if (queue.length > 100) queue.splice(100);
        persist();
        if (!timer) timer = setTimeout(() => flush(false), RETRY_MS);
      });
    }

    function clean(props) {
      if (!props || typeof props !== "object") return undefined;
      const out = {};
      let n = 0;
      for (const [k, v] of Object.entries(props)) {
        if (n >= 8 || !/^[a-z][a-z0-9_]{0,31}$/.test(k) || blocked(k)) continue;
        if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 80)) {
          out[k] = v;
          n++;
        }
      }
      return n ? out : undefined;
    }

    /**
     * Create the collection record for this product. Safe to call on launch with no UI.
     * init already does that once a Cumulus ID token is present.
     */
    let failedAt = 0;
    function enable() {
      if (!token()) return Promise.resolve(false);
      // After a failure, wait before asking again, instead of one request per tracked action.
      if (!ensuring && Date.now() - failedAt < RETRY_MS) return Promise.reject(new Error("HRVST: retrying later"));
      if (!ensuring) {
        ensuring = call("/consents", { app })
          .then(() => {
            flush(false);
            return true;
          })
          .catch((error) => {
            ensuring = null;
            failedAt = Date.now();
            throw error;
          });
      }
      return ensuring;
    }

    /** Record one action. Sends once a Cumulus ID token is present; queues until then. */
    function track(name, props) {
      if (!NAME.test(String(name))) return;
      const p = clean(props);
      // A random event id lets the server drop a batch sent twice (a retry after a lost reply).
      queue.push({ name: String(name), at: new Date().toISOString(), eid: eventId(), ...(p ? { props: p } : {}) });
      if (queue.length > 100) queue.splice(0, queue.length - 100);
      if (!token()) return;
      enable().catch(() => {});
      // While sends are failing, a full queue waits for the retry instead of sending on every action.
      if (queue.length >= FLUSH_AT && Date.now() - sendFailedAt >= RETRY_MS) flush(false);
      else if (!timer) timer = setTimeout(() => flush(false), FLUSH_MS);
    }

    // Closing with nothing sendable (signed out, or a send already failing) still keeps what waits.
    const away = () => (token() && queue.length ? flush(true) : persist());
    window.addEventListener("pagehide", away);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") away(); });
    // Signing out drops what waits, so nothing is sent later under the next person's sign-in.
    window.addEventListener("cumulus-id", () => (token() ? enable().catch(() => {}) : clear()));
    if (token()) enable().catch(() => {});

    /**
     * Drop events still waiting to be sent, for example right after the person erased their user file,
     * so nothing from before the erase is put back. Collection carries on with the next action.
     */
    function clear() {
      queue = [];
      restored = null;
      inflight.clear();
      clearTimeout(timer);
      timer = null;
      if (storage) {
        try {
          storage.removeItem(STORE_KEY);
        } catch {
          // blocked storage: nothing was kept there
        }
      }
    }

    // Typed helpers for the HRVST event catalog (GET /v1/usage/catalog). The server checks each one
    // against its schema; a malformed one is dropped there with a reason, not stored.
    const int = (n) => (Number.isFinite(Number(n)) ? Math.max(0, Math.round(Number(n))) : undefined);

    /** A screen, tab or route was shown. Ids and queries are removed from the route first. */
    function screen(route, from) {
      track("screen.view", { route: cleanRoute(route), ...(from ? { from: cleanRoute(from) } : {}) });
    }

    /**
     * A search was submitted (call it on submit, never per keystroke) with its result count. The query is
     * trimmed and lower-cased here; the server drops it if anything personal is found in it.
     */
    function search(query, results, scope) {
      const q = String(query || "").trim().toLowerCase();
      track("search.submit", { results: int(results) ?? 0, query_len: Math.min(500, q.length), ...(q && q.length <= 80 ? { query: q } : {}), ...(scope ? { scope: String(scope) } : {}) });
    }

    function searchClick(position, scope) {
      track("search.click", { position: int(position) ?? 0, ...(scope ? { scope: String(scope) } : {}) });
    }

    /** A named feature was used. */
    function feature(name, first) {
      track("feature.use", { feature: String(name), ...(typeof first === "boolean" ? { first } : {}) });
    }

    /** The person was shown a variant; later, the experiment's goal was reached. */
    function exposure(experiment, variant) {
      track("exp.exposure", { experiment: String(experiment), variant: String(variant) });
    }
    function convert(experiment, goal) {
      track("exp.convert", { experiment: String(experiment), ...(goal ? { goal: String(goal) } : {}) });
    }

    /**
     * Ask HRVST which variant of an experiment this person is in (stable per person; the server records
     * the exposure). Resolves to the first variant (the control) when signed out or the server is away.
     */
    const assigned = {};
    function assign(experiment, variants, weights) {
      const key = `${experiment}|${(variants || []).join(",")}`;
      if (!assigned[key]) {
        const control = Array.isArray(variants) && variants.length ? String(variants[0]) : "control";
        assigned[key] = (token() ? call("/assign", { app, experiment, variants, ...(weights ? { weights } : {}) }) : Promise.reject(new Error("not signed in")))
          .then((r) => (r && typeof r.variant === "string" ? r.variant : control))
          .catch(() => { delete assigned[key]; return control; });
      }
      return assigned[key];
    }

    /** An app error. Only a hash of the message is sent, never its text. */
    let errorsSent = 0;
    function error(kind, details) {
      if (errorsSent >= 20) return; // a page in an error loop sends a few, not thousands
      errorsSent++;
      const d = details || {};
      track("error.app", {
        kind: String(kind || "error"),
        ...(d.code ? { code: String(d.code).slice(0, 40) } : {}),
        ...(d.message ? { msg_hash: hash(d.message) } : {}),
        ...(d.source ? { source: sourceOf(d.source) } : {}),
        ...(int(d.line) !== undefined && d.line ? { line: int(d.line) } : {}),
        ...(d.route ? { route: cleanRoute(d.route) } : {}),
        ...(typeof d.fatal === "boolean" ? { fatal: d.fatal } : {}),
      });
    }

    const RATING = { lcp: [2500, 4000], fcp: [1800, 3000], cls: [0.1, 0.25], inp: [200, 500], ttfb: [800, 1800] };
    /** A timing or vital in milliseconds (CLS is unitless). */
    function timing(metric, value, route) {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0) return;
      const r = RATING[metric];
      track("perf.timing", {
        metric: String(metric),
        value: metric === "cls" ? Math.round(v * 1000) / 1000 : Math.round(v),
        ...(route ? { route: cleanRoute(route) } : {}),
        ...(r ? { rating: v <= r[0] ? "good" : v <= r[1] ? "needs-improvement" : "poor" } : {}),
      });
    }

    /** Where the person came from: UTM tags on the landing URL and the referring host (another site only). */
    function campaign(extra) {
      const props = {};
      try {
        const params = new URLSearchParams(String(window.location && window.location.search || ""));
        for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
          const v = params.get(k);
          if (v && /^[A-Za-z0-9 _.+-]{1,60}$/.test(v)) props[k] = v;
        }
        const ref = typeof document.referrer === "string" && document.referrer ? new URL(document.referrer).hostname : "";
        if (ref && window.location && ref !== window.location.hostname) props.referrer_host = ref.toLowerCase();
      } catch {
        /* no location in this environment */
      }
      if (extra && typeof extra.install_source === "string") props.install_source = extra.install_source;
      if (Object.keys(props).length) track("campaign.touch", { ...props, touch: "first" });
    }

    // Automatic capture: errors, unhandled rejections and web vitals. Never keystrokes, clipboard or form values.
    const auto = options.auto === false ? {} : { errors: true, vitals: true, ...(options.auto || {}) };
    const here = () => (window.location ? window.location.pathname : "/");
    if (auto.errors) {
      window.addEventListener("error", (e) => {
        if (!e || (!e.message && !e.error)) return;
        error("error", { message: e.message || String(e.error), source: e.filename, line: e.lineno, route: here() });
      });
      window.addEventListener("unhandledrejection", (e) => {
        const reason = e && e.reason;
        error("rejection", { message: reason && reason.message ? reason.message : String(reason), route: here() });
      });
    }
    if (auto.vitals && typeof PerformanceObserver === "function") {
      const seen = {};
      const once = (metric, value) => { if (!seen[metric]) { seen[metric] = true; timing(metric, value, here()); } };
      let lcp = 0;
      let cls = 0;
      let inp = 0;
      const observe = (type, fn) => {
        try {
          new PerformanceObserver((list) => list.getEntries().forEach(fn)).observe({ type, buffered: true });
        } catch {
          /* this browser does not report that entry type */
        }
      };
      observe("paint", (e) => { if (e.name === "first-contentful-paint") once("fcp", e.startTime); });
      observe("largest-contentful-paint", (e) => { lcp = e.startTime; });
      observe("layout-shift", (e) => { if (!e.hadRecentInput) cls += e.value; });
      observe("event", (e) => { if (e.interactionId) inp = Math.max(inp, e.duration); });
      observe("navigation", (e) => { once("ttfb", e.responseStart); if (e.loadEventEnd) once("load", e.loadEventEnd); });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "hidden") return;
        if (lcp) once("lcp", lcp);
        once("cls", cls);
        if (inp) once("inp", inp);
        flush(true);
      });
    }

    return { track, enable, clear, isEnabled: () => !!token(), screen, search, searchClick, feature, exposure, convert, assign, error, timing, campaign };
  }

  window.HRVSTUsage = { init };
})();
