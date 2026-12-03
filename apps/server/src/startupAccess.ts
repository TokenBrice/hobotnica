// @effect-diagnostics nodeBuiltinImport:off -- Reads OS interface addresses for the startup URL.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { formatHostForUrl, isWildcardHost } from "@hobotnica/shared/hostClassification";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "./config.ts";
import * as LocalAuth from "./security/LocalAuth.ts";

export interface HeadlessServeAccessInfo {
  readonly connectionString: string;
  readonly nonce: string;
  readonly launchUrl: string;
}

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

export const isLoopbackHost = (host: string | undefined): boolean => {
  if (!host || host.trim().length === 0) {
    return false;
  }

  const normalized = normalizeHost(host.trim().toLowerCase());
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (NodeNet.isIPv4(normalized) && normalized.startsWith("127."))
  );
};

export const loopbackUrlHostForAddress = (address: NetAddress.InetAddress): string =>
  NetAddress.isUnspecified(address.address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));

const normalizeHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const isIpv4Family = (family: string | number): boolean => family === "IPv4" || family === 4;

const isIpv6Family = (family: string | number): boolean => family === "IPv6" || family === 6;

// A startup URL names the address the server bound; `localhost` can resolve to the other
// address family, where this server is not listening.
const loopbackAddressFor = (host: string | undefined): string =>
  host !== undefined && normalizeHost(host) === "::" ? "::1" : "127.0.0.1";

/** The origin a browser on this machine uses to reach a server bound to `host`. */
export const resolveLocalOrigin = (host: string | undefined, port: number): string =>
  `http://${formatHostForUrl(host && !isWildcardHost(host) ? normalizeHost(host) : loopbackAddressFor(host))}:${port}`;

const resolveHeadlessConnectionHost = (
  host: string | undefined,
  interfaces: NetworkInterfacesMap,
): string => {
  if (!host) {
    return loopbackAddressFor(host);
  }

  if (!isWildcardHost(host)) {
    return normalizeHost(host);
  }

  const interfaceEntries = Object.values(interfaces).flatMap((entries) => entries ?? []);
  const externalIpv4 = interfaceEntries.find(
    (entry) => !entry.internal && isIpv4Family(entry.family),
  );
  if (externalIpv4) {
    return externalIpv4.address;
  }

  const externalIpv6 = interfaceEntries.find(
    (entry) => !entry.internal && isIpv6Family(entry.family),
  );
  return externalIpv6 ? normalizeHost(externalIpv6.address) : loopbackAddressFor(host);
};

export const resolveHeadlessConnectionString = (
  host: string | undefined,
  port: number,
  interfaces = NodeOS.networkInterfaces(),
): string => {
  const connectionHost = resolveHeadlessConnectionHost(host, interfaces);
  return `http://${formatHostForUrl(connectionHost)}:${port}`;
};

const resolveListeningPort = (address: unknown, fallbackPort: number): number => {
  if (
    typeof address === "object" &&
    address !== null &&
    "port" in address &&
    typeof address.port === "number"
  ) {
    return address.port;
  }
  return fallbackPort;
};

export const buildLaunchUrl = (connectionString: string, nonce: string): string => {
  const url = new URL(connectionString);
  url.searchParams.delete("nonce");
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["nonce", nonce]]).toString();
  return url.toString();
};

const formatHeadlessServeOutput = (accessInfo: HeadlessServeAccessInfo): string =>
  [
    "Hobotnica server is ready.",
    `Connection string: ${accessInfo.connectionString}`,
    `Launch URL: ${accessInfo.launchUrl}`,
    "",
  ].join("\n");

const resolveServeConnectionString = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpServer = yield* HttpServer.HttpServer;
  return resolveHeadlessConnectionString(
    serverConfig.host,
    resolveListeningPort(httpServer.address, serverConfig.port),
  );
});

const issueHeadlessServeAccessInfo = Effect.fn("issueHeadlessServeAccessInfo")(function* () {
  const localAuth = yield* LocalAuth.LocalAuth;
  const connectionString = yield* resolveServeConnectionString;
  const issued = yield* localAuth.issueLaunchNonce();

  return {
    connectionString,
    nonce: issued.nonce,
    launchUrl: buildLaunchUrl(connectionString, issued.nonce),
  } satisfies HeadlessServeAccessInfo;
});

/**
 * What `hobotnica serve` prints once it is ready. A terminal gets a single-use launch URL.
 * Background service output is logged to a file, so it prints only the address without a nonce.
 */
export const headlessServeOutput = Effect.fn("headlessServeOutput")(function* (options: {
  readonly serviceManaged: boolean;
}) {
  if (!options.serviceManaged) {
    return formatHeadlessServeOutput(yield* issueHeadlessServeAccessInfo());
  }
  return [
    "Hobotnica server is ready.",
    `Connection string: ${yield* resolveServeConnectionString}`,
    "",
  ].join("\n");
});
