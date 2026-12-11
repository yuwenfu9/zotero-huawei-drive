var ZoteroHuaweiDrive;

function log(msg) {
  Zotero.debug("ZoteroHuaweiDrive: " + msg);
}

async function startup({ id, version, rootURI }, reason) {
  log("Starting " + version);

  // 先同步加载并挂载实例，确保设置面板打开时 Zotero.HuaweiDrive 一定存在
  Services.scriptloader.loadSubScript(rootURI + "huawei-drive.js");
  ZoteroHuaweiDrive.init({ id, version, rootURI });
  try {
    ZoteroHuaweiDrive.loadModules();
  } catch (e) {
    log("loadModules fail " + e);
    Zotero.logError(e);
  }
  // 面板脚本与内联 oncommand 都依赖这个全局引用
  Zotero.HuaweiDrive = ZoteroHuaweiDrive;

  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise
  ]);

  try {
    await ZoteroHuaweiDrive.registerPrefsPane();
  } catch (e) {
    log("Could not register settings pane");
    Zotero.logError(e);
  }

  try {
    await ZoteroHuaweiDrive.startup();
  } catch (e) {
    log("startup fail " + e);
    Zotero.logError(e);
  }
}

function shutdown() {
  log("Shutting down");
  if (ZoteroHuaweiDrive) {
    try { ZoteroHuaweiDrive.shutdown(); } catch (e) { log("shutdown err " + e); }
  }
  if (Zotero.HuaweiDrive === ZoteroHuaweiDrive) {
    delete Zotero.HuaweiDrive;
  }
  ZoteroHuaweiDrive = undefined;
}

function install() {}
function uninstall() {}
