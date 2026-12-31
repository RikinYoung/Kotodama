# Kotodama

Kotodama（言霊）是一个 **QwQNT** 插件：在聊天窗口的语音输入模式下，把拖入的带音频的文件直接作为 QQ 语音消息发送。

本项目重构自 [xtaw/LiteLoaderQQNT-Audio-Sender](https://github.com/xtaw/LiteLoaderQQNT-Audio-Sender)，由大肥鱼与克劳德亲情打造。

## 功能

- 在语音输入模式下拖入音频文件，直接发送为语音消息
- 支持 ffmpeg 能解码的常见音频格式（wav、mp3、flac、ogg、m4a、视频中的音轨等）
- 已经是 Tencent SILK 的文件会跳过转码直接发送
- 多个文件按顺序逐个发送

## 前置

- qwqnt-hako及其前置
- FFmpeg


## 安装

1. 将本仓库放入 QwQNT 的插件目录，目录名为 `qwqnt-kotodama`。
2. 在插件目录执行 `npm install`（仓库已附带 `node_modules/silk-wasm`，也可直接使用）。
3. 确保 `ffmpeg` 与 `ffprobe` 位于 `PATH` 中，或在插件设置页填写它们的绝对路径。
4. 重启 QQ，在 QwQNT 插件管理中确认 `Kotodama` 与 `qwqnt-hako` 均已启用。

## 使用

1. 打开任意聊天窗口。
2. 点击输入栏的语音图标，进入语音输入界面。
3. 将音频文件拖入聊天窗口。
4. 插件会在后台完成转码，随后以语音消息发出。

只有语音输入界面处于打开状态时才会拦截拖放；普通聊天界面的拖放行为保持不变。

## 设置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| FFmpeg 路径 | `ffmpeg` | 可执行文件路径；仅填名称时从 `PATH` 查找 |
| FFprobe 路径 | `ffprobe` | 用于读取采样率 |
| 目标采样率 | `24000` | 转码与 SILK 编码使用的采样率；24 kHz 对 QQ 语音兼容性最好 |
| 临时文件目录 | 空 | 留空时使用 QwQNT 数据目录下的 `qwqnt-kotodama/temp` |
| 发送失败时显示提示 | 开启 | 关闭后仅写入控制台 |
| 发送后保留临时文件 | 关闭 | 仅用于排查问题 |

## 许可

[MIT](./LICENSE)

