import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import {
  apiSubmissionSchema,
  assertNotBlockedSubmissionIdentity,
  assertValidScreenshot,
  httpUrlSchema,
  isValidManusReplayUrl,
  normalizeSubmissionEmail,
  replayUrlSchema,
  submissionContentSchema,
  submissionFingerprint,
  trapSchema,
} from "./submissionSecurity";

const validContent = {
  title: "A useful submission",
  description: "A description of the use case.",
  sessionReplayUrl: "https://manus.im/share/replay-id",
};
const validApiSubmission = {
  ...validContent,
  categorySlugs: ["marketing"],
  screenshotUrls: ["https://cdn.example.com/screenshot.png"],
};

function expectBlocked(identity: { id?: number; email?: string | null }) {
  try {
    assertNotBlockedSubmissionIdentity(identity);
    expect.fail("Expected the identity to be blocked");
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({
      code: "FORBIDDEN",
      message: "Submissions from this account are blocked.",
    });
  }
}

async function expectInvalidScreenshot(buffer: Buffer, contentType: string) {
  await expect(
    assertValidScreenshot(buffer, contentType)
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Invalid screenshot image.",
  });
}

describe("submission identity security", () => {
  it("normalizes missing emails and NFKC, whitespace, and case", () => {
    expect(normalizeSubmissionEmail()).toBe("");
    expect(normalizeSubmissionEmail(null)).toBe("");
    expect(normalizeSubmissionEmail(" \tLuPiNzZz@Proton.Me\n")).toBe(
      "lupinzzz@proton.me"
    );
    expect(
      normalizeSubmissionEmail("　ＬＵＰＩＮＺＺＺ＠ＰＲＯＴＯＮ．ＭＥ　")
    ).toBe("lupinzzz@proton.me");
  });

  it.each([
    "lupinzzz@proton.me",
    "  LuPiNzZz@PROTON.ME\n",
    "　ｌｕｐｉｎｚｚｚ＠ｐｒｏｔｏｎ．ｍｅ　",
  ])("blocks the exact normalized email %s", email => {
    expectBlocked({ id: 1, email });
  });

  it("blocks the exact user ID even without or with another email", () => {
    expectBlocked({ id: 154110001 });
    expectBlocked({ id: 154110001, email: "someone@example.com" });
  });

  it.each([
    "other@proton.me",
    "lupinzzz+work@proton.me",
    "lupinzzz@protonmail.com",
    "lupinzzz@proton.me.evil.example",
    "prefixlupinzzz@proton.me",
    "lupinzzz@sub.proton.me",
    "lupinzz@proton.me",
    null,
    undefined,
  ])("does not block unrelated or plus-alias email %s", email => {
    expect(() =>
      assertNotBlockedSubmissionIdentity({ id: 154110002, email })
    ).not.toThrow();
  });

  it("does not block absent identity details or neighboring IDs", () => {
    expect(() => assertNotBlockedSubmissionIdentity({})).not.toThrow();
    expect(() =>
      assertNotBlockedSubmissionIdentity({ id: 154110000 })
    ).not.toThrow();
  });
});

