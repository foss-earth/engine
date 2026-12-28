import { describe, expect, it } from "vitest";
import {
  describeGoogleTileFailure,
  GoogleTileError,
  readGoogleTileHttpFailure,
  redactProviderUrls,
  redactTileUrl,
  safeGoogleTileError,
} from "../src/browser/describeGoogleTileFailure.js";

describe("Google tile failure reports", () => {
  it.each(["key", "gkey", "GKEY"])("keeps %s out of the logged url", parameter => {
    expect(redactTileUrl(`https://tile.googleapis.com/v1/3dtiles/root.json?${parameter}=secret&session=abc`)).toBe(
      `https://tile.googleapis.com/v1/3dtiles/root.json?${parameter}=redacted&session=redacted`,
    );
  });

  it("redacts signed content paths, non-root URLs, userinfo, and embedded URLs", () => {
    expect(redactTileUrl("https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/secret.glb?session=tok&key=k")).toBe("[provider URL]");
    expect(redactTileUrl("https://user:pass@private.example/tiles/1/2/3.glb?token=abc#frag")).toBe("[provider URL]");
    expect(redactTileUrl("datasets/CgA/files/tile.glb?session=abc")).toBe("[provider URL]");
    expect(redactProviderUrls("Failed fetching https://tile.googleapis.com/v1/3dtiles/datasets/a.glb?key=AIza123&session=xyz (status 403)"))
      .toBe("Failed fetching [provider URL] (status 403)");
  });

  it("includes the http body and says when the browser hid the status", () => {
    const report = describeGoogleTileFailure({
      error: new TypeError("NetworkError when attempting to fetch resource."),
      url: "https://tile.googleapis.com/v1/3dtiles/root.json",
      http: { status: 403, statusText: "Forbidden", contentType: "application/json", body: "{\"error\":{\"message\":\"API key not valid\"}}" },
      resource: { responseStatus: 0, durationMs: 42.2 },
      online: true,
      origin: "http://127.0.0.1:4174",
    });
    expect(report).toContain("TypeError: NetworkError when attempting to fetch resource.");
    expect(report).toContain("http: 403 Forbidden");
    expect(report).toContain("API key not valid");
    expect(report).toContain("resource timing status: hidden (0)");
    expect(report).toContain("page origin: http://127.0.0.1:4174");
    expect(report).not.toContain("navigator.onLine");
  });

  it("does not repeat an HTTP explanation already present in the transport error", () => {
    const report = describeGoogleTileFailure({
      error: new GoogleTileError("HTTP 403. Access denied. Check the page origin, browser key and Map Tiles API restrictions.", 403),
      url: "https://tile.googleapis.com/v1/3dtiles/root.json",
      http: { status: 403, statusText: "Forbidden", contentType: null, body: null },
    });
    expect(report.match(/Access denied/g)).toHaveLength(1);
    expect(report).not.toContain("http: 403 Forbidden");
  });

  it.each([
    ["http://100.93.204.5:8080", "page origin: HTTP shared address", "100.93.204.5"],
    ["http://mlt-1.taildb66ab.ts.net:8080", "page origin: HTTP MagicDNS", "taildb66ab"],
    ["https://dashboard.example.com", "page origin: HTTPS remote", "dashboard.example.com"],
    ["http://localhost:8080", "page origin: http://localhost:8080", null],
  ] as const)("reports origin context for %s without leaking private hostnames", (origin, expected, forbidden) => {
    const report = describeGoogleTileFailure({
      error: new GoogleTileError("HTTP 403. Access denied.", 403),
      url: "https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile.glb?session=secret-session&key=AIzaSecret",
      origin,
    });
    expect(report).toContain("Google 3D Tiles content.");
    expect(report).toContain(expected);
    expect(report).not.toContain("secret-session");
    expect(report).not.toContain("AIzaSecret");
    expect(report).not.toContain("tile.googleapis.com");
    if (forbidden) expect(report).not.toContain(forbidden);
  });

  it.each([
    ["API_KEY_HTTP_REFERRER_BLOCKED", "Google blocked this page's referrer."],
    ["API_KEY_SERVICE_BLOCKED", "Map Tiles API access is disabled or restricted."],
    ["API_KEY_INVALID", "API key not valid"],
    ["BILLING_DISABLED", "Google reports that billing is disabled."],
    ["RESOURCE_EXHAUSTED", "Google reports a quota limit."],
  ] as const)("classifies known Google HTTP error %s while stripping unknown response content", async (token, expected) => {
    const response = new Response(
      JSON.stringify({ error: { message: `${token} key=AIzaDoNotLeak url=https://tile.googleapis.com/secret` } }),
      { status: 403, statusText: "Forbidden" },
    );
    const parsed = await readGoogleTileHttpFailure(response);
    expect(parsed.status).toBe(403);
    expect(parsed.body).toBe(expected);
    expect(parsed.body).not.toContain("AIzaDoNotLeak");
    expect(parsed.body).not.toContain("https://");
  });

  it("drops raw exception URLs and unknown text at the transport and renderer boundary", () => {
    const netErr = safeGoogleTileError(new Error("GET https://tile.googleapis.com/v1/3dtiles/a.glb?key=AIzaSecret failed"), "network");
    expect(netErr.message).toBe("Network or CORS failure. No readable HTTP response.");
    expect(netErr.message).not.toContain("tile.googleapis.com");
    expect(netErr.message).not.toContain("AIzaSecret");

    const renderErr = safeGoogleTileError(new Error("Bad glTF at https://tile.googleapis.com/x.glb?session=sec"), "renderer");
    expect(renderErr.message).toBe("Tile data could not be decoded or rendered.");
    expect(renderErr.message).not.toContain("sec");

    const abortErr = safeGoogleTileError(Object.assign(new Error("aborted https://secret"), { name: "AbortError" }), "network");
    expect(abortErr.name).toBe("AbortError");
    expect(abortErr.message).not.toContain("secret");
  });
});
