export interface GoogleTileHttpFailure {
  status: number;
  statusText: string;
  contentType: string | null;
  body: string | null;
}

export interface GoogleTileResourceTiming {
  responseStatus: number;
  durationMs: number;
}

/** Keep the public root path only. Tile paths, userinfo, signed query and hash are private. */
export function redactTileUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.origin === "https://tile.googleapis.com" && parsed.pathname === "/v1/3dtiles/root.json") {
      const clean = new URL(parsed.origin + parsed.pathname);
      for (const name of parsed.searchParams.keys()) {
        if (/^(g?key|googleKey|session|token|api_key)$/i.test(name)) clean.searchParams.set(name, "redacted");
      }
      return clean.href;
    }
  } catch { /* Relative or malformed content URLs are private too. */ }
  return "[provider URL]";
}

export function redactProviderUrls(text: string): string {
  return text.replace(/(?:[a-z][a-z\d+.-]*:)?\/\/[^\s)"'<>]+/gi, "[provider URL]");
}

const SIGN_IN = "Sign in again to use Google 3D Tiles.";
const PAUSED = "Google 3D Tiles are paused until the budget resets. Flat maps still work.";
const HOSTED_ORIGIN = "Unrecognized hosted tile origin or path.";
const NETWORK = "NetworkError when attempting to fetch resource.";

// Only known reasons leave the transport boundary. In particular, never print
// arbitrary exception text, nested causes, statusText, JSON or echoed keys.
function knownFailure(text: string): string | null {
  if (text === SIGN_IN || text === PAUSED || text === HOSTED_ORIGIN || text === NETWORK) return text;
  if (/API_KEY_HTTP_REFERRER_BLOCKED|refer+er.*(?:blocked|not allowed)/i.test(text)) return "Google blocked this page's referrer.";
  if (/API_KEY_SERVICE_BLOCKED|SERVICE_DISABLED|API (?:has not been used|is disabled)/i.test(text)) return "Map Tiles API access is disabled or restricted.";
  if (/API_KEY_INVALID|API key not valid/i.test(text)) return "API key not valid";
  if (/BILLING_DISABLED|billing (?:is )?disabled/i.test(text)) return "Google reports that billing is disabled.";
  if (/RESOURCE_EXHAUSTED|QUOTA_EXCEEDED/i.test(text)) return "Google reports a quota limit.";
  return null;
}

function statusFrom(text: string): number | undefined {
  const match = /(?:error code|status|HTTP)\s*[:=]?\s*([45]\d\d)\b/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

function explanation(status: number): string {
  if (status === 401 || status === 403) return "Access denied. Check the page origin, browser key and Map Tiles API restrictions.";
  if (status === 429) return "Request limit reached.";
  if (status >= 500) return "The tile service failed.";
  return "The tile request was rejected.";
}

/** The traversal library logs failures before dispatching load-error. */
export class GoogleTileError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export function safeGoogleTileError(error: unknown, phase: "network" | "renderer"): Error {
  if (error instanceof GoogleTileError) return error;
  const text = error instanceof Error ? error.message : "";
  if (error instanceof Error && error.name === "AbortError") {
    const cancelled = new Error("Tile request aborted.");
    cancelled.name = "AbortError";
    return cancelled;
  }
  const status = statusFrom(text);
  const reason = knownFailure(text) ?? (status ? explanation(status) :
    phase === "network" ? "Network or CORS failure. No readable HTTP response." : "Tile data could not be decoded or rendered.");
  return new GoogleTileError(status ? `HTTP ${status}. ${reason}` : reason, status);
}

/** Origins have independent storage and browser-key restrictions. Avoid reporting private hosts. */
function originContext(origin: string): string | null {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(parsed.hostname)) return parsed.origin;
    const kind = parsed.hostname.endsWith(".ts.net") ? "MagicDNS"
      : /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(parsed.hostname) ? "shared address" : "remote";
    return `${parsed.protocol.slice(0, -1).toUpperCase()} ${kind}`;
  } catch { return null; }
}

export function describeGoogleTileFailure(input: {
  error: unknown;
  url: string;
  http?: GoogleTileHttpFailure | null;
  resource?: GoogleTileResourceTiming | null;
  online?: boolean;
  origin?: string;
}): string {
  const stage = /(?:^|\/)root\.json(?:[?#]|$)/i.test(input.url) ? "root" : "content";
  const error = input.error;
  const network = error instanceof TypeError && /fetch|network|load failed/i.test(error.message);
  const safe = safeGoogleTileError(error, network ? "network" : "renderer");
  const status = input.http?.status ?? (safe instanceof GoogleTileError ? safe.status : undefined) ?? input.resource?.responseStatus;
  const lines = [`Google 3D Tiles ${stage}. ${network ? "TypeError: " : ""}${safe.message}`];
  if (status && status >= 400) {
    const reason = knownFailure(input.http?.body ?? "") ?? explanation(status);
    if (!safe.message.includes(reason)) lines.push(`http: ${status}${status === 403 ? " Forbidden" : ""}. ${reason}`);
  }
  if (input.resource) {
    const code = input.resource.responseStatus;
    lines.push(code > 0 ? `resource timing status: ${code}` : "resource timing status: hidden (0). Network, CORS and access failures can look alike.");
    lines.push(`resource timing duration: ${Math.round(input.resource.durationMs)} ms`);
  }
  if (input.online === false) lines.push("navigator.onLine: false");
  const origin = input.origin && originContext(input.origin);
  if (origin) lines.push(`page origin: ${origin}`);
  return lines.join("\n");
}

export async function readGoogleTileHttpFailure(response: Response): Promise<GoogleTileHttpFailure> {
  let body: string | null = null;
  try {
    body = knownFailure(await response.text());
  } catch { /* A status alone is still useful. */ }
  return { status: response.status, statusText: "", contentType: null, body };
}

export function latestResourceTiming(url: string, entries: readonly { name: string; duration: number; responseStatus?: number }[]): GoogleTileResourceTiming | null {
  let target: URL;
  try { target = new URL(url, "https://tile.googleapis.com"); } catch { return null; }
  const match = [...entries].reverse().find(entry => {
    try {
      const candidate = new URL(entry.name);
      return candidate.origin === target.origin && candidate.pathname === target.pathname;
    } catch { return false; }
  });
  if (!match) return null;
  const status = Number(match.responseStatus);
  return { responseStatus: Number.isFinite(status) ? status : 0, durationMs: match.duration };
}
