// 面板脚本作为兜底：若 onload 尚未绑定，这里再绑定一次（initPane 内幂等）
(function () {
  try {
    if (Zotero.HuaweiDrive && Zotero.HuaweiDrive.initPane) {
      Zotero.HuaweiDrive.initPane(window);
    }
  } catch (e) {
    Zotero.debug("ZoteroHuaweiDrive prefs-ui err " + e);
  }
})();
