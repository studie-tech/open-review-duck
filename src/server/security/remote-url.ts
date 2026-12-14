import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

const nonPublicAddresses = new BlockList();
const linkLocalAndMetadataAddresses = new BlockList();

linkLocalAndMetadataAddresses.addSubnet("169.254.0.0", 16, "ipv4");
linkLocalAndMetadataAddresses.addAddress("100.100.100.200", "ipv4");
linkLocalAndMetadataAddresses.addSubnet("fe80::", 10, "ipv6");
linkLocalAndMetadataAddresses.addAddress("fd00:ec2::254", "ipv6");

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  nonPublicAddresses.addSubnet(network, prefix, "ipv4");
}

for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  nonPublicAddresses.addSubnet(network, prefix, "ipv6");
}

/** Checks whether an IP address is private, reserved, or otherwise non-public. */
export function isPrivateAddress(address: string) {
  const version = isIP(address);
  if (version === 0) return false;
  return nonPublicAddresses.check(address, version === 4 ? "ipv4" : "ipv6");
}

/** Cloud-metadata and link-local addresses remain forbidden in local mode. */
function isLinkLocalOrMetadataAddress(address: string) {
  const mappedIpv4 = address
    .toLowerCase()
    .match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedIpv4?.[1]) return isLinkLocalOrMetadataAddress(mappedIpv4[1]);
  const version = isIP(address);
  if (version === 0) return false;
  return linkLocalAndMetadataAddresses.check(
    address,
    version === 4 ? "ipv4" : "ipv6",
  );
}

/** Names the rule a remote URL broke, so callers can explain it to a person. */
export type RemoteUrlProblem =
  | "invalid"
  | "credentials"
  | "query"
  | "insecure"
  | "scheme"
  | "private"
  | "metadata"
  | "unresolved";

/** A remote URL that the SSRF guard refused before any request was sent. */
export class RemoteUrlError extends Error {
  readonly problem: RemoteUrlProblem;
  readonly hostname?: string;

  /** Records which guard rule refused the URL and, if known, its host. */
  constructor(
    problem: RemoteUrlProblem,
    message: string,
    options?: { hostname?: string; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.name = "RemoteUrlError";
    this.problem = problem;
    this.hostname = options?.hostname;
  }
}

interface SafeRemoteTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

/**
 * Settles with a promise, or with the signal's reason as soon as it aborts.
 * The resolver itself cannot be cancelled, so the wait is what gets bounded.
 */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal | null) {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    /** Rejects with the abort reason, such as a timeout or a cancellation. */
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Resolves a hostname, reporting a lookup failure as an unresolved host. An
 * aborted signal ends the wait with its own reason instead.
 */
async function resolveHostname(hostname: string, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  try {
    return await untilAborted(
      lookup(hostname, { all: true, verbatim: true }),
      signal,
    );
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new RemoteUrlError(
      "unresolved",
      `Remote host ${hostname} did not resolve`,
      { hostname, cause },
    );
  }
}

/** Resolves and validates a remote target immediately before it is contacted. */
async function resolveSafeRemoteUrl(
  value: string,
  allowPrivateHosts: boolean,
  allowQuery = true,
  signal?: AbortSignal | null,
): Promise<SafeRemoteTarget> {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new RemoteUrlError("invalid", "Remote URL is not a valid URL", {
      cause,
    });
  }
  if (url.username || url.password) {
    throw new RemoteUrlError(
      "credentials",
      "Remote URLs cannot contain credentials",
    );
  }
  if ((!allowQuery && url.search) || url.hash) {
    throw new RemoteUrlError(
      "query",
      "Remote base URLs cannot contain a query or fragment",
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RemoteUrlError("scheme", "Provider URLs must use HTTP or HTTPS");
  }
  if (url.protocol !== "https:" && !allowPrivateHosts) {
    throw new RemoteUrlError("insecure", "Provider URLs must use HTTPS");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !allowPrivateHosts &&
    (hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local"))
  ) {
    throw new RemoteUrlError("private", "Private provider hosts are disabled", {
      hostname,
    });
  }

  const resolved = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) as 4 | 6 }]
    : await resolveHostname(hostname, signal);
  if (resolved.length === 0) {
    throw new RemoteUrlError("unresolved", "Remote host did not resolve", {
      hostname,
    });
  }
  if (resolved.some(({ address }) => isLinkLocalOrMetadataAddress(address))) {
    throw new RemoteUrlError(
      "metadata",
      "Cloud metadata and link-local hosts are disabled",
      { hostname },
    );
  }
  if (
    !allowPrivateHosts &&
    resolved.some(({ address }) => isPrivateAddress(address))
  ) {
    throw new RemoteUrlError("private", "Private provider hosts are disabled", {
      hostname,
    });
  }

  const selected = resolved[0];
  if (!selected) {
    throw new RemoteUrlError("unresolved", "Remote host did not resolve", {
      hostname,
    });
  }
  return {
    url,
    address: selected.address,
    family: selected.family as 4 | 6,
  };
}

