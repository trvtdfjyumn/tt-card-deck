/**
 * Card Deck — 角色卡小库
 *
 * A small local character-card shelf for TauriTavern (and SillyTavern):
 * write a card, attach an image, then drop the card into the current chat
 * with one tap — optionally with the image attached for vision models.
 */

import {
    DEFAULT_SETTINGS,
    composeMessage,
    extFromMime,
    extractPngCard,
    normalizeTavernCard,
    previewText,
} from './lib.js';

const NS = 'card-deck';
const LS_PREFIX = 'carddeck.';
const MAX_IMAGE_EDGE = 1024;
const IMAGE_QUALITY = 0.86;
const MAX_ORIGINAL_BYTES = 2.5 * 1024 * 1024;
const PANEL_ID = 'ttcd-root';

let ctx = null;
let store = null;
let cards = [];
let settings = { ...DEFAULT_SETTINGS };
let editing = null;
let pendingBlob = null;
let pendingRemoveImage = false;
let searchQuery = '';
let busy = false;
let els = {};
let toastTimer = null;
let previewObjectUrl = null;
let previewSeq = 0;

const uploadCache = new Map();
const imageUrlCache = new Map();

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    boot().catch(error => console.error('[card-deck] failed to start', error));
}

async function boot() {
    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await ready;
        }
    } catch (error) {
        console.warn('[card-deck] host ready rejected', error);
    }

    ctx = await waitFor(() => window.SillyTavern?.getContext?.(), 15000, 100);
    if (!ctx) {
        console.warn('[card-deck] SillyTavern context is not available');
    }

    store = window.__TAURITAVERN__?.api?.extension?.store ?? null;
    await loadState();
    buildPanel();
    mountEntryPoints();
    mountSettingsPanel();
}

function waitFor(getter, timeout = 15000, step = 100) {
    return new Promise(resolve => {
        const started = Date.now();
        const tick = () => {
            let value = null;
            try {
                value = getter();
            } catch {
                value = null;
            }
            if (value) {
                return resolve(value);
            }
            if (Date.now() - started >= timeout) {
                return resolve(null);
            }
            window.setTimeout(tick, step);
        };
        tick();
    });
}

function whenElement(selector, callback, tries = 120) {
    const element = document.querySelector(selector);
    if (element) {
        try {
            callback(element);
        } catch (error) {
            console.error(`[card-deck] mount failed for ${selector}`, error);
        }
        return;
    }
    if (tries <= 0) {
        console.warn(`[card-deck] element not found: ${selector}`);
        return;
    }
    window.setTimeout(() => whenElement(selector, callback, tries - 1), 100);
}

/* ------------------------------------------------------------------ *
 * Persistence
 * ------------------------------------------------------------------ */

