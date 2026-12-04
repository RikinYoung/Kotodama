'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    prepareAudio,
    isSilkFile,
    getSilkDurationMs
} = require('../main/lib/audio');

const ROOT = path.resolve(__dirname, '..');
const WORKER = path.join(ROOT, 'main', 'worker', 'convert_to_silk.js');

function ffmpegAvailable() {
    try {
        require('node:child_process').execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotodama-test-'));
    process.on('exit', () => {
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
            // Best effort.
        }
    });
    const sources = path.join(tempDir, 'sources');
    fs.mkdirSync(sources, { recursive: true });

    if (!ffmpegAvailable()) {
        console.log('SKIP: ffmpeg is not available on PATH');
        return;
    }

    const wav = path.join(sources, 'tone.wav');
    const mp3 = path.join(sources, 'tone.mp3');
    const { execFileSync } = require('node:child_process');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-ar', '44100', '-ac', '1', wav]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', wav, '-codec:a', 'libmp3lame', '-q:a', '4', mp3]);

    const options = {
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        sampleRate: 24000,
        tempDir: path.join(tempDir, 'work'),
        workerPath: WORKER
    };

    const wavResult = await prepareAudio(wav, options);
    assert.equal(wavResult.temporary, true);
    assert.ok(fs.existsSync(wavResult.path));
    assert.equal(await isSilkFile(wavResult.path), true);
    assert.equal(wavResult.duration, 2);

    const silkBuffer = fs.readFileSync(wavResult.path);
    assert.equal(getSilkDurationMs(silkBuffer), 1500);

    const mp3Result = await prepareAudio(mp3, options);
    assert.equal(mp3Result.temporary, true);
    assert.equal(await isSilkFile(mp3Result.path), true);

    const directSilk = await prepareAudio(wavResult.path, options);
    assert.equal(directSilk.temporary, false);
    assert.equal(directSilk.path, wavResult.path);
    assert.equal(directSilk.duration, 2);

    const text = path.join(sources, 'note.txt');
    fs.writeFileSync(text, 'not audio');
    await assert.rejects(() => prepareAudio(text, options), /ffprobe|音频/);

    console.log('PASS: wav, mp3 and direct SILK inputs all prepare correctly');
    console.log(`temp: ${tempDir}`);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
