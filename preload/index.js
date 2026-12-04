'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * `webUtils.getPathForFile` is the supported way to obtain a File's path on
 * Electron 32+. Older builds still expose the non-standard `File.path`.
 */
let webUtils = null;
try {
    webUtils = require('electron').webUtils || null;
} catch {
    webUtils = null;
}

/** Drop cache keyed by name/size/lastModified, filled in the capture phase. */
const DROP_CACHE = new Map();
const DROP_CACHE_LIMIT = 200;

/**
 * Build a stable key for a dropped file.
 *
 * @param {String} name File name.
 * @param {Number} size File size.
 * @param {Number} lastModified Last modification timestamp.
 * @returns {String} Cache key.
 */
function fileKey(name, size, lastModified) {
    return `${name}\u0000${size}\u0000${lastModified}`;
}

/**
 * Resolve the absolute path of a File object.
 *
 * @param {File} file Dropped file.
 * @returns {String} Absolute path, or an empty string when unavailable.
 */
function resolveFilePath(file) {
    try {
        if (webUtils && typeof webUtils.getPathForFile === 'function') {
            const resolved = webUtils.getPathForFile(file);
            if (resolved) {
                return resolved;
            }
        }
    } catch {
        // Fall through to the legacy property.
    }
    return typeof file.path === 'string' ? file.path : '';
}

/**
 * Remember the paths of dropped files before the renderer handles the event.
 *
 * This listener runs in the preload world during the capture phase. The
 * renderer later asks for the paths by metadata, which avoids sending a live
 * File object through the context bridge.
 */
window.addEventListener('drop', event => {
    const files = event.dataTransfer && event.dataTransfer.files;
    if (!files || !files.length) {
        return;
    }
    for (const file of Array.from(files)) {
        const key = fileKey(file.name, file.size, file.lastModified);
        const filePath = resolveFilePath(file);
        if (!filePath) {
            continue;
        }
        DROP_CACHE.set(key, filePath);
        if (DROP_CACHE.size > DROP_CACHE_LIMIT) {
            const oldest = DROP_CACHE.keys().next().value;
            DROP_CACHE.delete(oldest);
        }
    }
}, true);

/**
 * Look up paths for the files the renderer is currently handling.
 *
 * @param {Array<{ name: String, size: Number, lastModified: Number }>} files File metadata.
 * @returns {Array<String | null>} Paths in the same order.
 */
function resolveDroppedFiles(files) {
    if (!Array.isArray(files)) {
        return [];
    }
    return files.map(file => {
        const key = fileKey(
            file && file.name ? file.name : '',
            file && file.size ? file.size : 0,
            file && file.lastModified ? file.lastModified : 0
        );
        return DROP_CACHE.get(key) || null;
    });
}

let cachedWebContentsId = null;

/**
 * Get the id QQ uses for this renderer's native IPC channels.
 *
 * The plugin main process reports `event.sender.id`; LiteLoader's `___!boot`
 * channel is kept as a fallback for compatibility.
 *
 * @returns {Promise<String>} webContents id.
 */
async function getWebContentsId() {
    if (cachedWebContentsId) {
        return cachedWebContentsId;
    }
    try {
        const id = await ipcRenderer.invoke('qwqnt-kotodama:get-web-contents-id');
        if (id) {
            cachedWebContentsId = String(id);
            return cachedWebContentsId;
        }
    } catch {
        // Try the LiteLoader-compatible bootstrap channel.
    }
    try {
        const boot = ipcRenderer.sendSync('___!boot');
        if (boot && boot.webContentsId) {
            cachedWebContentsId = String(boot.webContentsId);
            return cachedWebContentsId;
        }
    } catch {
        // Ignore and report below.
    }
    throw new Error('无法获取当前窗口的 webContentsId');
}

/**
 * Generate a callback id for native RPC.
 *
 * @returns {String} Unique id.
 */
function createCallbackId() {
    try {
        return globalThis.crypto.randomUUID();
    } catch {
        return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    }
}

/**
 * Call a QQ native API and wait for its reply.
 *
 * @param {String} eventName Native event group, for example `ns-ntApi`.
 * @param {String} cmdName Native method name.
 * @param {Boolean} registered Whether the native method is a registered event.
 * @param {Number} timeoutMs Timeout in milliseconds.
 * @param {...any} args Native arguments.
 * @returns {Promise<any>} Native return value.
 */
function callNative(eventName, cmdName, registered, timeoutMs, ...args) {
    return new Promise((resolve, reject) => {
        getWebContentsId().then(id => {
            const callbackId = createCallbackId();
            const channel = `IPC_DOWN_${id}`;
            let timer = null;

            const cleanup = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                ipcRenderer.off(channel, listener);
            };
            const listener = (_event, ...payload) => {
                if (!payload || !payload[0] || payload[0].callbackId !== callbackId) {
                    return;
                }
                cleanup();
                resolve(payload[1]);
            };

            timer = setTimeout(() => {
                cleanup();
                reject(new Error(`调用 ${cmdName} 超时`));
            }, timeoutMs || 30_000);

            ipcRenderer.on(channel, listener);
            ipcRenderer.send(`IPC_UP_${id}`, {
                type: 'request',
                callbackId,
                eventName: `${eventName}-${id}${registered ? '-register' : ''}`
            }, [cmdName, ...args]);
        }).catch(reject);
    });
}

