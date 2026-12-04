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

/**
 * Ask the main process to build the ptt element and send the voice message.
 *
 * Native calls live in main because current QQ/QwQNT exposes them through
 * `RM_IPCFROM_RENDERER/MAIN`, not through the old preload `IPC_UP_` channel.
 *
 * @param {{ chatType: Number, peerUid: String, guildId?: String }} peer Chat peer.
 * @param {String} filePath Prepared SILK file.
 * @param {Number} duration Duration in seconds.
 * @returns {Promise<Object>} Send result.
 */
function sendVoice(peer, filePath, duration) {
    return ipcRenderer.invoke('qwqnt-kotodama:send-voice', peer, filePath, duration);
}

contextBridge.exposeInMainWorld('kotodama', {
    prepare: filePath => ipcRenderer.invoke('qwqnt-kotodama:prepare', filePath),
    cleanup: filePath => ipcRenderer.invoke('qwqnt-kotodama:cleanup', filePath),
    sendVoice,
    resolveDroppedFiles,
    checkFfmpeg: () => ipcRenderer.invoke('qwqnt-kotodama:check-ffmpeg'),
    getTempDir: () => ipcRenderer.invoke('qwqnt-kotodama:get-temp-dir'),
    openTempDir: () => ipcRenderer.invoke('qwqnt-kotodama:open-temp-dir'),
    debugNative: () => ipcRenderer.invoke('qwqnt-kotodama:debug-native')
});
