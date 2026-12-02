import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { TRPCError } from "@trpc/server";
import type { TrpcContext } from "./_core/context";

const mocks = vi.hoisted(() => ({ create: vi.fn(), quota: vi.fn(), notify: vi.fn(), storage: vi.fn(), llm: vi.fn(), categories: vi.fn(), submitter: vi.fn() }));
vi.mock("./db", async importOriginal => {
  const actual = await importOriginal<typeof import("./db")>();
  const security = await import("./submissionSecurity");
  return { ...actual, assertSubmissionAccountAllowed: vi.fn(async identity => security.assertNotBlockedSubmissionIdentity(identity)), createUseCase: mocks.create, consumeSubmissionRequestQuota: mocks.quota, getCategoryIdsBySlugs: mocks.categories, getOrCreateApiSubmitter: mocks.submitter };
});
vi.mock("./_core/env", async importOriginal => ({ ...(await importOriginal<typeof import("./_core/env")>()), ENV: { ...(await importOriginal<typeof import("./_core/env")>()).ENV, apiSubmitKey: "test-submission-only-key" } }));
vi.mock("./_core/notification", () => ({ notifyOwner: mocks.notify }));
vi.mock("./storage", () => ({ storagePut: mocks.storage }));
vi.mock("./_core/llm", () => ({ invokeLLM: mocks.llm }));
import { appRouter } from "./routers";
import { apiRouter } from "./apiSubmit";

function context(email = "legitimate@proton.me", id = 7, role: "user" | "admin" = "user"): TrpcContext {
  return { user: { id, email, role, name: "Contributor", openId: "mock-only", loginMethod: "manus", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() }, req: { headers: {}, protocol: "https" } as TrpcContext["req"], res: { clearCookie: vi.fn() } as unknown as TrpcContext["res"] };
}
const web = { title: "A useful workflow", description: "A legitimate demonstrated workflow.", sessionReplayUrl: "https://manus.im/share/example", categoryIds: [1], screenshotUrls: [{ url: "https://cdn.example.com/screenshot.png", fileKey: "" }], rightsAgreed: true };
const api = { title: web.title, description: web.description, sessionReplayUrl: web.sessionReplayUrl, categorySlugs: ["marketing"], screenshotUrls: ["https://cdn.example.com/screenshot.png"], submitterEmail: "allowed@example.com" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockResolvedValue({ slug: "mock-workflow" });
  mocks.quota.mockResolvedValue(undefined);
  mocks.categories.mockResolvedValue([{ id: 1, slug: "marketing" }]);
  mocks.submitter.mockResolvedValue({ id: 7, name: "Contributor" });
  mocks.notify.mockResolvedValue(true);
});

