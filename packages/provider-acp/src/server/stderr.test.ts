import { describe, expect, it } from "vite-plus/test";

import {
  appendAcpStderrTail,
  INITIAL_ACP_STDERR_LINE_STATE,
  sanitizeAcpStderrExcerpt,
  sanitizeAcpStderrLogLine,
  takeAcpStderrLines,
} from "./stderr.ts";

describe("AcpStderr", () => {
  it("splits stderr into whole lines and holds the unterminated tail", () => {
    const first = takeAcpStderrLines(INITIAL_ACP_STDERR_LINE_STATE, "one\r\ntw");
    expect(first).toEqual({ lines: ["one"], state: { pending: "tw", discarding: false } });
    const second = takeAcpStderrLines(first.state, "o\n\n  \nthree");
    expect(second).toEqual({ lines: ["two"], state: { pending: "three", discarding: false } });
  });

  it("drops a line longer than 64 KiB through its newline without leaking a split secret", () => {
    const secret = "zai-secret.0123456789abcdefSUFFIX";
    // The secret straddles the 64 KiB cut, so its suffix lands in the next chunk.
    const padding = "x".repeat(65_536 - 10);
    const chunks = [
      `${padding}${secret.slice(0, 20)}`,
      `${secret.slice(20)}${"y".repeat(1_000)}`,
      `still the same line ${secret}`,
      `\nnext line ok\nhalf`,
      ` done\n`,
    ];
    let state = INITIAL_ACP_STDERR_LINE_STATE;
    const logged: Array<string> = [];
    for (const chunk of chunks) {
      const taken = takeAcpStderrLines(state, chunk);
      state = taken.state;
      logged.push(...taken.lines);
    }
    expect(logged).toEqual(["next line ok", "half done"]);
    expect(logged.join("\n")).not.toContain("SUFFIX");
    expect(state).toEqual({ pending: "", discarding: false });

    const overflow = takeAcpStderrLines(INITIAL_ACP_STDERR_LINE_STATE, "x".repeat(70_000));
    expect(overflow).toEqual({ lines: [], state: { pending: "", discarding: true } });
    expect(takeAcpStderrLines(overflow.state, "SUFFIX")).toEqual({
      lines: [],
      state: overflow.state,
    });
  });

  it("redacts a logged stderr line before cutting it to length", () => {
    const secret = "glm-key.0123456789abcdef";
    const line = sanitizeAcpStderrLogLine(
      `status=401 ${secret} ${"y".repeat(5_000)}`,
      "/home/server",
      {},
      [secret],
    );
    expect(line.startsWith("status=401 [redacted] ")).toBe(true);
    expect(line).toHaveLength(4_096);
  });

  it("redacts structured secrets from logged stderr lines", () => {
    const zaiKey = "0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOp";
    const lines = [
      '{"error":"bad","access_token":"ya29.access-token-value"}',
      "GET /api/paas/v4/chat?key=query-key-value&model=glm",
      "request to https://open.bigmodel.cn/api?token=url-token-value failed",
      "config api_key=plain-api-key-value retry",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature-value",
      "xai key xai-ABCDEFGHIJKLMNOPQRSTUVWX",
      "google key AIzaSyA0123456789abcdefghijklmnopqrstu",
      `401 for key ${zaiKey} and "${JSON.stringify(zaiKey).slice(1, -1)}" and ${encodeURIComponent(zaiKey)}`,
    ].map((line) => sanitizeAcpStderrLogLine(line, "/home/server", {}, [zaiKey]));
    const joined = lines.join("\n");
    for (const secret of [
      "ya29.access-token-value",
      "query-key-value",
      "url-token-value",
      "plain-api-key-value",
      "signature-value",
      "xai-ABCDEFGHIJKLMNOPQRSTUVWX",
      "AIzaSyA0123456789abcdefghijklmnopqrstu",
      zaiKey,
      "AbCdEfGhIjKlMnOp",
    ]) {
      expect(joined).not.toContain(secret);
    }
    expect(lines[0]).toContain('"access_token":"[REDACTED]"');
    expect(lines[1]).toContain("?key=[REDACTED]&model=glm");
  });

  it("redacts home paths, pairing URLs, and tokens from stderr excerpts", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "Invalid project config at /Users/ada/.cursor/cli.json",
        "Authorization: Bearer secret-token-value",
        "Sign in: https://accounts.google.com/o/oauth2/v2/auth?state=oauth-state-value",
        "Visit http://localhost:5733/pair#token=ABCDEF for pairing",
        "key=sk-abcdefghijklmnopqrstuv",
      ].join("\n"),
      "/home/server",
      { HOME: "/Users/ada" },
    );

    expect(excerpt).toContain("Invalid project config at ~/.cursor/cli.json");
    expect(excerpt).toContain("Bearer [redacted]");
    expect(excerpt).toContain("[pairing-url]");
    expect(excerpt).toContain("[redacted]");
    expect(excerpt).not.toContain("secret-token-value");
    expect(excerpt).not.toContain("ABCDEF");
    expect(excerpt).toContain("[sign-in-url]");
    expect(excerpt).not.toContain("oauth-state-value");
    expect(excerpt).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  it("redacts hyphenated OpenAI project keys and header credentials", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "openai=sk-proj-abcdefghijklmnopqrstuvwxyz012345",
        "svc=sk-svcacct-abcdefghijklmnopqrstuvwxyz012345",
        "anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
        "Authorization: Basic dXNlcjpwYXNz",
        "x-api-key: ant-api-key-value",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toContain("[redacted]");
    expect(excerpt).toContain("Authorization: Basic [redacted]");
    expect(excerpt).toContain("x-api-key: [redacted]");
    expect(excerpt).not.toContain("sk-proj-");
    expect(excerpt).not.toContain("sk-svcacct-");
    expect(excerpt).not.toContain("sk-ant-api03-");
    expect(excerpt).not.toContain("abcdefghijklmnopqrstuvwxyz012345");
    expect(excerpt).not.toContain("dXNlcjpwYXNz");
    expect(excerpt).not.toContain("ant-api-key-value");
  });

  it("redacts the whole key when its body contains underscores", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "anthropic=sk-ant-api03-AbCdEf_GhIjKlMnOpQr-StUvWx_yz0123456789-AA",
        "openai=sk-proj-AbCdEfGhIj_KlMnOpQrStUv-WxYz_0123456789",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toBe("anthropic=[redacted]\nopenai=[redacted]");
  });

  it("redacts literal instance secrets that match no token pattern", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "auth failed for key 1234567890abcdef.SecretPart9876",
        "retrying with 1234567890abcdef.SecretPart9876-suffix",
        "short=abc1234",
      ].join("\n"),
      "/home/server",
      {},
      [
        "1234567890abcdef.SecretPart9876",
        "1234567890abcdef.SecretPart9876-suffix",
        "  1234567890abcdef.SecretPart9876  ",
        "abc1234",
        "",
      ],
    );

    expect(excerpt).toBe("auth failed for key [redacted]\nretrying with [redacted]\nshort=abc1234");
  });

  it("redacts overlapping secrets and secrets with regex-special characters", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      ["outer=abcdefgh12345678.ijkl", "inner=abcdefgh12345678", "special=k3y.*+?^${}()|[]\\x"].join(
        "\n",
      ),
      "/home/server",
      {},
      ["abcdefgh12345678", "abcdefgh12345678.ijkl", "k3y.*+?^${}()|[]\\x"],
    );

    expect(excerpt).toBe("outer=[redacted]\ninner=[redacted]\nspecial=[redacted]");
  });

  it("redacts URL-encoded and JSON-escaped forms of a secret", () => {
    const secret = 'abc/def+ghi="jkl"';
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        `GET https://api.example.test/v1?key=${encodeURIComponent(secret)}`,
        `body ${JSON.stringify({ apiKey: secret })}`,
      ].join("\n"),
      "/home/server",
      {},
      [secret],
    );

    expect(excerpt).toBe(
      'GET https://api.example.test/v1?key=[redacted]\nbody {"apiKey":"[redacted]"}',
    );
  });

  it("drops the cut leading line when the stderr tail overflows", () => {
    const secret = "1234567890abcdef.SecretPart9876";
    const head = `key ${secret}\n`;
    // Cut the tail inside the secret, so only its suffix would survive.
    const filler = "x".repeat(4_096 + "key 1234567890abcdef.Secre".length - head.length - 10);
    const rest = `${filler}\nnext line`;
    const cut = appendAcpStderrTail(head, rest);
    expect(`${head}${rest}`.slice(-4_096)).toMatch(/^tPart9876\n/);

    expect(cut).toBe(rest);
    expect(cut).not.toContain("Part9876");
    expect(appendAcpStderrTail("", "y".repeat(5_000))).toHaveLength(4_096);
  });
});
