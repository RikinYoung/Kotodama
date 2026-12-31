(function () {
    'use strict';

    const FALLBACK_PACKAGE_JSON = {
        name: 'qwqnt-kotodama',
        version: '0.2.2',
        qwqnt: {
            name: 'Kotodama',
            icon: './static/icon.svg'
        }
    };
    const PACKAGE_JSON = (function () {
        try {
            if (typeof __self !== 'undefined' && __self && __self.meta && __self.meta.packageJson) {
                return __self.meta.packageJson;
            }
        } catch {
            // Fall back to the bundled metadata.
        }
        return FALLBACK_PACKAGE_JSON;
    })();
    const PLUGIN_ID = PACKAGE_JSON.name || FALLBACK_PACKAGE_JSON.name;
    const NAMESPACE = (function () {
        let selfNamespace = '';
        try {
            if (typeof __self !== 'undefined' && __self && __self.meta && __self.meta.namespace) {
                selfNamespace = String(__self.meta.namespace);
            }
        } catch {
            // Fall back to the package name.
        }

        const plugins = window.qwqnt
            && window.qwqnt.framework
            && window.qwqnt.framework.plugins;
        if (plugins) {
            if (selfNamespace && plugins[selfNamespace]) {
                return selfNamespace;
            }
            for (const key of Object.keys(plugins)) {
                const packageJson = plugins[key]
                    && plugins[key].meta
                    && plugins[key].meta.packageJson;
                if (packageJson && packageJson.name === PLUGIN_ID) {
                    return key;
                }
            }
        }
        return selfNamespace || PLUGIN_ID;
    })();
    const SETTINGS_PACKAGE = { ...PACKAGE_JSON, name: NAMESPACE };
    const DEFAULT_CONFIG = {
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        sampleRate: 24000,
        tempDir: '',
        notifyOnError: true,
        keepTempFiles: false
    };
    const SAMPLE_RATES = [8000, 12000, 16000, 24000, 32000, 44100, 48000];

    let config = { ...DEFAULT_CONFIG };
    let dropBound = false;
    let toastTimer = null;
    let hakoPromise = null;
    let settingsPromise = null;
    let settingsRegistered = false;
    let queue = Promise.resolve();
    let cachedAioStore = null;
    let cachedVuexStore = null;

    boot();

    function boot() {
        injectStyle();
        bindDrop();
        watchVueMounts();

        waitForHako().then(hako => {
            if (!hako) {
                return;
            }
            loadConfig();
            try {
                hako.RendererEvents.onMessageWindowCreated(() => bindDrop());
            } catch (error) {
                console.warn('[Kotodama] 无法监听消息窗口事件:', error);
            }
            try {
                hako.RendererEvents.onSettingsWindowCreated(() => {
                    void ensureSettings();
                });
            } catch (error) {
                console.warn('[Kotodama] 无法监听设置窗口事件:', error);
            }
            probeSettingsWindow();
        });
    }

    /**
     * Wait until qwqnt-hako has installed its renderer globals.
     *
     * @returns {Promise<{ RendererEvents: any, PluginSettings: any } | null>} Hako API.
     */
    function waitForHako() {
        if (hakoPromise) {
            return hakoPromise;
        }
        hakoPromise = new Promise(resolve => {
            let attempts = 0;
            const check = () => {
                if (window.RendererEvents && window.PluginSettings) {
                    resolve({
                        RendererEvents: window.RendererEvents,
                        PluginSettings: window.PluginSettings
                    });
                    return;
                }
                attempts += 1;
                if (attempts > 300) {
                    console.warn('[Kotodama] 等待 qwqnt-hako 超时，设置页将不可用');
                    resolve(null);
                    return;
                }
                setTimeout(check, 100);
            };
            check();
        });
        return hakoPromise;
    }

    /**
     * QwQNT may inject the renderer after the settings window has already been
     * created. Poll briefly for the settings DOM as a fallback for the missed
     * RendererEvents callback.
     */
    function probeSettingsWindow() {
        if (window.location.hash.indexOf('/setting') === -1) {
            return;
        }
        let attempts = 0;
        const timer = setInterval(() => {
            attempts += 1;
            if (settingsRegistered || attempts > 30) {
                clearInterval(timer);
                return;
            }
            if (document.querySelector('.setting-main .setting-tab')) {
                clearInterval(timer);
                void ensureSettings();
            }
        }, 1000);
    }

    /**
     * Read the current configuration through qwqnt-hako.
     */
    function loadConfig() {
        try {
            const api = window.PluginSettings && window.PluginSettings.renderer;
            if (api && typeof api.readConfig === 'function') {
                config = normalizeConfig(api.readConfig(PLUGIN_ID, DEFAULT_CONFIG));
                return;
            }
        } catch (error) {
            console.warn('[Kotodama] 读取配置失败，使用默认值:', error);
        }
        config = normalizeConfig(DEFAULT_CONFIG);
    }

    /**
     * Coerce a configuration object into the expected shape.
     *
     * @param {unknown} input Raw configuration.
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
            sampleRate: SAMPLE_RATES.includes(sampleRate) ? sampleRate : DEFAULT_CONFIG.sampleRate,
            tempDir: typeof value.tempDir === 'string' ? value.tempDir.trim() : '',
            notifyOnError: value.notifyOnError !== false,
            keepTempFiles: value.keepTempFiles === true
        };
    }

    /**
     * Inject the minimal CSS used by the toast.
     */
    function injectStyle() {
        if (document.getElementById('kotodama-style')) {
            return;
        }
        const style = document.createElement('style');
        style.id = 'kotodama-style';
        style.textContent = [
            '#kotodama-toast {',
            '  position: fixed;',
            '  left: 50%;',
            '  bottom: 48px;',
            '  transform: translate(-50%, 12px);',
            '  max-width: min(560px, 80vw);',
            '  padding: 10px 14px;',
            '  border-radius: 8px;',
            '  background: rgba(32, 32, 32, 0.94);',
            '  color: #fff;',
            '  font-size: 13px;',
            '  line-height: 1.5;',
            '  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);',
            '  opacity: 0;',
            '  pointer-events: none;',
            '  transition: opacity 0.18s ease, transform 0.18s ease;',
            '  z-index: 2147483000;',
            '  word-break: break-word;',
            '}',
            '#kotodama-toast.is-visible {',
            '  opacity: 1;',
            '  transform: translate(-50%, 0);',
            '}'
        ].join('\n');
        (document.head || document.documentElement).appendChild(style);
    }

    /**
     * Show a transient error message.
     *
     * @param {String} message Message to display.
     */
    function toast(message) {
        console.warn('[Kotodama]', message);
        if (!config.notifyOnError) {
            return;
        }
        let element = document.getElementById('kotodama-toast');
        if (!element) {
            element = document.createElement('div');
            element.id = 'kotodama-toast';
            (document.body || document.documentElement).appendChild(element);
        }
        element.textContent = message;
        element.classList.add('is-visible');
        if (toastTimer) {
            clearTimeout(toastTimer);
        }
        toastTimer = setTimeout(() => {
            element.classList.remove('is-visible');
            toastTimer = null;
        }, 4000);
    }

    /**
     * Attach the drop listeners once.
     */
    function bindDrop() {
        if (dropBound) {
            return;
        }
        dropBound = true;
        window.addEventListener('dragover', handleDragOver, true);
        window.addEventListener('drop', handleDrop, true);
    }

    const VOICE_SELECTORS = [
        '.audio-msg-input',
        '[class*="audio-msg-input"]',
        '[class*="record-panel"]',
        '[class*="recordPanel"]',
        '[class*="ptt-panel"]',
        '[class*="pttPanel"]'
    ];
    const VOICE_TEXTS = [
        '开始说话',
        '按住说话',
        '按住空格键',
        '按Esc键',
        '点击退出',
        '松开发送'
    ];
    let voiceModeCache = { value: false, at: 0 };

    /**
     * Whether an element is displayed.
     *
     * @param {Element} element DOM element.
     * @returns {Boolean} True when visible.
     */
    function isVisible(element) {
        if (!element) {
            return false;
        }
        if (typeof element.getBoundingClientRect !== 'function') {
            return true;
        }
        const rect = element.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) {
            return false;
        }
        try {
            const style = window.getComputedStyle && window.getComputedStyle(element);
            if (style && (style.display === 'none' || style.visibility === 'hidden')) {
                return false;
            }
        } catch {
            // Ignore computed style failures.
        }
        return true;
    }

    /**
     * Compact the visible text of an element.
     *
     * @param {Element} element DOM element.
     * @returns {String} Text without whitespace.
     */
    function compactText(element) {
        const text = element && (element.innerText || element.textContent) || '';
        return String(text).replace(/\s+/g, '');
    }

    /**
     * Whether QQ is currently showing the voice-record input.
     *
     * @returns {Boolean} True in voice input mode.
     */
    function isVoiceMode() {
        for (const selector of VOICE_SELECTORS) {
            const element = document.querySelector(selector);
            if (element && isVisible(element)) {
                return true;
            }
        }
        const bodyText = compactText(document.body || document.documentElement);
        return VOICE_TEXTS.some(item => bodyText.includes(item.replace(/\s+/g, '')));
    }

    /**
     * Throttled voice-mode check used by high-frequency drag events.
     *
     * @returns {Boolean} True in voice input mode.
     */
    function isVoiceModeCached() {
        const now = Date.now();
        if (now - voiceModeCache.at < 150) {
            return voiceModeCache.value;
        }
        let value = false;
        try {
            value = isVoiceMode();
        } catch {
            value = false;
        }
        voiceModeCache = { value, at: now };
        return value;
    }


    /**
     * Serialise file processing so multiple drops cannot interleave.
     *
     * @param {Function} task Task returning a promise.
     * @returns {Promise<any>} Task result.
     */
    function enqueue(task) {
        const run = queue.then(task, task);
        queue = run.catch(() => {});
        return run;
    }

    /**
     * Allow file drops while the voice input panel is open.
     *
     * @param {DragEvent} event Drag-over event.
     */
    function handleDragOver(event) {
        if (!isVoiceModeCached()) {
            return;
        }
        const dataTransfer = event.dataTransfer;
        if (!dataTransfer) {
            return;
        }
        const types = dataTransfer.types ? Array.from(dataTransfer.types) : [];
        const fileCount = dataTransfer.files ? dataTransfer.files.length : 0;
        if (!types.includes('Files') && !fileCount) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        try {
            dataTransfer.dropEffect = 'copy';
        } catch {
            // Ignore read-only dropEffect implementations.
        }
    }

    /**
     * Handle a drop in voice input mode.
     *
     * @param {DragEvent} event Drop event.
     */
    async function handleDrop(event) {
        if (!isVoiceMode()) {
            return;
        }
        const fileList = event.dataTransfer && event.dataTransfer.files;
        if (!fileList || !fileList.length) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        loadConfig();

        const files = Array.from(fileList);
        const metadata = files.map(file => ({
            name: file.name,
            size: file.size,
            lastModified: file.lastModified
        }));
        // DataTransfer contents are only readable during the event, so read
        // the URI fallback before awaiting anything.
        const uriPaths = parseFileUris(event.dataTransfer);

        // Let the preload capture listener finish recording paths first.
        await new Promise(resolve => setTimeout(resolve, 0));

        let paths = [];
        try {
            if (window.kotodama && typeof window.kotodama.resolveDroppedFiles === 'function') {
                paths = await window.kotodama.resolveDroppedFiles(metadata) || [];
            }
        } catch (error) {
            console.warn('[Kotodama] 解析拖入文件路径失败:', error);
        }

        for (let index = 0; index < files.length; index += 1) {
            const file = files[index];
            const filePath = paths[index]
                || uriPaths[index]
                || (typeof file.path === 'string' ? file.path : '');
            if (!filePath) {
                toast(`无法获取文件路径：${file.name}`);
                continue;
            }
            await enqueue(() => sendFile(filePath, file.name));
        }
    }

    /**
     * Extract local paths from a DataTransfer's URI list.
     *
     * Chromium usually exposes dropped files as `file:///...` URIs. This is a
     * last-resort fallback for Electron builds without `webUtils`.
     *
     * @param {DataTransfer} dataTransfer Drop data.
     * @returns {Array<String>} Decoded local paths.
     */
    function parseFileUris(dataTransfer) {
        let text = '';
        try {
            text = dataTransfer.getData('text/uri-list') || dataTransfer.getData('text/plain') || '';
        } catch {
            return [];
        }
        return text
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => /^file:\/\//i.test(line))
            .map(line => {
                let value = line;
                try {
                    value = decodeURIComponent(value);
                } catch {
                    // Keep the undecoded value.
                }
                value = value.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
                if (/^\/[A-Za-z]:[\\/]/.test(value)) {
                    value = value.slice(1).replace(/\//g, '\\');
                } else if (/^[A-Za-z]:[\\/]/.test(value)) {
                    value = value.replace(/\//g, '\\');
                }
                return value;
            });
    }

    /**
     * Convert and send one audio file.
     *
     * @param {String} filePath Absolute file path.
     * @param {String} displayName File name used in messages.
     */
    async function sendFile(filePath, displayName) {
        if (!window.kotodama) {
            toast('Kotodama 的预加载脚本未就绪，请重启 QQ 后再试');
            return;
        }
        const current = resolveCurrentPeer();
        if (!current.peer) {
            toast(current.error || '无法识别当前聊天');
            return;
        }
        const peer = current.peer;

        let prepared = null;
        try {
            prepared = await window.kotodama.prepare(filePath);
        } catch (error) {
            toast(`处理 ${displayName} 失败：${error && error.message ? error.message : error}`);
            return;
        }
        if (!prepared || !prepared.ok) {
            toast(`处理 ${displayName} 失败：${(prepared && prepared.error) || '未知错误'}`);
            return;
        }

        try {
            const result = await window.kotodama.sendVoice(peer, prepared.path, prepared.duration);
            if (!result || !result.ok) {
                toast(`发送 ${displayName} 失败：${(result && result.error) || '未知错误'}`);
            }
        } catch (error) {
            toast(`发送 ${displayName} 失败：${error && error.message ? error.message : error}`);
        } finally {
            if (prepared.temporary) {
                try {
                    await window.kotodama.cleanup(prepared.path);
                } catch (error) {
                    console.warn('[Kotodama] 清理临时文件失败:', error);
                }
            }
        }
    }

    /**
     * Resolve the current chat peer from QQ's AIO component.
     *
     * @returns {{ peer: Object | null, error?: String }} Resolved peer or an error message.
     */
    function resolveCurrentPeer() {
        const candidates = getAioDataCandidates();
        for (const aio of candidates) {
            const peer = peerFromAio(aio);
            if (peer) {
                return { peer };
            }
        }
        if (!candidates.length) {
            const aioElement = document.querySelector('.aio');
            console.warn('[Kotodama] 未找到当前会话数据', {
                aio: Boolean(aioElement),
                vueInstances: aioElement ? getVueInstances(aioElement).length : 0
            });
            return {
                peer: null,
                error: '无法读取当前聊天信息，请切换到聊天窗口后重试'
            };
        }
        console.warn('[Kotodama] 无法解析当前会话，AIO 字段:', Object.keys(candidates[0]));
        return {
            peer: null,
            error: '暂不支持当前会话类型，仅支持好友和群聊'
        };
    }

    /**
     * Collect AIO data from QQ's `.aio` component, cached store and Vuex.
     *
     * QQ moved the active chat from the global Vuex `common_Aio.curAioData`
     * into the AIO component's `commonAioStore`. Reading the component through
     * its `__VUE__` instances matches how current QQ/QwQNT plugins do it.
     *
     * @returns {Array<Object>} Candidate AIO objects, newest first.
     */
    function getAioDataCandidates() {
        const candidates = [];
        const seen = new Set();
        const add = value => {
            if (!value || typeof value !== 'object' || seen.has(value)) {
                return;
            }
            seen.add(value);
            candidates.push(value);
        };

        const selectors = ['.aio.vue-component', '.aio', '.chat-msg-area', '#app'];
        for (const selector of selectors) {
            const element = document.querySelector(selector);
            if (!element) {
                continue;
            }
            for (const value of readAioData(element)) {
                add(value);
            }
        }

        if (cachedAioStore && cachedAioStore.curAioData) {
            add(cachedAioStore.curAioData);
        }

        const store = getVueStore();
        add(store && store.state && store.state.common_Aio && store.state.common_Aio.curAioData);
        add(store && store.state && store.state.common_Aio && store.state.common_Aio.aioData);
        return candidates;
    }

    /**
     * Try known AIO store paths on an element's Vue instances.
     *
     * @param {Element} element DOM element that owns the AIO component.
     * @returns {Array<Object>} AIO data candidates.
     */
    function readAioData(element) {
        const values = [];
        const add = value => {
            if (value && typeof value === 'object' && !values.includes(value)) {
                values.push(value);
            }
        };
        const paths = [
            'commonAioStore.curAioData',
            'commonAioStore.aioData',
            'commonAioStore.currentAio',
            'aioStore.curAioData',
            'aioStore.aioData',
            '$store.state.common_Aio.curAioData',
            '$store.state.common_Aio.aioData'
        ];
        for (const path of paths) {
            for (const value of probeVueAll(element, path)) {
                add(value);
            }
        }
        return values;
    }

    /**
     * Read a property path from every Vue instance/root on an element.
     *
     * @param {Element} element DOM element.
     * @param {String} path Dot-separated property path.
     * @returns {Array<any>} Property values found.
     */
    function probeVueAll(element, path) {
        const keys = path.split('.');
        const results = [];
        for (const instance of getVueInstances(element)) {
            for (const root of ['proxy', 'ctx', 'setupState', 'props']) {
                try {
                    let value = instance[root];
                    for (const key of keys) {
                        if (value === undefined || value === null) {
                            break;
                        }
                        value = value[key];
                    }
                    if (value !== undefined && value !== null) {
                        results.push(value);
                    }
                } catch {
                    // Ignore getters that throw.
                }
            }
        }
        return results;
    }

    /**
     * Collect Vue instances attached to an element by QwQNT/QQ.
     *
     * @param {Element} element DOM element.
     * @returns {Array<any>} Component instances.
     */
    function getVueInstances(element) {
        if (!element) {
            return [];
        }
        const instances = [];
        if (Array.isArray(element.__VUE__)) {
            instances.push(...element.__VUE__);
        }
        if (element.__vueParentComponent) {
            instances.push(element.__vueParentComponent);
        }
        return Array.from(new Set(instances.filter(Boolean)));
    }

    /**
     * Convert AIO data into a sendMsg peer.
     *
     * @param {Object} aio AIO data.
     * @returns {{ chatType: Number, peerUid: String, guildId: String } | null} Peer.
     */
    function peerFromAio(aio) {
        if (!aio || typeof aio !== 'object') {
            return null;
        }
        const header = aio.header || {};
        const peer = aio.peer || {};
        const contact = aio.contact || {};
        const headerPeer = header.peer || {};
        const headerContact = header.contact || {};
        const chatTypes = [
            aio.chatType,
            aio.type,
            aio.aioType,
            peer.chatType,
            contact.chatType,
            header.chatType,
            header.type,
            headerPeer.chatType,
            headerContact.chatType
        ].map(Number).filter(type => Number.isFinite(type) && type > 0);
        const chatType = chatTypes[0];
        const guildId = firstNonEmptyValue(aio.guildId, header.guildId);

        if (chatType === 2) {
            const groupCandidates = [
                aio.peerUin,
                peer.peerUin,
                header.peerUin,
                header.uin,
                headerPeer.peerUin,
                headerPeer.uin,
                contact.peerUin,
                contact.uin,
                aio.chatUin,
                header.chatUin,
                aio.uin,
                aio.groupCode,
                header.groupCode,
                aio.peerUid,
                peer.peerUid,
                header.peerUid,
                headerPeer.peerUid,
                header.uid,
                contact.uid,
                contact.peerUid,
                aio.uid
            ];
            const groupCode = firstNumericValue(groupCandidates) || firstNonEmptyValue(...groupCandidates);
            return groupCode
                ? { chatType: 2, peerUid: groupCode, guildId }
                : null;
        }
        if (chatType === 1 || chatType === 100) {
            const uidCandidates = [
                aio.peerUid,
                aio.uid,
                aio.contactUid,
                aio.userUid,
                aio.targetUid,
                aio.friendUid,
                peer.peerUid,
                peer.uid,
                contact.peerUid,
                contact.uid,
                header.peerUid,
                header.uid,
                header.contactUid,
                header.userUid,
                header.targetUid,
                header.friendUid,
                headerPeer.peerUid,
                headerPeer.uid,
                headerContact.peerUid,
                headerContact.uid,
                aio.buddy && aio.buddy.peerUid,
                aio.buddy && aio.buddy.uid,
                header.buddy && header.buddy.peerUid,
                header.buddy && header.buddy.uid,
                aio.friend && aio.friend.peerUid,
                aio.friend && aio.friend.uid,
                header.friend && header.friend.peerUid,
                header.friend && header.friend.uid,
                aio.target && aio.target.peerUid,
                aio.target && aio.target.uid,
                header.target && header.target.peerUid,
                header.target && header.target.uid,
                aio.peerUin,
                peer.peerUin,
                header.peerUin,
                header.uin,
                contact.uin
            ].map(firstStringValue).filter(Boolean);
            let uid = uidCandidates.find(value => value.startsWith('u_')) || '';
            if (!uid) {
                uid = uidCandidates.find(value => !/^[1-9]\d*$/.test(value)) || '';
            }
            if (!uid) {
                uid = uidCandidates[0] || '';
            }
            if (uid === 'self') {
                uid = '';
            }
            return uid
                ? { chatType, peerUid: uid, guildId }
                : null;
        }
        return null;
    }

    /**
     * Cache QQ's AIO/Vuex store from QwQNT's component-mount event.
     *
     * QwQNT augments `WindowEventMap` with `vue:component-mount`.
     */
    function watchVueMounts() {
        window.addEventListener('vue:component-mount', event => {
            try {
                const instance = event && event.detail;
                const proxy = instance && instance.proxy;
                if (proxy && proxy.commonAioStore) {
                    cachedAioStore = proxy.commonAioStore;
                }
                const store = proxy && proxy.$store;
                if (store && store.state && store.state.common_Aio) {
                    cachedVuexStore = store;
                }
                const globalStore = instance
                    && instance.appContext
                    && instance.appContext.config
                    && instance.appContext.config.globalProperties
                    && instance.appContext.config.globalProperties.$store;
                if (globalStore && globalStore.state && globalStore.state.common_Aio) {
                    cachedVuexStore = globalStore;
                }
            } catch {
                // Ignore unrelated component events.
            }
        });
    }

    /**
     * Locate QQ's Vuex store across known QQ shells (legacy fallback).
     *
     * @returns {any | null} Vuex store.
     */
    function getVueStore() {
        if (cachedVuexStore && cachedVuexStore.state && cachedVuexStore.state.common_Aio) {
            return cachedVuexStore;
        }

        const candidates = [
            window.app,
            document.getElementById('app'),
            document.querySelector('.app'),
            document.body
        ];
        for (const candidate of candidates) {
            const app = candidate && candidate.__vue_app__;
            const store = app && app.config && app.config.globalProperties
                && app.config.globalProperties.$store;
            if (store) {
                cachedVuexStore = store;
                return store;
            }
        }

        const hook = window.__VUE_DEVTOOLS_GLOBAL_HOOK__;
        if (hook && hook.apps && typeof hook.apps.values === 'function') {
            for (const app of hook.apps.values()) {
                const store = app && app.config && app.config.globalProperties
                    && app.config.globalProperties.$store;
                if (store) {
                    cachedVuexStore = store;
                    return store;
                }
            }
        }
        return null;
    }

    /**
     * Normalise a peer identifier.
     *
     * @param {any} value Raw value.
     * @returns {String} Identifier, or an empty string.
     */
    function firstStringValue(value) {
        if (value === undefined || value === null) {
            return '';
        }
        const text = String(value).trim();
        if (!text || text === 'undefined' || text === 'null' || text === '0') {
            return '';
        }
        return text;
    }

    /**
     * Return the first non-empty identifier among the arguments.
     *
     * @param {...any} values Candidate values.
     * @returns {String} First non-empty value, or an empty string.
     */
    function firstNonEmptyValue() {
        for (let index = 0; index < arguments.length; index += 1) {
            const value = firstStringValue(arguments[index]);
            if (value) {
                return value;
            }
        }
        return '';
    }

    /**
     * Return the first numeric QQ uin among the candidates.
     *
     * @param {Array<any>} values Candidate values.
     * @returns {String} Numeric uin, or an empty string.
     */
    function firstNumericValue(values) {
        for (const value of values) {
            const text = firstStringValue(value);
            if (/^[1-9]\d*$/.test(text)) {
                return text;
            }
        }
        return '';
    }

    /**
     * Register the settings page once.
     *
     * @returns {Promise<void>} Resolves when registration has been attempted.
     */
    async function ensureSettings() {
        if (settingsRegistered) {
            return;
        }
        if (settingsPromise) {
            return settingsPromise;
        }
        settingsPromise = (async () => {
            const hako = await waitForHako();
            if (!hako || settingsRegistered) {
                return;
            }
            try {
                const view = await hako.PluginSettings.renderer.registerPluginSettings(SETTINGS_PACKAGE);
                if (!view) {
                    return;
                }
                settingsRegistered = true;
                renderSettings(view, hako.PluginSettings.renderer);
            } catch (error) {
                console.warn('[Kotodama] 注册设置页失败:', error);
            } finally {
                settingsPromise = null;
            }
        })();
        return settingsPromise;
    }

    /**
     * Build the settings UI inside the tab view returned by qwqnt-hako.
     *
     * @param {HTMLElement} view Tab content container.
     * @param {any} api `PluginSettings.renderer`.
     */
    function renderSettings(view, api) {
        const current = readRendererConfig(api);
        const wrapper = document.createElement('div');
        wrapper.className = 'kotodama-settings';
        wrapper.innerHTML = [
            '<style>',
            '.kotodama-settings { padding-bottom: 24px; }',
            '.kotodama-settings .kd-field { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }',
            '.kotodama-settings .kd-hint { color: var(--text_secondary, #888); font-size: min(var(--font_size_2), 16px); line-height: 1.4; }',
            '.kotodama-settings .kd-input { width: 260px; max-width: 42vw; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border_dark, rgba(127, 127, 127, 0.35)); background: var(--fill_light_primary, rgba(127, 127, 127, 0.08)); color: var(--text_primary, inherit); outline: none; }',
            '.kotodama-settings .kd-input:focus { border-color: var(--brand_standard, #0099ff); }',
            '.kotodama-settings .kd-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }',
            '.kotodama-settings .kd-button { padding: 6px 12px; border-radius: 6px; border: 1px solid var(--brand_standard, #0099ff); background: var(--brand_standard, #0099ff); color: var(--on_brand_primary, #fff); cursor: pointer; font-size: 12px; }',
            '.kotodama-settings .kd-button:hover { opacity: 0.88; }',
            '.kotodama-settings .kd-button-secondary { background: transparent; color: var(--text_primary, inherit); border-color: var(--border_dark, rgba(127, 127, 127, 0.35)); }',
            '.kotodama-settings .kd-status { color: var(--text_secondary, #888); font-size: 12px; word-break: break-all; }',
            '.kotodama-settings .kd-status[data-kind="ok"] { color: var(--text_success, #2aa675); }',
            '.kotodama-settings .kd-status[data-kind="error"] { color: var(--text_error, #e05a5a); }',
            '</style>',
            '<setting-section data-title="音频转换">',
            '  <setting-panel>',
            '    <setting-list data-direction="column">',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>FFmpeg 路径</setting-text>',
            '          <span class="kd-hint">填写可执行文件路径；仅填 ffmpeg 时从环境变量 PATH 查找。</span>',
            '        </div>',
            `        <input id="kd-ffmpeg" class="kd-input" type="text" spellcheck="false" value="${escapeAttribute(current.ffmpegPath)}"/>`,
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>FFprobe 路径</setting-text>',
            '          <span class="kd-hint">用于读取音频采样率；通常与 FFmpeg 位于同一目录。</span>',
            '        </div>',
            `        <input id="kd-ffprobe" class="kd-input" type="text" spellcheck="false" value="${escapeAttribute(current.ffprobePath)}"/>`,
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>临时文件目录</setting-text>',
            '          <span class="kd-hint" id="kd-temp-info">留空时使用 QwQNT 数据目录下的 qwqnt-kotodama/temp。</span>',
            '        </div>',
            `        <input id="kd-temp" class="kd-input" type="text" spellcheck="false" placeholder="留空使用默认目录" value="${escapeAttribute(current.tempDir)}"/>`,
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>目标采样率</setting-text>',
            '          <span class="kd-hint">24 kHz 对 QQ 语音兼容性最好；仅在排查问题时调整。</span>',
            '        </div>',
            `        <select id="kd-sample-rate" class="kd-input">${sampleRateOptions(current.sampleRate)}</select>`,
            '      </setting-item>',
            '    </setting-list>',
            '  </setting-panel>',
            '</setting-section>',
            '<setting-section data-title="行为">',
            '  <setting-panel>',
            '    <setting-list data-direction="column">',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>发送失败时显示提示</setting-text>',
            '          <span class="kd-hint">关闭后只写入控制台日志。</span>',
            '        </div>',
            '        <setting-switch id="kd-notify"></setting-switch>',
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>发送后保留临时文件</setting-text>',
            '          <span class="kd-hint">仅供排查问题使用，开启后临时目录会持续增长。</span>',
            '        </div>',
            '        <setting-switch id="kd-keep"></setting-switch>',
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <div class="kd-field">',
            '          <setting-text>工具</setting-text>',
            '          <span class="kd-hint">检测当前配置下的 FFmpeg / FFprobe 是否可用。</span>',
            '        </div>',
            '        <div class="kd-actions">',
            '          <button id="kd-check" class="kd-button" type="button">检测 FFmpeg</button>',
            '          <button id="kd-open-temp" class="kd-button kd-button-secondary" type="button">打开临时目录</button>',
            '        </div>',
            '      </setting-item>',
            '      <setting-item data-direction="row">',
            '        <span id="kd-status" class="kd-status"></span>',
            '      </setting-item>',
            '    </setting-list>',
            '  </setting-panel>',
            '</setting-section>'
        ].join('\n');

        view.appendChild(wrapper);

        const $ = id => wrapper.querySelector('#' + id);
        const ffmpegInput = $('kd-ffmpeg');
        const ffprobeInput = $('kd-ffprobe');
        const tempInput = $('kd-temp');
        const sampleRateSelect = $('kd-sample-rate');
        const notifySwitch = $('kd-notify');
        const keepSwitch = $('kd-keep');
        const status = $('kd-status');
        const tempInfo = $('kd-temp-info');

        let settingsConfig = current;

        const persist = patch => {
            settingsConfig = normalizeConfig({ ...settingsConfig, ...patch });
            try {
                api.writeConfig(PLUGIN_ID, settingsConfig);
            } catch (error) {
                console.warn('[Kotodama] 写入配置失败:', error);
            }
            config = settingsConfig;
        };

        const showStatus = (message, kind) => {
            status.textContent = message;
            if (kind) {
                status.setAttribute('data-kind', kind);
            } else {
                status.removeAttribute('data-kind');
            }
        };

        const refreshTempInfo = () => {
            if (tempInput.value.trim()) {
                tempInfo.textContent = '留空时使用 QwQNT 数据目录下的 qwqnt-kotodama/temp。';
                return;
            }
            if (!window.kotodama) {
                return;
            }
            window.kotodama.getTempDir().then(directory => {
                tempInfo.textContent = `当前临时目录：${directory}`;
            }).catch(() => {});
        };

        ffmpegInput.addEventListener('change', () => {
            persist({ ffmpegPath: ffmpegInput.value.trim() || DEFAULT_CONFIG.ffmpegPath });
            ffmpegInput.value = settingsConfig.ffmpegPath;
        });
        ffprobeInput.addEventListener('change', () => {
            persist({ ffprobePath: ffprobeInput.value.trim() || DEFAULT_CONFIG.ffprobePath });
            ffprobeInput.value = settingsConfig.ffprobePath;
        });
        tempInput.addEventListener('change', () => {
            persist({ tempDir: tempInput.value.trim() });
            tempInput.value = settingsConfig.tempDir;
            refreshTempInfo();
        });
        sampleRateSelect.addEventListener('change', () => {
            persist({ sampleRate: Number(sampleRateSelect.value) });
            sampleRateSelect.value = String(settingsConfig.sampleRate);
        });

        bindSwitch(notifySwitch, settingsConfig.notifyOnError, next => {
            persist({ notifyOnError: next });
        });
        bindSwitch(keepSwitch, settingsConfig.keepTempFiles, next => {
            persist({ keepTempFiles: next });
        });

        $('kd-check').addEventListener('click', async () => {
            if (!window.kotodama) {
                showStatus('Kotodama 预加载脚本不可用', 'error');
                return;
            }
            showStatus('正在检测…', '');
            try {
                const result = await window.kotodama.checkFfmpeg();
                if (result && result.ok) {
                    showStatus(`${result.ffmpeg} / ${result.ffprobe}`, 'ok');
                } else {
                    showStatus((result && result.error) || '检测失败', 'error');
                }
            } catch (error) {
                showStatus(error && error.message ? error.message : String(error), 'error');
            }
        });

        $('kd-open-temp').addEventListener('click', async () => {
            if (!window.kotodama) {
                showStatus('Kotodama 预加载脚本不可用', 'error');
                return;
            }
            try {
                const error = await window.kotodama.openTempDir();
                if (error) {
                    showStatus(error, 'error');
                }
            } catch (error) {
                showStatus(error && error.message ? error.message : String(error), 'error');
            }
        });

        refreshTempInfo();
    }

    /**
     * Read configuration from the renderer API.
     *
     * @param {any} api `PluginSettings.renderer`.
     * @returns {typeof DEFAULT_CONFIG} Configuration.
     */
    function readRendererConfig(api) {
        try {
            return normalizeConfig(api.readConfig(PLUGIN_ID, DEFAULT_CONFIG));
        } catch (error) {
            console.warn('[Kotodama] 读取设置失败:', error);
            return normalizeConfig(DEFAULT_CONFIG);
        }
    }

    /**
     * Bind a qwqnt-hako setting-switch.
     *
     * @param {HTMLElement} element Switch element.
     * @param {Boolean} value Initial value.
     * @param {(value: Boolean) => void} onChange Change callback.
     */
    function bindSwitch(element, value, onChange) {
        element.toggleAttribute('is-active', value === true);
        element.addEventListener('click', () => {
            const next = !element.hasAttribute('is-active');
            element.toggleAttribute('is-active', next);
            onChange(next);
        });
    }

    /**
     * Build the target sample-rate options.
     *
     * @param {Number} selected Current sample rate.
     * @returns {String} Option elements.
     */
    function sampleRateOptions(selected) {
        return SAMPLE_RATES.map(rate => {
            const attribute = rate === selected ? ' selected' : '';
            return `<option value="${rate}"${attribute}>${rate} Hz</option>`;
        }).join('');
    }

    /**
     * Escape a value for an HTML attribute.
     *
     * @param {String} value Raw value.
     * @returns {String} Escaped value.
     */
    function escapeAttribute(value) {
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }
})();
