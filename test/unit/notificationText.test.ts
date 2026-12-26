import { describe, expect, it } from "vitest";
import { emailTemplate } from "../../src/utils/emailTemplate";
import { escapeHtml, normaliseLink, siteUrl, textToEmailHtml } from "../../src/utils/notificationText";
import { validateNotification } from "../../src/utils/notificationFields";

describe("notification text in emails", () => {
  it("escapes HTML and keeps line breaks", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(textToEmailHtml("one\ntwo\r\nthree <b>")).toBe("one<br>two<br>three &lt;b&gt;");
  });

  it("the template shows text, not HTML, and a button only for a link", () => {
    const html = emailTemplate(`Hi <a href="https://evil.example">click</a>`);
    expect(html).toContain("Hi &lt;a href=&quot;https://evil.example&quot;&gt;click&lt;/a&gt;");
    expect(html).not.toContain('<a href="https://evil.example"');
    expect(html).not.toContain("Open on JEE Archive");
    const withLink = emailTemplate("Your result is ready", "/analytics/tests/abc?x=1&y=2");
    expect(withLink).toContain('href="https://jeearchive.com/analytics/tests/abc?x=1&amp;y=2"');
    expect(withLink).toContain("Open on JEE Archive");
  });

  it("login emails are unchanged apart from escaping (they are plain text)", () => {
    expect(emailTemplate("Your verification OTP is 123456 and it will expire after 5 minutes"))
      .toContain("Your verification OTP is 123456 and it will expire after 5 minutes");
  });
});

describe("notification links", () => {
  it("allows paths on this site only", () => {
    expect(normaliseLink(undefined)).toBeNull();
    expect(normaliseLink("")).toBeNull();
    expect(normaliseLink("  ")).toBeNull();
    expect(normaliseLink(" /dashboard ")).toBe("/dashboard");
    expect(normaliseLink("/analytics/tests/1b2c?tab=summary#top")).toBe("/analytics/tests/1b2c?tab=summary#top");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "dashboard", "/a b", "/<script>", 5, {}]) {
      expect(normaliseLink(bad)).toBeUndefined();
    }
    expect(normaliseLink("/" + "a".repeat(600))).toBeUndefined();
  });

  it("siteUrl joins the site and the path", () => {
    expect(siteUrl("/dashboard", "https://jeearchive.com/")).toBe("https://jeearchive.com/dashboard");
  });
});

describe("validateNotification", () => {
  const ok = { subject: " Hello ", content: "Body" };
  const opts = { subjectMax: 191, defaultType: "Update" as any };
  it("trims the subject, defaults type, sendEmail and link", () => {
    expect(validateNotification(ok, opts)).toEqual({
      ok: true, value: { subject: "Hello", content: "Body", type: "Update", sendEmail: true, link: null },
    });
  });
  it("refuses login-email types, a long subject and a non-boolean sendEmail", () => {
    expect(validateNotification({ ...ok, type: "VerificationEmail" }, opts).ok).toBe(false);
    expect(validateNotification({ ...ok, subject: "x".repeat(192) }, opts).ok).toBe(false);
    expect(validateNotification({ ...ok, sendEmail: "no" }, opts).ok).toBe(false);
  });
});
