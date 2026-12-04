'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

class FakeClassList {
    constructor() {
        this.values = new Set();
    }

    add(...names) {
        names.forEach(name => this.values.add(name));
    }

    remove(...names) {
        names.forEach(name => this.values.delete(name));
    }

    contains(name) {
        return this.values.has(name);
    }

    toggle(name, force) {
        const next = force === undefined ? !this.values.has(name) : Boolean(force);
        if (next) {
            this.values.add(name);
        } else {
            this.values.delete(name);
        }
        return next;
    }
}

class FakeElement {
    constructor(tagName = 'div') {
        this.tagName = tagName.toUpperCase();
        this.classList = new FakeClassList();
        this.children = [];
        this.attributes = new Map();
        this.dataset = {};
        this.textContent = '';
        this.innerHTML = '';
        this.value = '';
    }

    appendChild(child) {
        this.children.push(child);
        return child;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name);
    }

    hasAttribute(name) {
        return this.attributes.has(name);
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    toggleAttribute(name, force) {
        const next = force === undefined ? !this.hasAttribute(name) : Boolean(force);
        if (next) {
            this.setAttribute(name, '');
        } else {
            this.removeAttribute(name);
        }
        return next;
    }

    addEventListener() {}

    querySelector() {
        return null;
    }

    querySelectorAll() {
        return [];
    }

    remove() {}
}

const appElement = new FakeElement('div');
const store = {
    state: {
        common_Aio: {
            curAioData: {
                chatType: 1,
                header: { uin: '10001', uid: 'u_10001' }
            }
        }
    }
};
appElement.__vue_app__ = {
    config: {
        globalProperties: {
            $store: store
        }
    }
};

let voiceMode = true;
const voiceInput = new FakeElement('div');
const head = new FakeElement('head');
const body = new FakeElement('body');
const documentElement = new FakeElement('html');

const document = {
    head,
    body,
    documentElement,
    getElementById(id) {
        return id === 'app' ? appElement : null;
    },
    querySelector(selector) {
        if (selector.indexOf('.audio-msg-input') !== -1) {
            return voiceMode ? voiceInput : null;
        }
        return null;
    },
    querySelectorAll() {
        return [];
    },
    createElement(tagName) {
        return new FakeElement(tagName);
    },
    addEventListener() {}
};

const listeners = new Map();
const window = {
    location: { hash: '#/main/message' },
    app: undefined,
    document,
    addEventListener(type, listener) {
        if (!listeners.has(type)) {
            listeners.set(type, []);
        }
        listeners.get(type).push(listener);
    },
    dispatch(type, event) {
        for (const listener of listeners.get(type) || []) {
            listener(event);
        }
    }
};

const calls = [];
window.kotodama = {
    resolveDroppedFiles: files => files.map(file => `E:\\audio\\${file.name}`),
    prepare: async filePath => {
        calls.push({ type: 'prepare', filePath });
        return { ok: true, path: 'C:\\temp\\kotodama-out.silk', duration: 2, temporary: true };
    },
    sendVoice: async (peer, filePath, duration) => {
        calls.push({ type: 'sendVoice', peer, filePath, duration });
        return { ok: true };
    },
    cleanup: async filePath => {
        calls.push({ type: 'cleanup', filePath });
        return { ok: true };
    },
    checkFfmpeg: async () => ({ ok: true }),
    getTempDir: async () => 'C:\\temp',
    openTempDir: async () => ''
};

window.RendererEvents = {
    onLogin() {},
    onSettingsWindowCreated() {},
    onSettingsWindowCreatedOnce() {},
    onMessageWindowCreated() {},
    onMessageWindowCreatedOnce() {}
};
window.PluginSettings = {
    renderer: {
        readConfig: (_id, defaults) => ({ ...defaults }),
        writeConfig: () => true,
        registerPluginSettings: async () => {
            throw new Error('settings page is not under test');
        },
        openPath() {},
        openExternal() {}
    }
};

global.window = window;
global.document = document;

require(path.resolve(__dirname, '..', 'renderer', 'index.js'));

function flush(milliseconds = 80) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function makeDropEvent(file) {
    const event = {
        dataTransfer: {
            files: [file],
            getData() {
                return '';
            }
        },
        prevented: false,
        stopped: false,
        preventDefault() {
            event.prevented = true;
        },
        stopPropagation() {
            event.stopped = true;
        }
    };
    return event;
}

async function main() {
    const first = makeDropEvent({ name: 'voice.wav', size: 1, lastModified: 2 });
    window.dispatch('drop', first);
    await flush();

    assert.equal(first.prevented, true);
    assert.equal(first.stopped, true);

    const firstPrepare = calls.find(call => call.type === 'prepare');
    assert.ok(firstPrepare);
    assert.equal(firstPrepare.filePath, 'E:\\audio\\voice.wav');

    const firstSend = calls.find(call => call.type === 'sendVoice');
    assert.ok(firstSend);
    assert.deepEqual(firstSend.peer, { chatType: 1, peerUid: 'u_10001', guildId: '' });
    assert.equal(firstSend.filePath, 'C:\\temp\\kotodama-out.silk');
    assert.equal(firstSend.duration, 2);

    const cleanup = calls.find(call => call.type === 'cleanup');
    assert.ok(cleanup);
    assert.equal(cleanup.filePath, 'C:\\temp\\kotodama-out.silk');

    store.state.common_Aio.curAioData = {
        chatType: 2,
        header: { uin: '20002', uid: 'u_group' }
    };
    const second = makeDropEvent({ name: 'group.wav', size: 3, lastModified: 4 });
    window.dispatch('drop', second);
    await flush();

    const sends = calls.filter(call => call.type === 'sendVoice');
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[1].peer, { chatType: 2, peerUid: '20002', guildId: '' });

    voiceMode = false;
    const preparesBefore = calls.filter(call => call.type === 'prepare').length;
    const third = makeDropEvent({ name: 'plain.wav', size: 5, lastModified: 6 });
    window.dispatch('drop', third);
    await flush();

    assert.equal(third.prevented, false);
    assert.equal(calls.filter(call => call.type === 'prepare').length, preparesBefore);

    console.log('PASS: renderer detects the current chat and only intercepts voice-mode drops');
    process.exit(0);
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
