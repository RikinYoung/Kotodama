'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { ipcMain, shell } = require('electron');

const { readConfig, resolveTempDir } = require('./config');
const { prepareAudio } = require('./lib/audio');
const { getBridgeState, sendVoiceMessage } = require('./lib/native');

const fsp = fs.promises;
const execFileAsync = promisify(execFile);
const WORKER_PATH = path.join(__dirname, 'worker', 'convert_to_silk.js');

/** Files created by this process. Only these may be deleted through IPC. */
const TEMP_FILES = new Set();

/**
 * Register an IPC handler, replacing a stale one after a plugin reload.
 *
 * @param {String} channel IPC channel.
 * @param {Function} handler Handler.
 */
function register(channel, handler) {
    try {
        ipcMain.removeHandler(channel);
    } catch {
        // No previous handler.
    }
    ipcMain.handle(channel, handler);
}

/**
 * Read the first line of a binary's `--version` output.
 *
 * @param {String} binary Executable path or name.
 * @param {String} flag Version flag.
 * @returns {Promise<String>} Version line.
 */
async function getBinaryVersion(binary, flag) {
    const { stdout, stderr } = await execFileAsync(binary, [flag], {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 1024 * 1024
    });
    return String(stdout || stderr || '').split(/\r?\n/)[0].trim();
}

register('qwqnt-kotodama:get-web-contents-id', event => event.sender.id);

/**
 * Convert a dropped file into a SILK file ready to be sent.
 *
 * The renderer receives only the resulting path, duration and a flag telling it
 * whether the path is temporary and has to be cleaned up after sending.
 */
register('qwqnt-kotodama:prepare', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath) {
        return { ok: false, error: '无效的文件路径' };
    }
    try {
        const config = readConfig();
        const result = await prepareAudio(filePath, {
            ffmpegPath: config.ffmpegPath,
            ffprobePath: config.ffprobePath,
            sampleRate: config.sampleRate,
            tempDir: resolveTempDir(config),
            workerPath: WORKER_PATH
        });
        if (result.temporary) {
            TEMP_FILES.add(result.path);
        }
        return { ok: true, ...result };
    } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) };
    }
});

register('qwqnt-kotodama:cleanup', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !TEMP_FILES.has(filePath)) {
        return { ok: true };
    }
    const config = readConfig();
    if (config.keepTempFiles) {
        return { ok: true, kept: true };
    }
    TEMP_FILES.delete(filePath);
    await fsp.rm(filePath, { force: true }).catch(() => {});
    return { ok: true };
});

/**
 * Send a prepared SILK file as a voice message through QQ's native bridge.
 */
register('qwqnt-kotodama:send-voice', async (event, peer, filePath, duration) => {
    try {
        return await sendVoiceMessage(event.sender.id, { peer, filePath, duration });
    } catch (error) {
        console.error('[Kotodama] 发送语音失败:', error);
        console.warn('[Kotodama] 原生桥状态:', getBridgeState(event.sender.id));
        return {
            ok: false,
            error: error && error.message ? error.message : String(error),
            bridge: getBridgeState(event.sender.id)
        };
    }
});

/**
 * Diagnostic endpoint used from the renderer console when native calls fail.
 */
register('qwqnt-kotodama:debug-native', event => getBridgeState(event.sender.id));

register('qwqnt-kotodama:get-temp-dir', () => resolveTempDir(readConfig()));

register('qwqnt-kotodama:open-temp-dir', async () => {
    const directory = resolveTempDir(readConfig());
    try {
        await fsp.mkdir(directory, { recursive: true });
        const error = await shell.openPath(directory);
        return error || '';
    } catch (error) {
        return error && error.message ? error.message : String(error);
    }
});

register('qwqnt-kotodama:check-ffmpeg', async () => {
    const config = readConfig();
    const result = { ok: true, ffmpeg: '', ffprobe: '' };
    try {
        result.ffmpeg = await getBinaryVersion(config.ffmpegPath, '-version');
    } catch (error) {
        result.ok = false;
        result.error = `无法运行 ffmpeg（${config.ffmpegPath}）：${error.message}`;
        return result;
    }
    try {
        result.ffprobe = await getBinaryVersion(config.ffprobePath, '-version');
    } catch (error) {
        result.ok = false;
        result.error = `无法运行 ffprobe（${config.ffprobePath}）：${error.message}`;
        return result;
    }
    return result;
});

console.log('[Kotodama] main process ready');
