import test from "node:test";
import assert from "node:assert/strict";
import { saveFile } from "./save-file.ts";

test("saveFile clicks an attached link and revokes the URL only later", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const revoked: string[] = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = (url: string) => void revoked.push(url);
  t.after(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });
  const events: string[] = [];
  const link = {
    href: "",
    download: "",
    rel: "",
    style: { display: "" },
    click: () => events.push(`click ${link.download} attached=${attached}`),
    remove: () => void (attached = false),
  };
  let attached = false;
  const doc = {
    createElement: () => link,
    body: { appendChild: () => void (attached = true) },
  } as unknown as Document;

  saveFile(new Blob(["x"]), "a.txt", doc);
  assert.deepEqual(events, ["click a.txt attached=true"]);
  assert.equal(attached, false);
  assert.deepEqual(revoked, []);
  t.mock.timers.tick(30_000);
  assert.deepEqual(revoked, ["blob:test"]);
});
