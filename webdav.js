// WebDAV 服务层：进程内 nsIServerSocket，把请求转成华为云盘操作
// socket 层复用 M1（v2）实测通过的读等待循环
var ZoteroHuaweiWebDAV = {
  Cc: Components.classes,
  Ci: Components.interfaces,
  PORT: 1900,
  server: null,
  cloud: null,

  log: function (m) {
    Zotero.debug("[HuaweiWebDAV] " + m);
    try {
      if (ZoteroHuaweiDrive && ZoteroHuaweiDrive.diagLines) {
        ZoteroHuaweiDrive.diagLines.push(new Date().toISOString() + " [webdav] " + m);
        Zotero.File.putContentsAsync(ZoteroHuaweiDrive.diagPath, ZoteroHuaweiDrive.diagLines.join("\n"));
      }
    } catch (e) {}
  },

  start: function (cloud) {
    this.cloud = cloud;
    if (this.server) return;
    try {
      this.server = this.Cc["@mozilla.org/network/server-socket;1"].createInstance(this.Ci.nsIServerSocket);
      this.server.init(this.PORT, true, -1);
      var self = this;
      this.server.asyncListen({
        onSocketAccepted: function (s, t) { self.onConn(t); },
        onStopListening: function () {}
      });
      this.log("server up on 127.0.0.1:" + this.PORT);
    } catch (e) {
      this.log("server fail " + e);
      throw e;
    }
  },

  stop: function () {
    if (this.server) { try { this.server.close(); } catch (e) {} this.server = null; }
  },

  // 等待读取（M1 验证过的循环，解决竞态）
  readSome: async function (si, n) {
    var deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      var c;
      try { c = si.read(n); } catch (e) { return null; }
      if (c) return c;
      await new Promise(function (r) { setTimeout(r, 5); });
    }
    return null;
  },

  onConn: async function (transport) {
    var input = null, output = null;
    try {
      input = transport.openInputStream(0, 0, 0);
      output = transport.openOutputStream(0, 0, 0);
      var si = this.Cc["@mozilla.org/scriptableinputstream;1"].createInstance(this.Ci.nsIScriptableInputStream);
      si.init(input);

      // 读请求头（按字节，避免中文路径乱码）
      var headBytes = [];
      var deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        var chunk = await this.readSome(si, 4096);
        if (!chunk) break;
        for (var i = 0; i < chunk.length; i++) {
          headBytes.push(chunk.charCodeAt(i) & 0xff);
          if (headBytes.length >= 4 &&
              headBytes[headBytes.length-4] === 13 && headBytes[headBytes.length-3] === 10 &&
              headBytes[headBytes.length-2] === 13 && headBytes[headBytes.length-1] === 10) break;
        }
        if (headBytes.length >= 4 &&
            headBytes[headBytes.length-4] === 13 && headBytes[headBytes.length-3] === 10 &&
            headBytes[headBytes.length-2] === 13 && headBytes[headBytes.length-1] === 10) break;
      }
      var headerLen = headBytes.length;
      var headerStr = "";
      for (var j = 0; j < headerLen; j++) headerStr += String.fromCharCode(headBytes[j]);
      var hi = headerStr.indexOf("\r\n\r\n");
      if (hi < 0) { this.log("no headers"); return; }
      var head = headerStr.slice(0, hi);

      // 请求头里已读到的 body 部分（headerLen - (hi+4) 字节）
      var bodyPrefix = headBytes.slice(hi + 4);
      var first = head.split("\r\n")[0].split(" ");
      var method = first[0], rawPath = first[1] || "/";
      var path = decodeURIComponent(rawPath);
      var len = 0;
      var ls = head.split("\r\n");
      for (var k = 1; k < ls.length; k++) {
        var m = /^content-length:\s*(\d+)/i.exec(ls[k]);
        if (m) len = parseInt(m[1], 10);
      }

      // 读完 body
      var bodyBytes = bodyPrefix.slice();
      while (bodyBytes.length < len) {
        var more = await this.readSome(si, len - bodyBytes.length);
        if (!more) break;
        for (var q = 0; q < more.length; q++) bodyBytes.push(more.charCodeAt(q) & 0xff);
      }

      this.log(method + " " + path + " len=" + len + " got=" + bodyBytes.length);

      var result = await this.dispatch(method, path, bodyBytes, head);
      // result: {status, reason, headers, body(Uint8Array or string)}
      var outBytes = this.buildResponse(result);
      // nsIOutputStream.write 接受字符串，用二进制安全方式
      var outStr = "";
      for (var w = 0; w < outBytes.length; w++) outStr += String.fromCharCode(outBytes[w]);
      output.write(outStr, outStr.length);
      output.flush();
    } catch (e) {
      this.log("conn err " + e + " " + (e.stack || ""));
    } finally {
      try { if (input) input.close(); } catch (e) {}
      try { if (output) output.close(); } catch (e) {}
    }
  },

  buildResponse: function (r) {
    var statusLine = "HTTP/1.1 " + r.status + " " + r.reason + "\r\n";
    var h = r.headers || {};
    var body = r.body || new Uint8Array(0);
    if (typeof body === "string") body = new TextEncoder().encode(body);
    var headerStr = statusLine;
    for (var k in h) headerStr += k + ": " + h[k] + "\r\n";
    headerStr += "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
    var hb = new TextEncoder().encode(headerStr);
    var out = new Uint8Array(hb.length + body.length);
    out.set(hb, 0);
    out.set(body, hb.length);
    return out;
  },

  // 把 WebDAV 路径映射成云盘文件名
  // /zotero/<key>.zip -> <key>.zip（云盘 zotero/ 目录内）
  // /zotero/<key>.prop -> <key>.prop
  mapName: function (path) {
    var m = /^\/zotero\/([^/]+)$/.exec(path);
    if (m) return m[1];
    // Zotero 可能对 URI 做百分号编码，或发 absolute-form 请求目标
    var decoded = path;
    try { decoded = decodeURIComponent(path); } catch (e) {}
    var m2 = /^\/zotero\/([^/]+)$/.exec(decoded);
    if (m2) return m2[1];
    var m3 = /^https?:\/\/[^/]+\/zotero\/([^/]+)$/.exec(decoded);
    if (m3) return m3[1];
    // 兜底：任何形式里取最后一段非空路径（Zotero 可能发绝对 URL + userinfo）
    var parts = decoded.split("/").filter(function (s) { return s; });
    if (parts.length >= 2 && parts[parts.length - 2] === "zotero") return parts[parts.length - 1];
    return null;
  },

  dispatch: async function (method, path, body, head) {
    var self = this;
    var cloud = this.cloud;

    if (method === "OPTIONS") {
      return { status: 200, reason: "OK", headers: {
        "DAV": "1,2",
        "Allow": "OPTIONS, PROPFIND, GET, PUT, DELETE, MKCOL, HEAD"
      }};
    }

    if (method === "MKCOL") {
      return { status: 201, reason: "Created", headers: {} };
    }

    if (method === "PROPFIND") {
      return await this.handlePropfind(path);
    }

    if (method === "HEAD") {
      var name = this.mapName(path);
      if (!name) return { status: 404, reason: "Not Found", headers: {} };
      if (!cloud.dirCache[name]) await cloud.refreshDirCache();
      if (!cloud.dirCache[name]) return { status: 404, reason: "Not Found", headers: {} };
      return { status: 200, reason: "OK", headers: { "Content-Length": "0" } };
    }

    if (method === "PUT") {
      var name = this.mapName(path);
      if (!name) return { status: 400, reason: "Bad Request", headers: {} };
      try {
        var bytes = new Uint8Array(body);
        var mime = name.endsWith(".zip") ? "application/zip" : "application/octet-stream";
        await cloud.upload(name, bytes, mime);
        return { status: 201, reason: "Created", headers: {} };
      } catch (e) {
        self.log("PUT fail " + e);
        return { status: 500, reason: "Internal Server Error", headers: {} };
      }
    }

    if (method === "GET") {
      var name = this.mapName(path);
      if (!name) return { status: 404, reason: "Not Found", headers: {} };
      try {
        var data = await cloud.download(name);
        if (!data) return { status: 404, reason: "Not Found", headers: {} };
        var bytes = new Uint8Array(data);
        return { status: 200, reason: "OK", headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes.length)
        }, body: bytes };
      } catch (e) {
        self.log("GET fail " + e);
        return { status: 500, reason: "Internal Server Error", headers: {} };
      }
    }

    if (method === "DELETE") {
      var name = this.mapName(path);
      if (!name) return { status: 204, reason: "No Content", headers: {} };
      try {
        await cloud.remove(name);
        return { status: 204, reason: "No Content", headers: {} };
      } catch (e) {
        self.log("DELETE fail " + e);
        return { status: 500, reason: "Internal Server Error", headers: {} };
      }
    }

    return { status: 405, reason: "Method Not Allowed", headers: {} };
  },

  handlePropfind: async function (path) {
    var cloud = this.cloud;
    await cloud.refreshDirCache();
    var esc = function (s) {
      return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    };
    var xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    // 根集合
    xml += '<D:response><D:href>/zotero/</D:href><D:propstat><D:prop>'
      + '<D:resourcetype><D:collection/></D:resourcetype>'
      + '<D:displayname>zotero</D:displayname>'
      + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
    for (var name in cloud.dirCache) {
      xml += '<D:response><D:href>/zotero/' + esc(encodeURIComponent(name)) + '</D:href>'
        + '<D:propstat><D:prop><D:resourcetype/><D:displayname>' + esc(name) + '</D:displayname>'
        + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
    }
    xml += '</D:multistatus>';
    return { status: 207, reason: "Multi-Status", headers: {
      "Content-Type": "application/xml; charset=utf-8"
    }, body: xml };
  }
};
