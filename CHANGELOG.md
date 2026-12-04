# Changelog

## 2.0.0

- 重构为 QwQNT 插件，插件名改为 Kotodama
- 移除 Euphony 依赖，原生 IPC、语音元素构造与消息发送改由插件自身实现
- 依赖 `qwqnt-hako` 提供设置页、配置存储与窗口事件
- 支持 Electron 32+ 的 `webUtils.getPathForFile`
- 增加串行发送、临时文件白名单清理、FFmpeg 检测与错误提示
- 统一重采样到可配置的目标采样率（默认 24 kHz），修复旧版特殊采样率语音无法播放的问题
- 增加音频转码链路测试
