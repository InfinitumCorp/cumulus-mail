// The Cumulus://Suite views in a real browser: Drive uploads and downloads through the sealed blob
// storage, Docs and Sheets persist with the mailbox settings, and Meet validates codes and runs its
// lobby. Chromium gets a fake camera and microphone so the Meet flow needs no real devices.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "playwright";

const URL_BASE = process.env.E2E_URL;
if (!URL_BASE) throw new Error("E2E_URL is not set. Run `npm run test:e2e`.");

let browser;
before(async () => {
  const path = process.env.E2E_CHROMIUM_PATH;
  const args = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"];
  try {
    browser = await chromium.launch(path ? { executablePath: path, args } : { args });
  } catch (error) {
    const fallback = "/opt/pw-browsers/chromium";
    if (path || !existsSync(fallback)) throw error;
    browser = await chromium.launch({ executablePath: fallback, args });
  }
});
after(async () => {
  await browser?.close();
});

/** A fresh page on the inbox. */
async function open() {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto(URL_BASE, { waitUntil: "networkidle" });
  await page.locator("[data-row-id]").first().waitFor({ timeout: 30_000 });
  return { context, page, errors };
}

/** Wait until the store has pushed the latest change to the server. */
async function settle(page) {
  await page.waitForTimeout(2500);
}

test("docs: write a document, and it is still there after a reload", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Docs", exact: true }).first().click();
  await page.getByRole("heading", { name: "Documents" }).waitFor();

  await page.getByLabel("New document title").fill("E2E Notes");
  await page.getByRole("button", { name: "New document" }).click();
  await page.getByLabel("Document body").waitFor();
  await page.getByLabel("Document body").fill("Hello sealed world.\nSecond line.");
  // The body commits 800 ms after the last keystroke; give the save time to land.
  await settle(page);
  await page.getByRole("button", { name: "Documents" }).click();
  await page.getByText("Hello sealed world. Second line.").waitFor();

  await page.reload({ waitUntil: "networkidle" });
  await page.locator("[data-row-id]").first().waitFor();
  await page.getByRole("button", { name: "Docs", exact: true }).first().click();
  await page.getByText("E2E Notes").first().click();
  const body = await page.getByLabel("Document body").inputValue();
  assert.equal(body, "Hello sealed world.\nSecond line.");
  assert.deepEqual(errors, []);
  await context.close();
});

test("docs: an edit made just before leaving the view, and a title changed meanwhile, both survive", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Docs", exact: true }).first().click();
  await page.getByLabel("New document title").fill("E2E Quick");
  await page.getByRole("button", { name: "New document" }).click();
  // Type, then rename before the body's pause ends: the title save must not drop the body.
  await page.getByLabel("Document body").fill("Typed then renamed.");
  await page.getByLabel("Document title").fill("E2E Renamed");
  await page.getByLabel("Document body").click();
  // Type again and leave for another view at once: the waiting edit is saved, not dropped.
  await page.getByLabel("Document body").fill("Typed then left.");
  await page.getByRole("button", { name: "Sheets", exact: true }).first().click();
  await page.getByRole("heading", { name: "Spreadsheets" }).waitFor();
  await settle(page);

  await page.reload({ waitUntil: "networkidle" });
  await page.locator("[data-row-id]").first().waitFor();
  await page.getByRole("button", { name: "Docs", exact: true }).first().click();
  await page.getByText("E2E Renamed").first().click();
  assert.equal(await page.getByLabel("Document body").inputValue(), "Typed then left.");
  assert.deepEqual(errors, []);
  await context.close();
});

test("sheets: a formula shows its value in the grid", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Sheets", exact: true }).first().click();
  await page.getByRole("heading", { name: "Spreadsheets" }).waitFor();

  await page.getByLabel("New sheet title").fill("E2E Budget");
  await page.getByRole("button", { name: "New sheet" }).click();
  const at = (key) => page.locator(`tbody tr:nth-child(${Number(key.slice(1))}) td:nth-of-type(${key.charCodeAt(0) - 64}) button`);
  // Enter saves and moves down, like the big spreadsheets: three cells in one go.
  await at("A1").click();
  await page.getByLabel("Cell A1").fill("2");
  await page.getByLabel("Cell A1").press("Enter");
  await page.getByLabel("Cell A2").fill("3");
  await page.getByLabel("Cell A2").press("Enter");
  await page.getByLabel("Cell A3").fill("=SUM(A1:A2)");
  // Tab saves and moves right.
  await page.getByLabel("Cell A3").press("Tab");
  await page.getByLabel("Cell B3").fill("=A3*2");
  await page.getByLabel("Cell B3").press("Escape");
  assert.equal(await at("A3").innerText(), "5", "the evaluated sum shows in the cell");
  assert.equal(await at("B3").innerText(), "", "Escape leaves a cell unsaved");

  // Enter on the last shown row opens the next one: row 31 is reachable.
  await at("A30").click();
  await page.getByLabel("Cell A30").fill("30");
  await page.getByLabel("Cell A30").press("Enter");
  await page.getByLabel("Cell A31").fill("31");
  await page.getByLabel("Cell A31").press("Escape");
  assert.equal(await at("A30").innerText(), "30");
  assert.deepEqual(errors, []);
  await context.close();
});

