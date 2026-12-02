import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
}));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.httpRequest }));
vi.mock("node:https", () => ({ request: mocks.httpsRequest }));

import { fetchPublicSubmissionPage } from "./safeSubmissionFetch";

const PUBLIC_IP = "93.184.216.34";
const PUBLIC_IPV6 = "2606:4700:4700::1111";
const MAX_BYTES = 512 * 1024;

type ResponsePlan = {
  status?: number;
  headers?: Record<string, string>;
  chunks?: (Buffer | string)[];
  delayMs?: number;
  hang?: boolean;
  requestError?: string;
  responseError?: string;
  abort?: boolean;
  prematureClose?: boolean;
};
class MockStream extends EventEmitter {
  destroyed = false;
  statusCode = 200;
  headers: Record<string, string> = {};
  destroy = vi.fn(() => {
    this.destroyed = true;
    return this;
  });
  end = vi.fn(() => this);
}
const plans: ResponsePlan[] = [];
const calls: {
  url: URL;
  options: RequestOptions;
  request: MockStream;
  response: MockStream;
}[] = [];

function mockRequest(
  url: URL,
  options: RequestOptions,
  receive: (response: MockStream) => void
) {
  const plan = plans.shift() ?? {};
  const request = new MockStream();
  const response = new MockStream();
  calls.push({ url, options, request, response });
  const deliver = () => {
    if (request.destroyed) return;
    if (plan.requestError) {
      request.emit("error", new Error(plan.requestError));
      return;
    }
    response.statusCode = plan.status ?? 200;
    response.headers = plan.headers ?? {};
    receive(response);
    if (response.destroyed || plan.hang) return;
    if (plan.responseError) {
      response.emit("error", new Error(plan.responseError));
      return;
    }
    if (plan.abort) {
      response.emit("aborted");
      return;
    }
    if (plan.prematureClose) {
      response.emit("close");
      return;
    }
    for (const chunk of plan.chunks ?? [
      Buffer.from("<html>Public page</html>"),
    ]) {
      if (response.destroyed) return;
      response.emit("data", chunk);
    }
    if (!response.destroyed) response.emit("end");
  };
  request.end.mockImplementation(() => {
    if (plan.delayMs !== undefined) setTimeout(deliver, plan.delayMs);
    else queueMicrotask(deliver);
    return request;
  });
  return request;
}

