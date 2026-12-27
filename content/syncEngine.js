/* syncEngine.js — 同步引擎
 *
 * 流程（每篇 PDF）：
 *   1) create_media  → 获得 media_id + COS 临时凭证
 *   2) 读取本地 PDF 二进制（Zotero.File.getBinaryContentsAsync）
 *   3) cosUpload    → PUT 到腾讯云 COS
 *   4) add_knowledge → 加入指定知识库
 *   5) 在 Zotero 条目 extra 字段记录 附件及目标知识库的同步状态
 */
"use strict";

const SYNC_TAG = "ima-sync";

class ImaSyncEngine {
  /**
   * @param {object} opts {credType, clientId, apiKey, token, mode, knowledgeBaseId, duplicateStrategy, folderId, forceResync, onProgress}
   */
  constructor(opts) {
    this.opts = opts || {};
    this.onProgress = this.opts.onProgress || (() => {});
    // 凭证优先级：skills（clientId+apiKey）> bearer（token）
    const credType = (this.opts.clientId && this.opts.apiKey) ? "skills" : (this.opts.credType || "bearer");
    this.client = new ImaClient({
      credType,
      clientId: this.opts.clientId,
      apiKey: this.opts.apiKey,
      token: this.opts.token,
      mode: this.opts.mode || "openapi",
    });
    this.stats = { total: 0, done: 0, skipped: 0, failed: 0, uploadedBytes: 0 };
    this._stopped = false;
  }

  stop() { this._stopped = true; }

  /* ---------- 条目收集 ---------- */

  /**
   * 根据范围收集条目。
   * @param {string} scope "selected" | "collection" | "all"
   * @param {string|null} collectionId
   */
  async collectItems(scope, collectionId) {
    let items = [];
    if (scope === "selected") {
      const win = Zotero.getMainWindow();
      if (!win || !win.ZoteroPane) {
        throw new Error("无法访问 Zotero 主窗口，请重试或改用其它同步范围。");
      }
      const ids = win.ZoteroPane.getSelectedItems();
      items = ids;
    } else if (scope === "collection") {
      const col = Zotero.Collections.get(collectionId);
      if (!col) throw new Error("未找到指定的 collection。");
      const top = col.getChildItems(false); // 仅本层条目
      items = top;
    } else if (scope === "all") {
      items = await Zotero.Items.getAll();
    }
    // 只保留有 PDF 附件的条目（文献类）
    const withPdf = [];
    for (const item of items) {
      if (!item || item.deleted || item.isAttachment() || (item.isRegularItem && !item.isRegularItem())) continue;
      const atts = item.getAttachments();
      for (const aid of atts) {
        const att = Zotero.Items.get(aid);
        if (att && !att.deleted && att.attachmentContentType === "application/pdf") {
          withPdf.push(item);
          break;
        }
      }
    }
    return withPdf;
  }

  /** 取条目下所有 PDF 附件（含文件路径） */
  async _getPdfAttachments(item) {
    const out = [];
    const atts = item.getAttachments();
    for (const aid of atts) {
      const att = Zotero.Items.get(aid);
      if (!att || att.deleted || att.attachmentContentType !== "application/pdf") continue;
      try {
        const path = await att.getFilePathAsync();
        if (path) out.push({ att, path });
      } catch (e) {
        // 无法解析路径（如链接文件失效）则跳过
      }
    }
    return out;
  }

  /* ---------- 已同步状态（extra 字段） ---------- */

  _marker(att) {
    // Zotero attachment keys survive library sync. Local numeric IDs need not.
    const fields = [att.key || att.id, this.opts.knowledgeBaseId, this.opts.folderId || ""];
    return "ima-sync-attachment: " + fields.map(encodeURIComponent).join("/") + " ";
  }

  _readSyncState(item, att) {
    const lines = (item.getField("extra") || "").split(/\r?\n/);
    const prefix = this._marker(att);
    const exact = lines.find(line => line.startsWith(prefix));
    if (exact) return exact.slice(prefix.length).trim();
    if (lines.some(line => line.startsWith("ima-sync-attachment: "))) return null;
    // Legacy state cannot identify a PDF or destination. Keep the old skip
    // behavior until the user explicitly requests a force re-sync.
    return lines.find(line => /^ima-sync-media-id:[ \t]*\S/.test(line)) || null;
  }

  async _writeSyncState(item, att, mediaId) {
    const previous = item.getField("extra") || "";
    const prefix = this._marker(att);
    const lines = previous ? previous.split(/\r?\n/).filter(line =>
      !/^ima-sync-(media-id|time):/.test(line) && !line.startsWith(prefix)
    ) : [];
    lines.push(prefix + mediaId, "ima-sync-media-id: " + mediaId,
      "ima-sync-time: " + new Date().toISOString());
    const updated = lines.join("\n");
    item.setField("extra", updated);
    try {
      if (typeof item.saveTx === "function") await item.saveTx();
      else await item.save();
    } catch (error) {
      if (item.getField("extra") === updated) item.setField("extra", previous);
      throw new Error("已入库，但无法保存同步标记。请先核对知识库再重试：" + error.message);
    }
  }