function lsGet(key, fallback = null) {
    try {
        const raw = window.localStorage.getItem(LS_PREFIX + key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function lsSet(key, value) {
    try {
        window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
    } catch (error) {
        console.warn('[card-deck] localStorage write failed', error);
    }
}

async function storeGet(key) {
    if (!store) {
        return lsGet(key);
    }
    try {
        const result = await store.tryGetJson({ namespace: NS, key });
        return result?.found ? result.value : null;
    } catch (error) {
        console.warn(`[card-deck] store read failed: ${key}`, error);
        return null;
    }
}

async function storeSet(key, value) {
    if (!store) {
        lsSet(key, value);
        return;
    }
    await store.setJson({ namespace: NS, key, value });
}

async function loadState() {
    const savedCards = await storeGet('cards');
    if (Array.isArray(savedCards)) {
        cards = savedCards.filter(isCardRecord).map(normalizeRecord);
    }
    const savedSettings = await storeGet('settings');
    if (savedSettings && typeof savedSettings === 'object' && !Array.isArray(savedSettings)) {
        settings = { ...DEFAULT_SETTINGS, ...savedSettings };
    }
}

function isCardRecord(value) {
    return Boolean(value) && typeof value === 'object'
        && typeof value.id === 'string'
        && typeof value.name === 'string';
}

function normalizeRecord(value) {
    const now = Date.now();
    return {
        id: value.id,
        name: value.name,
        text: typeof value.text === 'string' ? value.text : '',
        image: value.image && typeof value.image === 'object' ? value.image : null,
        createdAt: Number(value.createdAt) || now,
        updatedAt: Number(value.updatedAt) || Number(value.createdAt) || now,
    };
}

async function persistCards() {
    await storeSet('cards', cards);
}

async function persistSettings() {
    await storeSet('settings', settings);
}

/* ------------------------------------------------------------------ *
 * Images
 * ------------------------------------------------------------------ */

async function getCardBlob(card) {
    const image = card?.image;
    if (!image) {
        return null;
    }
    if (image.dataUrl) {
        try {
            const response = await fetch(image.dataUrl);
            return await response.blob();
        } catch {
            return null;
        }
    }
    if (image.key && store) {
        try {
            return await store.getBlob({ namespace: NS, key: image.key });
        } catch (error) {
            console.warn('[card-deck] blob read failed', error);
        }
    }
    return null;
}

async function imageUrl(card) {
    const image = card?.image;
    if (!image) {
        return '';
    }
    if (image.dataUrl) {
        return image.dataUrl;
    }
    const cacheKey = `${card.id}:${card.updatedAt}`;
    if (imageUrlCache.has(cacheKey)) {
        return imageUrlCache.get(cacheKey);
    }
    const blob = await getCardBlob(card);
    if (!blob) {
        return '';
    }
    const url = URL.createObjectURL(blob);
    imageUrlCache.set(cacheKey, url);
    return url;
}

async function saveImageBlob(id, blob) {
    const mime = blob.type || 'image/png';
    if (store) {
        const key = `img_${id}.${extFromMime(mime)}`;
        await store.setBlob({ namespace: NS, key, data: blob });
        return { key, mime };
    }
    return { dataUrl: await blobToDataUrl(blob), mime };
}

async function deleteImageBlob(image) {
    if (!store || !image?.key) {
        return;
    }
    try {
        await store.deleteBlob({ namespace: NS, key: image.key });
    } catch (error) {
        console.warn('[card-deck] blob delete failed', error);
    }
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
        reader.readAsDataURL(blob);
    });
}

async function blobToBase64(blob) {
    const dataUrl = await blobToDataUrl(blob);
    return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

async function normalizeImage(file) {
    if (!file) {
        throw new Error('没有选择图片');
    }
    const type = file.type || '';
    if (!type.startsWith('image/') && !/\.(png|jpe?g|webp|gif|avif)$/i.test(file.name || '')) {
        throw new Error('不是图片文件');
    }
    if (type === 'image/gif' || (file.size <= MAX_ORIGINAL_BYTES
        && (type === 'image/png' || type === 'image/webp' || type === 'image/jpeg'))) {
        return file;
    }

    try {
        const bitmap = await createImageBitmap(file);
        const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0, width, height);
        bitmap.close?.();
        const blob = await new Promise(resolve => {
            canvas.toBlob(resolve, 'image/webp', IMAGE_QUALITY);
        });
        if (blob && blob.size > 0 && blob.size < file.size) {
            return blob;
        }
    } catch (error) {
        console.warn('[card-deck] image resize failed', error);
    }
    return file;
}

async function uploadImage(card, blob) {
    const requestHeaders = ctx?.getRequestHeaders
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify({
            image: await blobToBase64(blob),
            format: extFromMime(blob.type),
            ch_name: NS,
            filename: `card_${card.id}`,
        }),
    });
    if (!response.ok) {
        throw new Error(`上传图片失败（HTTP ${response.status}）`);
    }
    const data = await response.json().catch(() => null);
    if (!data?.path) {
        throw new Error('上传图片失败（没有返回路径）');
    }
    return data.path;
}

async function ensureImageUrl(card) {
    if (!card.image) {
        return '';
    }
    const cacheKey = `${card.id}:${card.updatedAt}`;
    if (uploadCache.has(cacheKey)) {
        return uploadCache.get(cacheKey);
    }
    const blob = await getCardBlob(card);
    if (!blob) {
        return '';
    }
    let url = '';
    try {
        url = await uploadImage(card, blob);
    } catch (error) {
        console.warn('[card-deck] upload failed, using data URL', error);
        toast('图片上传失败，改用内嵌图片');
        url = await blobToDataUrl(blob);
    }
    uploadCache.set(cacheKey, url);
    return url;
}

/* ------------------------------------------------------------------ *
 * UI — panel
 * ------------------------------------------------------------------ */

