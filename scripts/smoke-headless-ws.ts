// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off globalConsole:off - zero-Effect headless WS smoke harness seeding Stage 2's Cockpit WS client.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`smoke-headless-ws failed: ${message}`);
  }
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate ephemeral port.")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function stopChildProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    closed.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), 5_000);
      timer.unref();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await closed;
  }
}

interface RpcServerFrame {
  readonly _tag: string;
  readonly requestId?: string;
  readonly values?: ReadonlyArray<unknown>;
  readonly exit?: { readonly _tag: string; readonly value?: unknown; readonly cause?: unknown };
}

class HeadlessRpcClient {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly chunkWaiters = new Map<string, Array<(value: unknown) => void>>();
  private readonly exitWaiters = new Map<string, (exit: RpcServerFrame["exit"]) => void>();
  private readonly bufferedChunks = new Map<string, Array<unknown>>();
  private pongWaiter: (() => void) | null = null;

  constructor(wsUrl: string, headers: Record<string, string>) {
    // Node 22+/26 global WebSocket accepts custom upgrade headers via the Undici init option.
    const WsCtor = WebSocket as unknown as new (
      url: string,
      options?: { readonly headers?: Record<string, string> },
    ) => WebSocket;
    this.socket = new WsCtor(wsUrl, { headers });
    this.socket.addEventListener("message", (event) => {
      const parsed: unknown = JSON.parse(String(event.data));
      const frames = Array.isArray(parsed) ? parsed : [parsed];
      for (const raw of frames) {
        if (typeof raw !== "object" || raw === null) continue;
        const frame = raw as RpcServerFrame;
        if (frame._tag === "Pong") {
          this.pongWaiter?.();
          this.pongWaiter = null;
        } else if (frame._tag === "Chunk" && typeof frame.requestId === "string") {
          for (const value of frame.values ?? []) {
            const waiters = this.chunkWaiters.get(frame.requestId);
            if (waiters && waiters.length > 0) {
              waiters.shift()!(value);
            } else {
              const buf = this.bufferedChunks.get(frame.requestId) ?? [];
              buf.push(value);
              this.bufferedChunks.set(frame.requestId, buf);
            }
          }
          this.socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
        } else if (frame._tag === "Exit" && typeof frame.requestId === "string") {
          const resolver = this.exitWaiters.get(frame.requestId);
          if (resolver) {
            this.exitWaiters.delete(frame.requestId);
            resolver(frame.exit);
          }
        }
      }
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket open timed out")), 10_000);
      this.socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${String(err)}`));
      });
    });
  }

  async ping(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Ping/Pong timed out")), 5_000);
      this.pongWaiter = () => {
        clearTimeout(timer);
        resolve();
      };
      this.socket.send(JSON.stringify({ _tag: "Ping" }));
    });
  }

  async callUnary<T = unknown>(tag: string, payload: unknown): Promise<T> {
    const id = String(this.nextId++);
    const exitPromise = new Promise<RpcServerFrame["exit"]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${tag} timed out`)), 10_000);
      this.exitWaiters.set(id, (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
    });
    this.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    const exit = await exitPromise;
    assertCondition(exit?._tag === "Success", `Unary RPC ${tag} failed: ${JSON.stringify(exit)}`);
    return exit.value as T;
  }

  subscribe(
    tag: string,
    payload: unknown,
  ): {
    readonly id: string;
    readonly next: (timeoutMs?: number) => Promise<unknown>;
    readonly interrupt: () => void;
  } {
    const id = String(this.nextId++);
    this.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return {
      id,
      next: (timeoutMs = 10_000) => {
        const buffered = this.bufferedChunks.get(id);
        if (buffered && buffered.length > 0) {
          return Promise.resolve(buffered.shift()!);
        }
        return new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Stream ${tag} chunk timed out`)),
            timeoutMs,
          );
          const waiters = this.chunkWaiters.get(id) ?? [];
          waiters.push((value) => {
            clearTimeout(timer);
            resolve(value);
          });
          this.chunkWaiters.set(id, waiters);
        });
      },
      interrupt: () => {
        this.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
      },
    };
  }

  close(): void {
    this.socket.close();
  }
}

async function main(): Promise<void> {
  const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-ws-smoke-"));
  const tempHome = NodePath.join(tempRoot, "home");
  NodeFS.mkdirSync(tempHome, { recursive: true });
  const port = await allocateFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const serverEntry = NodePath.join(repoRoot, "apps/server/src/bin.ts");
  const claudeVillePort = await allocateFreePort();

  let serverLogs = "";
  let launchNonce: string | null = null;
  let resolveNonce: ((nonce: string) => void) | null = null;
  const nonceReady = new Promise<string>((resolve) => {
    resolveNonce = resolve;
  });

  const serverChild = NodeChildProcess.spawn(
    process.execPath,
    [serverEntry, "serve", "--port", String(port), "--base-dir", tempHome],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        TMPDIR: "/tmp",
        HOBOTNICA_HOME: tempHome,
        HOBOTNICA_CLAUDEVILLE_BRIDGE: "0",
        HOBOTNICA_CLAUDEVILLE_URL: `http://127.0.0.1:${claudeVillePort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  for (const stream of [serverChild.stdout, serverChild.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      serverLogs = (serverLogs + chunk).slice(-12_000);
      if (launchNonce === null) {
        const match = /Launch URL:\s+http:\/\/127\.0\.0\.1:\d+\/?#nonce=([A-Za-z0-9_-]+)/u.exec(
          serverLogs,
        );
        if (match?.[1]) {
          launchNonce = match[1];
          resolveNonce?.(launchNonce);
        }
      }
    });
  }

  try {
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    const nonce = await Promise.race([
      nonceReady,
      new Promise<never>((_, reject) => {
        serverChild.once("exit", (code, signal) =>
          reject(
            new Error(
              `Server exited early (code=${String(code)}, signal=${String(signal)}):\n${serverLogs}`,
            ),
          ),
        );
        startupTimer = setTimeout(
          () => reject(new Error(`Timed out waiting for Launch URL:\n${serverLogs}`)),
          25_000,
        );
        startupTimer.unref();
      }),
    ]).finally(() => {
      if (startupTimer !== undefined) clearTimeout(startupTimer);
    });

    // 0. Assert default bind (no --host) listened strictly on 127.0.0.1
    // oxlint-disable-next-line hobotnica/no-global-process-runtime -- standalone zero-Effect Node smoke script
    if (NodeOS.platform() === "linux" && serverChild.pid !== undefined) {
      const ssOut = NodeChildProcess.execFileSync("ss", ["-H", "-ltnp"], { encoding: "utf8" });
      const listenLine = ssOut
        .split("\n")
        .find((line) => line.includes(`:${port} `) && line.includes(`pid=${serverChild.pid}`));
      assertCondition(
        listenLine !== undefined && listenLine.includes(`127.0.0.1:${port}`),
        `Expected server to bind strictly on 127.0.0.1:${port}, got: ${listenLine ?? "<none>"}`,
      );
    }

    // 1. Exchange single-use launch nonce for port-scoped hobotnica_session_<port> cookie
    const authRes = await fetch(`${origin}/api/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ nonce }),
    });
    assertCondition(authRes.status === 200, `POST /api/auth/session returned ${authRes.status}`);
    const setCookies = authRes.headers.getSetCookie();
    const expectedCookiePrefix = `hobotnica_session_${port}=`;
    const sessionCookie = setCookies.find((value) => value.startsWith(expectedCookiePrefix));
    assertCondition(
      sessionCookie !== undefined,
      `Missing ${expectedCookiePrefix} Set-Cookie header (got: ${setCookies.join(", ")})`,
    );
    const cookieHeader = sessionCookie.split(";", 1)[0]!;

    // 1b. Verify owner bearer mints fresh launch-nonce and works on /mcp (while cookie fails with 403)
    const ownerTokenPath = NodePath.join(tempHome, "userdata/secrets/owner-token.bin");
    const ownerToken = NodeFS.readFileSync(ownerTokenPath).toString("base64url");
    assertCondition(ownerToken.length > 0, "Owner token file is empty");
    const freshNonceRes = await fetch(`${origin}/api/auth/launch-nonce`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assertCondition(
      freshNonceRes.status === 200,
      `POST /api/auth/launch-nonce returned ${freshNonceRes.status}`,
    );
    const mcpCookieRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "smoke", version: "1.0.0" },
        },
      }),
    });
    assertCondition(
      mcpCookieRes.status === 403,
      `Cookie auth on /mcp returned ${mcpCookieRes.status}`,
    );
    const mcpInitRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "smoke", version: "1.0.0" },
        },
      }),
    });
    assertCondition(
      mcpInitRes.status === 200,
      `Owner bearer /mcp initialize returned ${mcpInitRes.status}`,
    );

    // 2. Connect raw WebSocket with Cookie + matching Origin
    const client = new HeadlessRpcClient(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
      cookie: cookieHeader,
      origin,
    });
    await client.open();

    try {
      await client.ping();

      // 3. subscribeServerConfig
      const configSub = client.subscribe("subscribeServerConfig", {});
      const configFrame = (await configSub.next()) as { readonly type?: string };
      assertCondition(
        configFrame.type === "snapshot",
        `Expected config snapshot, got ${JSON.stringify(configFrame)}`,
      );
      configSub.interrupt();

      // 4. Create a project + thread so orchestration.subscribeShell returns a thread shell with counters
      const scratch = await client.callUnary<{ readonly projectId: string }>(
        "projects.ensureScratch",
        {},
      );
      const threadId = `thread-smoke-${Date.now()}`;
      await client.callUnary("orchestration.dispatchCommand", {
        type: "thread.create",
        commandId: `cmd-smoke-${Date.now()}`,
        threadId,
        projectId: scratch.projectId,
        title: "Headless WS smoke thread",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const shellSub = client.subscribe("orchestration.subscribeShell", {});
      const shellFrame = (await shellSub.next()) as {
        readonly kind?: string;
        readonly snapshot?: {
          readonly threads?: ReadonlyArray<{
            readonly id: string;
            readonly activeSubagentCount?: number;
            readonly pendingOperatorActionCount?: number;
          }>;
        };
      };
      assertCondition(
        shellFrame.kind === "snapshot",
        `Expected shell snapshot, got ${JSON.stringify(shellFrame)}`,
      );
      const createdShell = shellFrame.snapshot?.threads?.find((t) => t.id === threadId);
      assertCondition(createdShell !== undefined, `Expected shell for ${threadId}`);
      assertCondition(
        createdShell.activeSubagentCount === 0 && createdShell.pendingOperatorActionCount === 0,
        `Expected batched thread-shell counters to be 0, got ${JSON.stringify(createdShell)}`,
      );
      shellSub.interrupt();

      // 5. orchestration.subscribeSubagentTelemetry (idle thread must NOT create a phantom "starting" entry)
      const telemetrySub = client.subscribe("orchestration.subscribeSubagentTelemetry", {});
      const telemetryFrame = (await telemetrySub.next()) as {
        readonly type?: string;
        readonly entries?: ReadonlyArray<unknown>;
      };
      assertCondition(
        telemetryFrame.type === "snapshot" &&
          Array.isArray(telemetryFrame.entries) &&
          telemetryFrame.entries.length === 0,
        `Expected empty subagent telemetry snapshot for idle thread, got ${JSON.stringify(telemetryFrame)}`,
      );
      telemetrySub.interrupt();

      // 6. orchestration.getThreadSubagents
      const subagentsPage = await client.callUnary<{
        readonly entries: ReadonlyArray<unknown>;
        readonly nextCursor: string | null;
      }>("orchestration.getThreadSubagents", { threadId, limit: 10 });
      assertCondition(
        Array.isArray(subagentsPage.entries) && subagentsPage.nextCursor === null,
        `Unexpected getThreadSubagents result: ${JSON.stringify(subagentsPage)}`,
      );

      // 7. cockpit.subscribeUiCommands + POST /api/cockpit/focus loopback delivery round-trip
      const uiSub = client.subscribe("cockpit.subscribeUiCommands", { windowId: "smoke-win-1" });
      // Allow subscription registration on server before issuing HTTP focus
      await new Promise((resolve) => setTimeout(resolve, 100));
      const bridgeTokenPath = NodePath.join(tempHome, "userdata/secrets/claudeville-bridge-token");
      assertCondition(
        NodeFS.existsSync(bridgeTokenPath),
        `Missing bridge token file at ${bridgeTokenPath}`,
      );
      const bridgeToken = NodeFS.readFileSync(bridgeTokenPath, "utf8").trim();

      const focusHttpRes = await fetch(`${origin}/api/cockpit/focus`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ threadId, subagentId: "sub-smoke-1" }),
      });
      assertCondition(
        focusHttpRes.status === 200,
        `POST /api/cockpit/focus returned ${focusHttpRes.status}`,
      );
      const focusHttpJson = (await focusHttpRes.json()) as {
        readonly ok?: boolean;
        readonly delivered?: boolean;
      };
      assertCondition(
        focusHttpJson.ok === true && focusHttpJson.delivered === true,
        `Unexpected /api/cockpit/focus response: ${JSON.stringify(focusHttpJson)}`,
      );
      const uiCmd = (await uiSub.next()) as {
        readonly type?: string;
        readonly threadId?: string;
        readonly subagentId?: string;
      };
      assertCondition(
        uiCmd.type === "focus" && uiCmd.threadId === threadId && uiCmd.subagentId === "sub-smoke-1",
        `Unexpected cockpit UI command: ${JSON.stringify(uiCmd)}`,
      );
      uiSub.interrupt();

      // 8. claudeville.focus graceful unreachable when ClaudeVille is not listening
      const focusRpcRes = await client.callUnary<{
        readonly ok: boolean;
        readonly status: string;
      }>("claudeville.focus", { threadId, nativeSessionId: "native-smoke-1" });
      assertCondition(
        focusRpcRes.ok === false && focusRpcRes.status === "unreachable",
        `Expected graceful unreachable from claudeville.focus, got ${JSON.stringify(focusRpcRes)}`,
      );

      console.log(
        `smoke-headless-ws passed (port=${port}, threadId=${threadId}, telemetryEntries=${telemetryFrame.entries.length})`,
      );
    } finally {
      client.close();
    }
  } finally {
    await stopChildProcess(serverChild);
    NodeFS.rmSync(tempRoot, { recursive: true, force: true });
  }
}

await main();
