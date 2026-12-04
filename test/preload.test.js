'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');

class FakeWindow {
    constructor() {
        this.listeners = new Map();
        this.kotodama = null;
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) {
            this.listeners.set(type, []);
        }
        this.listeners.get(type).push(listener);
    }

    dispatch(type, event) {
        for (const listener of this.listeners.get(type) || []) {
            listener(event);
        }
    }
}

class FakeIpcRenderer extends EventEmitter {
    constructor() {
        super();
        this.invocations = [];
    }

    invoke(channel, ...args) {
        this.invocations.push({ channel, args });
        if (channel === 'qwqnt-kotodama:send-voice') {
            return Promise.resolve({ ok: true, msgId: '7123456789012345678' });
        }
        if (channel === 'qwqnt-kotodama:debug-native') {
            return Promise.resolve({ requestListeners: 1, ipcInterceptor: true });
        }
        return Promise.resolve({ ok: true });
    }
}

const fakeWindow = new FakeWindow();
global.window = fakeWindow;

const fakeIpcRenderer = new FakeIpcRenderer();
const fakeElectron = {
    contextBridge: {
        exposeInMainWorld(name, api) {
            fakeWindow[name] = api;
        }
    },
    ipcRenderer: fakeIpcRenderer,
    webUtils: {
        getPathForFile(file) {
            return file.testPath || '';
        }
    }
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (request === 'electron') {
        return fakeElectron;
    }
    return originalLoad.call(this, request, parent, isMain);
};

require(path.resolve(__dirname, '..', 'preload', 'index.js'));

Module._load = originalLoad;

async function main() {
    assert.ok(window.kotodama, 'preload should expose window.kotodama');

    const droppedFile = {
        name: 'voice.wav',
        size: 1,
        lastModified: 2,
        testPath: 'E:\\audio\\voice.wav'
    };
    window.dispatch('drop', {
        dataTransfer: { files: [droppedFile] }
    });

    const paths = window.kotodama.resolveDroppedFiles([{
        name: 'voice.wav',
        size: 1,
        lastModified: 2
    }]);
    assert.deepEqual(paths, ['E:\\audio\\voice.wav']);
    assert.equal(window.kotodama.resolveDroppedFiles([{ name: 'other.wav', size: 3, lastModified: 4 }])[0], null);

    const peer = { chatType: 1, peerUid: 'u_example', guildId: '' };
    const result = await window.kotodama.sendVoice(peer, 'E:\\audio\\voice.silk', 2);
    assert.equal(result.ok, true);

    const sendCall = fakeIpcRenderer.invocations.find(call => call.channel === 'qwqnt-kotodama:send-voice');
    assert.ok(sendCall, 'send-voice should be invoked');
    assert.deepEqual(sendCall.args, [peer, 'E:\\audio\\voice.silk', 2]);

    const debug = await window.kotodama.debugNative();
    assert.equal(debug.ipcInterceptor, true);

    console.log('PASS: preload resolves dropped paths and delegates voice sending to main');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