function buildPanel() {
    if (document.getElementById(PANEL_ID)) {
        return;
    }

    const root = document.createElement('div');
    root.id = PANEL_ID;
    root.className = 'ttcd-root';
    root.hidden = true;
    root.dataset.view = 'list';
    root.innerHTML = `
<div class="ttcd-backdrop" data-act="close"></div>
<section class="ttcd-panel" role="dialog" aria-modal="true" aria-labelledby="ttcd-title">
    <header class="ttcd-head">
        <div class="ttcd-title" id="ttcd-title"><i class="fa-solid fa-id-card"></i><span>角色卡小库</span><em id="ttcd-count"></em></div>
        <div class="ttcd-head-actions">
            <button type="button" class="ttcd-icon-btn" data-act="new" title="新建角色卡" aria-label="新建角色卡"><i class="fa-solid fa-plus"></i></button>
            <button type="button" class="ttcd-icon-btn" data-act="import" title="导入角色卡（PNG / JSON）" aria-label="导入角色卡"><i class="fa-solid fa-file-import"></i></button>
            <button type="button" class="ttcd-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </header>

    <div class="ttcd-view ttcd-view-list" data-view="list">
        <div class="ttcd-toolbar">
            <input id="ttcd-search" class="ttcd-input" type="search" placeholder="搜名字或设定…" autocomplete="off">
        </div>
        <div class="ttcd-list" id="ttcd-list"></div>
        <div class="ttcd-placeholder" id="ttcd-empty" hidden>
            <i class="fa-solid fa-id-card"></i>
            <p>还没有角色卡</p>
            <small>点右上角「+」写一张，或导入现成的 PNG / JSON 角色卡。</small>
        </div>
        <div class="ttcd-placeholder" id="ttcd-nomatch" hidden>
            <i class="fa-solid fa-magnifying-glass"></i>
            <p>没有匹配的角色卡</p>
        </div>
    </div>

    <form class="ttcd-view ttcd-view-editor" data-view="editor" id="ttcd-editor" autocomplete="off">
        <div class="ttcd-editor-body">
            <label class="ttcd-field">
                <span>名字</span>
                <input id="ttcd-name" class="ttcd-input" maxlength="80" placeholder="角色名字">
            </label>
            <label class="ttcd-field">
                <span>设定 / 角色卡正文</span>
                <textarea id="ttcd-text" class="ttcd-input ttcd-textarea" rows="9" placeholder="随便写：性格、外貌、说话方式、背景故事、开场白……"></textarea>
            </label>
            <div class="ttcd-image-field">
                <div id="ttcd-preview" class="ttcd-preview"><i class="fa-solid fa-image"></i><span>还没有图片</span></div>
                <div class="ttcd-image-actions">
                    <button type="button" class="ttcd-btn" data-act="pick-image"><i class="fa-solid fa-upload"></i><span>选图</span></button>
                    <button type="button" class="ttcd-btn ttcd-btn-ghost" data-act="clear-image" id="ttcd-clear-image" hidden><i class="fa-solid fa-trash-can"></i><span>移除</span></button>
                </div>
            </div>
            <p class="ttcd-note">带图发送时，图片会作为附件随消息一起交给模型。模型需要支持看图，并在 Chat Completion 里保持「媒体内联」开启（默认开启）。</p>
        </div>
        <footer class="ttcd-editor-foot">
            <button type="button" class="ttcd-btn ttcd-btn-danger" data-act="delete" id="ttcd-delete"><i class="fa-solid fa-trash-can"></i><span>删除</span></button>
            <span class="ttcd-spacer"></span>
            <button type="button" class="ttcd-btn ttcd-btn-ghost" data-act="cancel">取消</button>
            <button type="submit" class="ttcd-btn ttcd-btn-primary">保存</button>
        </footer>
    </form>

    <div class="ttcd-toast" id="ttcd-toast" role="status" hidden></div>
    <input type="file" id="ttcd-file-image" accept="image/*" hidden>
    <input type="file" id="ttcd-file-import" accept=".png,.json,image/png,application/json" hidden>
</section>`;

    document.body.appendChild(root);

    els = {
        root,
        list: root.querySelector('#ttcd-list'),
        empty: root.querySelector('#ttcd-empty'),
        nomatch: root.querySelector('#ttcd-nomatch'),
        search: root.querySelector('#ttcd-search'),
        count: root.querySelector('#ttcd-count'),
        editor: root.querySelector('#ttcd-editor'),
        name: root.querySelector('#ttcd-name'),
        text: root.querySelector('#ttcd-text'),
        preview: root.querySelector('#ttcd-preview'),
        clearImage: root.querySelector('#ttcd-clear-image'),
        delete: root.querySelector('#ttcd-delete'),
        toast: root.querySelector('#ttcd-toast'),
        fileImage: root.querySelector('#ttcd-file-image'),
        fileImport: root.querySelector('#ttcd-file-import'),
    };

    bindPanelEvents();
}

