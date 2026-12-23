import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSource } from "../src/models.js";
import { initStore, listItems, saveSources } from "../src/storage.js";
import { syncAll } from "../src/workflow.js";
import { readQuarantinedAttachment } from "../src/attachments.js";

test("email attachments can be quarantined while item stores metadata only", async () => {
  const root = await mkdtemp(join(tmpdir(), "intake-attachment-test-"));
  const drop = join(root, "drop");
  try {
    await initStore(root);
    await mkdir(drop, { recursive: true });
    const raw = Buffer.from([
      "From: Client <client@example.test>",
      "To: Support <support@example.test>",
      "Subject: Attachment test",
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=frontier",
      "",
      "--frontier",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Please review the attachment.",
      "--frontier",
      "Content-Type: text/plain; name=note.txt",
      "Content-Disposition: attachment; filename=note.txt",
      "",
      "quarantined attachment body\xFF",
      "--frontier--",
      ""
    ].join("\r\n"), "latin1");
    await writeFile(join(drop, "message.eml"), raw);

    const source = makeSource("file", {
      id: "file-mail",
      name: "File Mail",
      config: { path: drop, quarantine_attachments: true }
    });
    await saveSources(root, [source]);
    await syncAll(root, "file-mail");
    const [item] = await listItems(root);
    assert.equal(item.attachments.length, 1);
    assert.equal(item.attachments[0].filename, "note.txt");
    assert.equal(item.attachments[0].quarantined, true);
    assert.equal("content" in item.attachments[0], false);
    assert.deepEqual(await readFile(join(root, item.raw_payload_path)), raw);
    const quarantinePath = join(root, item.attachments[0].quarantine_path);
    assert.equal(existsSync(quarantinePath), true);
    assert.match(await readFile(quarantinePath, "utf8"), /quarantined attachment body/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("attachment downloads reject symlink escapes and enforce byte limits", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "intake-download-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "store");
  await initStore(root);
  const folder = join(root, "raw", "attachments");
  await mkdir(folder, { recursive: true });
  await writeFile(join(base, "outside.txt"), "private");
  await symlink(base, join(folder, "linked"));
  const item = { id: "item", attachments: [{ quarantined: true, quarantine_path: "raw/attachments/linked/outside.txt" }] };
  await assert.rejects(() => readQuarantinedAttachment(root, item, 0), /unsafe attachment quarantine path/);
  await writeFile(join(folder, "safe.txt"), "data");
  item.attachments[0].quarantine_path = "raw/attachments/safe.txt";
  assert.equal((await readQuarantinedAttachment(root, item, 0, { maxBytes: 4 })).content_base64, Buffer.from("data").toString("base64"));
  await assert.rejects(() => readQuarantinedAttachment(root, item, 0, { maxBytes: 3 }), /exceeds/);
  await assert.rejects(() => readQuarantinedAttachment(root, item, 0, { maxBytes: 0 }), /size limit/);
});

test("HTML-only mail imports readable text and preserves the original MIME bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "intake-html-mail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await initStore(root);
  const drop = join(root, "drop");
  await mkdir(drop);
  const raw = Buffer.from([
    "From: Client <client@example.test>",
    "Subject: HTML message",
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Welcome <strong>Sam</strong> &amp; Lee</p>"
  ].join("\r\n"));
  await writeFile(join(drop, "message.eml"), raw);
  await saveSources(root, [makeSource("file", { id: "html-mail", config: { path: drop } })]);
  await syncAll(root, "html-mail");
  const [item] = await listItems(root);
  assert.equal(item.body.trim(), "Welcome Sam & Lee");
  assert.deepEqual(await readFile(join(root, item.raw_payload_path)), raw);
});
