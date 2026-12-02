import { Router, Request, Response } from "express";
import { createHash, timingSafeEqual } from "crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { ENV } from "./_core/env";
import { createUseCase, getCategoryIdsBySlugs, getOrCreateApiSubmitter, getDb, assertSubmissionAccountAllowed, consumeSubmissionRequestQuota } from "./db";
import { categories } from "../drizzle/schema";
import { asc } from "drizzle-orm";
import { notifyOwner } from "./_core/notification";
import { apiSubmissionSchema, assertNotBlockedSubmissionIdentity, normalizeSubmissionEmail } from "./submissionSecurity";

const apiRouter = Router();

function authenticate(req: Request, res: Response): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or invalid Authorization header. Use: Bearer YOUR_API_KEY" });
    return false;
  }
  const tokenHash = createHash("sha256").update(header.slice(7).trim()).digest();
  const expectedHash = createHash("sha256").update(ENV.apiSubmitKey || "").digest();
  if (!ENV.apiSubmitKey || !timingSafeEqual(tokenHash, expectedHash)) {
    res.status(403).json({ error: "Invalid API key" });
    return false;
  }
  return true;
}

function publicError(error: unknown): { status: number; error: string } {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return { status: 400, error: `${issue.path.join(".") || "submission"}: ${issue.message}` };
  }
  if (error instanceof TRPCError) {
    const status = { FORBIDDEN: 403, BAD_REQUEST: 400, CONFLICT: 409, TOO_MANY_REQUESTS: 429 }[error.code as "FORBIDDEN" | "BAD_REQUEST" | "CONFLICT" | "TOO_MANY_REQUESTS"];
    if (status) return { status, error: error.message };
  }
  console.error("[API Submit] Unexpected failure:", error);
  return { status: 500, error: "Internal server error" };
}

/** The same protections apply to every bulk item; rotating claimed emails cannot reset the API-key quota. */
async function submitItem(raw: unknown) {
  if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).submitterEmail === "string") {
    assertNotBlockedSubmissionIdentity({ email: (raw as { submitterEmail: string }).submitterEmail });
  }
  const input = apiSubmissionSchema.parse(raw);
  await assertSubmissionAccountAllowed({ email: input.submitterEmail });
  const keyId = createHash("sha256").update(ENV.apiSubmitKey).digest("hex").slice(0, 24);
  await consumeSubmissionRequestQuota(`api:${keyId}`, [{ max: 20, windowMs: 3600000 }, { max: 100, windowMs: 86400000 }]);
  const categoryIds = await getCategoryIdsBySlugs(input.categorySlugs);
  if (!categoryIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "No matching categories found. Use GET /api/categories to see available category slugs." });
  const unmatched = input.categorySlugs.filter(s => !categoryIds.some(c => c.slug === s));
  const submitter = await getOrCreateApiSubmitter({ name: input.submitterName, email: normalizeSubmissionEmail(input.submitterEmail) || undefined });
  await assertSubmissionAccountAllowed({ id: submitter.id, email: input.submitterEmail });
  const useCase = await createUseCase({
    title: input.title,
    description: input.description,
    sessionReplayUrl: input.sessionReplayUrl,
    deliverableUrl: input.deliverableUrl || undefined,
    language: input.language,
    consentToContact: input.consentToContact,
    submitterId: submitter.id,
    categoryIds: categoryIds.map(c => c.id),
    screenshotData: input.screenshotUrls.map(url => ({ url, fileKey: `api-submit/${new URL(url).pathname.split("/").pop() || "screenshot.png"}` })),
    source: "api",
  });
  return { slug: useCase.slug, warnings: unmatched.length ? [`Skipped unknown category slugs: ${unmatched.join(", ")}`] : [] };
}

/** POST /api/submit: API key, Manus replay, 1–5 HTTP(S) screenshots, categories, title and description required. */
apiRouter.post("/submit", async (req: Request, res: Response) => {
  if (!authenticate(req, res)) return;
  try {
    const result = await submitItem(req.body);
    try {
      await notifyOwner({ title: "New API Use Case Submission", content: `A new use case was submitted via API. Please review it in the admin moderation queue. Slug: ${result.slug}` });
    } catch (error) { console.warn("[Notification] Failed to notify owner:", error); }
    return res.status(201).json({ success: true, slug: result.slug, message: "Use case submitted successfully. It will appear in the gallery after admin approval.", ...(result.warnings.length && { warnings: result.warnings }) });
  } catch (error) {
    const failure = publicError(error);
    if (failure.status === 429) res.setHeader("Retry-After", "3600");
    return res.status(failure.status).json({ error: failure.error });
  }
});

/** POST /api/submit/bulk: authenticated imports, maximum 20 items, fully validated per item. */
apiRouter.post("/submit/bulk", async (req: Request, res: Response) => {
  if (!authenticate(req, res)) return;
  const items = req.body?.items;
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "items is required (array of use case objects, at least 1)" });
  if (items.length > 20) return res.status(400).json({ error: "Maximum 20 items per bulk request" });
  const results: { index: number; success: boolean; slug?: string; error?: string; status?: number; warnings?: string[] }[] = [];
  for (let index = 0; index < items.length; index++) {
    try {
      const result = await submitItem(items[index]);
      results.push({ index, success: true, slug: result.slug, ...(result.warnings.length && { warnings: result.warnings }) });
    } catch (error) {
      const failure = publicError(error);
      results.push({ index, success: false, error: failure.error, status: failure.status });
    }
  }
  const succeeded = results.filter(r => r.success).length;
  if (succeeded) {
    try { await notifyOwner({ title: `Bulk API Submission: ${succeeded} new use cases`, content: `${succeeded} use cases were submitted via bulk API. Please review the admin moderation queue.` }); }
    catch (error) { console.warn("[Notification] Failed to notify owner:", error); }
  }
  return res.status(201).json({ total: items.length, succeeded, failed: items.length - succeeded, results });
});

/** Public category discovery for submission clients. */
apiRouter.get("/categories", async (_req: Request, res: Response) => {
  try {
    const db = await getDb();
    const rows = db ? await db.select({ id: categories.id, name: categories.name, slug: categories.slug, type: categories.type }).from(categories).orderBy(asc(categories.name)) : [];
    return res.json({ categories: rows, hint: "Use the slug field in categorySlugs when submitting via POST /api/submit" });
  } catch (error) {
    console.error("[API Categories] Error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export { apiRouter };
