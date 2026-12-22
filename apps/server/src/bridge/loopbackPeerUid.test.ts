import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as Undici from "undici";

import { makeVerifiedLoopbackClient, verifyLoopbackPeerUid } from "./loopbackPeerUid.ts";

const uid = 1000;
const ipv4 = "0100007F";
const ipv6 = "00000000000000000000000001000000";
const mapped = "0000000000000000FFFF00000100007F";
const ipv4Socket = {
  localAddress: "127.0.0.1",
  localPort: 49152,
  remoteAddress: "127.0.0.1",
  remotePort: 4000,
};

function row(local: string, remote: string, owner = uid, state = "01") {
  return `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${owner} 0 1234`;
}

function procTables(tcp: string[] = [], tcp6: string[] = []) {
  return async function* (path: string) {
    const isIpv6 = path === "/proc/net/tcp6";
    const peerColumn = isIpv6 ? "remote_address" : "rem_address";
    const header = `  sl  local_address ${peerColumn}  st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode`;
    yield Buffer.from([header, ...(isIpv6 ? tcp6 : tcp), ""].join("\n"));
  };
}

const ipv4Peer = row(`${ipv4}:0FA0`, `${ipv4}:C000`);
const mappedPeer = row(`${mapped}:0FA0`, `${mapped}:C000`);

it("matches the reverse established IPv4 tuple in native byte order, ignoring decoy rows", async () => {
  const readProc = procTables([
    row(`${ipv4}:C000`, `${ipv4}:0FA0`, uid + 1),
    row(`${ipv4}:0FA0`, "00000000:0000", uid + 1, "0A"),
    row(`${ipv4}:0FA0`, `${ipv4}:C001`, uid + 1),
    row(`${ipv4}:0FA0`, "0200007F:C000", uid + 1),
    row(`${ipv4}:0FA0`, `${ipv4}:C000`, uid + 1, "06"),
    ipv4Peer,
  ]);
  assert.isTrue(await verifyLoopbackPeerUid(ipv4Socket, uid, readProc, "LE"));
  const bigEndian = procTables([row("7F000001:0FA0", "7F000001:C000")]);
  assert.isTrue(await verifyLoopbackPeerUid(ipv4Socket, uid, bigEndian, "BE"));
});

it("checks the connecting client rather than the accepted socket for inbound TCP", async () => {
  const inbound = {
    localAddress: "::ffff:127.0.0.1",
    localPort: 4000,
    remoteAddress: "::ffff:127.0.0.2",
    remotePort: 49152,
  };
  const accepted = row(`${ipv4}:0FA0`, "0200007F:C000");
  const client = (owner: number) => row("0200007F:C000", `${ipv4}:0FA0`, owner);
  assert.isFalse(
    await verifyLoopbackPeerUid(inbound, uid, procTables([accepted, client(uid + 1)]), "LE"),
  );
  assert.isTrue(
    await verifyLoopbackPeerUid(inbound, uid, procTables([accepted, client(uid)]), "LE"),
  );
});

it("matches IPv6 loopback and normalizes mapped IPv4 across both proc tables", async () => {
  const ipv6Socket = { ...ipv4Socket, localAddress: "::1", remoteAddress: "::1" };
  assert.isTrue(
    await verifyLoopbackPeerUid(
      ipv6Socket,
      uid,
      procTables([], [row(`${ipv6}:0FA0`, `${ipv6}:C000`)]),
      "LE",
    ),
  );
  const mappedSocket = {
    ...ipv4Socket,
    localAddress: "::ffff:127.0.0.1",
    remoteAddress: "::ffff:127.0.0.1",
  };
  assert.isTrue(await verifyLoopbackPeerUid(mappedSocket, uid, procTables([ipv4Peer]), "LE"));
  assert.isTrue(await verifyLoopbackPeerUid(ipv4Socket, uid, procTables([], [mappedPeer]), "LE"));
});

it("fails closed for missing or mismatched UIDs and conflicting established rows", async () => {
  const conflictingPeer = row(`${mapped}:0FA0`, `${mapped}:C000`, uid + 1);
  assert.isFalse(await verifyLoopbackPeerUid(ipv4Socket, undefined, procTables([ipv4Peer]), "LE"));
  assert.isFalse(await verifyLoopbackPeerUid(ipv4Socket, uid + 1, procTables([ipv4Peer]), "LE"));
  assert.isFalse(await verifyLoopbackPeerUid(ipv4Socket, uid, procTables(), "LE"));
  assert.isFalse(
    await verifyLoopbackPeerUid(ipv4Socket, uid, procTables([ipv4Peer], [conflictingPeer]), "LE"),
  );
});

it("stops on a malformed or conflicting row even after a match", async () => {
  for (const invalid of ["malformed", row(`${ipv4}:0FA0`, `${ipv4}:C000`, uid + 1)]) {
    let reachedEnd = false;
    const readProc = async function* (path: string) {
      yield* procTables([ipv4Peer, invalid])(path);
      reachedEnd = true;
    };
    assert.isFalse(await verifyLoopbackPeerUid(ipv4Socket, uid, readProc, "LE"));
    assert.isFalse(reachedEnd);
  }
});

