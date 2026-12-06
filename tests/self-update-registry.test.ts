import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY,
  ENV_NPM_REGISTRY,
  MAX_DIST_TAGS_BYTES,
  MAX_NPMRC_BYTES,
  MAX_PACKUMENT_BYTES,
  fetchLatestVersion,
  normalizeRegistryUrl,
  readUserNpmrc,
  resolveRegistryUrl,
} from "../src/self-update/registry.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soltask-reg-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("normalizeRegistryUrl", () => {
  it("normalizes HTTPS registries and loopback HTTP registries while preserving base paths", () => {
    expect(normalizeRegistryUrl("https://registry.npmjs.org/")).toBe("https://registry.npmjs.org");
    expect(normalizeRegistryUrl("  https://registry.example.com/npm/public///  ")).toBe(
      "https://registry.example.com/npm/public",
    );
    expect(normalizeRegistryUrl("https://mirror.example.org:8443/v1/")).toBe("https://mirror.example.org:8443/v1");
    expect(normalizeRegistryUrl("http://127.0.0.1:4873/")).toBe("http://127.0.0.1:4873");
    expect(normalizeRegistryUrl("http://localhost:4873/npm/")).toBe("http://localhost:4873/npm");
    expect(normalizeRegistryUrl("http://[::1]:4873/")).toBe("http://[::1]:4873");
  });

  it("rejects non-loopback HTTP, non-http(s), credentials, queries, fragments, control chars, and bad ports", () => {
    for (const invalid of [
      undefined,
      "",
      "   ",
      "http://registry.example.com",
      "http://mirror.example.org:8080/npm",
      "ftp://registry.example.com",
      "file:///tmp/registry",
      "javascript:alert(1)",
      "https://user:pass@registry.example.com",
      "https://token@registry.example.com",
      "https://registry.example.com?token=secret",
      "https://registry.example.com#frag",
      "https://registry.example.com/\nheader",
      "https://registry.example.com/\r\n",
      "https://registry.example.com:0",
      "https://registry.example.com:70000",
      "not-a-url",
      "https://",
    ]) {
      expect(normalizeRegistryUrl(invalid), String(invalid)).toBeUndefined();
    }
  });
});

describe("readUserNpmrc and resolveRegistryUrl", () => {
  it("reads user .npmrc cleanly and refuses missing, symlinked, directory, or oversized files", () => {
    const home = tempDir();
    expect(readUserNpmrc(home)).toBeUndefined();

    const npmrc = join(home, ".npmrc");
    writeFileSync(npmrc, "registry=https://mirror.example.org/npm/\n");
    expect(readUserNpmrc(home)).toBe("registry=https://mirror.example.org/npm/\n");

    // Oversized file (> 64 KiB) is refused.
    writeFileSync(npmrc, "a".repeat(MAX_NPMRC_BYTES + 1));
    expect(readUserNpmrc(home)).toBeUndefined();

    // Symlinked .npmrc is refused.
    const target = join(home, "real-npmrc");
    writeFileSync(target, "registry=https://mirror.example.org/\n");
    rmSync(npmrc);
    symlinkSync(target, npmrc);
    expect(readUserNpmrc(home)).toBeUndefined();
  });

  it("applies precedence SOLTASK_NPM_REGISTRY > npm_config_registry > last-wins .npmrc > default", () => {
    const npmrc = [
      "# comment",
      "; another comment",
      "@scope:registry=https://scoped.example.org/",
      'registry = "https://first.example.com/"',
      "registry='https://second.example.org/npm/'",
    ].join("\n");

    expect(
      resolveRegistryUrl(
        {
          [ENV_NPM_REGISTRY]: "https://override.example.com/",
          npm_config_registry: "https://env.example.org/",
        },
        npmrc,
      ),
    ).toBe("https://override.example.com");

    expect(
      resolveRegistryUrl(
        {
          [ENV_NPM_REGISTRY]: "http://insecure.example.com/",
          npm_config_registry: "https://env.example.org/r/",
        },
        npmrc,
      ),
    ).toBe("https://env.example.org/r");

    // Case-insensitive NPM_CONFIG_REGISTRY fallback works too.
    expect(resolveRegistryUrl({ NPM_CONFIG_REGISTRY: "https://upper.example.org/" }, npmrc)).toBe(
      "https://upper.example.org",
    );

    // Last-wins registry= in user .npmrc.
    expect(resolveRegistryUrl({}, npmrc)).toBe("https://second.example.org/npm");

    // Falls back to default when .npmrc last entry is invalid or absent.
    expect(resolveRegistryUrl({}, "registry=http://insecure.example.com/\n")).toBe(DEFAULT_NPM_REGISTRY);
    expect(resolveRegistryUrl({}, undefined)).toBe(DEFAULT_NPM_REGISTRY);
  });
});