describe("Manus replay URL validation", () => {
  it.each([
    "https://manus.space",
    "https://app.manus.space/path?query=ok#fragment",
    "https://deep.app.manus.space/replay",
    "https://MANUS.IM/share/abc123",
    " https://manus.im/share/abc123?source=library ",
    "https://manus.im/share/会話",
    "https://manus.im/share/abc123/details",
  ])("accepts genuine replay URL %s", value => {
    expect(isValidManusReplayUrl(value)).toBe(true);
    expect(replayUrlSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    "http://manus.space/replay",
    "ftp://manus.im/share/id",
    "javascript:https://manus.im/share/id",
    "https://manus.space.evil.example/replay",
    "https://evilmanus.space/replay",
    "https://manus.im.evil.example/share/id",
    "https://share.manus.im/share/id",
    "https://evil.example/path/manus.space",
    "https://evil.example/?url=https://manus.im/share/id",
    "https://evil.example/#https://manus.space",
    "https://manus.space@evil.example/",
    "https://evil.example@manus.space/",
    "https://user:password@manus.im/share/id",
    "https://@manus.im/share/id",
    "https://manus.im/share/",
    "https://manus.im/share/?id=abc",
    "https://manus.im/share/#abc",
    "https://manus.im/share//abc",
    "https://manus.im/share/%20",
    "https://manus.im/share/%2F",
    "https://manus.im/share/%ZZ",
    "https://manus.im/share",
    "https://manus.im/shared/id",
    "https://manus.im/Share/id",
    "https://manus.im/?next=/share/id",
    "https://manus.im/not-share/id?url=/share/id",
    "https://manus.im/share/../id",
    "https://manus.im./share/id",
    "https://manus.space\\@evil.example/",
    "https:///manus.space",
    "https://manus.\nspace/",
    "not a URL",
    "",
  ])("rejects deceptive, insecure, or missing replay URL %s", value => {
    expect(isValidManusReplayUrl(value)).toBe(false);
    expect(replayUrlSchema.safeParse(value).success).toBe(false);
  });

  it("requires a replay and enforces URL length", () => {
    expect(replayUrlSchema.safeParse(undefined).success).toBe(false);
    expect(
      replayUrlSchema.safeParse(`https://manus.space/${"a".repeat(2048)}`)
        .success
    ).toBe(false);
  });
});

describe("public HTTP URL schema", () => {
  it.each([
    "https://example.com/a",
    "http://example.com:8080/a?b=c",
    "https://例子.公司/path",
    "http://8.8.8.8/path",
    "https://[2606:4700:4700::1111]/",
    "http://[::ffff:808:808]/",
  ])("accepts public URL %s", value => {
    expect(httpUrlSchema.safeParse(value).success).toBe(true);
  });

  it("trims URLs and accepts exactly 2048 characters", () => {
    expect(httpUrlSchema.parse(" https://example.com/a \n")).toBe(
      "https://example.com/a"
    );
    const prefix = "https://example.com/";
    const maximum = prefix + "a".repeat(2048 - prefix.length);
    expect(httpUrlSchema.safeParse(maximum).success).toBe(true);
    expect(httpUrlSchema.safeParse(maximum + "a").success).toBe(false);
  });

  it.each([
    "",
    " ",
    "ftp://example.com/a",
    "file:///etc/passwd",
    "data:image/png;base64,AAAA",
    "javascript:alert(1)",
    "//example.com/a",
    "https:example.com/a",
    "https://user:password@example.com",
    "https://@example.com",
    "http://localhost",
    "http://localhost.",
    "http://foo.localhost",
    "http://printer.local",
    "http://intranet",
    "http://0.0.0.0",
    "http://127.0.0.1",
    "http://127.255.255.254",
    "http://127.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://172.31.255.255",
    "http://192.168.1.1",
    "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1",
    "http://224.0.0.1",
    "http://[::]",
    "http://[::1]",
    "http://[0:0:0:0:0:0:0:1]",
    "http://[fc00::1]",
    "http://[fd12:3456::1]",
    "http://[fe80::1]",
    "http://[febf::1]",
    "http://[fec0::1]",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:192.168.1.1]",
    "http://[::ffff:a9fe:a9fe]",
    "http://[ff02::1]",
    "https://foo..example.com",
    "https://-foo.example.com",
    "https://foo_bar.example.com",
    "https://example.com\\@evil.example",
    "https://exa\nmple.com",
  ])("rejects non-public or unsafe URL %s", value => {
    expect(httpUrlSchema.safeParse(value).success).toBe(false);
  });
});