it("fails closed when either proc table is unreadable or malformed", async () => {
  const healthy = procTables([ipv4Peer], [mappedPeer]);
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    assert.isFalse(
      await verifyLoopbackPeerUid(
        ipv4Socket,
        uid,
        async function* (path) {
          if (path === table) throw new Error("unreadable");
          yield* healthy(path);
        },
        "LE",
      ),
    );
    assert.isFalse(
      await verifyLoopbackPeerUid(
        ipv4Socket,
        uid,
        async function* (path) {
          if (path !== table) yield* healthy(path);
        },
        "LE",
      ),
    );
    assert.isFalse(
      await verifyLoopbackPeerUid(
        ipv4Socket,
        uid,
        async function* (path) {
          yield* healthy(path);
          if (path === table) yield Buffer.from("malformed row\n");
        },
        "LE",
      ),
    );
  }
});

it("accepts a missing IPv6 table only", async () => {
  const healthy = procTables([ipv4Peer]);
  for (const missing of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const verified = await verifyLoopbackPeerUid(
      ipv4Socket,
      uid,
      async function* (path) {
        if (path === missing) throw Object.assign(new Error("missing table"), { code: "ENOENT" });
        yield* healthy(path);
      },
      "LE",
    );
    assert.equal(verified, missing === "/proc/net/tcp6");
  }
});

it("checks the peer even after more than 4 MiB of TIME_WAIT rows", async () => {
  const chunk = Buffer.from((row(`${ipv4}:0FA0`, `${ipv4}:C000`, 0, "06") + "\n").repeat(512));
  const largeTable = async function* (path: string) {
    yield* procTables()(path);
    if (path === "/proc/net/tcp") {
      for (let bytes = 0; bytes <= 4 * 1024 * 1024; bytes += chunk.length) yield chunk;
      yield Buffer.from(ipv4Peer.slice(0, 12));
      yield Buffer.from(ipv4Peer.slice(12));
    }
  };
  assert.isTrue(await verifyLoopbackPeerUid(ipv4Socket, uid, largeTable, "LE"));
  assert.isFalse(await verifyLoopbackPeerUid(ipv4Socket, uid + 1, largeTable, "LE"));
});

it("stops reading when a single TCP row exceeds the byte budget", async () => {
  const healthy = procTables([ipv4Peer]);
  let reachedEnd = false;
  const verified = await verifyLoopbackPeerUid(
    ipv4Socket,
    uid,
    async function* (path) {
      yield* healthy(path);
      if (path === "/proc/net/tcp") {
        yield Buffer.alloc(4096, " ");
        yield Buffer.from(" ");
        reachedEnd = true;
      }
    },
    "LE",
  );
  assert.isFalse(verified);
  assert.isFalse(reachedEnd);
});

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "leaves no abort listener on the bridge signal after each reconnect",
  () =>
    Effect.gen(function* () {
      const owner = yield* HostProcess.UserId;
      let connections = 0;
      const server = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const listening = NodeHttp.createServer((_request, response) => {
            response.setHeader("connection", "close");
            response.end("ok");
          });
          listening.on("connection", () => (connections += 1));
          await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
          return listening;
        }),
        (listening) =>
          Effect.promise(() => new Promise<void>((resolve) => listening.close(() => resolve()))),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      // @effect-diagnostics-next-line abortControllerInEffect:off -- The test inspects listeners on the raw signal and aborts it by hand.
      const closed = new AbortController();
      const listeners = () => NodeEvents.getEventListeners(closed.signal, "abort").length;
      const makeClient = (expected: number | undefined) =>
        makeVerifiedLoopbackClient(`http://127.0.0.1:${port}`, expected, closed.signal, 15_000);
      const get = (client: Undici.Client) =>
        client.request({ method: "GET", path: "/" }).then(({ body }) => body.text());

      const client = makeClient(owner);
      const stranger = makeClient((owner ?? 0) + 1);
      yield* Effect.promise(async () => {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          assert.equal(await get(client), "ok");
          assert.equal(connections, attempt);
          assert.equal(listeners(), 0);
        }
        // A rejected peer settles the attempt too.
        assert.isTrue(
          await get(stranger).then(
            () => false,
            () => true,
          ),
        );
        assert.equal(listeners(), 0);

        // A closed bridge still stops new connections.
        closed.abort();
        assert.isTrue(
          await get(client).then(
            () => false,
            () => true,
          ),
        );
        await Promise.all([client.destroy(), stranger.destroy()]);
      });
    }).pipe(Effect.scoped),
);

it("keeps an idle connection for the requested time instead of Undici's 4 s default", async () => {
  const client = makeVerifiedLoopbackClient(
    "http://127.0.0.1:1",
    uid,
    new AbortController().signal,
    15_000,
  );
  // Undici exposes the resolved option only under this symbol.
  const symbol = Object.getOwnPropertySymbols(client).find(
    ({ description }) => description === "default keep alive timeout",
  );
  assert.isDefined(symbol);
  assert.equal(Reflect.get(client, symbol!), 15_000);
  await client.destroy();
});
