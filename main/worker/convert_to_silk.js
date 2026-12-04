'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { encode } = require('silk-wasm');

/**
 * Encode mono s16le PCM into Tencent SILK.
 *
 * Running the wasm encoder in a worker keeps the QQ main process responsive
 * while longer audio files are converted.
 */
(async () => {
    try {
        const result = await encode(workerData.pcm, workerData.sampleRate);
        parentPort.postMessage({
            data: result.data,
            duration: result.duration
        });
    } catch (error) {
        parentPort.postMessage({
            error: error && error.message ? error.message : String(error)
        });
    }
})();
