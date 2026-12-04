'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, webContents } = require('electron');

const fsp = fs.promises;
const REQUEST_PREFIX = 'RM_IPCFROM_RENDERER';
const REPLY_PREFIX = 'RM_IPCFROM_MAIN';

/**
 * Describe the native IPC bridge for diagnostics.
 *
 * @param {Number} wcId WebContents id.
 * @returns {Object} Bridge state.
 */
function getBridgeState(wcId) {
    return {
        webContentsId: wcId,
        requestListeners: ipcMain.listenerCount(`${REQUEST_PREFIX}${wcId}`),
        oldIpcUpListeners: ipcMain.listenerCount(`IPC_UP_${wcId}`),
        ipcInterceptor: Boolean(globalThis.IpcInterceptor)
    };
}

/**
 * Ask QQ's main-process native bridge for a command.
 *
 * Current QQ/QwQNT plugins call the listeners registered on
 * `RM_IPCFROM_RENDERER<webContentsId>` and receive the answer through
 * `RM_IPCFROM_MAIN<webContentsId>`. This replaces the old LiteLoader/Euphony
 * `IPC_UP_/IPC_DOWN_` protocol, which current QQ no longer answers.
 *
 * @param {Number} wcId WebContents id of the renderer that owns the chat.
 * @param {String} cmdName Native command name.
 * @param {Array<any>} payload Native command arguments.
 * @param {Object} [options] Options.
 * @param {Number} [options.timeoutMs] Timeout in milliseconds.
 * @returns {Promise<any>} Native result.
 */
function invokeNt(wcId, cmdName, payload, options = {}) {
    const wc = webContents.fromId(wcId);
    const listeners = ipcMain.listeners(`${REQUEST_PREFIX}${wcId}`);
    const state = getBridgeState(wcId);
    if (!wc || wc.isDestroyed()) {
        return Promise.reject(new Error(`原生 IPC 不可用：找不到 webContents ${wcId}`));
    }
    if (!listeners.length) {
        return Promise.reject(new Error(
            `原生 IPC 不可用：${REQUEST_PREFIX}${wcId} 没有监听器（interceptor=${state.ipcInterceptor}）`
        ));
    }

    const callbackId = crypto.randomUUID();
    const replyChannel = `${REPLY_PREFIX}${wcId}`;
    const timeoutMs = options.timeoutMs || 15_000;

    return new Promise((resolve, reject) => {
        let settled = false;
        let unsubscribe = null;
        let timer = null;

        const finish = (callback, value) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            try {
                if (unsubscribe) {
                    unsubscribe();
                }
            } catch {
                // Ignore cleanup errors.
            }
            callback(value);
        };

        timer = setTimeout(() => {
            finish(reject, new Error(`${cmdName} 超时：原生 IPC 没有响应`));
        }, timeoutMs);

        const onReply = (channel, info, result) => {
            if (channel !== replyChannel || !info || info.callbackId !== callbackId) {
                return { action: 'pass' };
            }
            finish(resolve, result);
            return { action: 'block' };
        };

        const interceptor = globalThis.IpcInterceptor;
        if (interceptor && typeof interceptor.interceptIpcSend === 'function') {
            unsubscribe = interceptor.interceptIpcSend(onReply);
        } else {
            // Fallback for a missing qwqnt-ipc-interceptor: temporarily wrap
            // the webContents reply function ourselves.
            const originalSend = wc.send.bind(wc);
            const wrappedSend = function wrappedSend(channel, ...args) {
                const handled = onReply(channel, ...args);
                if (handled && handled.action === 'block') {
                    return;
                }
                return originalSend(channel, ...args);
            };
            wc.send = wrappedSend;
            unsubscribe = () => {
                if (wc.send === wrappedSend) {
                    wc.send = originalSend;
                }
            };
        }

        const event = {
            sender: wc,
            reply: wc.send.bind(wc)
        };
        const meta = {
            peerId: wcId,
            callbackId,
            type: 'request',
            eventName: 'ntApi'
        };
        const body = {
            cmdName,
            cmdType: 'invoke',
            payload
        };

        for (const listener of listeners) {
            try {
                listener(event, meta, body);
            } catch (error) {
                finish(reject, error);
                return;
            }
        }
    });
}

