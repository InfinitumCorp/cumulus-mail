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

  function init(options) {
    const app = String(options.app || "");
    const endpoint = String(options.endpoint || "").replace(/\/+$/, "");
    const token = typeof options.token === "function" ? options.token : () => null;
    let queue = [];
    let timer = null;
    let ensuring = null;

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
      const events = queue.splice(0, 100);
      call("/events", { app, events }, keepalive).then(() => { sendFailedAt = 0; }, (error) => {
        // A batch the server refused as malformed is dropped; anything else (offline, busy, signed out)
        // goes back to the front and is tried again later, still at most 100 waiting.
        if (error && (error.status === 400 || error.status === 413)) return;
        sendFailedAt = Date.now();
        queue.unshift(...events);
        if (queue.length > 100) queue.splice(100);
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
      queue.push({ name: String(name), at: new Date().toISOString(), ...(p ? { props: p } : {}) });
      if (queue.length > 100) queue.splice(0, queue.length - 100);
      if (!token()) return;
      enable().catch(() => {});
      // While sends are failing, a full queue waits for the retry instead of sending on every action.
      if (queue.length >= FLUSH_AT && Date.now() - sendFailedAt >= RETRY_MS) flush(false);
      else if (!timer) timer = setTimeout(() => flush(false), FLUSH_MS);
    }

    window.addEventListener("pagehide", () => flush(true));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(true); });
    window.addEventListener("cumulus-id", () => { if (token()) enable().catch(() => {}); });
    if (token()) enable().catch(() => {});

    /**
     * Drop events still waiting to be sent, for example right after the person erased their user file,
     * so nothing from before the erase is put back. Collection carries on with the next action.
     */
    function clear() {
      queue = [];
      clearTimeout(timer);
      timer = null;
    }

    return { track, enable, clear, isEnabled: () => !!token() };
  }

  window.HRVSTUsage = { init };
})();