describe("fetchLatestVersion", () => {
  it("exports expected defaults and byte caps", () => {
    expect(DEFAULT_NPM_REGISTRY).toBe("https://registry.npmjs.org");
    expect(ENV_NPM_REGISTRY).toBe("SOLTASK_NPM_REGISTRY");
    expect(DEFAULT_CHECK_TIMEOUT_MS).toBe(2_000);
    expect(MAX_DIST_TAGS_BYTES).toBe(256 * 1024);
    expect(MAX_PACKUMENT_BYTES).toBe(1024 * 1024);
    expect(MAX_NPMRC_BYTES).toBe(64 * 1024);
  });

  it("fetches dist-tags in a single request on the happy path", async () => {
    const calls: Array<{ url: string; accept: string | null; ua: string | null; redirect: string | undefined }> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        accept: headers.get("accept"),
        ua: headers.get("user-agent"),
        redirect: init?.redirect,
      });
      return Promise.resolve(jsonResponse({ latest: "0.3.0", next: "0.4.0-rc.1" }));
    };

    const result = await fetchLatestVersion("soltask", "https://registry.example.com/npm/", {
      fetchImpl,
      userAgent: "soltask/0.2.1",
    });
    expect(result).toEqual({ ok: true, latest: "0.3.0" });
    expect(calls).toEqual([
      {
        url: "https://registry.example.com/npm/-/package/soltask/dist-tags",
        accept: "application/json",
        ua: "soltask/0.2.1",
        redirect: "manual",
      },
    ]);
  });

  it("falls back to abbreviated packument ONLY on HTTP 400, 404, 405, or 501 with shared signal", async () => {
    for (const status of [400, 404, 405, 501]) {
      const signals: Array<AbortSignal | null | undefined> = [];
      const accepts: Array<string | null> = [];
      const urls: string[] = [];
      let cancelCalled = false;

      const fetchImpl: typeof fetch = (input, init) => {
        urls.push(String(input));
        signals.push(init?.signal);
        accepts.push(new Headers(init?.headers).get("accept"));
        if (urls.length === 1) {
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              cancelCalled = true;
            },
          });
          return Promise.resolve(new Response(stream, { status }));
        }
        return Promise.resolve(jsonResponse({ "dist-tags": { latest: "0.3.1" } }));
      };

      const result = await fetchLatestVersion("soltask", "https://registry.example.com", { fetchImpl });
      expect(result, `status ${status}`).toEqual({ ok: true, latest: "0.3.1" });
      expect(cancelCalled, `body canceled for ${status}`).toBe(true);
      expect(urls).toEqual([
        "https://registry.example.com/-/package/soltask/dist-tags",
        "https://registry.example.com/soltask",
      ]);
      expect(accepts).toEqual(["application/json", "application/vnd.npm.install-v1+json"]);
      expect(signals[0]).toBeDefined();
      expect(signals[0]).toBe(signals[1]);
    }
  });

  it("fails fast without a second request on 401, 403, 429, 500, 503, and network errors", async () => {
    for (const status of [401, 403, 429, 500, 502, 503, 504]) {
      let calls = 0;
      let canceled = false;
      const fetchImpl: typeof fetch = () => {
        calls += 1;
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            canceled = true;
          },
        });
        return Promise.resolve(new Response(stream, { status }));
      };
      const result = await fetchLatestVersion("soltask", "https://registry.example.com", { fetchImpl });
      expect(result.ok, `status ${status}`).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain(`HTTP ${status}`);
      }
      expect(calls, `single call for ${status}`).toBe(1);
      expect(canceled, `body canceled for ${status}`).toBe(true);
    }

    let netCalls = 0;
    const netFail = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => {
        netCalls += 1;
        return Promise.reject(new Error("connect ECONNREFUSED"));
      },
    });
    expect(netFail.ok).toBe(false);
    expect(netCalls).toBe(1);
  });

  it("enforces safe redirects up to 3 hops and blocks https->http downgrade, non-loopback http, credentials, and loops", async () => {
    // Valid 3-hop HTTPS redirect succeeds.
    const seen: string[] = [];
    const okRedirect: typeof fetch = (input) => {
      const url = String(input);
      seen.push(url);
      if (seen.length <= 3) {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: `https://mirror.example.org/hop${seen.length}` } }),
        );
      }
      return Promise.resolve(jsonResponse({ latest: "0.3.0" }));
    };
    expect(await fetchLatestVersion("soltask", "https://registry.example.com", { fetchImpl: okRedirect })).toEqual({
      ok: true,
      latest: "0.3.0",
    });
    expect(seen).toHaveLength(4);

    // 4th hop fails (too many redirects).
    const loopFetch: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "https://mirror.example.org/loop" } }));
    const loopRes = await fetchLatestVersion("soltask", "https://registry.example.com", { fetchImpl: loopFetch });
    expect(loopRes.ok).toBe(false);
    if (!loopRes.ok) {
      expect(loopRes.reason).toContain("redirect");
    }

    // HTTPS -> HTTP downgrade (even to loopback!) is refused.
    const downgradeFetch: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:4873/evil" } }));
    const downgradeRes = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: downgradeFetch,
    });
    expect(downgradeRes.ok).toBe(false);
    if (!downgradeRes.ok) {
      expect(downgradeRes.reason).toMatch(/downgrade|http/i);
    }

    // Loopback HTTP -> remote non-loopback HTTP redirect is refused.
    const remoteHttpFetch: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "http://mirror.example.org/tags" } }));
    const remoteHttpRes = await fetchLatestVersion("soltask", "http://127.0.0.1:4873", {
      fetchImpl: remoteHttpFetch,
    });
    expect(remoteHttpRes.ok).toBe(false);

    // Credentialed redirect is refused without leaking secret into reason.
    const credFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(null, { status: 301, headers: { location: "https://user:topsecret@mirror.example.org/tags" } }),
      );
    const credRes = await fetchLatestVersion("soltask", "https://registry.example.com", { fetchImpl: credFetch });
    expect(credRes.ok).toBe(false);
    if (!credRes.ok) {
      expect(credRes.reason).not.toContain("topsecret");
    }

    // Missing Location header fails cleanly.
    const missingLoc = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => Promise.resolve(new Response(null, { status: 302 })),
    });
    expect(missingLoc.ok).toBe(false);
  });

  it("enforces bounded body sizes for dist-tags (256 KiB) and packument (1 MiB) and validates SemVer", async () => {
    // Oversized dist-tags body is rejected.
    const hugeDistTags = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () =>
        Promise.resolve(
          new Response(`{"latest":"0.3.0","pad":"${"x".repeat(MAX_DIST_TAGS_BYTES + 100)}"}`, { status: 200 }),
        ),
    });
    expect(hugeDistTags.ok).toBe(false);
    if (!hugeDistTags.ok) {
      expect(hugeDistTags.reason).toContain("exceeded");
    }

    // Oversized packument body is rejected.
    let call = 0;
    const hugePackument = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => {
        call += 1;
        if (call === 1) {
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return Promise.resolve(
          new Response(`{"dist-tags":{"latest":"0.3.0"},"pad":"${"x".repeat(MAX_PACKUMENT_BYTES + 100)}"}`, {
            status: 200,
          }),
        );
      },
    });
    expect(hugePackument.ok).toBe(false);
    if (!hugePackument.ok) {
      expect(hugePackument.reason).toContain("exceeded");
    }

    // Malformed, v-prefixed, or invalid JSON latest fails.
    const badVersion = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => Promise.resolve(jsonResponse({ latest: "not-semver" })),
    });
    expect(badVersion.ok).toBe(false);

    const vPrefixed = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => Promise.resolve(jsonResponse({ latest: "v0.3.0" })),
    });
    expect(vPrefixed.ok).toBe(false);

    const badJson = await fetchLatestVersion("soltask", "https://registry.example.com", {
      fetchImpl: () => Promise.resolve(new Response("{invalid", { status: 200 })),
    });
    expect(badJson.ok).toBe(false);
  });

  it("rejects insecure or malformed registryUrl arguments with redacted error reasons", async () => {
    const insecure = await fetchLatestVersion("soltask", "http://registry.example.com", {
      fetchImpl: () => Promise.reject(new Error("should not call fetch")),
    });
    expect(insecure.ok).toBe(false);
    if (!insecure.ok) {
      expect(insecure.reason).toMatch(/insecure|loopback|https/i);
    }

    const withCreds = await fetchLatestVersion("soltask", "https://user:supersecret@registry.example.com?k=v", {
      fetchImpl: () => Promise.reject(new Error("should not call fetch")),
    });
    expect(withCreds.ok).toBe(false);
    if (!withCreds.ok) {
      expect(withCreds.reason).not.toContain("supersecret");
      expect(withCreds.reason).not.toContain("k=v");
    }
  });

  it("aborts slow responses when timeoutMs elapses", async () => {
    const slow = await fetchLatestVersion("soltask", "https://registry.example.com", {
      timeoutMs: 30,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
          });
        }),
    });
    expect(slow.ok).toBe(false);
  });
});
