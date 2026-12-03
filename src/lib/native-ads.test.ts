import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { adPrivacyOptionsRequired, showAdPrivacyOptions } from "./native-ads.ts";

const g = globalThis as unknown as { window?: unknown };
afterEach(() => {
  delete g.window;
});

test("on the web (no window or no plugin) privacy options are not offered", async () => {
  assert.equal(await adPrivacyOptionsRequired(), false);
  g.window = {};
  assert.equal(await adPrivacyOptionsRequired(), false);
  await showAdPrivacyOptions();
});

test("inside a shell it follows what UMP says", async () => {
  let opened = 0;
  g.window = {
    Capacitor: {
      Plugins: {
        CumulusAds: {
          privacyOptions: async () => ({ required: true }),
          showPrivacyOptions: async () => {
            opened += 1;
          },
        },
      },
    },
  };
  assert.equal(await adPrivacyOptionsRequired(), true);
  await showAdPrivacyOptions();
  assert.equal(opened, 1);
  g.window = { Capacitor: { Plugins: { CumulusAds: { privacyOptions: async () => ({ required: false }) } } } };
  assert.equal(await adPrivacyOptionsRequired(), false);
  g.window = { Capacitor: { Plugins: { CumulusAds: { privacyOptions: async () => { throw new Error("x"); } } } } };
  assert.equal(await adPrivacyOptionsRequired(), false);
});
