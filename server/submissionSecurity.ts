import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { TRPCError } from "@trpc/server";
import sharp from "sharp";
import { z } from "zod";

const BLOCKED_SUBMISSION_EMAIL = "lupinzzz@proton.me";
const BLOCKED_SUBMISSION_USER_ID = 154110001;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_SCREENSHOT_PIXELS = 40_000_000;

export function normalizeSubmissionEmail(email?: string | null): string {
  return (email ?? "").normalize("NFKC").trim().toLowerCase();
}

export function assertNotBlockedSubmissionIdentity(identity: {
  id?: number;
  email?: string | null;
}): void {
  if (
    identity.id === BLOCKED_SUBMISSION_USER_ID ||
    normalizeSubmissionEmail(identity.email) === BLOCKED_SUBMISSION_EMAIL
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Submissions from this account are blocked.",
    });
  }
}

/** Parse an explicit HTTP(S) URL without URL-parser repairs or userinfo. */
function parseHttpUrl(value: string): URL | null {
  const trimmed = value.trim();
  const authority = /^https?:\/\/([^/?#]+)/i.exec(trimmed)?.[1];
  if (
    !authority ||
    /[\u0000-\u0020\u007f\\]/.test(trimmed) ||
    authority.includes("@")
  ) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function isPublicIpv4(hostname: string): boolean {
  const [a, b] = hostname.split(".").map(Number);
  // Private, unspecified, loopback, link-local, shared and reserved ranges.
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPublicIpv6(hostname: string): boolean {
  // URL normalizes IPv4-mapped addresses to hexadecimal before this check.
  const [left, right] = hostname.split("::");
  const leading = left ? left.split(":") : [];
  const trailing = right ? right.split(":") : [];
  const groups = (
    right === undefined
      ? leading
      : [
          ...leading,
          ...Array(8 - leading.length - trailing.length).fill("0"),
          ...trailing,
        ]
  ).map(group => parseInt(group, 16));

  const [first, second] = groups;
  if (
    (first & 0xfe00) === 0xfc00 || // unique-local
    (first & 0xffc0) === 0xfe80 || // link-local
    (first & 0xffc0) === 0xfec0 || // deprecated site-local
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && second === 0x0db8) // documentation
  ) {
    return false;
  }
  if (groups.slice(0, 5).every(group => group === 0)) {
    if (groups[5] === 0xffff) {
      const a = groups[6] >> 8;
      const b = groups[6] & 0xff;
      const c = groups[7] >> 8;
      const d = groups[7] & 0xff;
      return isPublicIpv4(`${a}.${b}.${c}.${d}`);
    }
    // Unspecified, loopback and deprecated IPv4-compatible addresses.
    if (groups[5] === 0) return false;
  }
  return true;
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPublicIpv4(host);
  if (ipVersion === 6) return isPublicIpv6(host);

  // Syntactic validation only: no DNS/network access, so callers fetching URLs
  // must also guard against DNS rebinding and redirects to private addresses.
  if (host.length > 253 || !host.includes(".")) return false;
  if (/(^|\.)(localhost|local|internal|lan|home|invalid|test)$/.test(host)) {
    return false;
  }
  return host
    .split(".")
    .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function isValidManusReplayUrl(value: string): boolean {
  const url = parseHttpUrl(value);
  if (!url || url.protocol !== "https:") return false;

  if (url.hostname === "manus.space" || url.hostname.endsWith(".manus.space")) {
    return isPublicHostname(url.hostname);
  }
  if (url.hostname !== "manus.im" || !url.pathname.startsWith("/share/")) {
    return false;
  }
  const id = url.pathname.slice("/share/".length).split("/")[0];
  try {
    const decodedId = decodeURIComponent(id);
    return decodedId.trim().length > 0 && !/[\/\\]/.test(decodedId);
  } catch {
    return false;
  }
}

export const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(value => {
    const url = parseHttpUrl(value);
    return url !== null && isPublicHostname(url.hostname);
  }, "Must be a public HTTP or HTTPS URL without userinfo.");

export const replayUrlSchema = httpUrlSchema.refine(
  isValidManusReplayUrl,
  "Must be a valid HTTPS Manus replay URL."
);

/** A honeypot field: any supplied value, including whitespace, is rejected. */
export const trapSchema = z
  .string()
  .max(200)
  .default("")
  .refine(value => value === "", "Invalid submission.");

export const submissionContentSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(5000),
  sessionReplayUrl: replayUrlSchema,
  deliverableUrl: httpUrlSchema.optional().or(z.literal("")),
  language: z.enum(["en", "zh", "ja", "ko", "pt-BR"]).default("en"),
  consentToContact: z.boolean().default(false),
  website: trapSchema,
});

/** Use this same per-item schema for both single and bulk API submissions. */
export const apiSubmissionSchema = submissionContentSchema.extend({
  categorySlugs: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(30)
    .refine(
      slugs => new Set(slugs).size === slugs.length,
      "Category slugs must be unique."
    ),
  screenshotUrls: z.array(httpUrlSchema).min(1).max(5),
  submitterName: z.string().trim().min(1).max(128).default("API Submission"),
  submitterEmail: z.string().trim().max(320).pipe(z.email()).optional(),
  website: trapSchema,
});

export async function assertValidScreenshot(
  buffer: Buffer,
  contentType: string
): Promise<void> {
  const expectedFormats: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpeg",
    "image/webp": "webp",
    "image/gif": "gif",
  };
  try {
    if (
      !Buffer.isBuffer(buffer) ||
      buffer.length === 0 ||
      buffer.length > MAX_SCREENSHOT_BYTES ||
      !Object.hasOwn(expectedFormats, contentType)
    ) {
      throw new Error("Invalid screenshot input");
    }
    const metadata = await sharp(buffer, {
      failOn: "error",
      limitInputPixels: MAX_SCREENSHOT_PIXELS,
      animated: true,
    }).metadata();
    if (
      metadata.format !== expectedFormats[contentType] ||
      !metadata.width ||
      !metadata.height ||
      metadata.width * metadata.height > MAX_SCREENSHOT_PIXELS
    ) {
      throw new Error("Invalid screenshot metadata");
    }
  } catch {
    // Never expose decoder errors or parser details to a submitter.
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid screenshot image.",
    });
  }
}

function normalizeFingerprintText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(
      /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
      ""
    )
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function submissionFingerprint(
  title: string,
  description: string
): string {
  // JSON framing avoids collisions between the title/description boundaries.
  return createHash("sha256")
    .update(
      JSON.stringify([
        normalizeFingerprintText(title),
        normalizeFingerprintText(description),
      ])
    )
    .digest("hex");
}
