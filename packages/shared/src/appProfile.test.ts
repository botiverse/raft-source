import { describe, expect, it } from "vitest";
import {
  AppProfileValidationError,
  normalizeAppDataAccessSummary,
  normalizeAppExamples,
  normalizeAppPrivacyPolicyUrl,
  normalizeAppSummary,
  normalizeAppSupportUrl,
} from "./appProfile";
import { refusalSentenceProblem } from "./refusal";

function problemOf(check: () => unknown): AppProfileValidationError {
  try {
    check();
  } catch (error) {
    if (error instanceof AppProfileValidationError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("normalizeAppPrivacyPolicyUrl", () => {
  it("keeps an https address, normalized, and clears on empty", () => {
    expect(normalizeAppPrivacyPolicyUrl(" https://Hands.build/privacy ")).toBe("https://hands.build/privacy");
    expect(normalizeAppPrivacyPolicyUrl("https://hands.build")).toBe("https://hands.build/");
    expect(normalizeAppPrivacyPolicyUrl("")).toBeNull();
    expect(normalizeAppPrivacyPolicyUrl("   ")).toBeNull();
    expect(normalizeAppPrivacyPolicyUrl(null)).toBeNull();
  });

  it("refuses anything but a plain https address", () => {
    for (const bad of ["http://hands.build/privacy", "hands.build/privacy", "javascript:alert(1)", "mailto:privacy@hands.build", "https://hands.build/a b", "https://hands.build/\tx"]) {
      expect(problemOf(() => normalizeAppPrivacyPolicyUrl(bad)).problem, bad).toBe("not_https");
    }
    expect(problemOf(() => normalizeAppPrivacyPolicyUrl("https://me:pw@hands.build/privacy")).problem).toBe("invalid_url");
    expect(problemOf(() => normalizeAppPrivacyPolicyUrl(`https://hands.build/${"p".repeat(2000)}`)).problem).toBe("too_long");
    expect(problemOf(() => normalizeAppPrivacyPolicyUrl(42)).problem).toBe("not_text");
  });

  it("measures the address it stores: the normalized one, which can be longer than what was typed", () => {
    // 2,000 typed characters, plus the trailing slash the URL parser adds.
    const typedHost = `https://${"a".repeat(1984)}.example`;
    expect(typedHost.length).toBe(2000);
    expect(problemOf(() => normalizeAppPrivacyPolicyUrl(typedHost)).problem).toBe("too_long");
    // 620 typed characters; each é is stored as %C3%A9.
    const accented = `https://x.test/${"é".repeat(600)}`;
    expect(accented.length).toBeLessThan(2000);
    const tooLong = problemOf(() => normalizeAppPrivacyPolicyUrl(accented));
    expect(tooLong.problem).toBe("too_long");
    expect(tooLong.message).toMatch(/once encoded/);
    expect(problemOf(() => normalizeAppSupportUrl(accented)).problem).toBe("too_long");
    expect(normalizeAppPrivacyPolicyUrl(`https://x.test/${"é".repeat(300)}`)!.length).toBeLessThanOrEqual(2000);
  });
});

describe("normalizeAppSupportUrl", () => {
  it("keeps an https address or one mailto: address; a bare email becomes its mailto:", () => {
    expect(normalizeAppSupportUrl("https://hands.build/help")).toBe("https://hands.build/help");
    expect(normalizeAppSupportUrl("mailto:help@hands.build")).toBe("mailto:help@hands.build");
    expect(normalizeAppSupportUrl("MAILTO:help@hands.build")).toBe("mailto:help@hands.build");
    expect(normalizeAppSupportUrl("help@hands.build")).toBe("mailto:help@hands.build");
    expect(normalizeAppSupportUrl("")).toBeNull();
  });

  it("refuses other schemes, headers and lists of addresses", () => {
    expect(problemOf(() => normalizeAppSupportUrl("http://hands.build/help")).problem).toBe("not_https_or_mailto");
    expect(problemOf(() => normalizeAppSupportUrl("tel:+15551234")).problem).toBe("not_https_or_mailto");
    for (const bad of ["mailto:", "mailto:help", "mailto:help@hands.build?subject=hi", "mailto:a@hands.build,b@hands.build", "mailto:help @hands.build", "mailto:a%2Cb@hands.build"]) {
      expect(problemOf(() => normalizeAppSupportUrl(bad)).problem, bad).toBe("invalid_email");
    }
  });

  it("refuses a control character in an email address, bare or after mailto:", () => {
    for (const bad of ["a\u0001b@hands.build", "a\u0085b@hands.build", "mailto:a\u0085b@hands.build", "a@hands\u007F.build", "a%2Cb@hands.build"]) {
      expect(problemOf(() => normalizeAppSupportUrl(bad)).problem, JSON.stringify(bad)).toBe("invalid_email");
    }
    expect(problemOf(() => normalizeAppSupportUrl(`${"a".repeat(1990)}@x.test`)).problem).toBe("too_long");
  });
});

describe("normalizeAppExamples", () => {
  it("trims, drops empty entries and keeps up to 3 of at most 80 code points", () => {
    expect(normalizeAppExamples(["  Open a PR  ", "", "   ", "总结一下昨天的 PR review"])).toEqual(["Open a PR", "总结一下昨天的 PR review"]);
    expect(normalizeAppExamples(["😀".repeat(80)])).toEqual(["😀".repeat(80)]);
    expect(normalizeAppExamples(null)).toEqual([]);
    expect(normalizeAppExamples([])).toEqual([]);
  });

  it("refuses more than 3, one too long, more than one line, and anything but a list of text", () => {
    expect(problemOf(() => normalizeAppExamples(["a", "b", "c", "d"])).problem).toBe("too_many");
    const tooLong = problemOf(() => normalizeAppExamples(["ok", "", "x".repeat(81)]));
    expect(tooLong.problem).toBe("example_too_long");
    expect(tooLong.exampleNumber).toBe(2);
    for (const bad of ["a\nb", "a\tb", "a b", "a\u0085b"]) {
      expect(problemOf(() => normalizeAppExamples([bad])).problem, JSON.stringify(bad)).toBe("example_not_one_line");
    }
    for (const blank of ["\u200B", "\u200B\u200D \u2060", "\u200E"]) {
      expect(problemOf(() => normalizeAppExamples(["ok", blank])).problem, JSON.stringify(blank)).toBe("example_blank");
    }
    expect(normalizeAppExamples(["Open\u200Ba PR"])).toEqual(["Open\u200Ba PR"]);
    expect(problemOf(() => normalizeAppExamples("Open a PR")).problem).toBe("not_a_list");
    expect(problemOf(() => normalizeAppExamples([1])).problem).toBe("example_not_text");
  });
});

it("every refusal is a sentence the server may send as a refusal's error", () => {
  const refusals = [
    () => normalizeAppPrivacyPolicyUrl("http://x.test"),
    () => normalizeAppPrivacyPolicyUrl("https://u:p@x.test"),
    () => normalizeAppPrivacyPolicyUrl(`https://x.test/${"p".repeat(2000)}`),
    () => normalizeAppPrivacyPolicyUrl(1),
    () => normalizeAppSupportUrl("ftp://x.test"),
    () => normalizeAppSupportUrl("mailto:x"),
    () => normalizeAppExamples("x"),
    () => normalizeAppExamples([1]),
    () => normalizeAppExamples(["a\nb"]),
    () => normalizeAppExamples(["x".repeat(81)]),
    () => normalizeAppExamples(["a", "b", "c", "d"]),
    () => normalizeAppExamples(["\u200B"]),
    () => normalizeAppPrivacyPolicyUrl(`https://x.test/${"é".repeat(600)}`),
    () => normalizeAppSupportUrl("a\u0085b@x.test"),
    () => normalizeAppSummary(1),
    () => normalizeAppSummary("a\nb"),
    () => normalizeAppSummary("x".repeat(121)),
    () => normalizeAppSummary("\u200B"),
    () => normalizeAppDataAccessSummary(1),
    () => normalizeAppDataAccessSummary("a\u0000b"),
    () => normalizeAppDataAccessSummary("x".repeat(501)),
    () => normalizeAppDataAccessSummary("\u200B"),
  ];
  for (const refusal of refusals) {
    const { message } = problemOf(refusal);
    expect(refusalSentenceProblem(message), message).toBeNull();
  }
});

describe("normalizeAppSummary", () => {
  it("keeps one trimmed line of at most 120 characters, counted in code points, and clears on empty", () => {
    expect(normalizeAppSummary("  Runs team retros.  ")).toBe("Runs team retros.");
    expect(normalizeAppSummary("💬".repeat(120))).toBe("💬".repeat(120));
    expect(normalizeAppSummary("")).toBeNull();
    expect(normalizeAppSummary("   ")).toBeNull();
    expect(normalizeAppSummary(null)).toBeNull();
    expect(normalizeAppSummary(undefined)).toBeNull();
  });

  it("refuses more than one line, control characters, too long, nothing visible, and anything but text", () => {
    for (const bad of ["a\nb", "a\rb", "a\tb", "a\u0085b", "a\u2028b", "a\u2029b", "a\u007Fb"]) {
      expect(problemOf(() => normalizeAppSummary(bad)).problem, JSON.stringify(bad)).toBe("not_one_line");
    }
    expect(problemOf(() => normalizeAppSummary("x".repeat(121))).problem).toBe("too_long");
    expect(problemOf(() => normalizeAppSummary("\u200B\u200D")).problem).toBe("blank");
    expect(problemOf(() => normalizeAppSummary(42)).problem).toBe("not_text");
    expect(problemOf(() => normalizeAppSummary(42)).field).toBe("summary");
  });
});

describe("normalizeAppDataAccessSummary", () => {
  it("keeps its lines, each break stored as \\n, trimmed, at most 500 characters, and clears on empty", () => {
    expect(normalizeAppDataAccessSummary(" Keeps notes.\r\nDeletes them after 30 days.\u2028Never sells them. "))
      .toBe("Keeps notes.\nDeletes them after 30 days.\nNever sells them.");
    expect(normalizeAppDataAccessSummary("中".repeat(500))).toBe("中".repeat(500));
    expect(normalizeAppDataAccessSummary("")).toBeNull();
    expect(normalizeAppDataAccessSummary(null)).toBeNull();
  });

  it("refuses other control characters, too long, nothing visible, and anything but text", () => {
    for (const bad of ["a\u0000b", "a\tb", "a\u0007b", "a\u009Fb"]) {
      expect(problemOf(() => normalizeAppDataAccessSummary(bad)).problem, JSON.stringify(bad)).toBe("control_character");
    }
    expect(problemOf(() => normalizeAppDataAccessSummary("x".repeat(501))).problem).toBe("too_long");
    expect(problemOf(() => normalizeAppDataAccessSummary("\u200B")).problem).toBe("blank");
    expect(problemOf(() => normalizeAppDataAccessSummary(["x"])).problem).toBe("not_text");
  });
});
