/**
 * Content-Security-Policy for both copies (src/start.ts sets it on every HTML response).
 *
 * Strict and nonce-based: scripts run only from this origin or with this response's nonce, which
 * TanStack Router puts on its own inline bootstrap (router `ssr.nonce`, read back on the client from
 * `<meta property="csp-nonce">`). No third-party origin is allowed, with one explicit exception: while
 * the platform extensions script is switched on (VITE_GROK_EXTENSIONS=1; off by default and in every
 * deploy, never on the Russia copy, see scripts/grok-pwa-shared.mjs), its single script URL is allowed,
 * and nothing else on that host.
 *
 * `MAIL_CSP` stages it:
 *   enforce      Content-Security-Policy (the default for a production build)
 *   report-only  Content-Security-Policy-Report-Only: violations are reported, nothing is blocked. For
 *                checking a copy before turning enforcement on.
 * Either way, browsers send each violation to /api/csp-report, which logs a `csp.violation` metric line.
 *   off          no CSP header
 * The development server never gets one (Vite injects its own inline scripts).
 *
 * Pure: no environment or request access here, so every rule is testable.
 */
export type CspMode = "enforce" | "report-only" | "off";

export const GROK_EXTENSIONS_URL = "https://grok.com/grok-app-builder/extensions.js";

/** Where browsers send violation reports (src/routes/api/csp-report.ts). */
export const CSP_REPORT_PATH = "/api/csp-report";
/** The Reporting-Endpoints header value that names `csp` for the report-to directive. */
export const CSP_REPORTING_ENDPOINTS = `csp="${CSP_REPORT_PATH}"`;

export function cspMode(env: Record<string, string | undefined>, production: boolean): CspMode {
  const value = env.MAIL_CSP?.trim().toLowerCase();
  if (value === "enforce" || value === "report-only" || value === "off") return value;
  return production ? "enforce" : "off";
}

export function cspHeaderName(mode: Exclude<CspMode, "off">): string {
  return mode === "enforce" ? "content-security-policy" : "content-security-policy-report-only";
}

/** 128 random bits, base64. A fresh one per response. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

/** Amplitude ingestion hosts. The SDK is bundled, so script-src gains no third-party host. */
export const AMPLITUDE_HOSTS = ["https://api2.amplitude.com", "https://api.amplitude.com"];

/**
 * `hrvstOrigin`: the HRVST server's origin while HRVST usage collection is configured for this copy
 * (src/lib/hrvst/config.ts). Only connect-src gains it; scripts never load from there (the collector is a
 * copy served from this origin).
 */
export function buildCsp(options: { nonce: string; extensionsScript?: boolean; hrvstOrigin?: string | null }): string {
  const script = ["'self'", `'nonce-${options.nonce}'`, ...(options.extensionsScript ? [GROK_EXTENSIONS_URL] : [])];
  const directives: Array<[string, string[]]> = [
    ["default-src", ["'self'"]],
    ["script-src", script],
    ["style-src", ["'self'", `'nonce-${options.nonce}'`]],
    // React `style={{…}}` attributes. Attribute styles cannot run script; elements and sheets stay strict.
    ["style-src-attr", ["'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'", "data:"]],
    // Amplitude analytics ingestion (page views and sessions only; src/lib/infinitum-amplitude.ts).
    // HRVST usage events (src/lib/hrvst), only when HRVST_USAGE_URL is set.
    ["connect-src", ["'self'", ...AMPLITUDE_HOSTS, ...(options.hrvstOrigin ? [options.hrvstOrigin] : [])]],
    ["media-src", ["'self'", "blob:"]],
    ["frame-src", ["'self'", "blob:"]],
    ["worker-src", ["'self'"]],
    ["manifest-src", ["'self'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
    // Violations are reported to this origin (src/routes/api/csp-report.ts): report-uri for Firefox and
    // Safari, report-to (with the Reporting-Endpoints header, CSP_REPORTING_ENDPOINTS) for Chromium.
    ["report-uri", [CSP_REPORT_PATH]],
    ["report-to", ["csp"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}