describe("shared submission schemas", () => {
  it("trims content and supplies secure defaults", () => {
    const result = submissionContentSchema.parse({
      ...validContent,
      title: "  Useful title  ",
      description: " \nUseful description\t ",
      sessionReplayUrl: " https://manus.im/share/id ",
    });
    expect(result).toEqual({
      title: "Useful title",
      description: "Useful description",
      sessionReplayUrl: "https://manus.im/share/id",
      language: "en",
      consentToContact: false,
      website: "",
    });
  });

  it("accepts exact content length bounds and rejects excess or blank content", () => {
    expect(
      submissionContentSchema.safeParse({
        ...validContent,
        title: "a".repeat(200),
        description: "文".repeat(5000),
      }).success
    ).toBe(true);
    for (const patch of [
      { title: "a".repeat(201) },
      { description: "a".repeat(5001) },
      { title: " \n " },
      { description: " \t " },
      { sessionReplayUrl: "" },
      { sessionReplayUrl: undefined },
    ]) {
      expect(
        submissionContentSchema.safeParse({ ...validContent, ...patch }).success
      ).toBe(false);
    }
  });

  it.each(["en", "zh", "ja", "ko", "pt-BR"])(
    "supports multilingual content in %s",
    language => {
      const text = "中文 日本語 한국어 Português: ação e café";
      expect(
        submissionContentSchema.parse({
          ...validContent,
          title: text,
          description: text,
          language,
          consentToContact: true,
        })
      ).toMatchObject({
        title: text,
        description: text,
        language,
        consentToContact: true,
      });
    }
  );

  it("rejects unsupported languages and non-boolean consent", () => {
    expect(
      submissionContentSchema.safeParse({ ...validContent, language: "fr" })
        .success
    ).toBe(false);
    expect(
      submissionContentSchema.safeParse({
        ...validContent,
        consentToContact: "false",
      }).success
    ).toBe(false);
  });

  it("allows absent or exactly empty deliverable URLs, otherwise validates them", () => {
    expect(
      submissionContentSchema.parse(validContent).deliverableUrl
    ).toBeUndefined();
    expect(
      submissionContentSchema.parse({ ...validContent, deliverableUrl: "" })
        .deliverableUrl
    ).toBe("");
    expect(
      submissionContentSchema.parse({
        ...validContent,
        deliverableUrl: " https://example.com/result ",
      }).deliverableUrl
    ).toBe("https://example.com/result");
    for (const deliverableUrl of [
      " ",
      null,
      "http://127.0.0.1",
      "ftp://example.com",
    ]) {
      expect(
        submissionContentSchema.safeParse({ ...validContent, deliverableUrl })
          .success
      ).toBe(false);
    }
  });

  it("shares the bot trap across both schemas", () => {
    expect(trapSchema.parse(undefined)).toBe("");
    expect(trapSchema.parse("")).toBe("");
    for (const website of [
      "https://spam.example.com",
      " ",
      "x".repeat(201),
      null,
      42,
    ]) {
      expect(trapSchema.safeParse(website).success).toBe(false);
      expect(
        submissionContentSchema.safeParse({ ...validContent, website }).success
      ).toBe(false);
      expect(
        apiSubmissionSchema.safeParse({ ...validApiSubmission, website })
          .success
      ).toBe(false);
    }
  });

  it("defaults API submitter name, trims names, emails, and category slugs", () => {
    expect(apiSubmissionSchema.parse(validApiSubmission).submitterName).toBe(
      "API Submission"
    );
    expect(
      apiSubmissionSchema.parse(validApiSubmission).submitterEmail
    ).toBeUndefined();
    expect(
      apiSubmissionSchema.parse({
        ...validApiSubmission,
        categorySlugs: [" marketing ", " finance "],
        submitterName: " Agent Name ",
        submitterEmail: " user@example.com ",
      })
    ).toMatchObject({
      categorySlugs: ["marketing", "finance"],
      submitterName: "Agent Name",
      submitterEmail: "user@example.com",
    });
  });

  it("accepts exactly the category and screenshot list upper bounds", () => {
    expect(
      apiSubmissionSchema.safeParse({
        ...validApiSubmission,
        categorySlugs: Array.from(
          { length: 30 },
          (_, index) => `category-${index}`
        ),
        screenshotUrls: Array(5).fill("https://cdn.example.com/image.png"),
        submitterName: "n".repeat(128),
      }).success
    ).toBe(true);
    expect(
      apiSubmissionSchema.safeParse({
        ...validApiSubmission,
        categorySlugs: ["s".repeat(128)],
      }).success
    ).toBe(true);
  });

  it("rejects missing, empty, oversized, duplicate, or invalid API fields", () => {
    for (const patch of [
      { categorySlugs: undefined },
      { categorySlugs: [] },
      { categorySlugs: Array.from({ length: 31 }, (_, i) => `category-${i}`) },
      { categorySlugs: ["marketing", "marketing"] },
      { categorySlugs: ["marketing", " marketing "] },
      { categorySlugs: [" "] },
      { categorySlugs: ["s".repeat(129)] },
      { categorySlugs: [123] },
      { screenshotUrls: undefined },
      { screenshotUrls: [] },
      { screenshotUrls: Array(6).fill("https://cdn.example.com/image.png") },
      { screenshotUrls: ["http://169.254.169.254/image.png"] },
      { screenshotUrls: ["ftp://cdn.example.com/image.png"] },
      { submitterName: " " },
      { submitterName: "n".repeat(129) },
      { submitterEmail: "not-an-email" },
      { submitterEmail: "" },
      { submitterEmail: "a".repeat(321) + "@example.com" },
    ]) {
      expect(
        apiSubmissionSchema.safeParse({ ...validApiSubmission, ...patch })
          .success
      ).toBe(false);
    }
  });

  it("applies the same per-item schema to single and bulk content", () => {
    const items = [
      validApiSubmission,
      { ...validApiSubmission, title: "Another submission" },
    ];
    expect(items.map(item => apiSubmissionSchema.parse(item))).toHaveLength(2);
    expect(
      items.map(
        item =>
          apiSubmissionSchema.safeParse({ ...item, website: "spam" }).success
      )
    ).toEqual([false, false]);
  });
});

