'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { ipcMain, webContents } = electron;

const fsp = fs.promises;
const REQUEST_PREFIX = 'RM_IPCFROM_RENDERER';
const REPLY_PREFIX = 'RM_IPCFROM_MAIN';

/** Fallback waveform shown when the caller does not provide amplitudes. */
const DEFAULT_WAVE_AMPLITUDES = [0, 18, 9, 23, 16, 17, 16, 15, 44, 17, 24, 20, 14, 15, 17];

/**
 * Serialise a value for diagnostics, keeping Maps and BigInts readable.
 *
 * @param {any} value Value to serialise.
 * @returns {String} JSON text or a string fallback.
 */
function stringifySafe(value) {
    try {
        return JSON.stringify(value, (_key, item) => {
            if (item instanceof Map) {
                return Object.fromEntries(item);
            }
            if (typeof item === 'bigint') {
                return item.toString();
            }
            return item;
        });
    } catch {
        return String(value);
    }
}

/**
 * Whether a native response describes a failure.
 *
 * @param {any} value Native response meta or result payload.
 * @returns {Boolean} True when the call failed.
 */
function isNativeFailure(value) {
    if (!value || typeof value !== 'object' || value instanceof Map || value instanceof Uint8Array) {
        return false;
    }
    if (value.promiseStatue === 'fail' || value.promiseStatus === 'fail') {
        return true;
    }
    if (value.result === false) {
        return true;
    }
    return [value.result, value.retCode, value.errCode].some(code => {
        if (typeof code === 'number') {
            return Number.isFinite(code) && code < 0;
        }
        return typeof code === 'string' && /^-\d+$/.test(code.trim());
    });
}

/**
 * Build a readable error message from a failed native response.
 *
 * @param {any} info Response meta.
 * @param {any} result Response payload.
 * @returns {String} Short description.
 */
function describeNativeFailure(info, result) {
    const parts = [];
    if (info && (isNativeFailure(info) || info.errMsg || info.errorMsg || info.msg)) {
        parts.push(stringifySafe(info));
    }
    if (result !== undefined && result !== null) {
        parts.push(stringifySafe(result));
    }
    return (parts.join(' ') || '未知错误').slice(0, 500);
}

/**
 * Unwrap common native result envelopes.
 *
 * @param {any} value Native result.
 * @returns {any} Inner value when present.
 */
function unwrapNativeValue(value) {
    if (!value || typeof value !== 'object' || value instanceof Map || value instanceof Uint8Array) {
        return value;
    }
    for (const key of ['result', 'data', 'value', 'id']) {
        const item = value[key];
        if (item === undefined || item === null) {
            continue;
        }
        if (typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 0) {
            continue;
        }
        return item;
    }
    return value;
}

/**
 * Describe the native IPC bridge for diagnostics.
 *
 * @param {Number} wcId WebContents id.
 * @returns {Object} Bridge state.
 */
