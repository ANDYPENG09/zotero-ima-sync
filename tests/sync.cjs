const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {readFileSync} = require("node:fs");
const source = readFileSync(require.resolve("../content/syncEngine.js"), "utf8");

function fixture(extra = "DOI: example") {
  const writes = [], uploads = [];
  const pdfs = ["A","B"].map(key => ({
    key, attachmentContentType: "application/pdf", attachmentFilename: key + ".pdf",
    getField: () => "Full Text PDF", getFilePathAsync: async () => key + ".pdf"
  }));
  const item = {
    getField: key => key === "extra" ? extra : "paper",
    setField: (_, value) => extra = value,
    saveTx: async () => { writes.push(extra); },
    isAttachment: () => false, getAttachments: () => [0,1],
  };
  const ctx = {
    Zotero: {getMainWindow: () => ({ZoteroPane:{getSelectedItems: () => [item]}}),
      Items:{get: i => pdfs[i]}, File:{getBinaryContentsAsync: async () => "\x00\xff"}},
    IOUtils: {stat:async () => ({size:2}), read: async () => { throw Error("use fallback"); }},
    ImaClient: class {
      async createMedia({file_name}) { return {media_id:file_name}; }
      async addKnowledge({file_name}) { uploads.push(file_name); }
    },
    mimeForExt: ext => ext === "pdf" ? "application/pdf" : null,
    uploadMedia: async (_, bytes) => assert.deepEqual([...bytes], [0,255]),
  };
  vm.runInNewContext(source, ctx);
  const engine = new ctx.ImaSyncEngine({token:"mock", knowledgeBaseId:"kb"});
  return {item, engine, uploads, writes};
}

test("two PDFs, replay, destination changes and force", async () => {
  const {engine, uploads, writes} = fixture();
  const run = async () => (await engine.run("selected")).stats;
  assert.equal((await run()).done, 2);
  assert.deepEqual(uploads, ["A.pdf","B.pdf"]);
  assert.equal((await run()).skipped, 2);
  engine.opts.folderId = "new/dir";
  assert.equal((await run()).done, 2);
  engine.opts.knowledgeBaseId = "kb2";
  assert.equal((await run()).done, 2);
  engine.opts.forceResync = true;
  assert.equal((await run()).done, 2);
  assert.match(writes.at(-1), /^DOI: example/);
  assert.equal(writes.at(-1).match(/^ima-sync-attachment:/gm).length, 6);
  assert.equal(writes.at(-1).match(/^ima-sync-time:/gm).length, 1);
});
test("legacy state is migrated only on explicit re-sync", async () => {
  const {engine, writes} = fixture("ima-sync-media-id: old\nima-sync-time: 2025-05-01 00:00:00");
  assert.equal((await engine.run("selected")).stats.skipped, 2);
  engine.opts.forceResync = true;
  assert.equal((await engine.run("selected")).stats.done, 2);
  assert.doesNotMatch(writes.at(-1), /00:00:00|old/);
});
test("rejected save does not mark a PDF done in memory", async () => {
  const {item, engine} = fixture();
  item.saveTx = async () => { throw Error("read only"); };
  const {stats, results} = await engine.run("selected");
  assert.equal(stats.failed, 2);
  assert.equal(stats.done, 0);
  assert.equal(item.getField("extra"), "DOI: example");
  assert.match(results[0].error, /已入库/);
});
test("partial credentials rejected before any PDF work", async () => {
  const {engine,uploads} = fixture();
  engine.opts.token = "";
  engine.opts.clientId = "mock";
  await assert.rejects(engine.run("selected"), /Api Key/);
  assert.deepEqual(uploads, []);
});
