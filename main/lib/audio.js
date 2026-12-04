'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Worker } = require('node:worker_threads');

const fsp = fs.promises;
const execFileAsync = promisify(execFile);

/** Tencent SILK v3 files start with `\x02#!SILK`. */
const SILK_MAGIC = Buffer.from([0x02, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b]);

/**
 * Turn an error thrown by child_process into a readable one-line message.
 *
 * @param {Error & { stderr?: Buffer | String, code?: String }} error Process error.
 * @returns {String} Detail for logs and toasts.
 */
function describeProcessError(error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : '';
    if (stderr) {
        return stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
    }
    if (error && error.code === 'ENOENT') {
        return '找不到可执行文件，请检查路径或环境变量';
    }
    return (error && error.message) || String(error);
}

/**
 * Check whether a file starts with the Tencent SILK header.
 *
 * @param {String} filePath File to inspect.
 * @returns {Promise<Boolean>} Whether the file is a SILK file.
 */
async function isSilkFile(filePath) {
    const handle = await fsp.open(filePath, 'r');
    try {
        const buffer = Buffer.alloc(SILK_MAGIC.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return bytesRead === SILK_MAGIC.length && buffer.equals(SILK_MAGIC);
    } finally {
        await handle.close();
    }
}

/**
 * Count SILK frames to estimate playback duration without loading the wasm
 * decoder. SILK v3 stores 2-byte little-endian frame lengths after a 10-byte
 * header; every frame is 20 ms.
 *
 * @param {Buffer} buffer SILK file contents.
 * @returns {Number} Duration in milliseconds.
 */
function getSilkDurationMs(buffer) {
    const offset = buffer[0] === 0x02 ? 10 : 9;
    let blocks = 0;
    let position = offset;
    while (position + 2 <= buffer.length) {
        const size = buffer.readUInt16LE(position);
        if (size === 0 || size > buffer.length) {
            break;
        }
        // The encoder removes the final padding byte, so the last frame may be
        // one byte shorter than its declared size. Count it anyway.
        blocks += 1;
        position += 2 + size;
    }
    return blocks * 20;
}

/**
 * Read the first audio stream's sample rate and duration.
 *
 * @param {String} filePath Audio file.
 * @param {String} ffprobePath ffprobe executable.
 * @returns {Promise<{ sampleRate: Number, duration: Number | null }>} Probe result.
 */
async function probeAudio(filePath, ffprobePath) {
    const args = [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=sample_rate,duration',
        '-show_entries', 'format=duration',
        '-of', 'json',
        filePath
    ];
    let stdout;
    try {
        ({ stdout } = await execFileAsync(ffprobePath, args, {
            windowsHide: true,
            timeout: 30_000,
            maxBuffer: 4 * 1024 * 1024
        }));
    } catch (error) {
        throw new Error(`ffprobe 执行失败（${ffprobePath}）：${describeProcessError(error)}`);
    }

    let info;
    try {
        info = JSON.parse(stdout || '{}');
    } catch {
        throw new Error('ffprobe 返回了无法解析的输出');
    }

    const stream = Array.isArray(info.streams) ? info.streams[0] : null;
    if (!stream) {
        throw new Error('文件中没有可用的音频轨道');
    }
    const sampleRate = Number(stream.sample_rate);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        throw new Error('无法读取音频采样率');
    }
    const duration = Number(stream.duration ?? (info.format && info.format.duration));
    return {
        sampleRate,
        duration: Number.isFinite(duration) && duration > 0 ? duration : null
    };
}

/**
 * Decode any audio file supported by ffmpeg into mono 16-bit PCM.
 *
 * @param {String} filePath Source audio file.
 * @param {Number} sampleRate Sample rate of the source.
 * @param {String} ffmpegPath ffmpeg executable.
 * @param {String} pcmPath Destination pcm file.
 * @returns {Promise<void>} Resolves when the file has been written.
 */
async function convertToPcm(filePath, sampleRate, ffmpegPath, pcmPath) {
    const args = [
        '-y',
        '-v', 'error',
        '-i', filePath,
        '-vn',
        '-acodec', 'pcm_s16le',
        '-f', 's16le',
        '-ac', '1',
        '-ar', String(sampleRate),
        pcmPath
    ];
    try {
        await execFileAsync(ffmpegPath, args, {
            windowsHide: true,
            timeout: 180_000,
            maxBuffer: 4 * 1024 * 1024
        });
    } catch (error) {
        throw new Error(`ffmpeg 转码失败（${ffmpegPath}）：${describeProcessError(error)}`);
    }
}