test("sheets: a cell past the 400-cell cap stays in the editor with a note, not dropped", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Sheets", exact: true }).first().click();
  await page.getByRole("heading", { name: "Spreadsheets" }).waitFor();
  await page.getByLabel("New sheet title").fill("E2E Full");
  await page.getByRole("button", { name: "New sheet" }).click();
  // Fill A1:A200 and B1:B200 with Enter (each saves and moves down; on row 200, the last, it saves and closes),
  // then try C1. Escape would cancel row 200, so it must not be what saves it.
  for (const col of ["A", "B"]) {
    await page.locator(`tbody tr:nth-child(1) td:nth-of-type(${col.charCodeAt(0) - 64}) button`).click();
    for (let row = 1; row <= 200; row += 1) {
      const input = page.getByLabel(`Cell ${col}${row}`);
      await input.fill(String(row));
      await input.press("Enter");
    }
  }
  await page.getByText("400 cells").first().waitFor();
  await page.locator("tbody tr:nth-child(1) td:nth-of-type(3) button").click();
  await page.getByLabel("Cell C1").fill("one too many");
  await page.getByLabel("Cell C1").press("Enter");
  await page.waitForFunction(() => {
    const input = document.querySelector('input[aria-label="Cell C1"]');
    return input instanceof HTMLInputElement && input.validationMessage.includes("400");
  });
  assert.equal(await page.getByLabel("Cell C1").inputValue(), "one too many", "the typing is kept");
  assert.deepEqual(errors, []);
  await context.close();
});

test("drive: upload, download, star, trash and restore a file", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Drive", exact: true }).first().click();
  await page.getByRole("heading", { name: "Files" }).waitFor();

  await page.getByLabel("Upload files").setInputFiles({
    name: "e2e.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("drive bytes"),
  });
  await page.getByText("e2e.txt").first().waitFor({ timeout: 15_000 });

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download e2e.txt" }).click(),
  ]);
  assert.equal(readFileSync(await download.path(), "utf8"), "drive bytes");
  assert.equal(download.suggestedFilename(), "e2e.txt");

  await page.getByRole("button", { name: "Star e2e.txt" }).click();
  await page.getByRole("button", { name: "Unstar e2e.txt" }).waitFor();

  await page.getByRole("button", { name: "Move e2e.txt to trash" }).click();
  await page.getByText("Nothing here yet.").waitFor();
  const sections = page.getByRole("navigation", { name: "Drive sections" });
  await sections.getByRole("button", { name: "Trash" }).click();
  await page.getByText("e2e.txt").first().waitFor();
  await page.getByRole("button", { name: "Restore e2e.txt" }).click();
  await sections.getByRole("button", { name: "My Drive" }).click();
  await page.getByText("e2e.txt").first().waitFor();

  // The file is on the server, not just in the page.
  await page.reload({ waitUntil: "networkidle" });
  await page.locator("[data-row-id]").first().waitFor();
  await page.getByRole("button", { name: "Drive", exact: true }).first().click();
  await page.getByText("e2e.txt").first().waitFor({ timeout: 15_000 });
  assert.deepEqual(errors, []);
  await context.close();
});

test("meet: the lobby refuses a bad code, and a meeting shows its own", async () => {
  const { context, page, errors } = await open();
  await page.getByRole("button", { name: "Meet", exact: true }).first().click();
  await page.getByRole("heading", { name: "Meetings" }).waitFor();

  await page.getByLabel("Meeting code").fill("abc-defg");
  await page.getByRole("button", { name: "Join" }).click();
  await page.getByRole("alert").filter({ hasText: "does not look like a meeting code" }).waitFor();

  await page.getByRole("button", { name: "New meeting" }).click();
  const code = page.locator("h2.font-mono");
  await code.waitFor({ timeout: 20_000 });
  assert.match(await code.innerText(), /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  await page.getByRole("button", { name: "Leave" }).click();
  await page.getByRole("heading", { name: "Meetings" }).waitFor();
  assert.deepEqual(errors, []);
  await context.close();
});