function bindPanelEvents() {
    els.root.addEventListener('click', event => {
        const actionEl = event.target.closest('[data-act]');
        if (!actionEl) {
            const row = event.target.closest('.ttcd-card');
            if (row) {
                const card = findCard(row.dataset.id);
                if (card) {
                    openEditor(card);
                }
            }
            return;
        }

        const action = actionEl.dataset.act;
        if (action === 'close') {
            closePanel();
        } else if (action === 'new') {
            openEditor(null);
        } else if (action === 'import') {
            els.fileImport.click();
        } else if (action === 'pick-image') {
            els.fileImage.click();
        } else if (action === 'clear-image') {
            pendingBlob = null;
            pendingRemoveImage = true;
            refreshPreview();
        } else if (action === 'cancel') {
            showList();
        } else if (action === 'delete') {
            deleteEditing();
        } else if (action === 'send') {
            const row = actionEl.closest('.ttcd-card');
            const card = row ? findCard(row.dataset.id) : null;
            if (card) {
                sendCard(card, actionEl.dataset.mode === 'image');
            }
        }
    });

    els.editor.addEventListener('submit', event => {
        event.preventDefault();
        saveEditor();
    });

    els.search.addEventListener('input', () => {
        searchQuery = els.search.value.trim().toLowerCase();
        renderList();
    });

    els.fileImage.addEventListener('change', async () => {
        const file = els.fileImage.files?.[0];
        els.fileImage.value = '';
        if (!file) {
            return;
        }
        try {
            pendingBlob = await normalizeImage(file);
            pendingRemoveImage = false;
            refreshPreview();
        } catch (error) {
            toast(`图片读取失败：${shortError(error)}`);
        }
    });

    els.fileImport.addEventListener('change', async () => {
        const file = els.fileImport.files?.[0];
        els.fileImport.value = '';
        if (file) {
            await importCardFile(file);
        }
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && els.root && !els.root.hidden) {
            if (els.root.dataset.view === 'editor') {
                showList();
            } else {
                closePanel();
            }
        }
    });
}

function openPanel() {
    if (!els.root) {
        return;
    }
    els.root.hidden = false;
    els.search.value = '';
    searchQuery = '';
    showList();
    els.list.scrollTop = 0;
    window.requestAnimationFrame(() => {
        els.root.classList.add('is-open');
    });
}

function closePanel() {
    if (!els.root) {
        return;
    }
    els.root.classList.remove('is-open');
    window.setTimeout(() => {
        if (!els.root.classList.contains('is-open')) {
            els.root.hidden = true;
        }
    }, 180);
}

function showList() {
    editing = null;
    pendingBlob = null;
    pendingRemoveImage = false;
    if (previewObjectUrl) {
        URL.revokeObjectURL(previewObjectUrl);
        previewObjectUrl = null;
    }
    els.root.dataset.view = 'list';
    renderList();
}

function openEditor(card) {
    editing = card
        ? { ...card }
        : { id: '', name: '', text: '', image: null, createdAt: 0, updatedAt: 0 };
    pendingBlob = null;
    pendingRemoveImage = false;
    els.name.value = editing.name || '';
    els.text.value = editing.text || '';
    els.delete.hidden = !card;
    els.root.dataset.view = 'editor';
    refreshPreview();
    els.editor.scrollTop = 0;
}

async function refreshPreview() {
    const seq = ++previewSeq;
    if (previewObjectUrl) {
        URL.revokeObjectURL(previewObjectUrl);
        previewObjectUrl = null;
    }

    let url = '';
    if (pendingBlob) {
        previewObjectUrl = URL.createObjectURL(pendingBlob);
        url = previewObjectUrl;
    } else if (editing?.image) {
        url = await imageUrl(editing);
    }

    if (seq !== previewSeq) {
        return;
    }

    els.preview.textContent = '';
    if (url) {
        const img = new Image();
        img.src = url;
        img.alt = '角色图片预览';
        els.preview.appendChild(img);
        els.preview.classList.add('has-image');
        els.clearImage.hidden = false;
    } else {
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-image';
        const label = document.createElement('span');
        label.textContent = '还没有图片';
        els.preview.append(icon, label);
        els.preview.classList.remove('has-image');
        els.clearImage.hidden = true;
    }
}