/**
 * Compute a file's MD5 without a native round trip.
 *
 * @param {String} filePath File path.
 * @returns {Promise<String>} Lowercase hex MD5.
 */
function md5File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5');
        const stream = fs.createReadStream(filePath);
        stream.once('error', reject);
        stream.on('data', chunk => hash.update(chunk));
        stream.once('end', () => resolve(hash.digest('hex')));
    });
}

/**
 * Normalise the possible return shapes of getRichMediaFilePathForGuild.
 *
 * @param {any} result Native result.
 * @returns {String} Cache path, or an empty string.
 */
function normalizeCachePath(result) {
    if (typeof result === 'string') {
        return result;
    }
    if (result && typeof result === 'object') {
        for (const key of ['filePath', 'path', 'file_path']) {
            if (typeof result[key] === 'string' && result[key]) {
                return result[key];
            }
        }
    }
    return '';
}

/**
 * Allocate a path in QQ's rich-media cache.
 *
 * @param {Number} wcId WebContents id.
 * @param {String} fileMd5 File MD5.
 * @returns {Promise<String>} Cache path.
 */
async function getRichMediaFilePath(wcId, fileMd5) {
    const result = await invokeNt(
        wcId,
        'nodeIKernelMsgService/getRichMediaFilePathForGuild',
        [{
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
        }, null],
        { timeoutMs: 8000 }
    );
    return normalizeCachePath(result);
}

/**
 * Build the ptt element for a SILK file.
 *
 * @param {Object} details Details.
 * @param {String} details.fileMd5 File MD5.
 * @param {String} details.filePath Path QQ should read.
 * @param {Number} details.fileSize File size.
 * @param {Number} details.duration Duration in seconds.
 * @returns {Object} Native message element.
 */
function buildPttElement({ fileMd5, filePath, fileSize, duration }) {
    return {
        elementId: '',
        elementType: 4,
        pttElement: {
            fileName: fileMd5,
            filePath,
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
 * @param {Number} wcId WebContents id.
 * @param {Object} options Options.
 * @param {{ chatType: Number, peerUid: String, guildId?: String }} options.peer Chat peer.
 * @param {String} options.filePath SILK file.
 * @param {Number} options.duration Duration in seconds.
 * @returns {Promise<{ ok: Boolean, msgId: String, cachePath?: String }>} Result.
 */
async function sendVoiceMessage(wcId, { peer, filePath, duration }) {
    if (!peer || typeof peer !== 'object') {
        throw new Error('无效的聊天对象');
    }
    const chatType = Number(peer.chatType);
    const peerUid = peer.peerUid ? String(peer.peerUid) : '';
    if ((chatType !== 1 && chatType !== 2) || !peerUid) {
        throw new Error('无效的聊天对象');
    }
    if (typeof filePath !== 'string' || !filePath) {
        throw new Error('无效的音频路径');
    }

    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
        throw new Error('音频文件不存在或为空');
    }
    const fileMd5 = await md5File(filePath);

    let cachePath = '';
    try {
        cachePath = await getRichMediaFilePath(wcId, fileMd5);
    } catch (error) {
        console.warn('[Kotodama] 分配语音缓存路径失败，改用源文件路径:', error.message);
    }
    if (!cachePath) {
        cachePath = filePath;
    }

    if (path.resolve(cachePath) !== path.resolve(filePath)) {
        await fsp.mkdir(path.dirname(cachePath), { recursive: true });
        await fsp.copyFile(filePath, cachePath);
    }

    const element = buildPttElement({
        fileMd5,
        filePath: cachePath,
        fileSize: stat.size,
        duration
    });
    const msgId = `7${Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join('')}`;

    await invokeNt(
        wcId,
        'nodeIKernelMsgService/sendMsg',
        [{
            msgId,
            peer: {
                chatType,
                peerUid,
                guildId: peer.guildId ? String(peer.guildId) : ''
            },
            msgElements: [element],
            msgAttributeInfos: new Map()
        }, null],
        { timeoutMs: 20_000 }
    );

    return { ok: true, msgId, cachePath };
}

module.exports = {
    getBridgeState,
    invokeNt,
    md5File,
    normalizeCachePath,
    getRichMediaFilePath,
    buildPttElement,
    sendVoiceMessage
};