describe("screenshot validation", () => {
  let png: Buffer;
  let jpeg: Buffer;
  let webp: Buffer;
  let gif: Buffer;

  beforeAll(async () => {
    const image = sharp({
      create: { width: 1, height: 1, channels: 3, background: "#123456" },
    });
    [png, jpeg, webp, gif] = await Promise.all([
      image.clone().png().toBuffer(),
      image.clone().jpeg().toBuffer(),
      image.clone().webp().toBuffer(),
      image.clone().gif().toBuffer(),
    ]);
  });

  it("accepts tiny genuine PNG, JPEG, WebP, and GIF images", async () => {
    await expect(
      assertValidScreenshot(png, "image/png")
    ).resolves.toBeUndefined();
    await expect(
      assertValidScreenshot(jpeg, "image/jpeg")
    ).resolves.toBeUndefined();
    await expect(
      assertValidScreenshot(webp, "image/webp")
    ).resolves.toBeUndefined();
    await expect(
      assertValidScreenshot(gif, "image/gif")
    ).resolves.toBeUndefined();
  });

  it("rejects magic/MIME mismatches with generic BAD_REQUEST errors", async () => {
    await expectInvalidScreenshot(png, "image/jpeg");
    await expectInvalidScreenshot(jpeg, "image/png");
    await expectInvalidScreenshot(webp, "image/gif");
  });

  it("rejects empty, corrupted, unsupported MIME, and non-image buffers", async () => {
    await expectInvalidScreenshot(Buffer.alloc(0), "image/png");
    await expectInvalidScreenshot(Buffer.from("not an image"), "image/png");
    await expectInvalidScreenshot(png.subarray(0, 16), "image/png");
    await expectInvalidScreenshot(png, "application/octet-stream");
    await expectInvalidScreenshot(png, "toString");
    await expectInvalidScreenshot(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
      ),
      "image/svg+xml"
    );
  });

  it("rejects buffers above 5 MiB", async () => {
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
    png.copy(oversized);
    await expectInvalidScreenshot(oversized, "image/png");
  });

  it("rejects excessive input pixels even when compressed below 5 MiB", async () => {
    const oversizedDimensions = await sharp({
      create: { width: 6400, height: 6400, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    expect(oversizedDimensions.length).toBeLessThan(5 * 1024 * 1024);
    await expectInvalidScreenshot(oversizedDimensions, "image/png");
  }, 15_000);
});

describe("submission fingerprint", () => {
  it("is deterministic SHA-256 with unambiguous field boundaries", () => {
    const expected = createHash("sha256")
      .update(JSON.stringify(["title", "description"]))
      .digest("hex");
    expect(submissionFingerprint("Title", "Description")).toBe(expected);
    expect(expected).toMatch(/^[a-f0-9]{64}$/);
    expect(submissionFingerprint("a", "bc")).not.toBe(
      submissionFingerprint("ab", "c")
    );
    expect(submissionFingerprint("title", "description")).not.toBe(
      submissionFingerprint("description", "title")
    );
  });

  it("normalizes NFKC, case, whitespace, and zero-width characters", () => {
    expect(
      submissionFingerprint(
        "  Ｍｙ\u200b　ＴＩＴＬＥ \n",
        "  café\u2060\t描述\n한국어\ufeff "
      )
    ).toBe(submissionFingerprint("my title", "café 描述 한국어"));
    expect(submissionFingerprint("ca\u200dfé", "de\u200csc\u200eription")).toBe(
      submissionFingerprint("café", "description")
    );
    expect(submissionFingerprint("Cafe\u0301", "ＡＢＣ")).toBe(
      submissionFingerprint("Café", "abc")
    );
  });

  it("preserves meaningful multilingual differences", () => {
    const multilingual = "中文 日本語 한국어 Português ação";
    expect(submissionFingerprint(multilingual, multilingual)).toBe(
      submissionFingerprint(` ${multilingual} `, multilingual)
    );
    expect(submissionFingerprint("中文", "説明")).not.toBe(
      submissionFingerprint("中国語", "説明")
    );
    expect(submissionFingerprint("café", "ação")).not.toBe(
      submissionFingerprint("cafe", "acao")
    );
  });
});
