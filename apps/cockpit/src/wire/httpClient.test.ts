import { describe, expect, it, vi } from "vite-plus/test";

import {
  CockpitHttpError,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  bootstrapLocalAuth,
  consumeLaunchFragment,
  fetchAuthSession,
  fetchShellSnapshot,
  fetchThreadHistory,
  signInWithToken,
  uploadAttachmentFile,
} from "./httpClient.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("httpClient", () => {
  it("consumes a nonce-free warm link and preserves unrelated fragment fields", () => {
    const replaceState = vi.fn();
    const launch = consumeLaunchFragment({
      locationObj: { pathname: "/", search: "", hash: "#section&thread=task%3Achild&foo=a%20b" },
      historyObj: { replaceState },
    });
    expect(launch).toEqual({ nonce: null, threadId: "task:child" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/#section&foo=a%20b");
  });

  it("consumes the oldest attention intent with or without a launch nonce", async () => {
    const replaceState = vi.fn();
    const locationObj = { pathname: "/", search: "", hash: "#nonce=once&attention=oldest&section" };
    const session = await bootstrapLocalAuth({
      fetchImpl: async () => jsonResponse({ authenticated: true, mode: "local" }),
      locationObj,
      historyObj: { replaceState },
    });
    expect(session.pendingAttention).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/#section");
    locationObj.hash = "#attention=oldest";
    expect(
      consumeLaunchFragment({ locationObj, historyObj: { replaceState } }).pendingAttention,
    ).toBe(true);
    expect(replaceState).toHaveBeenLastCalledWith(null, "", "/");
  });

  it("rejects an unexpected compacted thread history page", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        snapshotSequence: 50,
        items: [],
        nextCursor: null,
        hasMoreHistory: false,
        ids: [],
      }),
    );
    const params = { cursor: "cur-1", compactIds: "1" };
    await expect(fetchThreadHistory("thread-1", params, { fetchImpl })).rejects.toThrow(
      "Unexpected compacted thread history page.",
    );
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "/api/orchestration/threads/thread-1/history?cursor=cur-1",
      expect.anything(),
    );
  });

  it("scrubs #nonce immediately via history.replaceState before POST /api/auth/session and then queries GET /api/auth/session", async () => {
    const events: string[] = [];
    const locationObj = {
      pathname: "/threads/t-1",
      search: "?tab=active",
      hash: "#nonce=secret-launch-nonce&thread=delegated%3Achild%253Aencoded&section",
    };
    const historyObj = {
      replaceState: vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
        events.push(`replaceState:${String(url)}`);
        locationObj.hash = "#section";
      }),
    };

    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      events.push(`fetch:${init?.method ?? "GET"}:${url}`);
      calls.push({ url, init });
      if (init?.method === "POST") {
        // Hash must already be cleared before the POST even executes.
        expect(locationObj.hash).toBe("#section");
        return jsonResponse({ authenticated: true, mode: "local", environmentId: "env-1" });
      }
      return jsonResponse({ authenticated: true, mode: "local", environmentId: "env-1" });
    }) as unknown as typeof fetch;

    const session = await bootstrapLocalAuth({ fetchImpl, locationObj, historyObj });

    expect(session).toEqual({
      authenticated: true,
      mode: "local",
      environmentId: "env-1",
      pendingThreadId: "delegated:child%3Aencoded",
    });
    expect(events).toEqual([
      "replaceState:/threads/t-1?tab=active#section",
      "fetch:POST:/api/auth/session",
      "fetch:GET:/api/auth/session",
    ]);
    expect(calls[0]?.init?.credentials).toBe("same-origin");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ nonce: "secret-launch-nonce" });
    expect(calls[1]?.init?.credentials).toBe("same-origin");
  });

  it("queries GET /api/auth/session directly when no #nonce is present and falls back cleanly on 401 stale nonce", async () => {
    const fetchNoNonce = vi.fn(async () =>
      jsonResponse({ authenticated: false, mode: "local" }),
    ) as unknown as typeof fetch;

    const unauthed = await fetchAuthSession({ fetchImpl: fetchNoNonce });
    expect(unauthed).toEqual({ authenticated: false, mode: "local" });
    expect(
      await bootstrapLocalAuth({
        fetchImpl: fetchNoNonce,
        locationObj: { pathname: "/", search: "", hash: "" },
        historyObj: { replaceState: vi.fn() },
      }),
    ).toEqual({ authenticated: false, mode: "local" });
    expect(fetchNoNonce).toHaveBeenCalledTimes(2);

    const fetchStaleNonce = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-1",
          },
          401,
        );
      }
      return jsonResponse({ authenticated: true, mode: "local", environmentId: "env-cookie" });
    }) as unknown as typeof fetch;

    const replaceState = vi.fn();
    const recovered = await bootstrapLocalAuth({
      fetchImpl: fetchStaleNonce,
      locationObj: { pathname: "/", search: "", hash: "#nonce=stale" },
      historyObj: { replaceState },
    });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(recovered).toEqual({
      authenticated: true,
      mode: "local",
      environmentId: "env-cookie",
    });
  });

  it("signs in with same-origin credentials", async () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ authenticated: true, mode: "local", environmentId: "env-1" });
    }) as unknown as typeof fetch;

    const signedIn = await signInWithToken("owner-token-123", { fetchImpl });
    expect(signedIn.authenticated).toBe(true);
    expect(calls[0]?.url).toBe("/api/auth/session");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ token: "owner-token-123" });
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("same-origin");
  });

  it("sends x-hobotnica-orchestration-protocol: 2 on both fetchShellSnapshot and fetchThreadHistory (including view=work)", async () => {
    const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url: String(input), headers });
      expect(init?.credentials).toBe("same-origin");
      return jsonResponse({
        snapshotSequence: 50,
        items: [],
        nextCursor: null,
        hasMoreHistory: false,
      });
    }) as unknown as typeof fetch;

    await fetchShellSnapshot(
      { omitIdleSubagents: "1", omitOlderSettled: "1", resumeFrom: "12" },
      { fetchImpl },
    );
    await fetchThreadHistory(
      "thread/with space",
      { cursor: "cur-1", deferWork: "1" },
      { fetchImpl },
    );
    await fetchThreadHistory(
      "thread-1",
      { cursor: "work-cur-9", throughEntryId: "item-anchor-1", view: "work" },
      { fetchImpl },
    );

    expect(requests[0]).toEqual({
      url: "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1&resumeFrom=12",
      headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION },
    });
    expect(requests[1]).toEqual({
      url: "/api/orchestration/threads/thread%2Fwith%20space/history?cursor=cur-1&deferWork=1",
      headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION },
    });
    expect(requests[2]).toEqual({
      url: "/api/orchestration/threads/thread-1/history?cursor=work-cur-9&throughEntryId=item-anchor-1&view=work",
      headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION },
    });
  });

  it("uploads attachment raw bytes and succeeds on 204 No Content without calling response.json()", async () => {
    const jsonSpy = vi.fn(() => {
      throw new Error("response.json() must never be called for 204 No Content");
    });
    let capturedInit: RequestInit | undefined;
    let capturedUrl = "";

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return {
        status: 204,
        ok: true,
        statusText: "No Content",
        json: jsonSpy,
        text: vi.fn(async () => ""),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const bytes = new Uint8Array([137, 80, 78, 71]);
    await expect(
      uploadAttachmentFile("/api/attachments/upload/signed-tok-1", bytes, {
        contentType: "image/png",
        fetchImpl,
      }),
    ).resolves.toBeUndefined();

    expect(capturedUrl).toBe("/api/attachments/upload/signed-tok-1");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.credentials).toBe("same-origin");
    expect(capturedInit?.headers).toEqual({ "content-type": "image/png" });
    expect(jsonSpy).not.toHaveBeenCalled();

    await expect(
      uploadAttachmentFile("https://evil.example/upload", bytes, { fetchImpl }),
    ).rejects.toBeInstanceOf(CockpitHttpError);

    // Reject protocol-relative and backslash-prefixed URLs that could escape same-origin.
    await expect(
      uploadAttachmentFile("//evil.example/upload", bytes, { fetchImpl }),
    ).rejects.toMatchObject({ name: "CockpitHttpError", status: 400 });
    await expect(
      uploadAttachmentFile("/\\evil.example/upload", bytes, { fetchImpl }),
    ).rejects.toMatchObject({ name: "CockpitHttpError", status: 400 });
  });
});