describe("Website submission entry-point protection", () => {
  it.each(["lupinzzz@proton.me", "  LUPINZZZ@PROTON.ME  "])("blocks %s before writes or notifications", async email => {
    await expect(appRouter.createCaller(context(email)).useCases.submit(web)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("pins the blocked account even when its email changes", async () => {
    await expect(appRouter.createCaller(context("changed@example.com", 154110001)).useCases.submit(web)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("allows other Proton accounts with valid input", async () => {
    await expect(appRouter.createCaller(context()).useCases.submit(web)).resolves.toEqual({ success: true, slug: "mock-workflow" });
    expect(mocks.create).toHaveBeenCalledOnce();
  });
  it.each([{ website: "spam" }, { rightsAgreed: false }, { sessionReplayUrl: "https://manus.im.evil.com/share/example" }, { screenshotUrls: [{ url: "javascript:alert(1)", fileKey: "" }] }])("rejects invalid input %j before create", async invalid => {
    await expect(appRouter.createCaller(context()).useCases.submit({ ...web, ...invalid })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("rejects a missing server-side rights agreement", async () => {
    const { rightsAgreed: _rights, ...missing } = web;
    await expect(appRouter.createCaller(context()).useCases.submit(missing)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("does not notify on quota or duplicate rejection", async () => {
    for (const code of ["TOO_MANY_REQUESTS", "CONFLICT"] as const) {
      mocks.create.mockRejectedValueOnce(new TRPCError({ code }));
      await expect(appRouter.createCaller(context()).useCases.submit(web)).rejects.toMatchObject({ code });
    }
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("blocks screenshots and AI before storage, network, or LLM costs", async () => {
    const caller = appRouter.createCaller(context("lupinzzz@proton.me"));
    await expect(caller.useCases.uploadScreenshot({ fileName: "image.png", fileBase64: "YWJj", contentType: "image/png" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.useCases.aiSummarize({ sessionReplayUrl: web.sessionReplayUrl })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.storage).not.toHaveBeenCalled(); expect(mocks.llm).not.toHaveBeenCalled(); expect(mocks.quota).not.toHaveBeenCalled();
  });
  it("enforces the upload attempt quota before storage", async () => {
    mocks.quota.mockRejectedValueOnce(new TRPCError({ code: "TOO_MANY_REQUESTS" }));
    await expect(appRouter.createCaller(context()).useCases.uploadScreenshot({ fileName: "image.png", fileBase64: "YWJj", contentType: "image/png" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(mocks.quota).toHaveBeenCalledWith("upload:7", [{ max: 20, windowMs: 3600000 }]);
    expect(mocks.storage).not.toHaveBeenCalled();
  });
  it("restricts block management to admins", async () => {
    const caller = appRouter.createCaller(context());
    await expect(caller.admin.submissionBlocks()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.blockSubmitter({ email: "test@example.com" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.admin.unblockSubmitter({ id: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("Single and bulk API submission protections", () => {
  let server: Server; let origin: string;
  beforeAll(async () => {
    const app = express(); app.use(express.json()); app.use("/api", apiRouter);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  async function post(path: string, body: unknown, token = "test-submission-only-key") { return fetch(`${origin}/api/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); }
  it("rejects invalid keys before side effects", async () => {
    expect((await post("submit", api, "wrong")).status).toBe(403); expect(mocks.create).not.toHaveBeenCalled();
  });
  it("rejects a blocked single submitter before creating API users", async () => {
    const response = await post("submit", { ...api, submitterEmail: " LUPINZZZ@PROTON.ME " });
    expect(response.status).toBe(403); expect(mocks.submitter).not.toHaveBeenCalled(); expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("validates every bulk item and does not silently truncate excess screenshots", async () => {
    const response = await post("submit/bulk", { items: [{ ...api, submitterEmail: "lupinzzz@proton.me" }, { ...api, screenshotUrls: Array(6).fill(api.screenshotUrls[0]) }, { ...api, website: "bot" }, api] });
    const body = await response.json();
    expect(body.succeeded).toBe(1); expect(body.failed).toBe(3);
    expect(body.results.map((r: { status?: number }) => r.status)).toEqual([403, 400, 400, undefined]);
    expect(mocks.create).toHaveBeenCalledOnce(); expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0].source).toBe("api");
  });
  it("counts each bulk item against the same API-key quota", async () => {
    await post("submit/bulk", { items: [api, { ...api, title: "Second" }] });
    expect(mocks.quota).toHaveBeenCalledTimes(2);
    expect(mocks.quota.mock.calls[0][0]).toBe(mocks.quota.mock.calls[1][0]);
    expect(mocks.quota.mock.calls[0][1]).toEqual([{ max: 20, windowMs: 3600000 }, { max: 100, windowMs: 86400000 }]);
  });
  it("returns 429 and sends no notification when an API quota is exhausted", async () => {
    mocks.quota.mockRejectedValueOnce(new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Try later" }));
    const response = await post("submit", api);
    expect(response.status).toBe(429); expect(response.headers.get("retry-after")).toBeTruthy();
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.notify).not.toHaveBeenCalled();
  });
});
