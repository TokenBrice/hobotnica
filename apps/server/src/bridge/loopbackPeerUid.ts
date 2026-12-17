// @effect-diagnostics-next-line nodeBuiltinImport:off -- Verify the Linux peer before handing the connected socket to HTTP.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as NetAddress from "effect/net/NetAddress";
import { buildConnector, Client } from "undici";

const PROC_HEADER =
  /^sl\s+local_address\s+(?:rem|remote)_address\s+st\s+tx_queue\s+rx_queue\s+tr\s+tm->when\s+retrnsmt\s+uid\s+timeout\s+inode$/;
const PROC_TABLE_MAX_BYTES = 4 * 1024 * 1024;

function parseLoopback(value: string | undefined) {
  if (value === undefined) return undefined;
  const address = Result.getOrUndefined(NetAddress.ipFromString(value));
  if (address === undefined) return undefined;
  const normalized = NetAddress.isIpv6Address(address)
    ? Option.getOrElse(NetAddress.fromIpv4Mapped(address), () => address)
    : address;
  return NetAddress.isLoopback(normalized) ? normalized : undefined;
}

function procEndpoint(
  address: NetAddress.IpAddress,
  port: number,
  family: 4 | 6,
  byteOrder: ReturnType<typeof NodeOS.endianness>,
) {
  if (family === 4 && NetAddress.isIpv6Address(address)) return null;
  const ip =
    family === 6 && NetAddress.isIpv4Address(address) ? NetAddress.toIpv4Mapped(address) : address;
  const bytes = Buffer.from(
    NetAddress.isIpv4Address(ip) ? NetAddress.ipv4ToOctets(ip) : NetAddress.ipv6ToOctets(ip),
  );
  if (byteOrder === "LE") bytes.swap32();
  return `${bytes.toString("hex")}:${port.toString(16).padStart(4, "0")}`.toUpperCase();
}

async function readProcTable(chunks: AsyncIterable<Uint8Array>) {
  const buffers: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > PROC_TABLE_MAX_BYTES) throw new Error("TCP table exceeds the byte limit");
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, size).toString("utf8");
}

export async function verifyLoopbackPeerUid(
  socket: Pick<NodeNet.Socket, "localAddress" | "localPort" | "remoteAddress" | "remotePort">,
  expectedUid: number | undefined,
  readProc: (path: string) => AsyncIterable<Uint8Array> = (path) => NodeFS.createReadStream(path),
  byteOrder = NodeOS.endianness(),
): Promise<boolean> {
  try {
    const local = parseLoopback(socket.localAddress);
    const remote = parseLoopback(socket.remoteAddress);
    const { localPort, remotePort } = socket;
    if (
      expectedUid === undefined ||
      local === undefined ||
      remote === undefined ||
      !localPort ||
      !remotePort
    ) {
      return false;
    }

    let matched = false;
    for (const [path, family] of [
      ["/proc/net/tcp", 4],
      ["/proc/net/tcp6", 6],
    ] as const) {
      let table: string;
      try {
        table = await readProcTable(readProc(path));
      } catch (error) {
        if (family === 6 && error instanceof Error && "code" in error && error.code === "ENOENT") {
          continue;
        }
        return false;
      }
      const [header, ...rows] = table.trim().split("\n");
      if (header === undefined || !PROC_HEADER.test(header.trim())) return false;
      const peerEndpoint = procEndpoint(remote, remotePort, family, byteOrder);
      const localEndpoint = procEndpoint(local, localPort, family, byteOrder);
      const endpoint = `([0-9A-F]{${family === 4 ? 8 : 32}}:[0-9A-F]{4})`;
      const rowPattern = new RegExp(
        `^\\d+:\\s+${endpoint}\\s+${endpoint}\\s+([0-9A-F]{2})\\s+[0-9A-F]{8}:[0-9A-F]{8}\\s+[0-9A-F]{2}:[0-9A-F]{8}\\s+[0-9A-F]{8}\\s+(\\d{1,10})\\s+\\d+\\s+\\d+(?:\\s|$)`,
      );
      for (const row of rows) {
        const match = rowPattern.exec(row.trim());
        if (match === null) return false;
        const [, source, destination, state, uidText] = match;
        const uid = Number(uidText);
        if (uid > 0xffff_ffff) return false;
        if (state !== "01" || source !== peerEndpoint || destination !== localEndpoint) continue;
        if (uid !== expectedUid) return false;
        matched = true;
      }
    }
    return matched;
  } catch {
    return false;
  }
}

export function makeVerifiedLoopbackClient(
  origin: string,
  expectedUid: number | undefined,
  signal: AbortSignal,
) {
  const connect = buildConnector({ signal, port: 80 });
  return new Client(origin, {
    connect: (options, callback) =>
      connect(options, (error, socket) => {
        if (error !== null) {
          callback(error, null);
          return;
        }
        // Undici can only write HTTP bytes after this callback receives the socket.
        void verifyLoopbackPeerUid(socket, expectedUid, (path) =>
          NodeFS.createReadStream(path, { signal }),
        ).then((verified) => {
          if (!verified || signal.aborted || socket.destroyed) {
            socket.destroy();
            callback(new Error("ClaudeVille TCP peer UID could not be verified"), null);
            return;
          }
          callback(null, socket);
        });
      }),
  });
}
