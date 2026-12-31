'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const WC_ID = 42;
const requests = [];
let replyHandler = null;
let failNextSendMsg = false;

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kotodama-data-'));
const qqAccountDir = path.join(dataRoot, '1010015337');
const pttBaseDir = path.join(qqAccountDir, 'nt_qq', 'nt_data', 'Ptt');
fs.mkdirSync(pttBaseDir, { recursive: true });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotodama-native-src-'));
const silkPath = path.join(tempDir, 'voice.silk');
fs.writeFileSync(silkPath, Buffer.from([0x02, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b, 0x5f, 0x56, 0x33, 1, 2, 3, 4]));

function nativeListener(event, meta, body) {
    requests.push({ event, meta, body });
    let result;
    if (body.cmdName === 'nodeIKernelMSFService/getServerTime') {
        result = { result: 1700000000 };
    } else if (body.cmdName === 'nodeIKernelMsgService/generateMsgUniqueId') {
        result = { result: 123456 };
    } else if (body.cmdName === 'nodeIKernelMsgService/sendMsg') {
        if (failNextSendMsg) {
            failNextSendMsg = false;
            result = { result: -1, errMsg: 'simulated failure' };
        } else {
            result = { result: 0 };
        }
    } else if (body.cmdName === 'test/fail') {
        result = { result: -1, errMsg: 'nope' };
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
    },
    app: {
        getPath(name) {
            return name === 'documents' ? dataRoot : '';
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

    await assert.rejects(
        () => native.invokeNt(WC_ID, 'test/fail', []),
        /调用失败/
    );

    const md5 = await native.md5File(silkPath);
    assert.match(md5, /^[a-f0-9]{32}$/);

    const baseDirs = native.findPttBaseDirs();
    assert.equal(baseDirs[0], pttBaseDir, 'should find the QQ Ptt cache directory');

    const sent = await native.sendVoiceMessage(WC_ID, {
        peer: { chatType: 1, peerUid: 'u_example' },
        filePath: silkPath,
        duration: 2
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.shape, 'object');
    assert.match(sent.msgId, /^0$/);

    const expectedCachePath = path.join(
        pttBaseDir,
        native.formatPttMonth(),
        'Ori',
        `${md5}.amr`
    );
    assert.equal(sent.cachePath, expectedCachePath);
    assert.equal(fs.existsSync(expectedCachePath), true);
    assert.deepEqual(fs.readFileSync(expectedCachePath), fs.readFileSync(silkPath));

    const sendRequests = requests.filter(item => item.body.cmdName === 'nodeIKernelMsgService/sendMsg');
    const firstSend = sendRequests[0];
    assert.ok(firstSend);
    const message = firstSend.body.payload[0];
    assert.equal(message.msgId, '0');
    assert.equal(message.peer.chatType, 1);
    assert.equal(message.peer.peerUid, 'u_example');
    assert.equal(message.msgElements[0].elementType, 4);
    const ptt = message.msgElements[0].pttElement;
    assert.equal(ptt.fileName, `${md5}.amr`);
    assert.equal(ptt.filePath, expectedCachePath);
    assert.equal(ptt.md5HexStr, md5);
    assert.equal(ptt.fileSize, String(fs.statSync(silkPath).size));
    assert.equal(ptt.duration, 2);
    assert.equal(ptt.formatType, 1);
    assert.equal(ptt.voiceType, 1);
    assert.equal(ptt.storeID, 0);
    assert.deepEqual(ptt.otherBusinessInfo, { aiVoiceInfo: 0, aiVoiceType: 0 });
    assert.equal(Object.prototype.hasOwnProperty.call(ptt, 'isInApplicationPath'), true);
    assert.equal(message.msgAttributeInfos instanceof Map, true);
    assert.equal(message.msgAttributeInfos.get(0).attrId, 123456);

    failNextSendMsg = true;
    const fallback = await native.sendVoiceMessage(WC_ID, {
        peer: { chatType: 2, peerUid: '20002' },
        filePath: silkPath,
        duration: 3
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.shape, 'array');
    const retryRequests = requests.filter(item => item.body.cmdName === 'nodeIKernelMsgService/sendMsg');
    const lastSend = retryRequests[retryRequests.length - 1];
    assert.equal(lastSend.body.payload.length, 4);
    assert.equal(lastSend.body.payload[0], '0');
    assert.equal(lastSend.body.payload[1].chatType, 2);
    assert.equal(lastSend.body.payload[2][0].pttElement.duration, 3);
    assert.equal(lastSend.body.payload[3] instanceof Map, true);

    await assert.rejects(
        () => native.invokeNt(999, 'none', [], { timeoutMs: 20 }),
        /原生 IPC 不可用/
    );

    console.log('PASS: main uses the current QQ native IPC bridge, QQ Ptt cache and sends a full ptt element');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
});
