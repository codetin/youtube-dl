// ==UserScript==
// @name         YouTube MP4 下载
// @namespace    local.youtube.mp4
// @version      1.5.0
// @description  在 YouTube 观看页和 Shorts 中选择分辨率，将含音频的 MP4 保存到本机。
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @connect      127.0.0.1
// @grant        GM_xmlhttpRequest
// @grant        window.onurlchange
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    const service = 'http://127.0.0.1:17863';
    // Preserve existing job records on the default port; parallel services have their own jobs.
    const port = new URL(service).port;
    const jobPrefix = port === '17863' ? 'yt-mp4-job:' : 'yt-mp4-job:' + port + ':';
    let current;

    function videoId() {
        const url = new URL(location.href);
        const short = /^\/shorts\/([\w-]{11})\/?$/.exec(url.pathname);
        if (short) return short[1];
        const id = url.searchParams.get('v');
        return url.pathname === '/watch' && /^[\w-]{11}$/.test(id || '') ? id : null;
    }

    function request(route, payload, timeout = 10000) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: service + route,
                headers: { 'Content-Type': 'application/json', 'X-YT-MP4': '1' },
                anonymous: true,
                data: JSON.stringify(payload),
                timeout,
                onload(response) {
                    try {
                        const data = JSON.parse(response.responseText);
                        if (response.status !== 200) {
                            const error = new Error(data.error || '本机服务返回错误。');
                            error.status = response.status;
                            throw error;
                        }
                        resolve(data);
                    } catch (error) {
                        reject(error);
                    }
                },
                ontimeout: () => reject(new Error('本机服务响应超时，请稍后重试。')),
                onerror: () => reject(new Error('无法连接本机服务（' + service + '）。请确认服务已启动，并允许脚本访问 127.0.0.1。')),
            });
        });
    }

    function makeControls(id) {
        const host = document.createElement('div');
        const root = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = `
                :host { --mp4-text: #171717; --mp4-surface: #fff; --mp4-border: #888;
                    --mp4-muted: #555; color-scheme: light;
                    display: block; margin: 8px 0; color: var(--mp4-text);
                    font: 14px/1.45 Roboto, Arial, sans-serif; }
                :host([data-dark]) { --mp4-text: #f1f1f1; --mp4-surface: #212121;
                    --mp4-muted: #bdbdbd; color-scheme: dark; }
                :host([data-adjacent]) { display: inline-block; vertical-align: middle; align-self: center;
                    min-width: 0; max-width: 100%; margin: 0; margin-inline-start: 8px; pointer-events: auto; }
                :host([data-floating]) { position: fixed; right: 18px; bottom: 18px; z-index: 2050;
                    max-width: min(440px, 88vw); padding: 10px 14px; border-radius: 14px;
                    background: var(--mp4-surface); box-shadow: 0 3px 14px #0003; }
                .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
                select, :host(:not([data-native-button])) ::slotted(button) {
                    color: var(--mp4-text); background: var(--mp4-surface);
                    border: 1px solid var(--mp4-border); font: inherit; line-height: normal; min-height: 36px;
                    border-radius: 18px; padding: 0 14px; cursor: pointer; }
                select:disabled, :host(:not([data-native-button])) ::slotted(button:disabled) {
                    color: var(--mp4-muted); opacity: 1; cursor: wait; }
                select { padding-inline: 8px; }
                ::slotted(button:disabled) { cursor: wait; }
                :focus-visible, ::slotted(button:focus-visible) { outline: 2px solid #38f; outline-offset: 2px; }
                output { display: block; margin-top: 6px; overflow-wrap: anywhere; }
                output:empty, [hidden] { display: none; }`;
        const controls = document.createElement('div');
        controls.className = 'controls';
        const select = document.createElement('select');
        select.setAttribute('aria-label', '下载分辨率');
        select.hidden = true;
        const button = document.createElement('button');
        button.type = 'button';
        const label = document.createElement('span');
        label.textContent = '下载 MP4';
        button.append(label);
        // A slotted button can use YouTube's own theme, hover and pressed styles.
        const slot = document.createElement('slot');
        slot.name = 'download';
        button.slot = slot.name;
        host.append(button);
        const status = document.createElement('output');
        status.setAttribute('aria-live', 'polite');
        controls.append(select, slot);
        root.append(style, controls, status);
        const key = jobPrefix + id;
        let job = sessionStorage.getItem(key);
        let pendingSave;
        const isCurrent = () => current?.host === host && videoId() === id;

        let source = null;
        function syncAppearance() {
            button.className = source?.className || '';
            host.toggleAttribute('data-native-button', Boolean(button.className));
            const nativeLabel = source?.querySelector('[class*="ButtonTextContent"], [class*="button-text-content"]');
            label.className = nativeLabel?.className || '';
            button.replaceChildren(label);
            for (const layer of source?.querySelectorAll(':scope > yt-touch-feedback-shape, :scope > yt-light-shape') || []) {
                button.append(layer.cloneNode(true));
            }
        }
        const appearanceObserver = new MutationObserver(syncAppearance);
        function matchSubscription(next) {
            if (source === next) return;
            appearanceObserver.disconnect();
            source = next;
            if (source) {
                appearanceObserver.observe(source, { attributes: true, attributeFilter: ['class'], childList: true });
            }
            syncAppearance();
        }

        function busy(value) {
            button.disabled = value;
            select.disabled = value;
        }

        function clearJob() {
            job = null;
            sessionStorage.removeItem(key);
        }

        async function checkJob() {
            try {
                while (isCurrent() && job) {
                    const result = await request('/status', { job });
                    if (!isCurrent()) return;
                    if (['done', 'cancelled', 'error'].includes(result.state)) {
                        clearJob();
                        if (result.state === 'error') throw new Error(result.error);
                        status.textContent = '';
                        label.textContent = '下载 MP4';
                        break;
                    }
                    label.textContent = result.state === 'choosing' ? '选择位置…' : '正在保存…';
                    await new Promise(resolve => setTimeout(resolve, 1500));
                }
            } catch (error) {
                if (!isCurrent()) return;
                if (error.status === 404) clearJob();
                status.textContent = error.message;
                label.textContent = job ? '查看进度' : '重新获取清晰度';
                if (!job) select.hidden = true;
            }
        }

        async function act() {
            if (!isCurrent() || button.disabled) return;
            busy(true);
            try {
                if (!job && select.hidden) {
                    label.textContent = '正在获取清晰度…';
                    status.textContent = '';
                    const { sizes } = await request('/formats', { video: id }, 100000);
                    if (!isCurrent()) return;
                    if (!sizes?.length) throw new Error('当前视频没有可下载的清晰度。');
                    select.replaceChildren();
                    const qualities = new Set();
                    for (const [width, height] of sizes) {
                        const quality = Math.min(width, height);
                        if (qualities.has(quality)) continue;
                        qualities.add(quality);
                        const option = new Option(String(quality), width + 'x' + height);
                        option.title = width + ' × ' + height;
                        select.add(option);
                    }
                    select.selectedIndex = [...select.options].findIndex(option => Number(option.text) <= 1080);
                    if (select.selectedIndex < 0) select.selectedIndex = 0;
                    select.hidden = false;
                    label.textContent = '下载 MP4';
                    select.disabled = false;
                    select.focus();
                    return;
                }
                status.textContent = '';
                if (!job) {
                    const [width, height] = select.value.split('x').map(Number);
                    label.textContent = '选择位置…';
                    if (pendingSave?.size !== select.value) {
                        pendingSave = { size: select.value, requestId: crypto.randomUUID().replaceAll('-', '') };
                    }
                    const result = await request('/save-as', { video: id, width, height, requestId: pendingSave.requestId });
                    pendingSave = null;
                    job = result.job;
                    sessionStorage.setItem(key, job);
                }
                await checkJob();
            } catch (error) {
                status.textContent = error.status === 404 && !select.hidden
                    ? '请重启本机下载服务以启用保存位置选择。' : error.message;
                label.textContent = select.hidden ? '重试获取清晰度' : '重试下载';
            } finally {
                busy(false);
            }
        }

        button.addEventListener('click', act);
        host.addEventListener('click', event => event.stopPropagation());
        if (job) queueMicrotask(act);
        return { id, host, matchSubscription };
    }

    function findSubscription(scope) {
        if (!scope) return null;
        // Tree order prefers the outer wrapper, keeping the controls outside YouTube's button.
        const wrappers = scope.querySelectorAll(
            '#subscribe-button, #subscribe-button-shape, ytd-subscribe-button-renderer, ' +
            'yt-subscribe-button-view-model, .ytReelChannelBarViewModelReelSubscribeButton'
        );
        for (const wrapper of wrappers) {
            const buttons = wrapper.matches('button') ? [wrapper] : wrapper.querySelectorAll('button');
            for (const button of buttons) {
                if (button.getClientRects().length && !button.closest('[hidden], [aria-hidden="true"]')) {
                    return { anchor: wrapper, button };
                }
            }
        }
        return null;
    }

    function mount() {
        const id = videoId();
        if (id !== current?.id) {
            current?.matchSubscription(null);
            current?.host.remove();
            current = id ? makeControls(id) : null;
        }
        if (!current || !document.body) return;
        current.host.toggleAttribute('data-dark', document.documentElement.hasAttribute('dark'));
        const watch = location.pathname === '/watch';
        const scope = document.querySelector(watch
            ? 'ytd-watch-flexy:not([hidden]) ytd-watch-metadata'
            : 'ytd-shorts:not([hidden]) :is(ytd-reel-video-renderer[is-active], #reel-overlay-container)');
        const subscription = findSubscription(scope);
        current.matchSubscription(subscription?.button || null);
        current.anchor = subscription?.anchor;
        const position = current.anchor || (watch && scope?.querySelector('#title'));
        current.host.toggleAttribute('data-adjacent', Boolean(current.anchor));
        current.host.toggleAttribute('data-floating', !position);
        if (position) {
            if (position.nextElementSibling !== current.host) position.after(current.host);
        } else if (current.host.parentElement !== document.body) {
            document.body.append(current.host);
        }
    }

    // YouTube can render the subscription controls late or reuse a reel on navigation.
    let scheduled = false;
    const observer = new MutationObserver(records => {
        if (scheduled || !current) return;
        const { anchor, host } = current;
        if (anchor?.isConnected && anchor.nextElementSibling === host && !records.some(record =>
            anchor.contains(record.target) || (record.type === 'attributes' && record.target.contains(anchor))
        )) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; mount(); }, 250);
    });
    observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['is-active', 'hidden', 'aria-hidden'],
    });
    new MutationObserver(mount).observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });
    document.addEventListener('yt-navigate-finish', mount);
    document.addEventListener('yt-page-data-updated', mount);
    window.addEventListener('popstate', mount);
    window.addEventListener('urlchange', mount);
    mount();
})();
