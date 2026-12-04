'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');

const WEB_CONTENTS_ID = 42;
const CACHE_PATH = 'C:\\cache\\d41d8cd98f00b204e9800998ecf8427e.silk';

/**
 * Minimal window implementation used by the preload drop listener.
 */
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
        this.sent = [];
    }

    invoke(channel) {
        if (channel === 'qwqnt-kotodama:get-web-contents-id') {
            return Promise.resolve(WEB_CONTENTS_ID);
        }
        return Promise.resolve(null);
    }

    send(channel, envelope, args) {
        this.sent.push({ channel, envelope, args });
        const cmdName = args[0];
        const respond = value => {
            setImmediate(() => {
                this.emit(`IPC_DOWN_${WEB_CONTENTS_ID}`, {}, {
                    callbackId: envelope.callbackId
                }, value);
            });
        };
        if (cmdName === 'getFileMd5') {
            respond('d41d8cd98f00b204e9800998ecf8427e');
        } else if (cmdName === 'getFileSize') {
            respond(1234);
        } else if (cmdName === 'nodeIKernelMsgService/getRichMediaFilePathForGuild') {
            respond(CACHE_PATH);
        } else if (cmdName === 'copyFile') {
            respond(true);
        }
    }

    sendSync() {
        return undefined;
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

    const result = await window.kotodama.sendVoice({
        chatType: 1,
        peerUid: 'u_example'
    }, 'E:\\audio\\voice.silk', 2);
    assert.equal(result.ok, true);
    assert.match(result.msgId, /^7\d{18}$/);

    const sendMessage = fakeIpcRenderer.sent.find(item => item.args[0] === 'nodeIKernelMsgService/sendMsg');
    assert.ok(sendMessage, 'sendMsg should be called');
    assert.equal(sendMessage.channel, `IPC_UP_${WEB_CONTENTS_ID}`);
    assert.equal(sendMessage.envelope.eventName, `ns-ntApi-${WEB_CONTENTS_ID}`);
    assert.equal(sendMessage.envelope.type, 'request');

    const payload = sendMessage.args[1];
    assert.equal(payload.msgId, result.msgId);
    assert.deepEqual(payload.peer, {
        chatType: 1,
        peerUid: 'u_example',
        guildId: ''
    });
    assert.ok(payload.msgAttributeInfos instanceof Map);
    assert.equal(payload.msgElements.length, 1);

    const element = payload.msgElements[0];
    assert.equal(element.elementType, 4);
    assert.equal(element.pttElement.filePath, CACHE_PATH);
    assert.equal(element.pttElement.fileSize, 1234);
    assert.equal(element.pttElement.duration, 2);
    assert.equal(element.pttElement.formatType, 1);
    assert.equal(element.pttElement.voiceType, 1);
    assert.ok(Array.isArray(element.pttElement.waveAmplitudes));

    const copy = fakeIpcRenderer.sent.find(item => item.args[0] === 'copyFile');
    assert.ok(copy, 'copyFile should be called');
    assert.deepEqual(copy.args[1], {
        fromPath: 'E:\\audio\\voice.silk',
        toPath: CACHE_PATH
    });

    const invalid = await window.kotodama.sendVoice({ chatType: 3, peerUid: '' }, 'x.silk', 1);
    assert.equal(invalid.ok, false);

    console.log('PASS: preload bridges dropped paths and native voice messages');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
