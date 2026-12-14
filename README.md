# Zotero 华为云盘同步

[![Zotero 中文社区 · 已收录](https://zotero-chinese.com/badges/listed.svg)](https://zotero-chinese.com/plugins/)

把华为云盘变成 Zotero 的 WebDAV 后端，用你自己的云盘会员同步 Zotero 附件，不用买坚果云或 Zotero Storage。

## 它能做什么

- 点一次「连接华为云盘」完成 OAuth 授权，插件自动填好 Zotero 的 WebDAV 地址、账号、密码，开启按需下载。
- 附件照常走 Zotero 原生同步：本地 PDF 打成 `<key>.zip` 上传，双击未下载的附件时按需取回。
- 在云盘 `zotero/` 目录维护一份 `Zotero目录.txt`（TSV），每行是「标题 / 作者 / 年份 / DOI / 关键词 / 编号」，编号对应 `<编号>.zip`，方便手机 AI 检索后下载解压。
- 支持自带 OAuth 凭据（避开共享凭据限流）；不做手机端 Zotero 同步。

## 它不能做什么

- 不同步题录、笔记、标签、批注——这些走你自己的 Zotero 账号。
- 不支持群库附件（WebDAV 协议本身不支持）。
- 不是备份：没有版本历史、不防误删。
- 手机 Zotero App 连不到本机回环地址；手机看论文走华为云空间 App 读目录 TXT。

## 安装

1. 从 Releases 下载最新的 `zotero-huawei-drive-*.xpi`。
2. Zotero → 工具 → 插件 → 齿轮图标 → Install Add-on From File，选中 xpi。
3. 完全重启 Zotero。
4. 打开 设置 → 华为云盘同步 → 连接华为云盘，在浏览器里登录华为账号并授权。
5. 回到面板点「验证同步」，再点「立即同步」做首次上传。

## 隐私与费用

- 插件本体免费、开源（AGPL-3.0），没有付费功能，也没有内置广告或统计。
- Token 存在 Zotero 的加密凭据库（`Services.logins`），不写明文进 `prefs.js`；只存云盘 token 和云盘文件夹 ID，不上传你的题录内容到开发者服务器——没有开发者服务器。
- 默认使用 rclone 官方公开的共享 Client ID/Secret（与所有 rclone 用户共用请求限额）；可在「高级」里填自己的华为 Web 应用凭据覆盖。
- 需要你已有华为云盘会员（第三方服务，费用自行承担）；插件不收取任何费用，也不代付云服务费。

## 源码结构

| 文件 | 职责 |
|---|---|
| `bootstrap.js` | 插件生命周期、加载子模块、注册设置面板 |
| `huawei-drive.js` | OAuth 流程、自动配置 Zotero 同步、目录生成、面板交互 |
| `cloud.js` | 华为云盘 REST API：授权、token 刷新、CRUD、限流退避、同名副本清理 |
| `webdav.js` | 本机 127.0.0.1:1900 WebDAV 服务（OPTIONS/PROPFIND/GET/PUT/DELETE） |
| `prefs.xhtml` / `prefs-ui.js` | 设置面板 |

## 已知限制

- 本机 WebDAV 绑定 `127.0.0.1:1900`，只在本机可达。
- 两台电脑同时同步时，云盘接口不支持「禁止同名」（`autoRename=3` 实测无效），可能短暂产生 `(1)` 副本；插件在上传后会复查并清理重复的 `zip/prop/txt`，清理范围严格限定在 `zotero/` 文件夹。
- 华为 refresh token 有效期 180 天，到期后插件面板会提示重新授权。

## 构建

把 `bootstrap.js`、`cloud.js`、`huawei-drive.js`、`webdav.js`、`manifest.json`、`prefs.xhtml`、`prefs-ui.js`、`prefs.css`、`icons/` 打成 zip，改扩展名为 `.xpi` 即可。仓库 Release 里附带现成 xpi。

## 许可证

AGPL-3.0，见 [LICENSE](LICENSE)。
