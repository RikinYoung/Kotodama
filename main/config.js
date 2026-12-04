'use strict';

const os = require('node:os');
const path = require('node:path');

/** The namespace used by QwQNT and by qwqnt-hako for this plugin. */
const PLUGIN_ID = 'qwqnt-kotodama';

/** Default configuration, also used as the template for a fresh config file. */
const DEFAULT_CONFIG = Object.freeze({
    /** ffmpeg executable. A bare name is resolved through PATH. */
    ffmpegPath: 'ffmpeg',
    /** ffprobe executable. A bare name is resolved through PATH. */
    ffprobePath: 'ffprobe',
    /** Sample rate used for PCM conversion and SILK encoding. */
    sampleRate: 24000,
    /** Directory for intermediate pcm/silk files. Empty means the QwQNT data directory. */
    tempDir: '',
    /** Show a toast when converting or sending fails. */
    notifyOnError: true,
    /** Keep intermediate files after sending. Intended for debugging only. */
    keepTempFiles: false
});

/** Sample rates accepted by the SILK encoder. */
const SILK_SAMPLE_RATES = Object.freeze([8000, 12000, 16000, 24000, 32000, 44100, 48000]);

/**
 * Expand a leading `~` and normalise a user supplied path.
 *
 * @param {String} value Path from the configuration file.
 * @returns {String} Absolute path.
 */
function expandPath(value) {
    let result = value;
    if (result === '~') {
        result = os.homedir();
    } else if (result.startsWith('~/') || result.startsWith('~\\')) {
        result = path.join(os.homedir(), result.slice(2));
    }
    return path.resolve(result);
}

/**
 * Coerce a value read from disk into the shape this plugin expects.
 *
 * @param {unknown} input Raw configuration object.
 * @returns {typeof DEFAULT_CONFIG} Normalised configuration.
 */
function normalizeConfig(input) {
    const value = input && typeof input === 'object' ? input : {};
    const sampleRate = Number(value.sampleRate);
    return {
        ffmpegPath: typeof value.ffmpegPath === 'string' && value.ffmpegPath.trim()
            ? value.ffmpegPath.trim()
            : DEFAULT_CONFIG.ffmpegPath,
        ffprobePath: typeof value.ffprobePath === 'string' && value.ffprobePath.trim()
            ? value.ffprobePath.trim()
            : DEFAULT_CONFIG.ffprobePath,
        sampleRate: SILK_SAMPLE_RATES.includes(sampleRate) ? sampleRate : DEFAULT_CONFIG.sampleRate,
        tempDir: typeof value.tempDir === 'string' ? value.tempDir.trim() : '',
        notifyOnError: value.notifyOnError !== false,
        keepTempFiles: value.keepTempFiles === true
    };
}

/**
 * Read the configuration through qwqnt-hako.
 *
 * qwqnt-hako installs `globalThis.PluginSettings.main` in the main process.
 * The dependency is loaded before dependants by QwQNT, but reading lazily keeps
 * this module safe if it is imported early or if hako is temporarily missing.
 *
 * @returns {typeof DEFAULT_CONFIG} Current configuration.
 */
function readConfig() {
    try {
        const api = globalThis.PluginSettings && globalThis.PluginSettings.main;
        if (api && typeof api.readConfig === 'function') {
            return normalizeConfig(api.readConfig(PLUGIN_ID, DEFAULT_CONFIG));
        }
    } catch (error) {
        console.warn('[Kotodama] Failed to read config, using defaults:', error);
    }
    return normalizeConfig(DEFAULT_CONFIG);
}

/**
 * Resolve the directory used for intermediate files.
 *
 * @param {typeof DEFAULT_CONFIG} config Current configuration.
 * @returns {String} Absolute directory path.
 */
function resolveTempDir(config) {
    if (config.tempDir) {
        return expandPath(config.tempDir);
    }
    const dataPath = globalThis.qwqnt
        && globalThis.qwqnt.framework
        && globalThis.qwqnt.framework.paths
        && globalThis.qwqnt.framework.paths.data;
    const base = typeof dataPath === 'string' && dataPath ? dataPath : os.tmpdir();
    return path.join(base, PLUGIN_ID, 'temp');
}

module.exports = {
    PLUGIN_ID,
    DEFAULT_CONFIG,
    SILK_SAMPLE_RATES,
    normalizeConfig,
    readConfig,
    resolveTempDir
};