function runPinnedLookup(lookup: LookupFunction, all = false) {
  return new Promise<{ address: unknown; family: number | undefined }>(
    (resolve, reject) => {
      lookup("example.com", { all }, (error, address, family) => {
        if (error) reject(error);
        else resolve({ address, family });
      });
    }
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  plans.length = 0;
  calls.length = 0;
  mocks.lookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
  mocks.httpRequest.mockImplementation(mockRequest);
  mocks.httpsRequest.mockImplementation(mockRequest);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("fetchPublicSubmissionPage", () => {
  it("returns a public HTTPS page with the original hostname and TLS SNI", async () => {
    plans.push({
      chunks: [
        Buffer.from("<html>"),
        Buffer.from("你好"),
        Buffer.from("</html>"),
      ],
    });
    await expect(
      fetchPublicSubmissionPage(" https://example.com/page?q=1 ")
    ).resolves.toBe("<html>你好</html>");
    expect(mocks.lookup).toHaveBeenCalledOnce();
    expect(mocks.lookup).toHaveBeenCalledWith("example.com", {
      all: true,
      verbatim: true,
    });
    expect(mocks.httpsRequest).toHaveBeenCalledOnce();
    expect(mocks.httpRequest).not.toHaveBeenCalled();
    expect(calls[0].url.href).toBe("https://example.com/page?q=1");
    expect(calls[0].options).toMatchObject({
      method: "GET",
      agent: false,
      family: 4,
      servername: "example.com",
      headers: { "Accept-Encoding": "identity" },
    });
    expect(calls[0].request.end).toHaveBeenCalledOnce();
  });

  it("supports public HTTP and non-default ports", async () => {
    await expect(
      fetchPublicSubmissionPage("http://example.com:8080/page")
    ).resolves.toContain("Public page");
    expect(mocks.httpRequest).toHaveBeenCalledOnce();
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    expect(calls[0].url.port).toBe("8080");
  });

  it("pins both lookup modes to the vetted address without resolving again", async () => {
    mocks.lookup
      .mockResolvedValueOnce([
        { address: PUBLIC_IP, family: 4 },
        { address: PUBLIC_IPV6, family: 6 },
      ])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await fetchPublicSubmissionPage("https://example.com");
    const lookup = calls[0].options.lookup!;
    await expect(runPinnedLookup(lookup)).resolves.toEqual({
      address: PUBLIC_IP,
      family: 4,
    });
    await expect(runPinnedLookup(lookup, true)).resolves.toEqual({
      address: [{ address: PUBLIC_IP, family: 4 }],
      family: undefined,
    });
    expect(mocks.lookup).toHaveBeenCalledOnce();
    expect(calls[0].options.agent).toBe(false);
  });

  it("pins a vetted IPv6 DNS answer and keeps the hostname for TLS", async () => {
    mocks.lookup.mockResolvedValue([{ address: PUBLIC_IPV6, family: 6 }]);
    await fetchPublicSubmissionPage("https://example.com");
    await expect(runPinnedLookup(calls[0].options.lookup!)).resolves.toEqual({
      address: PUBLIC_IPV6,
      family: 6,
    });
    expect(calls[0].options.servername).toBe("example.com");
  });

  it.each(["http://8.8.8.8/page", "https://[2606:4700:4700::1111]/page"])(
    "bypasses DNS only for an already-validated public literal %s",
    async url => {
      await expect(fetchPublicSubmissionPage(url)).resolves.toContain(
        "Public page"
      );
      expect(mocks.lookup).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
    }
  );

  it.each([
    "http://127.0.0.1",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost",
    "http://[::1]",
    "http://[::ffff:127.0.0.1]",
    "http://224.0.0.1",
    "file:///etc/passwd",
    "https://user:password@example.com",
    "https://@example.com",
    "https:///example.com",
    "https://example.com\\@evil.example",
    "not a URL",
  ])("rejects unsafe initial URLs before DNS or requests: %s", async url => {
    await expect(fetchPublicSubmissionPage(url)).rejects.toThrow(/public HTTP/);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "127.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:192.168.1.1",
  ])("rejects a hostname with any non-public DNS answer: %s", async address => {
    mocks.lookup.mockResolvedValue([
      { address: PUBLIC_IP, family: 4 },
      { address, family: address.includes(":") ? 6 : 4 },
    ]);
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/non-public/);
    expect(calls).toHaveLength(0);
  });

  it.each([
    { answers: [] },
    { answers: [{ address: "not-an-ip", family: 4 }] },
    { answers: [{ address: "127.1", family: 4 }] },
    { answers: [{ address: PUBLIC_IP, family: 6 }] },
  ])("rejects empty or malformed DNS results %#", async ({ answers }) => {
    mocks.lookup.mockResolvedValue(answers);
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/addresses|non-public/);
    expect(calls).toHaveLength(0);
  });

  it("returns a generic DNS failure without leaking the original error", async () => {
    mocks.lookup.mockRejectedValue(new Error("secret DNS diagnostic"));
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow("Submission hostname could not be resolved.");
    expect(calls).toHaveLength(0);
  });

  it("manually follows a relative redirect and resolves the same hostname again", async () => {
    plans.push(
      { status: 302, headers: { location: "/next?q=1" } },
      { chunks: ["final"] }
    );
    await expect(
      fetchPublicSubmissionPage("https://example.com/start")
    ).resolves.toBe("final");
    expect(calls.map(call => call.url.href)).toEqual([
      "https://example.com/start",
      "https://example.com/next?q=1",
    ]);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(calls[0].response.destroy).toHaveBeenCalledOnce();
    expect(calls[0].request.destroy).toHaveBeenCalledOnce();
  });

  it("vets and pins the new hostname on each cross-host redirect", async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }])
      .mockResolvedValueOnce([{ address: PUBLIC_IPV6, family: 6 }]);
    plans.push(
      { status: 307, headers: { location: "//cdn.example.com/page" } },
      { chunks: ["final"] }
    );
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).resolves.toBe("final");
    expect(mocks.lookup.mock.calls.map(call => call[0])).toEqual([
      "example.com",
      "cdn.example.com",
    ]);
    await expect(runPinnedLookup(calls[1].options.lookup!)).resolves.toEqual({
      address: PUBLIC_IPV6,
      family: 6,
    });
    expect(calls[1].options.servername).toBe("cdn.example.com");
  });

  it.each([
    "https://127.0.0.1/admin",
    "https://[::1]/",
    "https://169.254.169.254/",
    "https://localhost/",
    "https://user:password@example.com/",
    "https://@example.com/",
    "//127.0.0.1/",
    "//user@example.com/",
    "https:///example.com/",
    "file:///etc/passwd",
    "https://example.com\\@evil.example/",
    "https://exa\nmple.com/",
  ])("rejects an unsafe redirect before connecting: %s", async location => {
    plans.push({ status: 302, headers: { location } });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(mocks.lookup).toHaveBeenCalledOnce();
  });

  it("rejects a redirect hostname resolving to a private address", async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    plans.push({
      status: 308,
      headers: { location: "https://other.example.com" },
    });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/non-public/);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });

  it("rechecks DNS even for a same-host redirect to prevent rebinding", async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    plans.push({ status: 301, headers: { location: "/next" } });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/non-public/);
    expect(calls).toHaveLength(1);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
  });

  it("rejects HTTPS downgrade redirects without another DNS lookup", async () => {
    plans.push({
      status: 302,
      headers: { location: "http://example.com/next" },
    });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/downgrade/);
    expect(mocks.lookup).toHaveBeenCalledOnce();
    expect(mocks.httpRequest).not.toHaveBeenCalled();
  });

  it("allows an HTTP to HTTPS upgrade", async () => {
    plans.push(
      { status: 301, headers: { location: "https://example.com/next" } },
      { chunks: ["final"] }
    );
    await expect(fetchPublicSubmissionPage("http://example.com")).resolves.toBe(
      "final"
    );
    expect(mocks.httpRequest).toHaveBeenCalledOnce();
    expect(mocks.httpsRequest).toHaveBeenCalledOnce();
  });

  it("allows exactly three redirects", async () => {
    plans.push(
      { status: 301, headers: { location: "/one" } },
      { status: 303, headers: { location: "/two" } },
      { status: 308, headers: { location: "/three" } },
      { chunks: ["final"] }
    );
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).resolves.toBe("final");
    expect(calls).toHaveLength(4);
    expect(mocks.lookup).toHaveBeenCalledTimes(4);
  });

  it("rejects a fourth redirect without issuing a fifth request", async () => {
    for (let index = 0; index < 4; index++)
      plans.push({ status: 302, headers: { location: `/hop-${index}` } });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/too many redirects/);
    expect(calls).toHaveLength(4);
    expect(mocks.lookup).toHaveBeenCalledTimes(4);
  });

  it("rejects a redirect missing its Location header", async () => {
    plans.push({ status: 302 });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/missing a location/);
    expect(calls[0].response.destroy).toHaveBeenCalledOnce();
  });

  it("accepts exactly 512 KiB", async () => {
    plans.push({
      headers: { "content-length": String(MAX_BYTES) },
      chunks: [Buffer.alloc(MAX_BYTES, "x")],
    });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).resolves.toHaveLength(MAX_BYTES);
  });

  it("rejects oversized Content-Length before buffering", async () => {
    plans.push({
      headers: { "content-length": String(MAX_BYTES + 1) },
      chunks: ["not buffered"],
    });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/512 KB/);
    expect(calls[0].response.destroy).toHaveBeenCalledOnce();
    expect(calls[0].request.destroy).toHaveBeenCalledOnce();
  });

  it.each([undefined, "1"])(
    "rejects an oversized streamed body despite absent/false Content-Length %s",
    async length => {
      plans.push({
        headers: length ? { "content-length": length } : {},
        chunks: [
          Buffer.alloc(MAX_BYTES / 2),
          Buffer.alloc(MAX_BYTES / 2),
          Buffer.from("x"),
          Buffer.alloc(MAX_BYTES),
        ],
      });
      await expect(
        fetchPublicSubmissionPage("https://example.com")
      ).rejects.toThrow(/512 KB/);
      expect(calls[0].response.destroy).toHaveBeenCalledOnce();
      expect(calls[0].request.destroy).toHaveBeenCalledOnce();
    }
  );

  it("counts bytes rather than Unicode characters", async () => {
    plans.push({ chunks: ["文".repeat(Math.ceil(MAX_BYTES / 3))] });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/512 KB/);
  });

  it("rejects unexpected compression instead of decompressing an unbounded body", async () => {
    plans.push({ headers: { "content-encoding": "gzip" } });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/content encoding/);
  });

  it.each([404, 500])("rejects unsuccessful HTTP status %s", async status => {
    plans.push({ status });
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/HTTP status/);
    expect(calls[0].request.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    { requestError: "private request diagnostic" },
    { responseError: "private response diagnostic" },
    { abort: true },
    { prematureClose: true },
  ])("rejects connection and incomplete response failures %#", async plan => {
    plans.push(plan);
    await expect(
      fetchPublicSubmissionPage("https://example.com")
    ).rejects.toThrow(/failed|interrupted/);
  });

  it("times out a hanging DNS lookup at 10 seconds and ignores its late result", async () => {
    vi.useFakeTimers();
    let finishDns!: (value: { address: string; family: number }[]) => void;
    mocks.lookup.mockImplementation(
      () =>
        new Promise(resolve => {
          finishDns = resolve;
        })
    );
    const result = fetchPublicSubmissionPage("https://example.com");
    const rejection = expect(result).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    finishDns([{ address: PUBLIC_IP, family: 4 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out and destroys a hanging request or body", async () => {
    vi.useFakeTimers();
    plans.push({ hang: true });
    const result = fetchPublicSubmissionPage("https://example.com");
    const rejection = expect(result).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    expect(calls[0].request.destroy).toHaveBeenCalledOnce();
    expect(calls[0].response.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses one 10-second deadline across redirects rather than resetting it", async () => {
    vi.useFakeTimers();
    plans.push(
      { delayMs: 6_000, status: 302, headers: { location: "/next" } },
      { delayMs: 6_000, chunks: ["too late"] }
    );
    const result = fetchPublicSubmissionPage("https://example.com");
    const rejection = expect(result).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(2);
    expect(calls[1].request.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(calls[1].request.destroy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it("clears the timeout after successful completion", async () => {
    vi.useFakeTimers();
    const result = fetchPublicSubmissionPage("https://example.com");
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).resolves.toContain("Public page");
    expect(vi.getTimerCount()).toBe(0);
  });
});