  /* ---------- 单个 PDF 同步 ---------- */

  async _syncOne(item, att, path) {
    // Zotero display titles often read "Full Text PDF" without an extension.
    const name = att.attachmentFilename || path.split(/[\\/]/).pop() || "untitled.pdf";
    const fileName = /\.pdf$/i.test(name) ? name : name + ".pdf";
    const ext = "pdf";
    const mime = mimeForExt(ext);
    if (!mime) {
      throw new Error(`不支持的文件类型：${ext}`);
    }
    const stat = await IOUtils.stat(path);
    const fileSize = stat.size;

    // 1. create_media
    const created = await this.client.createMedia({
      knowledge_base_id: this.opts.knowledgeBaseId,
      file_name: fileName,
      file_ext: ext,
      content_type: mime,
      file_size: fileSize,
    });
    if (!created.media_id) throw new Error("缺少 media_id");
    const mediaId = String(created.media_id);
    const cosKey = created.cos_credential && created.cos_credential.cos_key;

    // 2. 读取本地文件（IOUtils 为 Firefox 平台 API，Zotero 7/8/9 均可用；回退 Zotero.File）
    let buf;
    try {
      buf = await IOUtils.read(path);
    } catch (e1) {
      try {
        const ab = await Zotero.File.getBinaryContentsAsync(path);
        buf = typeof ab === "string" ? Uint8Array.from(ab, c => c.charCodeAt(0)) : new Uint8Array(ab);
      } catch (e2) {
        throw new Error("读取 PDF 文件失败：" + (e1.message || String(e1)));
      }
    }

    if (buf.byteLength !== fileSize || !fileSize) {
      throw new Error("PDF 大小与读取内容不一致或文件为空，已取消上传。");
    }

    // 3. 上传（优先 cos_url，其次 COS 凭证）
    await uploadMedia(created, buf, mime);
    this.stats.uploadedBytes += fileSize;

    // 4. 入库（OpenAPI 通道必须带 media_type / title / file_info）
    await this.client.addKnowledge({
      knowledge_base_id: this.opts.knowledgeBaseId,
      media_id: mediaId,
      media_type: (typeof imaMediaTypeForExt === "function" ? imaMediaTypeForExt(ext) : 1),
      title: fileName,
      file_name: fileName,
      file_size: fileSize,
      cos_key: cosKey,
      folder_id: this.opts.folderId || "",
    });

    // 5. 记录状态
    await this._writeSyncState(item, att, mediaId);
    return mediaId;
  }

  /* ---------- 主入口 ---------- */

  /**
   * @param {string} scope
   * @param {string|null} collectionId
   */
  async run(scope, collectionId) {
    this._stopped = false;
    this.stats = { total: 0, done: 0, skipped: 0, failed: 0, uploadedBytes: 0 };

    if (!(this.opts.clientId && this.opts.apiKey) && !this.opts.token) {
      throw new Error("请先在设置中填写 IMA Skills API Key（Client ID + Api Key）或 Bearer token。");
    }
    if (!this.opts.knowledgeBaseId) throw new Error("请先在设置中指定 ima 知识库 ID。");

    const items = await this.collectItems(scope, collectionId);
    const tasks = [];
    for (const item of items) {
      const pdfs = await this._getPdfAttachments(item);
      for (const p of pdfs) tasks.push({ item, ...p });
    }

    this.stats.total = tasks.length;
    this.onProgress({ type: "start", stats: this.stats });

    const results = [];
    for (let i = 0; i < tasks.length; i++) {
      if (this._stopped) break;
      const { item, att, path } = tasks[i];
      const title = (item.getField("title") || item.getField("citekey") || "").slice(0, 60) || path.split(/[\\/]/).pop();
      try {
        // 去重：已同步过且未强制重传 → 跳过
        const prev = this._readSyncState(item, att);
        if (prev && !this.opts.forceResync) {
          this.stats.skipped++;
          this.onProgress({ type: "skip", index: i, title, message: "已同步过，跳过" });
          results.push({ title, status: "skipped" });
          continue;
        }
        this.onProgress({ type: "progress", index: i, title, message: "上传中…" });
        const mediaId = await this._syncOne(item, att, path);
        this.stats.done++;
        this.onProgress({ type: "done", index: i, title, message: `已入库（${mediaId.slice(0, 28)}…）` });
        results.push({ title, status: "ok", mediaId });
      } catch (e) {
        this.stats.failed++;
        this.onProgress({ type: "error", index: i, title, message: e.message || String(e) });
        results.push({ title, status: "error", error: e.message || String(e) });
      }
    }
    this.onProgress({ type: "end", stats: this.stats, results });
    return { stats: this.stats, results };
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.ImaSyncEngine = ImaSyncEngine;
  globalThis.SYNC_TAG = SYNC_TAG;
}
