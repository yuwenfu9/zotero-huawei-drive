// 主模块：加载子模块、OAuth 授权、自动配置 Zotero 同步、目录生成、面板交互
var ZoteroHuaweiDrive = {
  id: null,
  version: null,
  rootURI: null,
  paneDoc: null,
  authServer: null,
  notifierID: null,
  catalogTimer: null,
  busy: false,

  Cc: Components.classes,
  Ci: Components.interfaces,

  diagLines: [],
  diagPath: "D:\\Users\\DELL\\WorkBuddy\\2026-12-09-12-14-03\\.workbuddy\\tmp\\zhd-debug.log",

  log: function (m) {
    Zotero.debug("[HuaweiDrive] " + m);
    try {
      this.diagLines.push(new Date().toISOString() + " " + m);
      // 只保留最近 2000 行，避免同步上千附件时数组无限增长
      if (this.diagLines.length > 2000) this.diagLines.splice(0, this.diagLines.length - 2000);
      Zotero.File.putContentsAsync(this.diagPath, this.diagLines.join("\n"));
    } catch (e) {}
  },

  init: function ({ id, version, rootURI }) {
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
  },

  // 加载 cloud.js 与 webdav.js 到同一全局作用域，三者顶层 var 可互相引用
  loadModules: function () {
    Services.scriptloader.loadSubScript(this.rootURI + "cloud.js");
    Services.scriptloader.loadSubScript(this.rootURI + "webdav.js");
  },

  registerPrefsPane: function () {
    return Zotero.PreferencePanes.register({
      pluginID: this.id,
      src: this.rootURI + "prefs.xhtml",
      scripts: [this.rootURI + "prefs-ui.js"],
      label: "华为云盘同步"
    });
  },

  // ---------- 启动/关闭 ----------
  startup: async function () {
    // cloud.js / webdav.js 已在 bootstrap 里加载，这里不重复
    await ZoteroHuaweiCloud.loadToken();
    if (ZoteroHuaweiCloud.isLoggedIn()) {
      try {
        await ZoteroHuaweiCloud.ensureToken();
        await this.applySettings();
      } catch (e) { this.log("startup settings fail " + e); }
      try {
        await ZoteroHuaweiWebDAV.start(ZoteroHuaweiCloud);
      } catch (e) { this.log("webdav autostart fail " + e); }
      this.registerNotifier();
      this.scheduleCatalog();
    }
  },

  shutdown: function () {
    ZoteroHuaweiWebDAV.stop();
    if (this.notifierID) {
      try { Zotero.Notifier.unregisterObserver(this.notifierID); } catch (e) {}
      this.notifierID = null;
    }
    if (this.catalogTimer) { clearTimeout(this.catalogTimer); this.catalogTimer = null; }
    if (this.authServer) { try { this.authServer.close(); } catch (e) {} this.authServer = null; }
  },

  // ---------- OAuth 授权流程 ----------
  connect: async function () {
    if (ZoteroHuaweiCloud.isLoggedIn()) {
      try {
        await ZoteroHuaweiCloud.ensureToken();
        await this.applySettings();
        await ZoteroHuaweiWebDAV.start(ZoteroHuaweiCloud);
        await ZoteroHuaweiCloud.refreshDirCache();
        this.registerNotifier();
        this.scheduleCatalog();
        this.setStatus("已连接：" + (this.getUserName() || "华为云盘"));
        this.syncButtons(true);
        return true;
      } catch (e) {
        this.log("reconnect verify fail " + e);
      }
    }
    this.busy = true;
    this.setStatus("正在打开浏览器，请登录并授权…");
    try {
      var state = "zhd" + Date.now();
      var url = ZoteroHuaweiCloud.buildAuthUrl(state);
      this.log("opening auth url: " + url.substring(0, 80));
      var code = await this.waitForCallback(state, url);
      var t = await ZoteroHuaweiCloud.exchangeCode(code);
      // 取用户名（id_token 里有，或再调一次 about）
      try {
        if (t.id_token) {
          var payload = JSON.parse(atob(t.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
          Zotero.Prefs.set(ZoteroHuaweiCloud.PREF_USER, payload.preferred_username || payload.email || "", true);
        }
      } catch (e) {}
      await this.applySettings();
      await ZoteroHuaweiWebDAV.start(ZoteroHuaweiCloud);
      await ZoteroHuaweiCloud.refreshDirCache();
      this.registerNotifier();
      this.scheduleCatalog();
      this.setStatus("已连接：" + (this.getUserName() || "华为云盘"));
      this.syncButtons(true);
      this.busy = false;
      return true;
    } catch (e) {
      this.log("connect fail " + e + " " + (e.stack || ""));
      this.setStatus("连接失败：" + e.message);
      this.busy = false;
      throw e;
    }
  },

  // 本机 53682 回调服务器，等华为把 code 送回来
  waitForCallback: function (state, url) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        try { if (self.authServer) self.authServer.close(); } catch (e) {}
        self.authServer = null;
        reject(new Error("授权超时"));
      }, 300000);
      try {
        self.authServer = self.Cc["@mozilla.org/network/server-socket;1"].createInstance(self.Ci.nsIServerSocket);
        self.authServer.init(53682, true, -1);
      } catch (e) {
        clearTimeout(timer);
        reject(new Error("端口 53682 被占用"));
        return;
      }
      self.authServer.asyncListen({
        onSocketAccepted: function (srv, transport) {
          (async function () {
            var input = null, output = null;
            try {
              input = transport.openInputStream(0, 0, 0);
              output = transport.openOutputStream(0, 0, 0);
              var si = self.Cc["@mozilla.org/scriptableinputstream;1"].createInstance(self.Ci.nsIScriptableInputStream);
              si.init(input);
              var buf = "";
              var deadline = Date.now() + 5000;
              while (buf.indexOf("\r\n\r\n") < 0 && Date.now() < deadline) {
                var c = "";
                try { c = si.read(4096); } catch (e) {}
                if (!c) { await new Promise(function (r) { setTimeout(r, 5); }); continue; }
                buf += c;
              }
              var first = buf.split("\r\n")[0];
              var codeMatch = /[?&]code=([^&\s]+)/.exec(first);
              var stateMatch = /[?&]state=([^&\s]+)/.exec(first);
              var code = codeMatch ? decodeURIComponent(codeMatch[1]) : null;
              var st = stateMatch ? decodeURIComponent(stateMatch[1]) : null;
              var html = "<html><body><h2>授权成功，可以关闭此页面回到 Zotero</h2></body></html>";
              var resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + html.length + "\r\nConnection: close\r\n\r\n" + html;
              output.write(resp, resp.length);
              output.flush();
              clearTimeout(timer);
              try { if (self.authServer) self.authServer.close(); } catch (e) {}
              self.authServer = null;
              if (code && st === state) resolve(code);
              else reject(new Error("授权回调参数错误"));
            } catch (e) {
              reject(e);
            } finally {
              try { if (input) input.close(); } catch (e) {}
              try { if (output) output.close(); } catch (e) {}
            }
          })();
        },
        onStopListening: function () {}
      });
      self.openBrowser(url);
    });
  },

  openBrowser: function (url) {
    try {
      Zotero.launchURL(url);
    } catch (e) {
      this.log("openBrowser fail " + e);
      this.setStatus("无法打开浏览器：" + e.message);
      throw e;
    }
  },

  disconnect: async function () {
    ZoteroHuaweiWebDAV.stop();
    if (this.notifierID) {
      try { Zotero.Notifier.unregisterObserver(this.notifierID); } catch (e) {}
      this.notifierID = null;
    }
    await ZoteroHuaweiCloud.clearToken();
    Zotero.Prefs.clear(ZoteroHuaweiCloud.PREF_DIRID, true);
    Zotero.Prefs.clear(ZoteroHuaweiCloud.PREF_USER, true);
    ZoteroHuaweiCloud.accessToken = null;
    ZoteroHuaweiCloud.refreshToken = null;
    ZoteroHuaweiCloud.dirCache = {};
    this.setStatus("尚未连接华为云盘");
    this.syncButtons(false);
  },

  getUserName: function () {
    try { return Zotero.Prefs.get(ZoteroHuaweiCloud.PREF_USER, true) || ""; } catch (e) { return ""; }
  },

  // 自动填 Zotero 的 WebDAV 同步设置
  applySettings: async function () {
    // sync.storage.* 不传 global=true，写到 extensions.zotero. 分支，Zotero 内部才读得到
    // 关键：protocol 决定附件走 WebDAV 还是 Zotero 自带存储(ZFS)，缺了它同步引擎根本不碰 WebDAV
    Zotero.Prefs.set("sync.storage.protocol", "webdav");
    Zotero.Prefs.set("sync.storage.scheme", "http");
    // Zotero 内部会自己拼一层 zotero/（webdav.js: _rootURI = spec + "zotero/"），
    // 所以这里只填服务器根，否则会变成 /zotero/zotero/。
    Zotero.Prefs.set("sync.storage.url", "127.0.0.1:" + ZoteroHuaweiWebDAV.PORT + "/");
    Zotero.Prefs.set("sync.storage.username", "huawei");
    Zotero.Prefs.set("sync.storage.downloadMode", "asneeded");
    Zotero.Prefs.set("sync.storage.enabled", true);
    // Zotero 7: WebDAV 是 Mode.WebDAV 类，实例由 Sync.Runner.getStorageController 管理
    Zotero.Sync.Runner.resetStorageController("webdav");
    var controller = Zotero.Sync.Runner.getStorageController("webdav", {});
    await controller.setPassword("huawei-drive");
    var mode = Zotero.Sync.Storage.Local.getModeForLibrary(Zotero.Libraries.userLibraryID);
    this.log("Zotero sync settings applied; storage mode=" + mode
      + "; protocol=" + Zotero.Prefs.get("sync.storage.protocol"));
  },

  registerNotifier: function () {
    if (this.notifierID) return;
    var self = this;
    this.notifierID = Zotero.Notifier.registerObserver({
      notify: function (event, type, ids, extraData) {
        if (type === "item" && (event === "add" || event === "delete" || event === "modify" || event === "trash")) self.scheduleCatalog();
      }
    }, ["item"], "huawei-drive", 100);
  },

  scheduleCatalog: function () {
    var self = this;
    if (this.catalogTimer) clearTimeout(this.catalogTimer);
    this.catalogTimer = setTimeout(function () {
      self.catalogTimer = null;
      self.rebuildCatalog().catch(function (e) { self.log("catalog fail " + e); });
    }, 3000);
  },

  // 生成 Zotero目录.txt 并上传到云盘 zotero 文件夹内（同名覆盖）
  // 防并发：批量导入时 notifier 会密集触发，若两次重建同时 listAll，
  // 都看不到对方刚建的目录文件，就会各自 POST 新建，云端自动改名成 Zotero目录(1).txt。
  // 用互斥锁串行化：正在跑时只标记 pending，跑完再补一次最新状态。
  rebuildCatalog: async function () {
    if (this.catalogRunning) { this.catalogPending = true; return 0; }
    this.catalogRunning = true;
    try {
      return await this._doRebuildCatalog();
    } finally {
      this.catalogRunning = false;
      if (this.catalogPending) {
        this.catalogPending = false;
        var self = this;
        setTimeout(function () {
          self.rebuildCatalog().catch(function (e) { self.log("catalog(pending) fail " + e); });
        }, 500);
      }
    }
  },

  _doRebuildCatalog: async function () {
    if (!ZoteroHuaweiCloud.isLoggedIn()) return;
    // 个人库 ID 是 Zotero.Libraries.userLibraryID（通常 1），不是 0
    var libID = Zotero.Libraries.userLibraryID;
    var items = await Zotero.Items.getAll(libID, false, false, false);
    var lines = ["标题\t作者\t年份\tDOI\t关键词\t编号"];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it.isRegularItem() || it.isInTrash()) continue;
      var title = it.getField("title") || "";
      var creators = "";
      try {
        var cs = it.getCreators();
        var names = [];
        for (var c = 0; c < cs.length && names.length < 5; c++) {
          var cr = cs[c];
          names.push((cr.lastName || "") + (cr.firstName || ""));
        }
        creators = names.join(", ");
      } catch (e) {}
      var year = it.getField("year") || "";
      var doi = it.getField("DOI") || "";
      var tags = "";
      try { tags = it.getTags().map(function (t) { return t.tag; }).join(", "); } catch (e) {}
      var attachments = it.getAttachments();
      var keys = [];
      for (var a = 0; a < attachments.length; a++) {
        var att = Zotero.Items.get(attachments[a]);
        if (!att) continue;
        // Zotero 7 里 attachmentLinkMode 是数字常量，不是字符串。
        // importedFile(0) 和 importedUrl(1) 都会被打包成 <key>.zip 上传，都列入编号。
        var mode = att.attachmentLinkMode;
        if (mode === Zotero.Attachments.LINK_MODE_IMPORTED_FILE
            || mode === Zotero.Attachments.LINK_MODE_IMPORTED_URL) {
          keys.push(att.key);
        }
      }
      lines.push([title, creators, year, doi, tags, keys.join(" ")].join("\t"));
    }
    // 用 CRLF：Windows 记事本/云盘客户端只认 \r\n，纯 LF 会把 184 行挤成一片
    await ZoteroHuaweiCloud.uploadCatalog(lines.join("\r\n"));
    this.log("catalog rebuilt: " + (lines.length - 1) + " items");
    return lines.length - 1;
  },

  // 触发 Zotero 原生同步：附件按 <key>.zip 走本机 WebDAV 上云盘
  // 不再自建 .pdf 上传路径——那会和 Zotero 的 zip 体系冲突，目录也对不上
  syncNow: async function () {
    if (!ZoteroHuaweiCloud.isLoggedIn()) throw new Error("请先连接华为云盘");
    this.setStatus("正在同步…");
    try {
      // 一次性迁移：以前用 Zotero 自带存储(ZFS)同步过的附件标记为 in_sync，
      // 但那些文件并不在本机 WebDAV 上，云盘里没有对应 zip。首次切到 WebDAV 时
      // 把 in_sync 改成 to_upload，让它们也重新走 WebDAV 上传。只做一次。
      var migrated = await this.migrateLegacySyncStates();
      this.log("legacy sync states migrated: " + migrated);
      await Zotero.Sync.Runner.sync({ wait: true });
      this.setStatus("同步完成");
      await this.rebuildCatalog();
    } catch (e) {
      this.log("sync fail " + e);
      this.setStatus("同步失败：" + e.message);
      throw e;
    }
  },

  // 切换存储模式后重置全部附件的同步历史，让它们通过 WebDAV 重新上传。
  // 用 Zotero 官方接口，仅执行一次（用 pref 记录标记）。
  migrateLegacySyncStates: async function () {
    var PREF = "huaweiDrive.legacyMigrated";
    if (Zotero.Prefs.get(PREF, true)) return 0;
    await Zotero.Sync.Storage.Local.resetAllSyncStates(Zotero.Libraries.userLibraryID);
    Zotero.Prefs.set(PREF, true, true);
    return 1;
  },

  // ---------- 面板交互 ----------
  setStatus: function (text) {
    if (!this.paneDoc) return;
    var el = this.paneDoc.getElementById("zhd-status");
    if (el) el.setAttribute("value", text);
  },

  // 让耗时操作立即有反馈：状态文字 + 禁用所有按钮，结束后恢复
  setBusy: function (busy, text) {
    if (text) this.setStatus(text);
    if (!this.paneDoc) return;
    var ids = ["zhd-connect", "zhd-disconnect", "zhd-test", "zhd-verify", "zhd-rebuild", "zhd-full"];
    for (var i = 0; i < ids.length; i++) {
      var el = this.paneDoc.getElementById(ids[i]);
      if (el) el.disabled = busy;
    }
  },

  syncButtons: function (connected) {
    if (!this.paneDoc) return;
    var c = this.paneDoc.getElementById("zhd-connect");
    var d = this.paneDoc.getElementById("zhd-disconnect");
    if (c) c.disabled = connected;
    if (d) d.disabled = !connected;
  },

  attachPane: function (win) {
    this.paneDoc = (win && win.document) ? win.document : win;
    var connected = ZoteroHuaweiCloud.isLoggedIn();
    this.setStatus(connected ? ("已连接：" + (this.getUserName() || "华为云盘")) : "尚未连接华为云盘");
    this.syncButtons(connected);
    this.log("pane attached");
  },

  // 供面板 onload 直接调用：初始化状态并把按钮绑到实例方法
  initPane: function (win) {
    this.attachPane(win);
    var doc = this.paneDoc;
    if (!doc) return;
    if (doc.__zhdBound) { this.log("pane already bound"); return; }
    doc.__zhdBound = true;
    var self = this;
    var map = {
      "zhd-connect": "onConnect",
      "zhd-disconnect": "onDisconnect",
      "zhd-test": "onTest",
      "zhd-verify": "onVerify",
      "zhd-rebuild": "onRebuild",
      "zhd-full": "onSyncNow",
      "zhd-save-creds": "onSaveCreds"
    };
    // 回填已保存的自带凭据（脱敏：Secret 不回填明文，只提示已设置）
    try {
      var cid = doc.getElementById("zhd-client-id");
      if (cid) cid.value = Zotero.Prefs.get(ZoteroHuaweiCloud.PREF_CLIENT_ID, true) || "";
      var cs = doc.getElementById("zhd-client-secret");
      if (cs && Zotero.Prefs.get(ZoteroHuaweiCloud.PREF_CLIENT_SECRET, true)) {
        cs.value = "";
        cs.setAttribute("placeholder", "已设置，留空则不修改");
      }
      var cst = doc.getElementById("zhd-cred-status");
      if (cst && ZoteroHuaweiCloud.isUsingOwnCredentials()) cst.setAttribute("value", "当前使用自带凭据");
    } catch (e) {}
    for (var id in map) {
      (function (elId, action) {
        var el = doc.getElementById(elId);
        if (!el) { self.log("button not found: " + elId); return; }
        el.addEventListener("click", function (e) {
          self.log("button clicked: " + elId);
          if (self[action]) self[action](e);
        });
      })(id, map[id]);
    }
  },

  onConnect: function (event) {
    this.log("onConnect fired");
    if (!this.paneDoc && event && event.target) {
      this.paneDoc = event.target.ownerDocument;
    }
    var self = this;
    this.connect().catch(function (e) {
      self.log("onConnect catch " + e + " " + (e.stack || ""));
      self.setStatus("连接失败：" + e.message);
    });
  },

  onDisconnect: function () {
    var self = this;
    this.disconnect().catch(function (e) { self.log("disconnect fail " + e); });
  },

  onTest: async function () {
    this.setBusy(true, "测试中…");
    try {
      await ZoteroHuaweiCloud.ensureToken();
      await ZoteroHuaweiCloud.refreshDirCache();
      this.setStatus("测试通过：云盘可访问");
    } catch (e) {
      this.setStatus("测试失败：" + e.message);
    } finally {
      this.setBusy(false);
      this.syncButtons(ZoteroHuaweiCloud.isLoggedIn());
    }
  },

  onVerify: async function () {
    this.setBusy(true, "验证中…");
    try {
      var controller = Zotero.Sync.Runner.getStorageController("webdav", {});
      await controller.checkServer();
      this.setStatus("验证通过：同步服务正常");
    } catch (e) {
      this.setStatus("验证失败：" + e.message);
    } finally {
      this.setBusy(false);
      this.syncButtons(ZoteroHuaweiCloud.isLoggedIn());
    }
  },

  onRebuild: async function () {
    this.setBusy(true, "重建目录中…");
    try {
      var n = await this.rebuildCatalog();
      this.setStatus("目录已重建：" + n + " 条");
    } catch (e) {
      this.setStatus("重建失败：" + e.message);
    } finally {
      this.setBusy(false);
      this.syncButtons(ZoteroHuaweiCloud.isLoggedIn());
    }
  },

  // 保存用户自带 OAuth 凭据；Secret 留空表示不修改已保存的值
  onSaveCreds: function () {
    var doc = this.paneDoc;
    if (!doc) return;
    var cidEl = doc.getElementById("zhd-client-id");
    var csEl = doc.getElementById("zhd-client-secret");
    var stEl = doc.getElementById("zhd-cred-status");
    var cid = (cidEl && cidEl.value || "").trim();
    var cs = (csEl && csEl.value || "").trim();
    try {
      if (!cid && !cs) {
        Zotero.Prefs.clear(ZoteroHuaweiCloud.PREF_CLIENT_ID, true);
        Zotero.Prefs.clear(ZoteroHuaweiCloud.PREF_CLIENT_SECRET, true);
        if (stEl) stEl.setAttribute("value", "已恢复内置共享凭据");
      } else {
        if (!cid || !cs) throw new Error("Client ID 和 Client Secret 必须同时填写");
        Zotero.Prefs.set(ZoteroHuaweiCloud.PREF_CLIENT_ID, cid, true);
        Zotero.Prefs.set(ZoteroHuaweiCloud.PREF_CLIENT_SECRET, cs, true);
        if (stEl) stEl.setAttribute("value", "自带凭据已保存，请重新连接");
        if (csEl) csEl.value = "";
      }
      this.log("OAuth credentials saved (own=" + ZoteroHuaweiCloud.isUsingOwnCredentials() + ")");
    } catch (e) {
      if (stEl) stEl.setAttribute("value", "保存失败：" + e.message);
    }
  },

  onSyncNow: async function () {
    var self = this;
    this.setBusy(true, "同步中…");
    this.syncNow().then(function () {
      self.setBusy(false);
      self.syncButtons(ZoteroHuaweiCloud.isLoggedIn());
    }).catch(function (e) {
      self.setBusy(false);
      self.syncButtons(ZoteroHuaweiCloud.isLoggedIn());
      self.setStatus("同步失败：" + e.message);
    });
  }
};
