import test from "node:test";
import assert from "node:assert/strict";
import {
  apiDownload,
  apiRequest,
  clearApiRefreshLock,
  setApiAuthHeaderProvider,
  setApiAuthLifecycle,
} from "../src/api/client.js";
import {
  mapOAuthErrorMessage,
  sanitizeReturnTo,
  validatePasswordClient,
} from "../src/utils/authRedirect.js";

test("sanitizeReturnTo blocks open redirects and auth redirect loops", () => {
  assert.equal(sanitizeReturnTo("/transactions?page=2&search=swiggy"), "/transactions?page=2&search=swiggy");
  assert.equal(sanitizeReturnTo("/accounts"), "/accounts");
  assert.equal(sanitizeReturnTo("https://evil.example/phish"), "/dashboard");
  assert.equal(sanitizeReturnTo("//evil.example/phish"), "/dashboard");
  assert.equal(sanitizeReturnTo("\\\\evil\\share"), "/dashboard");
  assert.equal(sanitizeReturnTo("javascript:alert(1)"), "/dashboard");
  assert.equal(sanitizeReturnTo("/login"), "/dashboard");
  assert.equal(sanitizeReturnTo("/register"), "/dashboard");
  assert.equal(sanitizeReturnTo("/oauth/callback?status=success"), "/dashboard");
  assert.equal(sanitizeReturnTo(null, "/uploads"), "/uploads");
});

test("validatePasswordClient and mapOAuthErrorMessage enforce client rules", () => {
  assert.equal(validatePasswordClient("short").valid, false);
  assert.equal(validatePasswordClient("alllowercase1").valid, false);
  assert.equal(validatePasswordClient("StrongPass1").valid, true);
  assert.match(mapOAuthErrorMessage("oauth_cancelled"), /cancelled/i);
  assert.match(mapOAuthErrorMessage("oauth_link_conflict"), /unverified/i);
  assert.match(mapOAuthErrorMessage("OAUTH_NONCE_MISMATCH"), /nonce/i);
  assert.match(mapOAuthErrorMessage("INVALID_GOOGLE_ID_TOKEN"), /ID token/i);
  assert.match(mapOAuthErrorMessage("INVALID_GOOGLE_CLAIMS"), /claims/i);
  assert.match(mapOAuthErrorMessage("MISSING_ID_TOKEN"), /identity token/i);
  assert.match(mapOAuthErrorMessage("MISSING_AUTHORIZATION_CODE"), /authorization code/i);
  assert.match(mapOAuthErrorMessage("oauth_failed"), /did not succeed/i);
});

test("client coalesces concurrent 401 responses into a single refresh and retries once", async () => {
  const originalFetch = globalThis.fetch;
  let currentToken = "expired-token";
  let refreshCalls = 0;
  let expiredCallbackCalls = 0;

  try {
    setApiAuthHeaderProvider(() => ({ Authorization: `Bearer ${currentToken}` }));
    setApiAuthLifecycle({
      refreshAccessToken: async () => {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        currentToken = "fresh-token";
        return currentToken;
      },
      onSessionExpired: async () => {
        expiredCallbackCalls += 1;
      },
    });

    globalThis.fetch = async (_url, opts) => {
      assert.equal(opts.credentials, "include");
      if (opts.headers.Authorization === "Bearer expired-token") {
        return new Response(JSON.stringify({ success: false, error: { code: "TOKEN_EXPIRED" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      assert.equal(opts.headers.Authorization, "Bearer fresh-token");
      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const [a, b, c] = await Promise.all([
      apiRequest("/api/accounts"),
      apiRequest("/api/categories"),
      apiRequest("/api/analytics/dashboard"),
    ]);

    assert.deepEqual(a, { ok: true });
    assert.deepEqual(b, { ok: true });
    assert.deepEqual(c, { ok: true });
    assert.equal(refreshCalls, 1, "Concurrent 401s must share one refresh request");
    assert.equal(expiredCallbackCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    clearApiRefreshLock();
    setApiAuthHeaderProvider(() => ({}));
    setApiAuthLifecycle({});
  }
});

test("client does not retry infinitely when refresh fails or on /api/auth/login", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let refreshCount = 0;
  let expiredCount = 0;

  try {
    setApiAuthHeaderProvider(() => ({ Authorization: "Bearer stale-token" }));
    setApiAuthLifecycle({
      refreshAccessToken: async () => {
        refreshCount += 1;
        return null;
      },
      onSessionExpired: async () => {
        expiredCount += 1;
      },
    });

    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({ success: false, error: { code: "UNAUTHORIZED", message: "No session" } }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    };

    await assert.rejects(() => apiDownload("/api/transactions/export?format=csv"));
    assert.equal(refreshCount, 1);
    assert.equal(expiredCount, 1);
    assert.equal(fetchCount, 1);

    // Non-refreshable auth login endpoint never calls refreshAccessToken
    refreshCount = 0;
    expiredCount = 0;
    await assert.rejects(() =>
      apiRequest("/api/auth/login", { method: "POST", body: { email: "a@b.com", password: "bad" } })
    );
    assert.equal(refreshCount, 0);
    assert.equal(expiredCount, 0);

    // Non-refreshable auth login endpoint with full origin URL also skips refresh
    await assert.rejects(() =>
      apiRequest("https://smartspend-1-3i4t.onrender.com/api/auth/login", {
        method: "POST",
        body: { email: "a@b.com", password: "bad" },
      })
    );
    assert.equal(refreshCount, 0);
    assert.equal(expiredCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    clearApiRefreshLock();
    setApiAuthHeaderProvider(() => ({}));
    setApiAuthLifecycle({});
  }
});

test("apiDownload preserves credentials: include and retries once after single-flight 401 refresh", async () => {
  const originalFetch = globalThis.fetch;
  let currentToken = "expired-export-token";
  let refreshCalls = 0;
  let fetchCalls = 0;

  try {
    setApiAuthHeaderProvider(() => ({ Authorization: `Bearer ${currentToken}` }));
    setApiAuthLifecycle({
      refreshAccessToken: async () => {
        refreshCalls += 1;
        currentToken = "fresh-export-token";
        return currentToken;
      },
      onSessionExpired: async () => {
        throw new Error("Should not expire when refresh succeeds");
      },
    });

    globalThis.fetch = async (url, opts) => {
      fetchCalls += 1;
      assert.equal(url, "/api/transactions/export?format=csv");
      assert.equal(opts.credentials, "include");
      if (opts.headers.Authorization === "Bearer expired-export-token") {
        return new Response(JSON.stringify({ success: false, error: { code: "TOKEN_EXPIRED" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      assert.equal(opts.headers.Authorization, "Bearer fresh-export-token");
      return new Response("id,amount\n1,100.00", {
        status: 200,
        headers: {
          "Content-Type": "text/csv",
          "Content-Disposition": 'attachment; filename="export.csv"',
          "X-Export-Row-Count": "1",
        },
      });
    };

    const result = await apiDownload("/api/transactions/export?format=csv");
    assert.equal(refreshCalls, 1);
    assert.equal(fetchCalls, 2);
    assert.equal(result.filename, "export.csv");
    assert.equal(result.rowCount, "1");
  } finally {
    globalThis.fetch = originalFetch;
    clearApiRefreshLock();
    setApiAuthHeaderProvider(() => ({}));
    setApiAuthLifecycle({});
  }
});