/** Validates a configurable provider base URL, stopping when `signal` aborts. */
export async function assertSafeRemoteUrl(
  value: string,
  allowPrivateHosts: boolean,
  signal?: AbortSignal | null,
) {
  await resolveSafeRemoteUrl(value, allowPrivateHosts, false, signal);
}

/**
 * Fetches a URL through a DNS-pinned socket. The original hostname remains in
 * the Host header and TLS SNI while the connection uses the vetted address.
 */
export async function safeRemoteFetch(
  value: string,
  init: RequestInit,
  allowPrivateHosts: boolean,
): Promise<Response> {
  const target = await resolveSafeRemoteUrl(
    value,
    allowPrivateHosts,
    true,
    init.signal,
  );
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const body =
    typeof init.body === "string" || init.body instanceof Uint8Array
      ? init.body
      : init.body === null || init.body === undefined
        ? undefined
        : (() => {
            throw new Error("Unsupported request body for a remote provider");
          })();
  /** Resolves the original hostname to the already-vetted socket address. */
  const lookupPinned: LookupFunction = (_hostname, options, callback) => {
    const wantsAll = typeof options === "object" && options.all;
    if (wantsAll) {
      callback(null, [{ address: target.address, family: target.family }]);
      return;
    }
    callback(null, target.address, target.family);
  };

  return new Promise<Response>((resolve, reject) => {
    const request = (
      target.url.protocol === "https:" ? httpsRequest : httpRequest
    )(
      target.url,
      {
        method: init.method ?? "GET",
        headers,
        lookup: lookupPinned,
        signal: init.signal ?? undefined,
        servername:
          target.url.protocol === "https:" ? target.url.hostname : undefined,
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, rawValue] of Object.entries(incoming.headers)) {
          for (const headerValue of Array.isArray(rawValue)
            ? rawValue
            : rawValue === undefined
              ? []
              : [rawValue]) {
            responseHeaders.append(name, headerValue);
          }
        }
        resolve(
          new Response(
            incoming.statusCode === 204 || init.method === "HEAD"
              ? null
              : (Readable.toWeb(incoming) as ReadableStream),
            {
              status: incoming.statusCode ?? 500,
              statusText: incoming.statusMessage,
              headers: responseHeaders,
            },
          ),
        );
      },
    );
    request.once("error", reject);
    if (body !== undefined) request.end(body);
    else request.end();
  });
}

/** Creates an explicit DNS-pinned transport for SDK clients. */
export function createSafeRemoteFetch(
  allowPrivateHosts: boolean,
): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const body = ["GET", "HEAD"].includes(method)
      ? undefined
      : (init?.body ??
        (request ? new Uint8Array(await request.arrayBuffer()) : undefined));
    return safeRemoteFetch(
      request?.url ?? String(input),
      {
        method,
        headers: init?.headers ?? request?.headers,
        body,
        signal: init?.signal ?? request?.signal,
      },
      allowPrivateHosts,
    );
  };
}
