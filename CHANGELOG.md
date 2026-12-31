# Changelog

## 0.2.2

- 修复语音消息实际发送失败的问题：
  - 发送前把 SILK 文件复制到 QQ 原生语音缓存 `<数据目录>/<uin>/nt_qq/nt_data/Ptt/YYYY-MM/Ori/<md5>.amr`，不再依赖容易失败的 `getRichMediaFilePathForGuild`
  - 补齐 `pttElement` 的完整字段（`otherBusinessInfo`、`storeID`/`storeId`、`waveform`、`translateStatus`、`isInApplicationPath` 等），`fileSize` 改为字符串，避免原生结构转换报错
  - 通过 `getServerTime` + `generateMsgUniqueId` 生成消息属性；`sendMsg` 优先使用对象形式，失败时回退到四参数形式
- 扩展当前会话识别：兼容好友、群聊、临时会话（`chatType` 1 / 2 / 100）及更多 AIO 字段结构（`contact.uid`、`buddy.uid`、`target.uid` 等）
- 语音面板识别兼容更多类名与面板文案，并在 `dragover` 阶段接管文件拖放
- `debugNative()` 增加 `pttBaseDir` 字段，方便确认 QQ 语音缓存目录
- 更新 `test/native.test.js` 与 `test/renderer.test.js`

## 0.2.1

- 修复 `getFileMd5` 超时：旧版 preload 仍在用 `IPC_UP_/IPC_DOWN_`，当前 QQ/QwQNT 已改为 `RM_IPCFROM_RENDERER/MAIN`
- 原生调用移至主进程，通过 `ntApi` 与 `qwqnt-ipc-interceptor` 完成
- MD5、文件大小与文件复制改用 Node 本地实现，不再依赖 `ns-FsApi`
- 分配缓存路径失败时回退到源 SILK 文件路径，尽量完成发送
- 新增 `window.kotodama.debugNative()` 与主进程原生桥诊断日志
- 新增 `test/native.test.js`

## 0.2.0

- 修复已打开好友/群聊仍提示“请先打开一个好友或群聊”的问题：改为从 `.aio` 元素的 Vue 组件实例读取 `commonAioStore.curAioData`，并保留旧版 Vuex 路径兜底
- 会话识别失败时给出更明确的错误信息
- 按 QwQNT 插件规范将包名/目录名调整为 `qwqnt-kotodama`
- 版本号调整为 `0.2.0`，IPC 通道统一使用 `qwqnt-kotodama:` 前缀
- 设置页直接使用 QwQNT 注入的 `package.json`，不再自行拼接元数据
- 更新测试以覆盖当前 QQ 的 AIO 组件结构

## 0.1.0

- 重构为 QwQNT 插件，插件名改为 Kotodama
- 移除 Euphony 依赖，原生 IPC、语音元素构造与消息发送改由插件自身实现
- 依赖 `qwqnt-hako` 提供设置页、配置存储与窗口事件
- 支持 Electron 32+ 的 `webUtils.getPathForFile`
- 增加串行发送、临时文件白名单清理、FFmpeg 检测与错误提示
- 统一重采样到可配置的目标采样率（默认 24 kHz），修复旧版特殊采样率语音无法播放的问题
- 增加音频转码链路测试
