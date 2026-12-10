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
