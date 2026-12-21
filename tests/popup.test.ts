import { describe, expect, test } from "bun:test";

import { renderContextCardHtml, sanitizeResumeUrl } from "../src/popup/popup";

describe("popup context card hardening", () => {
  test("escapes resumeAction.label, title, and excerpt against HTML injection", () => {
    const html = renderContextCardHtml(
      {
        title: "<b>Title</b>",
        excerpt: `<script>alert("x")</script>`,
        capturedAt: 1_700_000_000_000,
        dwellSeconds: 15,
        resumeAction: {
          url: "https://example.com/docs?a=1&b=2",
          label: `<img src=x onerror="alert(1)">Reopen`
        }
      },
      1_700_000_010_000
    );

    expect(html).not.toContain("<img ");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>Title</b>");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;Reopen");
    expect(html).toContain(`href="https://example.com/docs?a=1&amp;b=2"`);
  });

  test("allows only http and https schemes in resumeAction.url", () => {
    expect(sanitizeResumeUrl("https://example.com/page")).toBe("https://example.com/page");
    expect(sanitizeResumeUrl("http://localhost:3000/test")).toBe("http://localhost:3000/test");

    for (const badUrl of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "chrome://settings",
      "ftp://example.com/archive",
      "not-a-url",
      ""
    ]) {
      expect(sanitizeResumeUrl(badUrl)).toBeNull();
      const html = renderContextCardHtml(
        {
          title: "Safe title",
          excerpt: "Safe excerpt",
          capturedAt: 1_700_000_000_000,
          dwellSeconds: 10,
          resumeAction: {
            url: badUrl,
            label: "Reopen Page"
          }
        },
        1_700_000_010_000
      );
      expect(html).not.toContain("href=");
      expect(html).not.toContain("<a ");
      expect(html).toContain(`aria-disabled="true"`);
    }
  });
});
