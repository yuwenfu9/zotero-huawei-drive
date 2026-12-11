// 华为云盘适配层：OAuth 授权、token 续期、文件 CRUD
// 默认凭据用 rclone 公开 client_id/secret（实测可用），用户可在设置里填自己的覆盖；回调走本机 53682
var ZoteroHuaweiCloud = {
  DEFAULT_CLIENT_ID: "115505059",
  DEFAULT_CLIENT_SECRET: "3effe4596fb0874e3a982e1b4237143aea206fed826dab4db45c2dc6210a70be",
  PREF_CLIENT_ID: "huaweiDrive.clientId",
  PREF_CLIENT_SECRET: "huaweiDrive.clientSecret",
  REDIRECT: "http://127.0.0.1:53682/",
  AUTH_URL: "https://oauth-login.cloud.huawei.com/oauth2/v3/authorize",
  TOKEN_URL: "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
  API_ROOT: "https://driveapis.cloud.huawei.com.cn/drive/v1",
  UPLOAD_ROOT: "https://driveapis.cloud.huawei.com.cn/upload/drive/v1",
  SCOPES: "openid profile https://www.huawei.com/auth/drive https://www.huawei.com/auth/drive.file",

  PREF_TOKEN: "huaweiDrive.token",       // 旧版明文位置，仅用于一次性迁移，迁移后删除
  PREF_USER: "huaweiDrive.user",
  PREF_DIRID: "huaweiDrive.zoteroDirId",

  // 凭据库条目：不写进 prefs.js，避免 token 明文落盘
  LOGIN_ORIGIN: "chrome://zotero-huawei-drive",
  LOGIN_REALM: "Zotero Huawei Drive Token",
  LOGIN_USERNAME: "huawei-drive",

  accessToken: null,
  refreshToken: null,
  expiry: 0,
  dirCache: {},       // path -> fileId
  authServer: null,

  log: function (m) { Zotero.debug("[HuaweiCloud] " + m); },

  // 用户自带凭据优先，留空走内置共享凭据
  getClientId: function () {
    try { return Zotero.Prefs.get(this.PREF_CLIENT_ID, true) || this.DEFAULT_CLIENT_ID; }
    catch (e) { return this.DEFAULT_CLIENT_ID; }
  },
  getClientSecret: function () {
    try { return Zotero.Prefs.get(this.PREF_CLIENT_SECRET, true) || this.DEFAULT_CLIENT_SECRET; }
    catch (e) { return this.DEFAULT_CLIENT_SECRET; }
  },
  isUsingOwnCredentials: function () {
    try { return !!(Zotero.Prefs.get(this.PREF_CLIENT_ID, true) && Zotero.Prefs.get(this.PREF_CLIENT_SECRET, true)); }
    catch (e) { return false; }
  },

  // 从加密凭据库读 token；兼容迁移旧版 prefs.js 明文 token
  loadToken: async function () {
    try {
      var logins = await Services.logins.searchLoginsAsync({
        origin: this.LOGIN_ORIGIN,
        httpRealm: this.LOGIN_REALM
      });
      var stored = null;
      for (var i = 0; i < logins.length; i++) {
        if (logins[i].username === this.LOGIN_USERNAME) { stored = logins[i]; break; }
      }
      if (!stored) {
        // 一次性迁移：旧版把 token JSON 明文写在 prefs.js
        var raw = null;
        try { raw = Zotero.Prefs.get(this.PREF_TOKEN, true); } catch (e) {}
        if (!raw) return false;
        var old = JSON.parse(raw);
        await this.saveToken({
          access_token: old.access_token || "",
          refresh_token: old.refresh_token || "",
          expiry: old.expiry || 0
        });
        try { Zotero.Prefs.clear(this.PREF_TOKEN, true); } catch (e) {}
        this.log("migrated plaintext token into encrypted login manager");
        return !!(this.accessToken || this.refreshToken);
      }
      var json = stored.password;
      if (Zotero.OSKeyStore && Zotero.OSKeyStore.isEncrypted(json)) {
        json = await Zotero.OSKeyStore.decrypt(json);
      }
      var t = JSON.parse(json);
      this.accessToken = t.access_token || null;
      this.refreshToken = t.refresh_token || null;
      this.expiry = t.expiry || 0;
      return !!(this.accessToken || this.refreshToken);
    } catch (e) { this.log("loadToken err " + e); return false; }
  },

  saveToken: async function (t) {
    this.accessToken = t.access_token || this.accessToken;
    this.refreshToken = t.refresh_token || this.refreshToken;
    this.expiry = t.expiry || Date.now() + (t.expires_in || 3600) * 1000;
    var save = {
      access_token: this.accessToken,
      refresh_token: this.refreshToken,
      expiry: this.expiry
    };
    var json = JSON.stringify(save);
    if (Zotero.OSKeyStore && !Zotero.OSKeyStore.isEncrypted(json)) {
      try { json = await Zotero.OSKeyStore.encrypt(json); }
      catch (e) { this.log("token encrypt fail, store as-is: " + e); }
    }
    var old = await Services.logins.searchLoginsAsync({
      origin: this.LOGIN_ORIGIN,
      httpRealm: this.LOGIN_REALM
    });
    for (var i = 0; i < old.length; i++) {
      if (old[i].username === this.LOGIN_USERNAME) Services.logins.removeLogin(old[i]);
    }
    var nsLoginInfo = new Components.Constructor(
      "@mozilla.org/login-manager/loginInfo;1",
      Components.interfaces.nsILoginInfo, "init"
    );
    var info = new nsLoginInfo(
      this.LOGIN_ORIGIN, null, this.LOGIN_REALM,
      this.LOGIN_USERNAME, json, "", ""
    );
    await Services.logins.addLoginAsync(info);
    this.log("token saved to encrypted login manager, expiry=" + new Date(this.expiry).toISOString());
  },

  clearToken: async function () {
    var old = await Services.logins.searchLoginsAsync({
      origin: this.LOGIN_ORIGIN,
      httpRealm: this.LOGIN_REALM
    });
    for (var i = 0; i < old.length; i++) Services.logins.removeLogin(old[i]);
    try { Zotero.Prefs.clear(this.PREF_TOKEN, true); } catch (e) {}
  },

  isLoggedIn: function () { return !!(this.refreshToken); },

  // 确保有有效 access_token，过期则刷新
  ensureToken: async function () {
    if (!this.refreshToken && !await this.loadToken()) throw new Error("未连接华为云盘");
    if (this.accessToken && Date.now() < this.expiry - 60000) return this.accessToken;
    await this.refresh();
    return this.accessToken;
  },

  refresh: async function () {
    var body = [
      "grant_type=refresh_token",
      "refresh_token=" + encodeURIComponent(this.refreshToken),
      "client_id=" + encodeURIComponent(this.getClientId()),
      "client_secret=" + encodeURIComponent(this.getClientSecret())
    ].join("&");
    var resp = await Zotero.HTTP.request("POST", this.TOKEN_URL, {
      body: body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      successCodes: [200],
      timeout: 30000
    });
    var t = JSON.parse(resp.responseText);
    if (!t.access_token) throw new Error("刷新 token 失败: " + resp.responseText);
    await this.saveToken(t);
  },

  // 生成授权 URL
  buildAuthUrl: function (state) {
    var p = [
      "client_id=" + encodeURIComponent(this.getClientId()),
      "redirect_uri=" + encodeURIComponent(this.REDIRECT),
      "response_type=code",
      "scope=" + encodeURIComponent(this.SCOPES),
      "access_type=offline",
      "state=" + encodeURIComponent(state)
    ];
    return this.AUTH_URL + "?" + p.join("&");
  },

  // 用 code 换 token
  exchangeCode: async function (code) {
    var body = [
      "grant_type=authorization_code",
      "code=" + encodeURIComponent(code),
      "redirect_uri=" + encodeURIComponent(this.REDIRECT),
      "client_id=" + encodeURIComponent(this.getClientId()),
      "client_secret=" + encodeURIComponent(this.getClientSecret())
    ].join("&");
    var resp = await Zotero.HTTP.request("POST", this.TOKEN_URL, {
      body: body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      successCodes: [200],
      timeout: 30000
    });
    var t = JSON.parse(resp.responseText);
    if (!t.access_token) throw new Error("换取 token 失败: " + resp.responseText);
    await this.saveToken(t);
    return t;
  },

  // 带 token 的 API 请求（带限流退避）
  api: async function (method, path, opts, isUpload, retry) {
    opts = opts || {};
    retry = (retry === undefined) ? 2 : retry;
    var token = await this.ensureToken();
    var url = (isUpload ? this.UPLOAD_ROOT : this.API_ROOT) + path;
    var headers = { "Authorization": "Bearer " + token };
    for (var k in (opts.headers || {})) headers[k] = opts.headers[k];
    try {
      var reqOpts = {
        method: method,
        headers: headers,
        successCodes: opts.successCodes || [200, 201, 204, 207],
        timeout: opts.timeout || 60000,
        noRetryOnThrottle: true
      };
      if (opts.body !== undefined) reqOpts.body = opts.body;
      if (opts.responseType) reqOpts.responseType = opts.responseType;
      // 用通用 request 调用（method 作为第一个参数）
      var resp = await Zotero.HTTP.request(method, url, reqOpts);
      return resp;
    } catch (e) {
      var st = e.status;
      if ((st === 429 || st === 503) && retry > 0) {
        this.log("throttled " + st + ", retry " + retry);
        await new Promise(function (r) { setTimeout(r, 5000); });
        return this.api(method, path, opts, isUpload, retry - 1);
      }
      if (st === 401 && retry > 0) {
        this.log("401, refreshing token");
        await this.refresh();
        return this.api(method, path, opts, isUpload, retry - 1);
      }
      throw e;
    }
  },

  // 遍历全部文件。华为云盘分页参数是 cursor/nextCursor，pageSize 实际封顶 100
  rootFilesCache: null,
  rootFilesTime: 0,
  listAll: async function (extraQuery) {
    var useCache = !extraQuery && this.rootFilesCache && (Date.now() - this.rootFilesTime < 60000);
    if (useCache) return this.rootFilesCache;
    var all = [];
    var cursor = "";
    do {
      var path = "/files?fields=*&containers=drive&pageSize=100" + (extraQuery || "");
      if (cursor) path += "&cursor=" + encodeURIComponent(cursor);
      var resp = await this.api("GET", path);
      var data = JSON.parse(resp.responseText);
      var items = data.files || data.data || [];
      for (var i = 0; i < items.length; i++) all.push(items[i]);
      cursor = data.nextCursor || "";
    } while (cursor);
    if (!extraQuery) {
      this.rootFilesCache = all;
      this.rootFilesTime = Date.now();
    }
    return all;
  },

  // 获取 zotero 文件夹 ID（按名字精确匹配，不信任可能指错文件夹的缓存）
  ensureDir: async function () {
    var items = await this.listAll();
    for (var i = 0; i < items.length; i++) {
      if (items[i].fileName === "zotero" && items[i].mimeType && items[i].mimeType.indexOf("folder") >= 0) {
        Zotero.Prefs.set(this.PREF_DIRID, items[i].id, true);
        return items[i].id;
      }
    }
    // 新建文件夹：普通 JSON，走 API URL（非 upload URL）
    var meta = JSON.stringify({
      fileName: "zotero",
      mimeType: "application/vnd.huawei-apps.folder",
      description: "folder",
      parentFolder: ["root"]
    });
    var resp2 = await this.api("POST", "/files?fields=*", {
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: meta
    }, false);
    var info = JSON.parse(resp2.responseText);
    this.rootFilesCache = null;
    Zotero.Prefs.set(this.PREF_DIRID, info.id, true);
    return info.id;
  },

  // 刷新 zotero 目录下文件清单 -> dirCache (fileName -> id)
  refreshDirCache: async function () {
    var dirId = await this.ensureDir();
    this.dirCache = {};
    var q = "&queryParam=" + encodeURIComponent("'" + dirId + "' in parentFolder");
    var items = await this.listAll(q);
    for (var i = 0; i < items.length; i++) this.dirCache[items[i].fileName] = items[i].id;
    this.log("dirCache refreshed, " + Object.keys(this.dirCache).length + " files");
    return this.dirCache;
  },

  // 上传文件（multipart），返回 fileId
  upload: async function (fileName, bytes, mime) {
    var dirId = await this.ensureDir();
    mime = mime || "application/octet-stream";
    var isUpdate = !!this.dirCache[fileName];
    var meta = {
      fileName: fileName,
      mimeType: mime,
      parentFolder: [dirId]
    };
    // 不设 autoRename：同名文件已在 dirCache 中走 PUT 覆盖，绝不让服务端自动改名生成副本
    var boundary = "----zhd" + Date.now();
    var metaBytes = new TextEncoder().encode(JSON.stringify(meta));
    // 手工拼 multipart body（用字符串+字节数组）
    var enc = new TextEncoder();
    var part1 = enc.encode("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n");
    var part2 = enc.encode("\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n");
    var part3 = enc.encode("\r\n--" + boundary + "--\r\n");
    var body = new Uint8Array(part1.length + metaBytes.length + part2.length + bytes.length + part3.length);
    var off = 0;
    body.set(part1, off); off += part1.length;
    body.set(metaBytes, off); off += metaBytes.length;
    body.set(part2, off); off += part2.length;
    body.set(bytes, off); off += bytes.length;
    body.set(part3, off);

    var path = isUpdate
      ? "/files/" + this.dirCache[fileName] + "?uploadType=multipart&fields=*"
      : "/files?uploadType=multipart&fields=*";
    var method = isUpdate ? "PUT" : "POST";
    var resp = await this.api(method, path, {
      headers: { "Content-Type": "multipart/related; boundary=" + boundary },
      body: body
    }, true);
    var info = JSON.parse(resp.responseText);
    this.dirCache[fileName] = info.id;
    this.log("uploaded " + fileName + " -> " + info.id);
    return info.id;
  },

  // 下载文件，返回 ArrayBuffer
  download: async function (fileName) {
    if (!this.dirCache[fileName]) await this.refreshDirCache();
    var id = this.dirCache[fileName];
    if (!id) return null;
    var resp = await this.api("GET", "/files/" + id + "?form=content", {
      responseType: "arraybuffer"
    });
    return resp.response;
  },

  // 删除文件
  remove: async function (fileName) {
    if (!this.dirCache[fileName]) await this.refreshDirCache();
    var id = this.dirCache[fileName];
    if (!id) return;
    await this.api("DELETE", "/files/" + id);
    delete this.dirCache[fileName];
  },

  // 清理 zotero/ 文件夹内的同名副本（含服务端自动改名 "xxx (1).zip"）
  // 场景：两台电脑同时同步、都以为文件不存在、都 POST 新建。云盘接口 autoRename=3
  // 实测无效，仍会生成副本。这里在上传后复查，同一基名只留一份，其余删除。
  // 只处理 zip/prop/TXT，且只动 zotero/ 文件夹，不碰用户其他文件。
  pruneDuplicateNames: async function () {
    var dirId = await this.ensureDir();
    var q = "&queryParam=" + encodeURIComponent("'" + dirId + "' in parentFolder");
    var items = await this.listAll(q);
    var groups = {};
    for (var i = 0; i < items.length; i++) {
      var f = items[i];
      var name = f.fileName || "";
      if (!/\.(zip|prop|txt)$/i.test(name)) continue;
      // 把 "foo (1).zip" / "foo(1).zip" / "foo (2).zip" 归到基名 "foo.zip"
      var base = name.replace(/\s*\(\d+\)(\.[^.]+)$/, "$1");
      if (!groups[base]) groups[base] = [];
      groups[base].push(f);
    }
    var removed = 0;
    for (var base in groups) {
      var arr = groups[base];
      if (arr.length < 2) continue;
      // 保留 fileName 严格等于基名的那份；没有则保留最早创建的
      var keep = null;
      for (var j = 0; j < arr.length; j++) {
        if (arr[j].fileName === base) { keep = arr[j]; break; }
      }
      if (!keep) {
        arr.sort(function (a, b) { return (a.createdTime || 0) - (b.createdTime || 0); });
        keep = arr[0];
      }
      for (var k = 0; k < arr.length; k++) {
        if (arr[k].id === keep.id) continue;
        try {
          await this.api("DELETE", "/files/" + arr[k].id);
          removed++;
          this.log("pruned duplicate " + arr[k].fileName + " (kept " + keep.fileName + ")");
        } catch (e) { this.log("prune fail " + arr[k].fileName + ": " + e); }
      }
      if (this.dirCache[base] !== keep.id) this.dirCache[base] = keep.id;
      if (base === "Zotero目录.txt") this._catalogId = keep.id;
    }
    if (removed) this.log("pruned " + removed + " duplicate file(s) in zotero/");
    return removed;
  },

  // 目录 TXT 放在 zotero 文件夹内，同名则覆盖，绝不新建副本
  uploadCatalog: async function (content) {
    var dirId = await this.ensureDir();
    var q = "&queryParam=" + encodeURIComponent("'" + dirId + "' in parentFolder");
    var items = await this.listAll(q);
    // 优先用实例缓存的 ID（本次会话内新建/覆盖过），避免云端列表延迟导致重复新建
    var catId = this._catalogId || null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].fileName === "Zotero目录.txt") { catId = items[i].id; break; }
    }
    var enc = new TextEncoder();
    // 加 UTF-8 BOM：Windows 记事本/Excel 靠它正确识别中文，否则可能按 GBK 显示乱码
    var bom = new Uint8Array([0xEF, 0xBB, 0xBF]);
    var bodyBytes = enc.encode(content);
    var bytes = new Uint8Array(bom.length + bodyBytes.length);
    bytes.set(bom, 0);
    bytes.set(bodyBytes, bom.length);
    var boundary = "----zhdcat" + Date.now();
    var meta = { fileName: "Zotero目录.txt", mimeType: "text/plain", parentFolder: [dirId] };
    var metaBytes = enc.encode(JSON.stringify(meta));
    var part1 = enc.encode("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n");
    var part2 = enc.encode("\r\n--" + boundary + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n");
    var part3 = enc.encode("\r\n--" + boundary + "--\r\n");
    var body = new Uint8Array(part1.length + metaBytes.length + part2.length + bytes.length + part3.length);
    var off = 0;
    body.set(part1, off); off += part1.length;
    body.set(metaBytes, off); off += metaBytes.length;
    body.set(part2, off); off += part2.length;
    body.set(bytes, off); off += bytes.length;
    body.set(part3, off);
    var path = catId ? "/files/" + catId + "?uploadType=multipart&fields=*" : "/files?uploadType=multipart&fields=*";
    var method = catId ? "PUT" : "POST";
    var resp = await this.api(method, path, {
      headers: { "Content-Type": "multipart/related; boundary=" + boundary },
      body: body
    }, true);
    // 新建时从响应里取回 ID 缓存，供后续重建直接覆盖
    if (!catId) {
      try {
        var info = JSON.parse(resp.responseText);
        if (info.id) this._catalogId = info.id;
      } catch (e) {}
    } else {
      this._catalogId = catId;
    }
    this.log("catalog uploaded" + (catId ? " (overwrite)" : " (new)"));
    // 传完立刻复查，撞车产生的副本当场清掉（最终一致）
    try { await this.pruneDuplicateNames(); } catch (e) { this.log("prune after catalog fail " + e); }
  }
};