/**
 * Send a native request without waiting for a reply.
 *
 * @param {String} eventName Native event group.
 * @param {String} cmdName Native method name.
 * @param {...any} args Native arguments.
 * @returns {Promise<void>} Resolves once the request is queued.
 */
async function sendNative(eventName, cmdName, ...args) {
    const id = await getWebContentsId();
    const callbackId = createCallbackId();
    ipcRenderer.send(`IPC_UP_${id}`, {
        type: 'request',
        callbackId,
        eventName: `${eventName}-${id}`
    }, [cmdName, ...args]);
}

/**
 * Copy a SILK file into QQ's rich-media cache and build the ptt element.
 *
 * @param {String} filePath SILK file.
 * @param {Number} duration Duration in seconds.
 * @returns {Promise<Object>} Native message element.
 */
async function buildPttElement(filePath, duration) {
    const fileMd5 = await callNative('ns-FsApi', 'getFileMd5', false, 30_000, filePath);
    if (!fileMd5 || typeof fileMd5 !== 'string') {
        throw new Error('获取文件 MD5 失败');
    }

    const rawFileSize = await callNative('ns-FsApi', 'getFileSize', false, 30_000, filePath);
    const fileSize = Number(rawFileSize);
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
        throw new Error('获取文件大小失败');
    }

    const rawCachePath = await callNative(
        'ns-ntApi',
        'nodeIKernelMsgService/getRichMediaFilePathForGuild',
        false,
        30_000,
        {
            path_info: {
                md5HexStr: fileMd5,
                fileName: fileMd5,
                elementType: 2,
                elementSubType: 0,
                thumbSize: 0,
                needCreate: true,
                downloadType: 1,
                file_uuid: ''
            }
        }
    );
    const cachePath = typeof rawCachePath === 'string'
        ? rawCachePath
        : rawCachePath && rawCachePath.filePath;
    if (!cachePath || typeof cachePath !== 'string') {
        throw new Error('获取语音缓存路径失败');
    }

    const copyResult = await callNative('ns-FsApi', 'copyFile', false, 30_000, {
        fromPath: filePath,
        toPath: cachePath
    });
    if (copyResult && typeof copyResult === 'object' && copyResult.error) {
        throw new Error(`复制语音到缓存失败：${copyResult.error}`);
    }

    return {
        elementId: '',
        elementType: 4,
        pttElement: {
            fileName: fileMd5,
            filePath: cachePath,
            md5HexStr: fileMd5,
            fileSize,
            duration: Math.max(1, Math.round(Number(duration) || 1)),
            formatType: 1,
            voiceType: 1,
            voiceChangeType: 0,
            canConvert2Text: true,
            waveAmplitudes: [0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17],
            fileSubId: '',
            playState: 1,
            autoConvertText: 0
        }
    };
}

/**
 * Send a prepared SILK file as a voice message.
 *
 * @param {{ chatType: Number, peerUid: String, guildId?: String }} peer Chat peer.
 * @param {String} filePath SILK file path.
 * @param {Number} duration Duration in seconds.
 * @returns {Promise<{ ok: Boolean, msgId?: String, error?: String }>} Result.
 */
async function sendVoice(peer, filePath, duration) {
    try {
        const chatType = Number(peer && peer.chatType);
        const peerUid = peer && peer.peerUid ? String(peer.peerUid) : '';
        if ((chatType !== 1 && chatType !== 2) || !peerUid) {
            throw new Error('无效的聊天对象');
        }
        if (typeof filePath !== 'string' || !filePath) {
            throw new Error('无效的音频路径');
        }

        const element = await buildPttElement(filePath, duration);
        const msgId = `7${Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join('')}`;
        await sendNative('ns-ntApi', 'nodeIKernelMsgService/sendMsg', {
            msgId,
            peer: {
                chatType,
                peerUid,
                guildId: peer.guildId ? String(peer.guildId) : ''
            },
            msgElements: [element],
            msgAttributeInfos: new Map()
        });
        return { ok: true, msgId };
    } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) };
    }
}

contextBridge.exposeInMainWorld('kotodama', {
    prepare: filePath => ipcRenderer.invoke('qwqnt-kotodama:prepare', filePath),
    cleanup: filePath => ipcRenderer.invoke('qwqnt-kotodama:cleanup', filePath),
    sendVoice,
    resolveDroppedFiles,
    checkFfmpeg: () => ipcRenderer.invoke('qwqnt-kotodama:check-ffmpeg'),
    getTempDir: () => ipcRenderer.invoke('qwqnt-kotodama:get-temp-dir'),
    openTempDir: () => ipcRenderer.invoke('qwqnt-kotodama:open-temp-dir')
});
