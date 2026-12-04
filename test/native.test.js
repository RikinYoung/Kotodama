'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const WC_ID = 42;
const requests = [];
let replyHandler = null;

const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotodama-native-'));
const cachePath = path.join(cacheDir, 'voice-cache.silk');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotodama-native-src-'));
const silkPath = path.join(tempDir, 'voice.silk');
fs.writeFileSync(silkPath, Buffer.from([0x02, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b, 0x5f, 0x56, 0x33]));

function nativeListener(event, meta, body) {
    requests.push({ event, meta, body });
    let result;
    if (body.cmdName === 'nodeIKernelMsgService/getRichMediaFilePathForGuild') {
        result = cachePath;
    } else if (body.cmdName === 'nodeIKernelMsgService/sendMsg') {
        result = { result: 0 };
    } else {
        result = { result: 0 };
    }
    setImmediate(() => {
        if (replyHandler) {
            replyHandler(`RM_IPCFROM_MAIN${WC_ID}`, { callbackId: meta.callbackId }, result);
        }
    });
}

const fakeWebContents = {
    id: WC_ID,
    isDestroyed: () => false,
    send() {}
};

const fakeIpcMain = {
    listeners(channel) {
        return channel === `RM_IPCFROM_RENDERER${WC_ID}` ? [nativeListener] : [];
    },
    listenerCount(channel) {
        return channel === `RM_IPCFROM_RENDERER${WC_ID}` ? 1 : 0;
    }
};

const fakeElectron = {
    ipcMain: fakeIpcMain,
    webContents: {
        fromId(id) {
            return id === WC_ID ? fakeWebContents : null;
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

global.IpcInterceptor = {
    interceptIpcSend(callback) {
        replyHandler = callback;
        return () => {
            if (replyHandler === callback) {
                replyHandler = null;
            }
        };
    }
};

const native = require(path.resolve(__dirname, '..', 'main', 'lib', 'native.js'));

Module._load = originalLoad;

async function main() {
    const result = await native.invokeNt(WC_ID, 'nodeIKernelMsgService/sendNudge', [{ hello: 1 }, null]);
    assert.deepEqual(result, { result: 0 });

    const request = requests.find(item => item.body.cmdName === 'nodeIKernelMsgService/sendNudge');
    assert.ok(request);
    assert.equal(request.meta.eventName, 'ntApi');
    assert.equal(request.meta.peerId, WC_ID);
    assert.equal(request.meta.type, 'request');
    assert.deepEqual(request.body.payload, [{ hello: 1 }, null]);
    assert.equal(request.event.sender, fakeWebContents);

    const md5 = await native.md5File(silkPath);
    assert.match(md5, /^[a-f0-9]{32}$/);

    const sent = await native.sendVoiceMessage(WC_ID, {
        peer: { chatType: 1, peerUid: 'u_example' },
        filePath: silkPath,
        duration: 2
    });
    assert.equal(sent.ok, true);
    assert.match(sent.msgId, /^7\d{18}$/);
    assert.equal(sent.cachePath, cachePath);
    assert.equal(fs.existsSync(cachePath), true);

    const sendRequest = requests.find(item => item.body.cmdName === 'nodeIKernelMsgService/sendMsg');
    assert.ok(sendRequest);
    const message = sendRequest.body.payload[0];
    assert.equal(message.peer.chatType, 1);
    assert.equal(message.peer.peerUid, 'u_example');
    assert.equal(message.msgElements[0].elementType, 4);
    assert.equal(message.msgElements[0].pttElement.filePath, cachePath);
    assert.equal(message.msgElements[0].pttElement.duration, 2);
    assert.equal(message.msgElements[0].pttElement.formatType, 1);
    assert.ok(message.msgAttributeInfos instanceof Map);

    await assert.rejects(
        () => native.invokeNt(999, 'none', [], { timeoutMs: 20 }),
        /原生 IPC 不可用/
    );

    console.log('PASS: main uses the current QQ native IPC bridge and sends a ptt element');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
});
