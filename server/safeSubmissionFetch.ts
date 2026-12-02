import { lookup } from "node:dns/promises";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { httpUrlSchema } from "./submissionSecurity";

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10_000;

type VettedAddress = { address: string; family: 4 | 6 };
type PageResponse = { body: string } | { location: string };

function validateUrl(value: string): URL {
  const parsed = httpUrlSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      "Submission URL must be public HTTP(S) without credentials."
    );
  return new URL(parsed.data);
}

/** DNS can outlive the deadline, but its late result must never start a request. */
function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("Submission page fetch timed out."));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work
      .then(resolve, () =>
        reject(new Error("Submission hostname could not be resolved."))
      )
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function resolvePublicAddress(
  url: URL,
  signal: AbortSignal
): Promise<VettedAddress> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);
  // validateUrl already vetted literal IPs. Only names need a DNS lookup.
  if (literalFamily === 4 || literalFamily === 6) {
    return { address: hostname, family: literalFamily };
  }
  const addresses = await withinDeadline(
    lookup(hostname, { all: true, verbatim: true }),
    signal
  );
  if (addresses.length === 0)
    throw new Error("Submission hostname has no public addresses.");
  for (const answer of addresses) {
    const family = isIP(answer.address);
    const ipUrl =
      family === 6 ? `http://[${answer.address}]` : `http://${answer.address}`;
    if (
      (family !== 4 && family !== 6) ||
      answer.family !== family ||
      !httpUrlSchema.safeParse(ipUrl).success
    ) {
      throw new Error("Submission hostname resolves to a non-public address.");
    }
  }
  const chosen = addresses[0];
  return { address: chosen.address, family: chosen.family as 4 | 6 };
}

function resolveRedirect(location: string, previous: URL): URL {
  const value = location.trim();
  // Do not let URL normalization silently repair unsafe absolute authorities.
  if (!value || /[\u0000-\u0020\u007f\\]/.test(value)) {
    throw new Error("Invalid submission page redirect.");
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) validateUrl(value);
  if (value.startsWith("//")) validateUrl(`${previous.protocol}${value}`);
  let next: URL;
  try {
    next = validateUrl(new URL(value, previous).href);
  } catch {
    throw new Error("Invalid submission page redirect.");
  }
  if (previous.protocol === "https:" && next.protocol !== "https:") {
    throw new Error("Submission page redirects cannot downgrade HTTPS.");
  }
  return next;
}

function requestPage(
  url: URL,
  address: VettedAddress,
  signal: AbortSignal
): Promise<PageResponse> {
  // Never resolve again at connection time, including Node's all-address mode.
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all)
      callback(null, [{ address: address.address, family: address.family }]);
    else callback(null, address.address, address.family);
  };
  return new Promise((resolve, reject) => {
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
      response?.destroy();
      request?.destroy();
    };
    const succeed = (result: PageResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => fail("Submission page fetch timed out.");
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      request = send(
        url,
        {
          method: "GET",
          // No pooled socket may bypass this hop's validated lookup.
          agent: false,
          lookup: pinnedLookup,
          family: address.family,
          signal,
          // Keep the original URL hostname for Host, TLS SNI, and certificate checks.
          ...(url.protocol === "https:" &&
          !isIP(url.hostname.replace(/^\[|\]$/g, ""))
            ? { servername: url.hostname }
            : {}),
          headers: {
            Accept: "text/html, text/plain;q=0.9",
            "Accept-Encoding": "identity",
          },
          maxHeaderSize: 16 * 1024,
        },
        incoming => {
          response = incoming;
          incoming.on("error", () => fail("Submission page response failed."));
          incoming.on("aborted", () =>
            fail("Submission page response was interrupted.")
          );
          incoming.on("close", () => {
            if (!settled) fail("Submission page response was interrupted.");
          });
          if (settled) {
            incoming.destroy();
            return;
          }
          const status = incoming.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(status)) {
            const location = incoming.headers.location;
            if (!location) {
              fail("Submission page redirect is missing a location.");
              return;
            }
            succeed({ location });
            // Never buffer or drain an arbitrarily large redirect body.
            incoming.destroy();
            request?.destroy();
            return;
          }
          if (status < 200 || status >= 300) {
            fail("Submission page returned an unsuccessful HTTP status.");
            return;
          }
          const contentLength = incoming.headers["content-length"];
          if (contentLength && Number(contentLength) > MAX_RESPONSE_BYTES) {
            fail("Submission page exceeds the 512 KB response limit.");
            return;
          }
          const encoding = incoming.headers["content-encoding"];
          if (encoding && encoding.toLowerCase() !== "identity") {
            // Native requests do not decompress; do not introduce a decompression bomb.
            fail("Submission page returned an unsupported content encoding.");
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          incoming.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > MAX_RESPONSE_BYTES) {
              fail("Submission page exceeds the 512 KB response limit.");
              return;
            }
            chunks.push(buffer);
          });
          incoming.on("end", () => {
            if (!settled)
              succeed({ body: Buffer.concat(chunks, bytes).toString("utf8") });
          });
        }
      );
      request.on("error", () => fail("Submission page request failed."));
      request.end();
    } catch {
      fail("Submission page request failed.");
    }
  });
}

/** Fetch an untrusted page without private-network access or DNS rebinding. */
export async function fetchPublicSubmissionPage(url: string): Promise<string> {
  const controller = new AbortController();
  // One deadline covers DNS, headers, body, and every manually followed redirect.
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  try {
    let current = validateUrl(url);
    for (let redirects = 0; ; redirects++) {
      const address = await resolvePublicAddress(current, controller.signal);
      if (controller.signal.aborted || Date.now() >= deadline) {
        throw new Error("Submission page fetch timed out.");
      }
      const result = await requestPage(current, address, controller.signal);
      if ("body" in result) return result.body;
      if (redirects >= MAX_REDIRECTS)
        throw new Error("Submission page has too many redirects.");
      current = resolveRedirect(result.location, current);
    }
  } finally {
    clearTimeout(timer);
  }
}