/* ------------------------------------------------------------------ *
 * UI — card list
 * ------------------------------------------------------------------ */

function renderList() {
    if (!els.list) {
        return;
    }
    const query = searchQuery;
    const filtered = cards.filter(card => {
        if (!query) {
            return true;
        }
        return `${card.name}\n${card.text}`.toLowerCase().includes(query);
    });

    els.list.textContent = '';
    for (const card of filtered) {
        els.list.appendChild(renderCardRow(card));
    }

    els.empty.hidden = cards.length > 0;
    els.nomatch.hidden = !(cards.length > 0 && filtered.length === 0);
    if (els.count) {
        els.count.textContent = cards.length ? String(cards.length) : '';
    }
}

function renderCardRow(card) {
    const row = document.createElement('article');
    row.className = 'ttcd-card';
    row.dataset.id = card.id;

    const cover = document.createElement('div');
    cover.className = 'ttcd-cover';
    const fallback = document.createElement('i');
    fallback.className = 'fa-solid fa-user';
    cover.appendChild(fallback);

    const main = document.createElement('div');
    main.className = 'ttcd-card-main';
    const name = document.createElement('div');
    name.className = 'ttcd-card-name';
    name.textContent = card.name;
    const desc = document.createElement('div');
    desc.className = 'ttcd-card-desc';
    desc.textContent = previewText(card.text) || '（还没写设定）';
    main.append(name, desc);

    const actions = document.createElement('div');
    actions.className = 'ttcd-card-actions';
    const send = makeButton('发送', 'fa-paper-plane', 'send', 'text', '把这张卡发到当前聊天');
    const sendImage = makeButton('带图', 'fa-image', 'send', 'image', '把卡和图片一起发给 AI');
    sendImage.disabled = !card.image;
    actions.append(send, sendImage);

    row.append(cover, main, actions);
    loadCover(cover, card);
    return row;
}

function makeButton(label, icon, action, mode, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ttcd-btn ttcd-btn-small';
    button.dataset.act = action;
    if (mode) {
        button.dataset.mode = mode;
    }
    button.title = title || label;
    const iconEl = document.createElement('i');
    iconEl.className = `fa-solid ${icon}`;
    const textEl = document.createElement('span');
    textEl.textContent = label;
    button.append(iconEl, textEl);
    return button;
}

async function loadCover(cover, card) {
    const url = await imageUrl(card);
    if (!url || !cover.isConnected) {
        return;
    }
    const img = new Image();
    img.alt = '';
    img.src = url;
    cover.textContent = '';
    cover.appendChild(img);
    cover.classList.add('has-image');
}

function findCard(id) {
    return cards.find(card => card.id === id) || null;
}

/* ------------------------------------------------------------------ *
 * Editing
 * ------------------------------------------------------------------ */

