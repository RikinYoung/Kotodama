# Kotodama

Kotodama（言霊）是一个 **QwQNT** 插件：在聊天窗口的语音输入模式下，把拖入的音频文件直接作为 QQ 语音消息发送。

- 插件包名 / 目录名：`qwqnt-kotodama`
- 显示名称：`Kotodama`
- 当前版本：`0.2.2`

本项目重构自 [xtaw/LiteLoaderQQNT-Audio-Sender](https://github.com/xtaw/LiteLoaderQQNT-Audio-Sender)。原插件依赖 [Euphony](https://github.com/xtaw/LiteLoaderQQNT-Euphony) 提供的消息与原生调用封装；Euphony 失效后，Kotodama 在 QwQNT 插件体系内重新实现了所需的原生调用、语音元素构造和设置界面。

## 功能

- 在语音输入模式下拖入音频文件，直接发送为语音消息
- 支持 ffmpeg 能解码的常见音频格式（wav、mp3、flac、ogg、m4a、视频中的音轨等）
- 已经是 Tencent SILK 的文件会跳过转码直接发送
- 多个文件按顺序逐个发送
- 通过 [qwqnt-hako](https://github.com/qwqnt-community/qwqnt-hako) 提供设置页与配置存储
- 兼容 Electron 32+ 移除 `File.path` 的变化（使用 `webUtils.getPathForFile`）

## 前置

1. [QwQNT](https://github.com/qwqnt-community) 框架
2. [qwqnt-hako](https://github.com/qwqnt-community/qwqnt-hako)（本插件在 `package.json` 的 `qwqnt.dependencies` 中声明）
3. [FFmpeg](https://ffmpeg.org)（需要同时提供 `ffmpeg` 与 `ffprobe`）

`qwqnt-hako` 自身依赖 `qwqnt-ipc-interceptor`，本插件也显式声明了该依赖，请一并安装并启用。

## 安装

1. 将本仓库放入 QwQNT 的插件目录，目录名为 `qwqnt-kotodama`。
2. 在插件目录执行 `npm install`（仓库已附带 `node_modules/silk-wasm`，也可直接使用）。
3. 确保 `ffmpeg` 与 `ffprobe` 位于 `PATH` 中，或在插件设置页填写它们的绝对路径。
4. 重启 QQ，在 QwQNT 插件管理中确认 `Kotodama` 与 `qwqnt-hako` 均已启用。

## 使用

1. 打开任意好友或群聊。
2. 点击输入栏的语音图标，进入语音输入界面。
3. 将音频文件拖入聊天窗口。
4. 插件会在后台完成 `ffprobe -> ffmpeg(PCM) -> silk-wasm(SILK)`，随后以语音消息发出。

只有语音输入界面处于打开状态时才会拦截拖放；普通聊天界面的拖放行为保持不变。

## 设置

设置页由 `qwqnt-hako` 注册，包含：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| FFmpeg 路径 | `ffmpeg` | 可执行文件路径；仅填名称时从 `PATH` 查找 |
| FFprobe 路径 | `ffprobe` | 用于读取采样率 |
| 目标采样率 | `24000` | 转码与 SILK 编码使用的采样率；24 kHz 对 QQ 语音兼容性最好 |
| 临时文件目录 | 空 | 留空时使用 QwQNT 数据目录下的 `qwqnt-kotodama/temp` |
| 发送失败时显示提示 | 开启 | 关闭后仅写入控制台 |
| 发送后保留临时文件 | 关闭 | 仅用于排查问题 |

配置由 `qwqnt-hako` 保存到其配置目录下的 `qwqnt-kotodama/config.json`。

## 目录结构

```
qwqnt-kotodama/
├─ main/
│  ├─ index.js                 # IPC 注册、临时文件管理、FFmpeg 检测
│  ├─ config.js                # 配置读取（经 qwqnt-hako）
│  ├─ lib/audio.js             # ffprobe / ffmpeg / SILK 转码流水线
│  └─ worker/convert_to_silk.js# silk-wasm 编码线程
├─ preload/
│  └─ index.js                 # 原生 IPC 桥、拖入文件路径解析
├─ renderer/
│  └─ index.js                 # 拖放处理、当前会话识别、设置页
├─ static/icon.svg
├─ test/
│  ├─ audio.test.js
│  ├─ preload.test.js
│  └─ renderer.test.js
└─ scripts/check.js
```

## 原理

- **原生调用**：主进程通过当前 QQ 的 `RM_IPCFROM_RENDERER<id>` / `RM_IPCFROM_MAIN<id>` 通道调用 `ntApi`，并用 `qwqnt-ipc-interceptor` 监听回复。MD5 与文件大小由 Node 本地计算，只有消息属性生成和 `nodeIKernelMsgService/sendMsg` 走原生调用。
- **发送流程**：`renderer` 解析当前会话 → `main` 准备 SILK → `main` 计算 MD5/大小 → 复制到 QQ 原生语音缓存 `<QQ 数据目录>/<uin>/nt_qq/nt_data/Ptt/YYYY-MM/Ori/<md5>.amr` → 构造完整 `pttElement` 与消息属性 → `sendMsg`（对象形式优先，四参数形式兜底）。
- **语音缓存**：QQ 数据目录优先通过 `wrapper.node` 的 `NodeQQNTWrapperUtil.getNTUserDataInfoConfig()` 获取，并扫描 `${Documents}`、`${Documents}/Tencent Files` 等候选目录定位 `nt_qq/nt_data/Ptt`；无法定位时才回退到 `getRichMediaFilePathForGuild` 或源文件路径。
- **SILK 转码**：主进程用 ffprobe 读取源采样率，按配置的目标采样率（默认 24 kHz）输出单声道 `pcm_s16le`，再由 `silk-wasm` 在 worker 线程中编码，避免阻塞 QQ 主进程。固定目标采样率也避免了旧版因特殊采样率导致语音无法播放的问题。
- **语音面板识别**：同时匹配 `.audio-msg-input` 等类名和“按住说话 / 按住空格键 / 松开发送”等面板文案，并在 `dragover` 阶段放行文件拖放，降低 QQ 界面类名变动导致失效的概率。
- **当前会话**：从 `.aio` 元素的 Vue 组件实例读取 `commonAioStore.curAioData`（并保留旧版 Vuex `common_Aio.curAioData` 兜底），兼容好友、群聊与临时会话（`chatType` 1 / 2 / 100）的多种字段结构。
- **临时文件**：仅允许删除本进程创建并登记过的文件。

## 查看运行状态

如果发送失败，可在 QQ 开发者工具（DevTools）的 Console 中执行：

```js
await window.kotodama.debugNative()
```

返回示例：

```json
{
  "webContentsId": 2,
  "requestListeners": 1,
  "oldIpcUpListeners": 0,
  "ipcInterceptor": true,
  "pttBaseDir": "E:\\文档\\1010015337\\nt_qq\\nt_data\\Ptt"
}
```

- `requestListeners` 为 `0`：当前 QQ 没有注册 `RM_IPCFROM_RENDERER<id>` 原生监听器，原生调用不可用
- `ipcInterceptor` 为 `false`：`qwqnt-ipc-interceptor` 未启用，主进程无法接收原生回复
- `pttBaseDir` 为空：未找到 QQ 原生语音缓存目录，发送会退回到原生接口或源文件路径
- `oldIpcUpListeners` 仅用于对比旧版 `IPC_UP_` 通道

主进程控制台会输出 `[Kotodama] 发送语音失败` 与原生桥状态；渲染进程会输出 `[Kotodama]` 前缀的错误。

## 开发

```sh
npm install        # 安装 silk-wasm
npm run check      # 语法检查
npm test           # 全部测试（转码部分需要 ffmpeg）
```

测试包含三部分：

- `test/preload.test.js`：用模拟的 Electron IPC 验证拖入文件路径解析与发送委托
- `test/native.test.js`：用模拟的 `RM_IPCFROM` 原生桥验证请求信封、语音元素与 `sendMsg`
- `test/renderer.test.js`：用轻量 DOM 模拟验证当前会话识别与语音模式下的拖放拦截
- `test/audio.test.js`：用 ffmpeg 生成 1.5 秒正弦波，验证 wav、mp3 与直接 SILK 三条路径

转码测试需要本机可用的 `ffmpeg` / `ffprobe`；缺失时会自动跳过。

## 与旧版的差异

- 不再依赖 Euphony，也不再复制 `LiteLoaderQQNT-Euphony` 目录
- 改为 QwQNT 插件（`package.json` + `qwqnt.inject`），不再使用 LiteLoader `manifest.json`
- 设置页、配置读写与窗口事件改由 `qwqnt-hako` 提供
- 原生 IPC、语音元素构造、拖入文件路径解析均在本插件内实现
- 增加 Electron 32+ 文件路径兼容、串行发送、临时文件白名单清理和错误提示
- 会话识别改为读取 `.aio` 组件的 `commonAioStore.curAioData`，修复新版 QQ 上无法识别当前好友/群聊的问题

## 许可

[MIT](./LICENSE)

## 致谢

- [xtaw/LiteLoaderQQNT-Audio-Sender](https://github.com/xtaw/LiteLoaderQQNT-Audio-Sender)：原始插件
- [xtaw/LiteLoaderQQNT-Euphony](https://github.com/xtaw/LiteLoaderQQNT-Euphony)：原生调用与语音元素实现的参考
- [idanran/silk-wasm](https://github.com/idanran/silk-wasm)：SILK 编解码
- [qwqnt-community/qwqnt-hako](https://github.com/qwqnt-community/qwqnt-hako)：QwQNT 基础能力
