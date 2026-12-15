# hi-music · Folia 音源模组

把 hi-music 的酷我曲库接入 Folia 桌面端的第三方音源模组（Folium 2）。

- 源码仓库：https://github.com/19189524558/hi-music-folia-mod
- 反馈问题：https://github.com/19189524558/hi-music-folia-mod/issues
- 模组 id：`hi-music`　版本：`1.3.3`　显示名：`hi-music`
- 当前安装包：[dist/hi-music-1.3.3.zip](dist/hi-music-1.3.3.zip)（sha256 `ebc3d112eafa2a41f16f2ae057c0cca19cdc157830601a43e4dd6c1b55acb50d`，19,471 B）

## 功能

- 搜索酷我曲库（分页、歌名/歌手/专辑/时长/封面）。
- 歌曲信息、封面（240 / 800 / 1200 尺寸规则）。
- 播放：优先本机直连 `mobi.kuwo.cn` 取真 FLAC；直连失败才回退 hi-music API，并按实际格式标注音质。
- 歌词：行级 LRC。
- 专辑 / 歌单详情与曲目。
- 本地曲库补全：`songs@1.metadataMatch` + `lyrics@1.crossSource`。
- **原生在线音源画布（1.3.2）**：不再用自建 `homeTabs` 面板；用 `recommendations@1` + `explore@1` 接 Folia 原生「推荐/探索」歌单画布。安装启用后，在 Folia 首页底部点「在线音源」→ 选 `hi-music` → 切换；顶部在线音源标签变成 `hi-music`，点「推荐」或「探索」就是原生封面墙，点歌单进详情、点歌播放。可随时切回波点。
- **直连提速**：歌曲搜索、歌单搜索、推荐歌单、歌单详情、歌曲信息直连酷我 `search.kuwo.cn` / `wapi.kuwo.cn`（失败才回退 hi-music API）；本机实测这些请求约 40–250ms。
- **在线封面清晰度（1.3.3）**：800/1200 很多封面不存在，Folia 回退会落到 120 导致播放页模糊；歌曲封面统一升到稳定可用的 500px，`covers@1` 也改为 240/500（源图已 >500 才保留）。

不做：Folia 内下载、真实账号登录、收藏/歌单写入、听歌上报。下载请用 hi-music 客户端 3.12.4（下载会自动内嵌高清封面）。首页画布是 Folia 原生在线音源页，需在首页底部切换在线音源为 `hi-music`；Folia 只有一个在线音源标签组，不能同时让波点和 hi-music 各占一个顶部标签。

## 安装

需要 Folia 0.8.4（Folium 2），并在「设置 → 模组」开启社区模组。

1. Folia「设置 → 音源 → 安装 → 选择 zip」，选 `dist/hi-music-1.3.2.zip`。
2. 安装后在「设置 → 模组」启用 `hi-music`（第三方未签名模组会弹原生确认，点「仍要启用」；1.3.2 还会询问 `playback.control` 控制播放权限）。
3. 回到 Folia 首页，点底部「在线音源」→ 选 `hi-music` → 切换至 hi-music；顶部在线音源标签会变成 `hi-music`，点「推荐」或「探索」即可看到原生歌单画布。

如果 zip 选择框没有反应，可把 zip 解出的 `mod.json`、`client.mjs`、`index.cjs`、`locales/` 放到 `%APPDATA%\Folia\mods\hi-music\`，重启 Folia 后在模组页启用。

## 真无损说明

hi-music 服务端的 `getUrl` 出口会被酷我降档（实测 flac/2000 请求返回 mp3/128 或 aac/1）。本模组对 `lossless` 先直连 `https://mobi.kuwo.cn/mobi.s` 取用户本机 IP 的 FLAC，失败才回退服务端，并按实际返回的 `format` / `bitrate` 标音质，不会把 128k 标成无损。

需要 Folia 音质设为「无损」。若该曲没有 FLAC，会降为高码率 MP3 并如实标注。

## 封面

- 在线搜索/播放页：模组走酷我封面尺寸规则。
- 本地下载文件：hi-music 客户端 3.12.4 会在下载完成后把高清封面（1200px，源图不足时用实际最大尺寸）写进 FLAC/MP3；Folia 本地库直接读取内嵌封面。
- 本模组不负责下载，也不在 Folia 内生成新文件。

## 已知限制

- 专辑/歌单详情窗口 50 首；曲目上限专辑 500 / 歌单 1000（hi-music 上游接口没有 offset/total，超过会截断）。
- 歌单接口 `info.name` 常为空；优先用 Folia 传入的 collection 名，否则显示「酷我歌单 <id>」。
- 上游搜索偶发超时，会按 `network` 抛错，重试即可。
- 第三方未签名模组需要开启社区模组；本项目与 Folia 官方无关，未上架模组市场。

## 开发 / 自测

```powershell
node --test (Get-ChildItem tests -Filter '*.test.mjs').FullName
node tests/live-smoke.mjs
```

打包（Windows）：

```powershell
.\scripts\package-mod.ps1
```

## 许可

MIT。Folia 与内置波点音源为 AGPL-3.0；本模组为独立实现，未复制其源码。曲库/上游内容的使用与合规由 hi-music 站方负责。