function makeId() {
    if (window.crypto?.randomUUID) {
        return window.crypto.randomUUID();
    }
    return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

async function saveEditor() {
    const name = els.name.value.trim();
    const text = els.text.value.trim();
    if (!name) {
        toast('先给角色起个名字');
        els.name.focus();
        return;
    }

    const isNew = !editing?.id;
    const id = editing?.id || makeId();
    let image = editing?.image || null;

    try {
        if (pendingBlob) {
            const previous = editing?.image;
            image = await saveImageBlob(id, pendingBlob);
            if (previous?.key && previous.key !== image.key) {
                await deleteImageBlob(previous);
            }
        } else if (pendingRemoveImage && image) {
            await deleteImageBlob(image);
            image = null;
        }
    } catch (error) {
        console.error('[card-deck] image save failed', error);
        toast(`图片保存失败：${shortError(error)}`);
        return;
    }

    const now = Date.now();
    const record = {
        id,
        name,
        text,
        image,
        createdAt: editing?.createdAt || now,
        updatedAt: now,
    };

    const index = cards.findIndex(card => card.id === id);
    if (index >= 0) {
        cards[index] = record;
    } else {
        cards.unshift(record);
    }

    try {
        await persistCards();
    } catch (error) {
        console.error('[card-deck] persist failed', error);
        toast(`保存失败：${shortError(error)}`);
        return;
    }

    toast(isNew ? '角色卡已保存' : '已更新');
    showList();
}

async function deleteEditing() {
    if (!editing?.id) {
        return;
    }
    const confirmed = await confirmDialog(`删除「${editing.name}」？这个操作不能撤销。`);
    if (!confirmed) {
        return;
    }
    const card = findCard(editing.id);
    if (card?.image) {
        await deleteImageBlob(card.image);
    }
    cards = cards.filter(item => item.id !== editing.id);
    try {
        await persistCards();
    } catch (error) {
        toast(`删除失败：${shortError(error)}`);
        return;
    }
    toast('已删除');
    showList();
}

async function confirmDialog(text) {
    try {
        if (ctx?.callGenericPopup && ctx.POPUP_TYPE) {
            const result = await ctx.callGenericPopup(text, ctx.POPUP_TYPE.CONFIRM);
            return result === ctx.POPUP_RESULT?.AFFIRMATIVE;
        }
    } catch (error) {
        console.warn('[card-deck] popup failed', error);
    }
    return window.confirm(text);
}

/* ------------------------------------------------------------------ *
 * Import
 * ------------------------------------------------------------------ */

async function importCardFile(file) {
    try {
        let card;
        let blob = null;

        if (file.type === 'image/png' || /\.png$/i.test(file.name)) {
            const raw = extractPngCard(new Uint8Array(await file.arrayBuffer()));
            card = normalizeTavernCard(raw);
            blob = await normalizeImage(file);
        } else if (file.type === 'application/json' || /\.json$/i.test(file.name)) {
            const raw = JSON.parse(await file.text());
            card = normalizeTavernCard(raw);
        } else if (/\.charx$/i.test(file.name)) {
            toast('暂不支持 .charx，请先导出 PNG 或 JSON 再导入');
            return;
        } else {
            toast('只支持 PNG 和 JSON 角色卡');
            return;
        }

        const id = makeId();
        const now = Date.now();
        const image = blob ? await saveImageBlob(id, blob) : null;
        cards.unshift({
            id,
            name: card.name,
            text: card.text,
            image,
            createdAt: now,
            updatedAt: now,
        });
        await persistCards();
        showList();
        toast(`已导入「${card.name}」`);
    } catch (error) {
        console.error('[card-deck] import failed', error);
        toast(`导入失败：${shortError(error)}`);
    }
}

/* ------------------------------------------------------------------ *
 * Sending
 * ------------------------------------------------------------------ */

async function sendCard(card, withImage) {
    if (busy) {
        return;
    }
    if (!ctx) {
        toast('酒馆还没就绪，稍后再试');
        return;
    }
    if (!Array.isArray(ctx.chat) || !ctx.getCurrentChatId?.()) {
        toast('先打开一个聊天再发角色卡');
        return;
    }

    busy = true;
    els.root.classList.add('is-busy');
    try {
        const body = composeMessage(card, { rolePrompt: settings.rolePrompt });
        let media = null;

        if (withImage) {
            if (!card.image) {
                toast('这张卡还没有图片，先发文字版');
            } else {
                const url = await ensureImageUrl(card);
                if (url) {
                    media = { url, type: 'image', title: card.name, source: 'upload' };
                }
            }
        }

        const message = {
            name: ctx.name1 || 'You',
            is_user: true,
            is_system: false,
            send_date: Date.now(),
            mes: body,
            extra: {},
        };
        if (media) {
            message.extra.media = [media];
            message.extra.inline_image = true;
        }

        ctx.chat.push(message);
        const messageId = ctx.chat.length - 1;

        try {
            await ctx.saveChat?.();
        } catch (error) {
            console.warn('[card-deck] saveChat failed', error);
        }
        try {
            ctx.addOneMessage?.(message);
        } catch (error) {
            console.warn('[card-deck] addOneMessage failed', error);
        }
        try {
            await ctx.eventSource?.emit?.(ctx.eventTypes?.MESSAGE_SENT, messageId);
        } catch (error) {
            console.warn('[card-deck] MESSAGE_SENT emit failed', error);
        }

        if (settings.closeAfterSend) {
            closePanel();
        }

        if (settings.autoReply) {
            Promise.resolve()
                .then(() => ctx.generate('normal'))
                .catch(error => {
                    console.error('[card-deck] generate failed', error);
                    toast(`卡已发出，但生成回复失败：${shortError(error)}`);
                });
        } else {
            toast(media ? '卡和图片已发给 AI' : '卡已发给 AI');
        }
    } catch (error) {
        console.error('[card-deck] send failed', error);
        toast(`发送失败：${shortError(error)}`);
    } finally {
        busy = false;
        els.root.classList.remove('is-busy');
    }
}

/* ------------------------------------------------------------------ *
 * Settings drawer
 * ------------------------------------------------------------------ */

function mountSettingsPanel() {
    whenElement('#extensions_settings2', host => {
        if (!host || document.getElementById('ttcd-settings-block')) {
            return;
        }
        const block = document.createElement('div');
        block.id = 'ttcd-settings-block';
        block.className = 'extension_container ttcd-settings-block';
        block.innerHTML = `
<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
        <b>角色卡小库</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <label class="checkbox_label"><input type="checkbox" id="ttcd-opt-autoreply"><span>发送后自动生成回复</span></label>
        <label class="checkbox_label"><input type="checkbox" id="ttcd-opt-role"><span>附一句「请以该角色身份互动」</span></label>
        <label class="checkbox_label"><input type="checkbox" id="ttcd-opt-close"><span>发送后关掉面板</span></label>
        <div class="menu_button menu_button_icon" id="ttcd-open-from-settings">
            <i class="fa-solid fa-id-card"></i><span>打开角色卡面板</span>
        </div>
        <small class="ttcd-note">图片要真的给模型看：模型需支持看图，且 Chat Completion 里「媒体内联」保持开启（默认开启）。</small>
    </div>
</div>`;
        host.appendChild(block);

        const autoReply = block.querySelector('#ttcd-opt-autoreply');
        const rolePrompt = block.querySelector('#ttcd-opt-role');
        const closeAfter = block.querySelector('#ttcd-opt-close');
        autoReply.checked = Boolean(settings.autoReply);
        rolePrompt.checked = Boolean(settings.rolePrompt);
        closeAfter.checked = Boolean(settings.closeAfterSend);

        autoReply.addEventListener('change', () => {
            settings.autoReply = autoReply.checked;
            persistSettings().catch(error => console.warn('[card-deck] save settings failed', error));
        });
        rolePrompt.addEventListener('change', () => {
            settings.rolePrompt = rolePrompt.checked;
            persistSettings().catch(error => console.warn('[card-deck] save settings failed', error));
        });
        closeAfter.addEventListener('change', () => {
            settings.closeAfterSend = closeAfter.checked;
            persistSettings().catch(error => console.warn('[card-deck] save settings failed', error));
        });

        block.querySelector('#ttcd-open-from-settings').addEventListener('click', openPanel);
    });
}

/* ------------------------------------------------------------------ *
 * Entry points
 * ------------------------------------------------------------------ */

function mountEntryPoints() {
    whenElement('#leftSendForm', host => {
        if (!host || document.getElementById('ttcd-open-button')) {
            return;
        }
        const button = document.createElement('div');
        button.id = 'ttcd-open-button';
        button.className = 'fa-solid fa-id-card interactable ttcd-open-button';
        button.title = '角色卡小库';
        button.setAttribute('role', 'button');
        button.setAttribute('aria-label', '打开角色卡小库');
        button.tabIndex = 0;
        button.addEventListener('click', openPanel);
        button.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openPanel();
            }
        });
        host.insertBefore(button, host.firstChild);
    });

    whenElement('#extensionsMenu', menu => {
        if (!menu || document.getElementById('ttcd-menu-item')) {
            return;
        }
        const item = document.createElement('div');
        item.id = 'ttcd-menu-item';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-id-card';
        const label = document.createElement('span');
        label.textContent = '角色卡小库';
        item.append(icon, label);
        item.addEventListener('click', () => {
            openPanel();
        });
        menu.appendChild(item);
    });
}

/* ------------------------------------------------------------------ *
 * Toast
 * ------------------------------------------------------------------ */

function toast(message) {
    if (!els.toast || els.root?.hidden) {
        if (window.toastr?.info) {
            window.toastr.info(message);
        } else {
            console.log('[card-deck]', message);
        }
        return;
    }
    els.toast.textContent = message;
    els.toast.hidden = false;
    els.toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
        els.toast.classList.remove('is-visible');
        window.setTimeout(() => {
            if (!els.toast.classList.contains('is-visible')) {
                els.toast.hidden = true;
            }
        }, 200);
    }, 2600);
}

function shortError(error) {
    const message = error?.message || String(error || '');
    return message.length > 120 ? `${message.slice(0, 119)}…` : message;
}