function getBridgeState(wcId) {
    const pttBaseDirs = findPttBaseDirs();
    return {
        webContentsId: wcId,
        requestListeners: ipcMain.listenerCount(`${REQUEST_PREFIX}${wcId}`),
        oldIpcUpListeners: ipcMain.listenerCount(`IPC_UP_${wcId}`),
        ipcInterceptor: Boolean(globalThis.IpcInterceptor),
        pttBaseDir: pttBaseDirs[0] || ''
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
    const hasInterceptor = Boolean(globalThis.IpcInterceptor);
    if (!wc || wc.isDestroyed()) {
        return Promise.reject(new Error(`原生 IPC 不可用：找不到 webContents ${wcId}`));
    }
    if (!listeners.length) {
        return Promise.reject(new Error(
            `原生 IPC 不可用：${REQUEST_PREFIX}${wcId} 没有监听器（interceptor=${hasInterceptor}）`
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
            if (isNativeFailure(info) || isNativeFailure(result)) {
                finish(reject, new Error(`${cmdName} 调用失败：${describeNativeFailure(info, result)}`));
            } else {
                finish(resolve, result);
            }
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
    const value = unwrapNativeValue(result);
    if (typeof value === 'string') {
        return value;
    }
    if (value && typeof value === 'object') {
        for (const key of ['filePath', 'path', 'file_path', 'newPath']) {
            if (typeof value[key] === 'string' && value[key]) {
                return value[key];
            }
        }
    }
    return '';
}

/**
 * Allocate a path in QQ's rich-media cache.
 *
 * This is only used as a fallback when the native Ptt cache directory cannot be
 * located. Current QQ accepts the Ptt cache path directly; the native helper
 * may return an empty value or not reply on some builds.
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
                fileName: `${fileMd5}.amr`,
                elementType: 4,
                elementSubType: 0,
                thumbSize: 0,
                needCreate: true,
                downloadType: 1,
                file_uuid: ''
            }
        }, null],
        { timeoutMs: 5000 }
    );
    return normalizeCachePath(result);
}

/**
 * Normalise a directory path, returning an empty string when unusable.
 *
 * @param {any} value Candidate directory.
 * @returns {String} Absolute directory path.
 */
function normalizeAbsoluteDirectory(value) {
    if (typeof value !== 'string') {
        return '';
    }
    const directory = value.trim();
    if (!directory || !path.isAbsolute(directory)) {
        return '';
    }
    let normalized = path.normalize(directory);
    const rootLength = path.parse(normalized).root.length;
    while (normalized.length > rootLength && normalized.endsWith(path.sep)) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

/**
 * Ask QQ's wrapper where the user data root lives.
 *
 * @returns {String} Data root, or an empty string.
 */
function getWrapperDataRoot() {
    try {
        let wrapper = null;
        for (const id of Object.keys(require.cache)) {
            const cached = require.cache[id];
            if (cached && cached.exports && cached.exports.NodeQQNTWrapperUtil
                && id.toLowerCase().endsWith('wrapper.node')) {
                wrapper = cached.exports;
                break;
            }
        }
        if (!wrapper) {
            const resourcesPath = normalizeAbsoluteDirectory(process.resourcesPath);
            if (!resourcesPath) {
                return '';
            }
            const wrapperPath = path.join(resourcesPath, 'app', 'wrapper.node');
            if (!fs.existsSync(wrapperPath)) {
                return '';
            }
            wrapper = require(wrapperPath);
        }
        const root = wrapper
            && wrapper.NodeQQNTWrapperUtil
            && typeof wrapper.NodeQQNTWrapperUtil.getNTUserDataInfoConfig === 'function'
            ? wrapper.NodeQQNTWrapperUtil.getNTUserDataInfoConfig()
            : '';
        return normalizeAbsoluteDirectory(root);
    } catch {
        return '';
    }
}

/**
 * Candidate roots that may contain `nt_qq/nt_data/Ptt`.
 *
 * @param {Object} [options] Test overrides.
 * @param {Array<String>} [options.roots] Explicit roots.
 * @param {String} [options.qqDataRoot] Explicit QQ data root.
 * @param {String} [options.documentsPath] Explicit Documents folder.
 * @param {String} [options.homeDirectory] Explicit home folder.
 * @param {String} [options.userProfile] Explicit USERPROFILE.
 * @returns {Array<String>} Deduplicated roots.
 */
function getDataRootCandidates(options = {}) {
    const roots = [];
    const seen = new Set();
    const push = value => {
        const directory = normalizeAbsoluteDirectory(value);
        if (!directory) {
            return;
        }
        const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        roots.push(directory);
    };

    if (Array.isArray(options.roots)) {
        options.roots.forEach(push);
        return roots;
    }

    if (options.qqDataRoot !== undefined) {
        push(options.qqDataRoot);
    } else {
        push(getWrapperDataRoot());
    }

    let documentsPath = options.documentsPath;
    if (!documentsPath && electron.app && typeof electron.app.getPath === 'function') {
        try {
            documentsPath = electron.app.getPath('documents');
        } catch {
            documentsPath = '';
        }
    }
    const homeDirectory = options.homeDirectory !== undefined ? options.homeDirectory : os.homedir();
    const userProfile = options.userProfile !== undefined ? options.userProfile : (process.env.USERPROFILE || '');
    const documentDirs = [
        documentsPath,
        homeDirectory ? path.join(homeDirectory, 'Documents') : '',
        userProfile ? path.join(userProfile, 'Documents') : ''
    ];
    for (const directory of documentDirs) {
        push(directory);
        if (directory) {
            push(path.join(directory, 'Tencent Files'));
        }
    }
    return roots;
}

/**
 * `YYYY-MM` folder used by QQ under the Ptt cache.
 *
 * @param {Date} [date] Date to format.
 * @returns {String} Month folder.
 */
function formatPttMonth(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
}

/**
 * Find the directory that stores QQ's original PTT files.
 *
 * Layout on Windows is `<data root>/<uin>/nt_qq/nt_data/Ptt/YYYY-MM/Ori`.
 * The data root can be the parent directory or the account directory itself.
 *
 * @param {Object} [options] Test overrides passed to getDataRootCandidates.
 * @returns {Array<String>} PTT base directories, most recently active first.
 */
function findPttBaseDirs(options = {}) {
    const roots = getDataRootCandidates(options);
    const found = new Map();
    const consider = pttDir => {
        const normalized = normalizeAbsoluteDirectory(pttDir);
        if (!normalized) {
            return;
        }
        const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
        if (found.has(key)) {
            return;
        }
        try {
            if (!fs.statSync(normalized).isDirectory()) {
                return;
            }
        } catch {
            return;
        }
        let newest = 0;
        for (const candidate of [
            normalized,
            path.join(normalized, formatPttMonth()),
            path.join(normalized, formatPttMonth(), 'Ori')
        ]) {
            try {
                newest = Math.max(newest, fs.statSync(candidate).mtimeMs);
            } catch {
                // Missing month directories are fine.
            }
        }
        found.set(key, { pttBaseDir: normalized, newest });
    };

    for (const root of roots) {
        consider(path.join(root, 'nt_qq', 'nt_data', 'Ptt'));
        let entries = [];
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            consider(path.join(root, entry.name, 'nt_qq', 'nt_data', 'Ptt'));
        }
    }

    return Array.from(found.values())
        .sort((left, right) => right.newest - left.newest)
        .map(item => item.pttBaseDir);
}

/**
 * Prepare QQ's original PTT cache file for a SILK payload.
 *
 * QQ reads outbound PTT files from its own cache; passing an arbitrary temp
 * path to sendMsg is unreliable on current builds. The cache file is named
 * `<md5>.amr` even though it contains Tencent SILK data.
 *
 * @param {String} silkPath Source SILK file.
 * @param {String} fileMd5 Content MD5.
 * @param {Number} fileSize Source size.
 * @param {Object} [options] Test overrides for findPttBaseDirs.
 * @returns {Promise<{ fileName: String, filePath: String } | null>} Cache file info.
 */
async function prepareNativePttFile(silkPath, fileMd5, fileSize, options = {}) {
    const [pttBaseDir] = findPttBaseDirs(options);
    if (!pttBaseDir) {
        return null;
    }
    const oriDir = path.join(pttBaseDir, formatPttMonth(), 'Ori');
    await fsp.mkdir(oriDir, { recursive: true });
    const fileName = `${fileMd5}.amr`;
    const destination = path.join(oriDir, fileName);
    if (path.resolve(destination) !== path.resolve(silkPath)) {
        let sameSize = false;
        try {
            sameSize = (await fsp.stat(destination)).size === fileSize;
        } catch {
            sameSize = false;
        }
        if (!sameSize) {
            await fsp.copyFile(silkPath, destination);
        }
    }
    return { fileName, filePath: destination };
}

/**
 * Build the ptt element for a SILK file.
 *
 * Current QQ's native struct conversion expects the full PTT field set; missing
 * nested fields can throw "Cannot convert undefined or null to object" inside
 * nodeIKernelMsgService/sendMsg.
 *
 * @param {Object} details Details.
 * @param {String} details.fileMd5 File MD5.
 * @param {String} details.filePath Path QQ should read.
 * @param {String} [details.fileName] File name shown in the element.
 * @param {Number | String} details.fileSize File size.
 * @param {Number} details.duration Duration in seconds.
 * @param {Array<Number>} [details.waveAmplitudes] Waveform samples.
 * @returns {Object} Native message element.
 */
function buildPttElement({ fileMd5, filePath, fileName, fileSize, duration, waveAmplitudes }) {
    const amplitudes = Array.isArray(waveAmplitudes) && waveAmplitudes.length
        ? waveAmplitudes.slice(0, 32)
        : DEFAULT_WAVE_AMPLITUDES;
    return {
        elementId: '',
        elementType: 4,
        extBufForUI: '0x',
        pttElement: {
            fileName: fileName || `${fileMd5}.amr`,
            filePath,
            md5HexStr: fileMd5,
            fileSize: String(fileSize),
            duration: Math.max(1, Math.round(Number(duration) || 1)),
            formatType: 1,
            voiceType: 1,
            voiceChangeType: 0,
            canConvert2Text: true,
            waveAmplitudes: amplitudes,
            waveform: '',
            text: '',
            fileUuid: '',
            fileId: '',
            translateStatus: 0,
            transferStatus: 0,
            progress: 0,
            playState: 1,
            autoConvertText: 0,
            pttFlag: 0,
            fileSubId: '',
            fileBizId: null,
            import_rich_media_context: '',
            storeID: 0,
            storeId: '0',
            otherBusinessInfo: {
                aiVoiceInfo: 0,
                aiVoiceType: 0
            },
            isAIVoiceType: 0,
            isInApplicationPath: null,
            invalidState: 0
        }
    };
}

/**
 * Ask QQ for a message attribute id.
 *
 * @param {Number} wcId WebContents id.
 * @param {Number} chatType Chat type.
 * @returns {Promise<Map>} Message attribute map, empty on failure.
 */
async function buildMsgAttributeInfos(wcId, chatType) {
    try {
        const serverTimeResult = await invokeNt(
            wcId,
            'nodeIKernelMSFService/getServerTime',
            [],
            { timeoutMs: 4000 }
        );
        const serverTime = unwrapNativeValue(serverTimeResult);
        const uniqueIdResult = await invokeNt(
            wcId,
            'nodeIKernelMsgService/generateMsgUniqueId',
            [chatType, serverTime],
            { timeoutMs: 4000 }
        );
        const attrId = unwrapNativeValue(uniqueIdResult);
        if (attrId === undefined || attrId === null || attrId === '') {
            return new Map();
        }
        if (typeof attrId === 'object') {
            return new Map();
        }
        const attributes = new Map();
        attributes.set(0, {
            attrType: 0,
            attrId,
            vasMsgInfo: {
                msgNamePlateInfo: {},
                bubbleInfo: {},
                avatarPendantInfo: {},
                vasFont: {},
                iceBreakInfo: {}
            }
        });
        return attributes;
    } catch (error) {
        console.warn('[Kotodama] 生成消息属性失败，使用空属性:', error.message);
        return new Map();
    }
}

/**
 * Send a prepared SILK file as a voice message.
 *
 * @param {Number} wcId WebContents id.
 * @param {Object} options Options.
 * @param {{ chatType: Number, peerUid: String, guildId?: String }} options.peer Chat peer.
 * @param {String} options.filePath SILK file.
 * @param {Number} options.duration Duration in seconds.
 * @param {Array<Number>} [options.waveAmplitudes] Waveform samples.
 * @returns {Promise<{ ok: Boolean, msgId: String, cachePath: String, shape: String }>} Result.
 */
async function sendVoiceMessage(wcId, { peer, filePath, duration, waveAmplitudes }) {
    if (!peer || typeof peer !== 'object') {
        throw new Error('无效的聊天对象');
    }
    const chatType = Number(peer.chatType);
    const peerUid = peer.peerUid ? String(peer.peerUid) : '';
    if ((chatType !== 1 && chatType !== 2 && chatType !== 100) || !peerUid) {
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

    let cachedFile = null;
    try {
        cachedFile = await prepareNativePttFile(filePath, fileMd5, stat.size);
    } catch (error) {
        console.warn('[Kotodama] 写入 QQ 语音缓存失败:', error.message);
    }
    if (!cachedFile) {
        try {
            const cachePath = await getRichMediaFilePath(wcId, fileMd5);
            if (cachePath) {
                const targetName = path.extname(cachePath) ? path.basename(cachePath) : `${fileMd5}.amr`;
                const destination = path.extname(cachePath) ? cachePath : `${cachePath}.amr`;
                if (path.resolve(destination) !== path.resolve(filePath)) {
                    await fsp.mkdir(path.dirname(destination), { recursive: true });
                    await fsp.copyFile(filePath, destination);
                }
                cachedFile = { fileName: targetName, filePath: destination };
            }
        } catch (error) {
            console.warn('[Kotodama] 分配语音缓存路径失败，改用源文件路径:', error.message);
        }
    }
    if (!cachedFile) {
        console.warn('[Kotodama] 未找到 QQ 语音缓存目录，尝试直接使用源文件路径:', filePath);
        cachedFile = {
            fileName: `${fileMd5}.amr`,
            filePath
        };
    }

    const element = buildPttElement({
        fileMd5,
        filePath: cachedFile.filePath,
        fileName: cachedFile.fileName,
        fileSize: stat.size,
        duration,
        waveAmplitudes
    });
    const peerPayload = {
        chatType,
        peerUid,
        guildId: peer.guildId ? String(peer.guildId) : ''
    };
    const msgAttributeInfos = await buildMsgAttributeInfos(wcId, chatType);

    // Current QQ accepts the object form (used by the other QwQNT plugins);
    // newer builds also accept the positional four-argument form as a fallback.
    const attempts = [
        {
            name: 'object',
            payload: [{
                msgId: '0',
                peer: peerPayload,
                msgElements: [element],
                msgAttributeInfos
            }, null]
        },
        {
            name: 'array',
            payload: ['0', peerPayload, [element], msgAttributeInfos]
        }
    ];

    let lastError = null;
    for (const attempt of attempts) {
        try {
            const result = await invokeNt(
                wcId,
                'nodeIKernelMsgService/sendMsg',
                attempt.payload,
                { timeoutMs: 12_000 }
            );
            if (isNativeFailure(result)) {
                throw new Error(`原生返回失败：${describeNativeFailure(null, result)}`);
            }
            return {
                ok: true,
                msgId: '0',
                cachePath: cachedFile.filePath,
                shape: attempt.name
            };
        } catch (error) {
            lastError = error;
            console.warn(`[Kotodama] sendMsg（${attempt.name}）失败:`, error.message);
        }
    }

    throw new Error(`发送语音消息失败：${lastError ? lastError.message : '未知错误'}`);
}

module.exports = {
    getBridgeState,
    invokeNt,
    md5File,
    normalizeCachePath,
    getRichMediaFilePath,
    findPttBaseDirs,
    formatPttMonth,
    prepareNativePttFile,
    buildPttElement,
    buildMsgAttributeInfos,
    sendVoiceMessage,
    isNativeFailure,
    unwrapNativeValue
};
