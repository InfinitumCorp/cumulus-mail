import assert from "node:assert/strict";
import { test } from "node:test";
import { createCrawler } from "../../../server/search/search.mjs";

test("robots.txt redirects are re-checked: a public site cannot bounce the crawler to a private address", async () => {
  const fetched: string[] = [];
  const fake = async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    if (url === "https://public.example/robots.txt") {
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    }
    return new Response("<html><title>Page</title><body>hello world</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  };
  const crawl = createCrawler({ fetch: fake as typeof fetch });
  const page = await crawl("https://public.example/page");
  assert.ok(page, "the page itself is still fetched (no robots rules)");
  assert.equal(fetched.some((url) => url.includes("169.254.169.254")), false, fetched.join(", "));
});

test("robots.txt behind a public redirect still applies", async () => {
  const fake = async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://site.example/robots.txt") return new Response(null, { status: 301, headers: { location: "https://www.site.example/robots.txt" } });
    if (url === "https://www.site.example/robots.txt") {
      return new Response("User-agent: *\nDisallow: /private", { status: 200, headers: { "content-type": "text/plain" } });
    }
    return new Response("<html><body>x</body></html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  const crawl = createCrawler({ fetch: fake as typeof fetch });
  assert.equal(await crawl("https://site.example/private/page"), null);
  assert.ok(await crawl("https://site.example/open"));
});

test("a page whose body fails mid-read is skipped, not thrown", async () => {
  const fake = async (input: string | URL | Request) => {
    if (String(input).endsWith("/robots.txt")) return new Response("", { status: 404 });
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  };
  const crawl = createCrawler({ fetch: fake as typeof fetch });
  assert.equal(await crawl("https://broken.example/page"), null);
});

test("isPublicUrl refuses trailing-dot private names, 6to4 and benchmark addresses", async () => {
  const { isPublicUrl } = await import("../../../server/search/search.mjs");
  for (const url of [
    "http://localhost./",
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://printer.local./",
    "http://[2002:7f00:1::]/",
    "http://198.18.0.1/",
    "http://127.0.0.1./",
  ]) {
    assert.equal(isPublicUrl(url), false, url);
  }
  for (const url of ["https://example.com/", "https://example.com./", "http://[2001:db8::1]/", "https://93.184.216.34/"]) {
    assert.equal(isPublicUrl(url), true, url);
  }
});

test("page text extraction is linear: unclosed tags, comments and blocks on a large page take milliseconds", async () => {
  const { extractText } = await import("../../../server/search/search.mjs");
  for (const unit of ["<", "<!--", "<script ", "<meta name=x ", "<nav ", "<title>", "<br", "<article>"]) {
    const page = unit.repeat(Math.ceil(300_000 / unit.length));
    const started = performance.now();
    extractText(page);
    const ms = performance.now() - started;
    assert.ok(ms < 1_500, `${JSON.stringify(unit)} x ${page.length}: ${Math.round(ms)} ms`);
  }
});

test("page text extraction keeps title, description and readable text, without scripts or chrome", async () => {
  const { extractText } = await import("../../../server/search/search.mjs");
  const page = [
    "<html><head><TITLE>Fish &amp; Chips</TITLE>",
    '<meta property="og:x" content="no"><meta name="description" content="Best in town">',
    "<style>p{}</style></head><body><nav>Home | About</nav><!-- hidden -->",
    "<p>First line</p><SCRIPT>alert(1)</script ><div>Second<br>Third</div>",
    "<footer>(c)</footer></body></html>",
  ].join("");
  assert.deepEqual(extractText(page), {
    title: "Fish & Chips",
    description: "Best in town",
    // The title stays in the text too (it is not chrome); scripts, styles, nav, footer and comments go.
    text: "Fish & Chips First line\nSecond\nThird",
  });
});

test("robots.txt wildcard rules are matched in linear time and keep Google's semantics", async () => {
  const { parseRobots, robotsAllows, robotsPatternMatches } = await import("../../../server/search/search.mjs");
  assert.equal(robotsPatternMatches("/fish/salmon.html", "/fish*.html"), true);
  assert.equal(robotsPatternMatches("/fish/salmon.html?x", "/*.html$"), false);
  assert.equal(robotsPatternMatches("/a.php", "/*.php$"), true);
  assert.equal(robotsPatternMatches("/a$b", "/a$b"), true, "a '$' that is not last is literal");
  assert.equal(robotsPatternMatches("", "$"), true);
  const rules = parseRobots(`User-agent: *\n${"Disallow: /*a*a*a*a*a*a*a*a*a*b\n".repeat(5_000)}Allow: /\n`);
  const started = performance.now();
  assert.equal(robotsAllows(rules, `/${"a".repeat(2_000)}`), true);
  assert.ok(performance.now() - started < 500, "5,000 wildcard rules against a long path");
});