/**
 * Encode PCM to SILK in a worker thread so the main process stays responsive.
 *
 * @param {Buffer} pcmBuffer Mono s16le PCM data.
 * @param {Number} sampleRate PCM sample rate.
 * @param {String} workerPath Absolute path to the encoder worker.
 * @returns {Promise<{ data: Uint8Array, duration: Number }>} Encoded SILK and duration in ms.
 */
function encodeSilk(pcmBuffer, sampleRate, workerPath) {
    return new Promise((resolve, reject) => {
        let worker;
        try {
            worker = new Worker(workerPath, {
                workerData: { pcm: pcmBuffer, sampleRate }
            });
        } catch (error) {
            reject(new Error(`无法启动 SILK 编码线程：${error.message}`));
            return;
        }

        let settled = false;
        const finish = (callback, value) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            worker.terminate().catch(() => {});
            callback(value);
        };
        const timer = setTimeout(() => {
            finish(reject, new Error('SILK 编码超时'));
        }, 180_000);

        worker.once('message', message => {
            if (message && message.error) {
                finish(reject, new Error(message.error));
            } else if (message && message.data) {
                finish(resolve, message);
            } else {
                finish(reject, new Error('SILK 编码未返回数据'));
            }
        });
        worker.once('error', error => {
            finish(reject, new Error(`SILK 编码线程出错：${error.message}`));
        });
        worker.once('exit', code => {
            if (!settled && code !== 0) {
                finish(reject, new Error(`SILK 编码线程异常退出（${code}）`));
            }
        });
    });
}

/**
 * Convert a duration in milliseconds to the integer seconds QQ displays.
 *
 * @param {Number} milliseconds Duration in milliseconds.
 * @param {Number} fileSize File size used as a fallback estimate.
 * @returns {Number} Positive integer number of seconds.
 */
function toDurationSeconds(milliseconds, fileSize) {
    const seconds = Number(milliseconds) / 1000;
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.max(1, Math.round(seconds));
    }
    return Math.max(1, Math.round(fileSize / 1024 / 3));
}

/**
 * Prepare a dropped file for sending.
 *
 * SILK files are returned as-is. Every other format goes through
 * ffprobe -> ffmpeg (pcm_s16le, mono) -> silk-wasm, and the resulting SILK file
 * is written to the temporary directory.
 *
 * @param {String} filePath Dropped file.
 * @param {Object} options Conversion options.
 * @param {String} options.ffmpegPath ffmpeg executable.
 * @param {String} options.ffprobePath ffprobe executable.
 * @param {Number} options.sampleRate Target sample rate for PCM and SILK.
 * @param {String} options.tempDir Directory for intermediate files.
 * @param {String} options.workerPath Absolute path to the encoder worker.
 * @returns {Promise<{ path: String, duration: Number, temporary: Boolean }>} Prepared file.
 */
async function prepareAudio(filePath, options) {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
        throw new Error('拖入的项目不是文件');
    }
    if (stat.size === 0) {
        throw new Error('文件为空');
    }

    if (await isSilkFile(filePath)) {
        const buffer = await fsp.readFile(filePath);
        return {
            path: filePath,
            duration: toDurationSeconds(getSilkDurationMs(buffer), stat.size),
            temporary: false
        };
    }

    const { sampleRate: sourceSampleRate } = await probeAudio(filePath, options.ffprobePath);
    const sampleRate = Number(options.sampleRate) || sourceSampleRate || 24000;
    await fsp.mkdir(options.tempDir, { recursive: true });

    const id = crypto.randomUUID();
    const pcmPath = path.join(options.tempDir, `kotodama-${id}.pcm`);
    const silkPath = path.join(options.tempDir, `kotodama-${id}.silk`);

    try {
        await convertToPcm(filePath, sampleRate, options.ffmpegPath, pcmPath);
        const pcm = await fsp.readFile(pcmPath);
        if (pcm.length === 0) {
            throw new Error('转码后的 PCM 数据为空');
        }
        const encoded = await encodeSilk(pcm, sampleRate, options.workerPath);
        await fsp.writeFile(silkPath, Buffer.from(encoded.data));
        return {
            path: silkPath,
            duration: toDurationSeconds(encoded.duration, stat.size),
            temporary: true
        };
    } catch (error) {
        await fsp.rm(silkPath, { force: true }).catch(() => {});
        throw error;
    } finally {
        await fsp.rm(pcmPath, { force: true }).catch(() => {});
    }
}

module.exports = {
    SILK_MAGIC,
    isSilkFile,
    getSilkDurationMs,
    probeAudio,
    convertToPcm,
    encodeSilk,
    toDurationSeconds,
    prepareAudio
};
