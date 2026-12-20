/**
 * Card Deck — 角色卡小库
 *
 * A small local character-card shelf for TauriTavern (and SillyTavern):
 * write a card with a small gallery of images, then bring the character
 * into the current scene. The card is injected into the model context
 * invisibly, and the AI narrates the story and the character's entrance.
 */

import {
    DEFAULT_SETTINGS,
    ENTRANCE_MODES,
    buildCastBlock,
    buildCastEntranceInstruction,
    buildEntranceInstruction,
    extFromMime,
    extractPngCard,
    normalizeTavernCard,
    previewText,
} from './lib.js';

const NS = 'card-deck';
const LS_PREFIX = 'carddeck.';
const KEY_CHARACTER = 'card-deck.character';
const KEY_ENTRANCE = 'card-deck.entrance';
const POSITION_IN_CHAT = 1;
const CHARACTER_DEPTH = 4;
const ENTRANCE_DEPTH = 0;
const ROLE_SYSTEM = 0;
const MAX_IMAGE_EDGE = 1024;
const IMAGE_QUALITY = 0.86;
const MAX_ORIGINAL_BYTES = 2.5 * 1024 * 1024;
const PANEL_ID = 'ttcd-root';
const DEFAULT_FOLDER_ID = 'default';

let ctx = null;
let store = null;
let cards = [];
let settings = { ...DEFAULT_SETTINGS };
let activeCardIds = [];
let folders = [{ id: DEFAULT_FOLDER_ID, name: '默认' }];
let currentFolderId = DEFAULT_FOLDER_ID;
let folderEditing = false;
let selecting = false;
const selectedIds = new Set();
let editing = null;
let searchQuery = '';
let generating = false;
let els = {};
let toastTimer = null;
let imageSalt = 0;
let entering = false;

const imageUrlCache = new Map();
const pendingUrls = new Map();
const uploadCache = new Map();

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
    bindChatEvents();

    window.setTimeout(syncActiveCast, 400);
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

/**
 * Refresh the cached context on demand. Hosts may replace chat_metadata
 * (and other context fields) when a chat is reloaded or messages are reset,
 * so anything that reads or writes per-chat state must use the latest one.
 */
function liveCtx() {
    try {
        const fresh = window.SillyTavern?.getContext?.();
        if (fresh) {
            ctx = fresh;
            return fresh;
        }
    } catch (error) {
        console.warn('[card-deck] refreshing context failed', error);
    }
    return ctx;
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
    const savedFolders = await storeGet('folders');
    normalizeFolders(savedFolders);
    if (savedFolders === null) {
        await persistFolders();
    }

    const savedCards = await storeGet('cards');
    if (Array.isArray(savedCards)) {
        const known = new Set(folders.map(folder => folder.id));
        cards = savedCards.filter(isCardRecord).map(value => normalizeRecord(value, known));
    }
    const savedSettings = await storeGet('settings');
    if (savedSettings && typeof savedSettings === 'object' && !Array.isArray(savedSettings)) {
        settings = { ...DEFAULT_SETTINGS, ...savedSettings };
    }
}

function normalizeFolders(raw) {
    const list = [];
    const seen = new Set();
    if (raw && Array.isArray(raw.folders)) {
        for (const folder of raw.folders) {
            if (!folder || typeof folder !== 'object') {
                continue;
            }
            const id = typeof folder.id === 'string' && folder.id ? folder.id : makeId();
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            const name = typeof folder.name === 'string' && folder.name.trim()
                ? folder.name.trim().slice(0, 48)
                : '未命名文件夹';
            list.push({ id, name });
        }
    }
    if (!list.some(folder => folder.id === DEFAULT_FOLDER_ID)) {
        list.unshift({ id: DEFAULT_FOLDER_ID, name: '默认' });
    }
    folders = list;
    currentFolderId = list.some(folder => folder.id === raw?.currentFolderId)
        ? raw.currentFolderId
        : (list.some(folder => folder.id === DEFAULT_FOLDER_ID) ? DEFAULT_FOLDER_ID : list[0].id);
}

async function persistFolders() {
    await storeSet('folders', { folders, currentFolderId });
}

function isCardRecord(value) {
    return Boolean(value) && typeof value === 'object'
        && typeof value.id === 'string'
        && typeof value.name === 'string';
}

function normalizeRecord(value, knownFolders = new Set([DEFAULT_FOLDER_ID])) {
    const now = Date.now();
    const entrance = value.entrance && typeof value.entrance === 'object' ? value.entrance : {};

    let rawImages = [];
    if (Array.isArray(value.images)) {
        rawImages = value.images;
    } else if (value.image && typeof value.image === 'object') {
        rawImages = [value.image];
    }
    const images = rawImages
        .filter(image => image && typeof image === 'object'
            && (typeof image.key === 'string' || typeof image.dataUrl === 'string'))
        .map(image => ({
            key: typeof image.key === 'string' ? image.key : null,
            dataUrl: typeof image.dataUrl === 'string' ? image.dataUrl : null,
            mime: typeof image.mime === 'string' ? image.mime : 'image/png',
        }));

    let activeImage = Number(value.activeImage);
    if (!Number.isFinite(activeImage) || activeImage < 0 || activeImage >= images.length) {
        activeImage = 0;
    }

    return {
        id: value.id,
        name: value.name,
        text: typeof value.text === 'string' ? value.text : '',
        images,
        activeImage,
        folderId: knownFolders.has(value.folderId) ? value.folderId : DEFAULT_FOLDER_ID,
        firstMessage: typeof value.firstMessage === 'string' ? value.firstMessage : '',
        entrance: {
            mode: Object.values(ENTRANCE_MODES).includes(entrance.mode) ? entrance.mode : ENTRANCE_MODES.NATURAL,
            custom: typeof entrance.custom === 'string' ? entrance.custom : '',
        },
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
 * Chat metadata — which card is in the scene for this chat
 * ------------------------------------------------------------------ */

function readActiveIds() {
    try {
        const extension = liveCtx()?.chatMetadata?.extensions?.[NS];
        let ids = extension?.activeCardIds;
        if (!Array.isArray(ids)) {
            ids = extension?.activeCardId ? [extension.activeCardId] : [];
        }
        return [...new Set(ids.filter(id => typeof id === 'string' && id))];
    } catch {
        return [];
    }
}

function writeActiveIds(ids) {
    const context = liveCtx();
    const metadata = context?.chatMetadata;
    if (!metadata) {
        return;
    }
    if (!metadata.extensions || typeof metadata.extensions !== 'object') {
        metadata.extensions = {};
    }
    const current = metadata.extensions[NS] && typeof metadata.extensions[NS] === 'object'
        ? metadata.extensions[NS]
        : {};
    metadata.extensions[NS] = {
        ...current,
        activeCardId: null,
        activeCardIds: [...new Set(ids)].filter(Boolean),
    };
    try {
        (context.saveMetadataDebounced || context.saveMetadata)?.();
    } catch (error) {
        console.warn('[card-deck] saving chat metadata failed', error);
    }
}

function readPendingIds() {
    try {
        const extension = liveCtx()?.chatMetadata?.extensions?.[NS];
        const ids = extension?.pendingCardIds;
        return Array.isArray(ids)
            ? [...new Set(ids.filter(id => typeof id === 'string' && id))]
            : [];
    } catch {
        return [];
    }
}

function writePendingIds(ids) {
    const context = liveCtx();
    const metadata = context?.chatMetadata;
    if (!metadata) {
        return;
    }
    if (!metadata.extensions || typeof metadata.extensions !== 'object') {
        metadata.extensions = {};
    }
    const current = metadata.extensions[NS] && typeof metadata.extensions[NS] === 'object'
        ? metadata.extensions[NS]
        : {};
    metadata.extensions[NS] = {
        ...current,
        pendingCardIds: [...new Set(Array.isArray(ids) ? ids : [])].filter(Boolean),
    };
    try {
        (context.saveMetadataDebounced || context.saveMetadata)?.();
    } catch (error) {
        console.warn('[card-deck] saving pending cast failed', error);
    }
}

function readArmedImages() {
    try {
        const extension = liveCtx()?.chatMetadata?.extensions?.[NS];
        let list = extension?.armedImages;
        if (!Array.isArray(list)) {
            list = extension?.armedImage && typeof extension.armedImage === 'object'
                ? [extension.armedImage]
                : [];
        }
        return list.filter(item => item && typeof item.cardId === 'string');
    } catch {
        return [];
    }
}

function writeArmedImages(list) {
    const context = liveCtx();
    const metadata = context?.chatMetadata;
    if (!metadata) {
        return;
    }
    if (!metadata.extensions || typeof metadata.extensions !== 'object') {
        metadata.extensions = {};
    }
    const current = metadata.extensions[NS] && typeof metadata.extensions[NS] === 'object'
        ? metadata.extensions[NS]
        : {};
    metadata.extensions[NS] = {
        ...current,
        armedImage: null,
        armedImages: Array.isArray(list) ? list : [],
    };
    try {
        (context.saveMetadataDebounced || context.saveMetadata)?.();
    } catch (error) {
        console.warn('[card-deck] saving armed images failed', error);
    }
}

function isArmedFor(cardId) {
    return readArmedImages().some(item => item.cardId === cardId);
}

function armedEntry(card, image) {
    const index = card.images.findIndex(item => item === image);
    return {
        cardId: card.id,
        imageKey: image?.key || null,
        imageIndex: index >= 0 ? index : Math.max(0, Number(card.activeImage) || 0),
    };
}

function armImage(card, image, silent = false) {
    if (!card || !image) {
        return;
    }
    const next = readArmedImages().filter(item => item.cardId !== card.id);
    next.push(armedEntry(card, image));
    writeArmedImages(next);
    renderList();
    if (!silent) {
        toast('已开启：下一条消息会带上这张图');
    }
}

function disarmImageFor(cardId, silent = false) {
    const current = readArmedImages();
    const next = current.filter(item => item.cardId !== cardId);
    if (next.length === current.length) {
        return;
    }
    writeArmedImages(next);
    renderList();
    if (els.imageStory && editing && editing.id === cardId) {
        els.imageStory.checked = false;
    }
    if (!silent) {
        toast('已关闭图片参与剧情');
    }
}

function disarmAllArmed(silent = false) {
    if (!readArmedImages().length) {
        return;
    }
    writeArmedImages([]);
    renderList();
    if (els.imageStory) {
        els.imageStory.checked = false;
    }
    if (!silent) {
        toast('已取消所有待发图片');
    }
}

function syncActiveCast() {
    const ids = readActiveIds();
    const valid = ids.filter(id => findCard(id));
    if (valid.length !== ids.length) {
        writeActiveIds(valid);
    }
    activeCardIds = valid;
    applyCharacterPrompt(activeCast());
    renderActiveBanner();
    renderList();
}

function activeCast() {
    return activeCardIds.map(findCard).filter(Boolean);
}

/* ------------------------------------------------------------------ *
 * Invisible prompt injection
 * ------------------------------------------------------------------ */

function applyCharacterPrompt(cards) {
    const context = liveCtx();
    if (!context?.setExtensionPrompt) {
        return;
    }
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    try {
        context.setExtensionPrompt(
            KEY_CHARACTER,
            list.length ? buildCastBlock(list) : '',
            list.length ? POSITION_IN_CHAT : -1,
            list.length ? CHARACTER_DEPTH : 0,
            false,
            ROLE_SYSTEM,
        );
    } catch (error) {
        console.warn('[card-deck] injecting character prompt failed', error);
    }
}

/**
 * Put the current cast back into the extension prompt. Hosts clear
 * extension_prompts when story messages are reset or the chat is reloaded;
 * calling this restores the character profiles before the next generation.
 */
function reinjectActiveCast() {
    const ids = readActiveIds();
    const cast = ids.map(findCard).filter(Boolean);
    activeCardIds = cast.map(card => card.id);
    applyCharacterPrompt(cast);
    renderActiveBanner();
    return cast;
}

function clearEntrancePrompt() {
    try {
        liveCtx()?.setExtensionPrompt?.(KEY_ENTRANCE, '', -1, 0, false, ROLE_SYSTEM);
    } catch (error) {
        console.warn('[card-deck] clearing entrance prompt failed', error);
    }
}

function readPlayerInput() {
    const textarea = document.getElementById('send_textarea');
    return String(textarea?.value || '').trim();
}

function generateEntrance(cards, playerInput = '') {
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    if (!list.length) {
        return;
    }
    if (generating) {
        toast('正在生成，稍等一下');
        return;
    }
    if (!ctx?.generate) {
        toast('当前环境不能生成回复');
        return;
    }

    const mode = list[0]?.entrance?.mode || ENTRANCE_MODES.NATURAL;
    let direction = playerInput;
    if (mode === ENTRANCE_MODES.INPUT && !direction) {
        direction = readPlayerInput();
    }
    if (mode === ENTRANCE_MODES.INPUT && !direction) {
        toast('输入框空着：先写一句想让 ta 怎么出场');
        return;
    }

    generating = true;
    const instruction = buildCastEntranceInstruction(list, mode, list[0]?.entrance?.custom, direction);
    try {
        ctx.setExtensionPrompt?.(
            KEY_ENTRANCE,
            instruction,
            POSITION_IN_CHAT,
            ENTRANCE_DEPTH,
            false,
            ROLE_SYSTEM,
        );
    } catch (error) {
        console.warn('[card-deck] injecting entrance prompt failed', error);
    }

    Promise.resolve()
        .then(() => ctx.generate('normal'))
        .catch(error => {
            console.error('[card-deck] entrance generation failed', error);
            toast(`出场失败：${shortError(error)}`);
        })
        .finally(() => {
            generating = false;
            clearEntrancePrompt();
        });
}

/* ------------------------------------------------------------------ *
 * Images
 * ------------------------------------------------------------------ */

function activeImageOf(card) {
    if (!card?.images?.length) {
        return null;
    }
    const index = Math.min(Math.max(0, Number(card.activeImage) || 0), card.images.length - 1);
    return card.images[index];
}

async function getImageBlob(image) {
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

function objectUrlForBlob(blob) {
    if (!pendingUrls.has(blob)) {
        pendingUrls.set(blob, URL.createObjectURL(blob));
    }
    return pendingUrls.get(blob);
}

function clearPendingUrls() {
    for (const url of pendingUrls.values()) {
        URL.revokeObjectURL(url);
    }
    pendingUrls.clear();
}

async function imageUrlFor(image) {
    if (!image) {
        return '';
    }
    if (image.blob) {
        return objectUrlForBlob(image.blob);
    }
    if (image.dataUrl) {
        return image.dataUrl;
    }
    if (!image.key) {
        return '';
    }
    if (imageUrlCache.has(image.key)) {
        return imageUrlCache.get(image.key);
    }
    const blob = await getImageBlob(image);
    if (!blob) {
        return '';
    }
    const url = URL.createObjectURL(blob);
    imageUrlCache.set(image.key, url);
    return url;
}

function imageUrl(card) {
    return imageUrlFor(activeImageOf(card));
}

function nextImageKey(id) {
    imageSalt += 1;
    return `img_${id}_${Date.now().toString(36)}${imageSalt.toString(36)}`;
}

async function saveImageBlob(id, blob) {
    const mime = blob.type || 'image/png';
    if (store) {
        const key = `${nextImageKey(id)}.${extFromMime(mime)}`;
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
        imageUrlCache.delete(image.key);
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

async function uploadImageFor(card, image) {
    const cacheKey = image.key || '';
    if (cacheKey && uploadCache.has(cacheKey)) {
        return uploadCache.get(cacheKey);
    }
    const blob = await getImageBlob(image);
    if (!blob) {
        throw new Error('图片读取失败');
    }
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx?.getRequestHeaders
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            image: await blobToBase64(blob),
            format: extFromMime(blob.type),
            ch_name: 'card-deck',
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
    if (cacheKey) {
        uploadCache.set(cacheKey, data.path);
    }
    return data.path;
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
            <button type="button" class="ttcd-icon-btn" data-act="toggle-select" id="ttcd-select-btn" title="多选角色，一次性上场" aria-label="多选角色"><i class="fa-solid fa-check-double"></i></button>
            <button type="button" class="ttcd-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </header>

    <div class="ttcd-active" id="ttcd-active" hidden>
        <div class="ttcd-active-main"><i class="fa-solid fa-user-check"></i><span>在场：<b id="ttcd-active-name"></b></span></div>
        <div class="ttcd-active-actions">
            <button type="button" class="ttcd-btn ttcd-btn-small" data-act="reenter" title="让在场角色再出场一次"><i class="fa-solid fa-rotate-right"></i><span>再出场</span></button>
            <button type="button" class="ttcd-btn ttcd-btn-small ttcd-btn-ghost" data-act="remove-active" title="撤下全部在场角色"><i class="fa-solid fa-xmark"></i><span>撤下</span></button>
        </div>
    </div>

    <div class="ttcd-pending" id="ttcd-pending" hidden>
        <div class="ttcd-pending-main"><i class="fa-solid fa-hourglass-half"></i><span>待发：<b id="ttcd-pending-name"></b> <em>（发下一条消息时注入）</em></span></div>
        <button type="button" class="ttcd-btn ttcd-btn-small ttcd-btn-ghost" data-act="pending-clear" title="取消待发角色"><i class="fa-solid fa-xmark"></i><span>取消</span></button>
    </div>

    <div class="ttcd-folder-bar">
        <div class="ttcd-folders" id="ttcd-folders"></div>
        <div class="ttcd-folder-actions">
            <button type="button" class="ttcd-icon-btn ttcd-folder-btn" data-act="new-folder" title="新建文件夹" aria-label="新建文件夹"><i class="fa-solid fa-folder-plus"></i></button>
            <button type="button" class="ttcd-icon-btn ttcd-folder-btn" data-act="toggle-folder-edit" id="ttcd-folder-edit-btn" title="管理文件夹" aria-label="管理文件夹"><i class="fa-solid fa-pen"></i></button>
        </div>
    </div>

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
                <span>文件夹</span>
                <select id="ttcd-folder" class="ttcd-input ttcd-select"></select>
            </label>
            <label class="ttcd-field">
                <span>设定 / 角色卡正文</span>
                <textarea id="ttcd-text" class="ttcd-input ttcd-textarea" rows="7" placeholder="随便写：性格、外貌、说话方式、背景故事……这段只会注入给 AI，不会出现在聊天里"></textarea>
            </label>
            <label class="ttcd-field">
                <span>出场方式</span>
                <select id="ttcd-entrance" class="ttcd-input ttcd-select">
                    <option value="natural">自然出场（动作 / 环境带出）</option>
                    <option value="input">按玩家输入框</option>
                    <option value="first">按卡里的开场白</option>
                    <option value="narration">先旁白，再开口</option>
                    <option value="custom">自定义出场提示</option>
                </select>
            </label>
            <label class="ttcd-field" id="ttcd-input-field" hidden>
                <span>按玩家输入框</span>
                <small class="ttcd-note">上场时会读输入框里你现在写的那句，作为出场依据；那句话不会自动发出去。</small>
            </label>
            <label class="ttcd-field" id="ttcd-custom-field" hidden>
                <span>自定义出场提示</span>
                <textarea id="ttcd-custom" class="ttcd-input" rows="3" placeholder="例：让 {name} 从雨里推门进来，先不说话，只看着用户。"></textarea>
            </label>
            <div class="ttcd-image-field">
                <div class="ttcd-gallery" id="ttcd-gallery"></div>
                <div class="ttcd-image-actions">
                    <button type="button" class="ttcd-btn" data-act="pick-images"><i class="fa-solid fa-images"></i><span>加图片</span></button>
                    <span class="ttcd-gallery-count" id="ttcd-gallery-count"></span>
                </div>
                <label class="checkbox_label ttcd-story-toggle">
                    <input type="checkbox" id="ttcd-image-story">
                    <span>图片参与剧情（保存后，下一条消息自动带图）</span>
                </label>
            </div>
            <p class="ttcd-note">可以放多张图，点缩略图切换当前图；列表里也能直接「换图」。上场后角色卡只注入给 AI，不会作为消息出现在聊天里；图片只在本地面板用，不发给模型。</p>
        </div>
        <footer class="ttcd-editor-foot">
            <button type="button" class="ttcd-btn ttcd-btn-danger" data-act="delete" id="ttcd-delete"><i class="fa-solid fa-trash-can"></i><span>删除</span></button>
            <span class="ttcd-spacer"></span>
            <button type="button" class="ttcd-btn ttcd-btn-ghost" data-act="cancel">取消</button>
            <button type="submit" class="ttcd-btn ttcd-btn-primary">保存</button>
        </footer>
    </form>

    <div class="ttcd-select-bar" id="ttcd-select-bar" hidden>
        <span>已选 <b id="ttcd-selected-count">0</b> 个</span>
        <button type="button" class="ttcd-btn ttcd-btn-small" data-act="select-bring"><i class="fa-solid fa-hourglass-half"></i><span>待发</span></button>
        <button type="button" class="ttcd-btn ttcd-btn-small ttcd-btn-primary" data-act="select-bring-image"><i class="fa-solid fa-images"></i><span>带图待发</span></button>
        <button type="button" class="ttcd-btn ttcd-btn-small ttcd-btn-ghost" data-act="select-clear">取消</button>
    </div>

    <div class="ttcd-toast" id="ttcd-toast" role="status" hidden></div>
    <input type="file" id="ttcd-file-images" accept="image/*" multiple hidden>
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
        active: root.querySelector('#ttcd-active'),
        activeName: root.querySelector('#ttcd-active-name'),
        pending: root.querySelector('#ttcd-pending'),
        folders: root.querySelector('#ttcd-folders'),
        folderEditBtn: root.querySelector('#ttcd-folder-edit-btn'),
        folderSelect: root.querySelector('#ttcd-folder'),
        pendingName: root.querySelector('#ttcd-pending-name'),
        selectBar: root.querySelector('#ttcd-select-bar'),
        selectedCount: root.querySelector('#ttcd-selected-count'),
        selectBtn: root.querySelector('#ttcd-select-btn'),
        editor: root.querySelector('#ttcd-editor'),
        name: root.querySelector('#ttcd-name'),
        text: root.querySelector('#ttcd-text'),
        entrance: root.querySelector('#ttcd-entrance'),
        inputField: root.querySelector('#ttcd-input-field'),
        customField: root.querySelector('#ttcd-custom-field'),
        custom: root.querySelector('#ttcd-custom'),
        gallery: root.querySelector('#ttcd-gallery'),
        galleryCount: root.querySelector('#ttcd-gallery-count'),
        imageStory: root.querySelector('#ttcd-image-story'),
        delete: root.querySelector('#ttcd-delete'),
        toast: root.querySelector('#ttcd-toast'),
        fileImages: root.querySelector('#ttcd-file-images'),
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
                    if (selecting) {
                        toggleSelected(card.id);
                    } else {
                        openEditor(card);
                    }
                }
            }
            return;
        }

        const action = actionEl.dataset.act;
        if (action === 'close') {
            closePanel();
        } else if (action === 'new') {
            openEditor(null);
        } else if (action === 'new-folder') {
            createFolder();
        } else if (action === 'toggle-folder-edit') {
            folderEditing = !folderEditing;
            renderFolders();
        } else if (action === 'delete-folder') {
            const folder = folders.find(item => item.id === actionEl.dataset.id);
            if (folder) {
                deleteFolder(folder);
            }
        } else if (action === 'import') {
            els.fileImport.click();
        } else if (action === 'toggle-select') {
            toggleSelectMode();
        } else if (action === 'pick-images') {
            els.fileImages.click();
        } else if (action === 'set-image') {
            setEditorImage(Number(actionEl.dataset.index));
        } else if (action === 'remove-image') {
            removeEditorImage(Number(actionEl.dataset.index));
        } else if (action === 'cancel') {
            showList();
        } else if (action === 'delete') {
            deleteEditing();
        } else if (action === 'bring-in') {
            const row = actionEl.closest('.ttcd-card');
            const card = row ? findCard(row.dataset.id) : null;
            if (card) {
                bringIn(card);
            }
        } else if (action === 'cycle-image') {
            const row = actionEl.closest('.ttcd-card');
            const card = row ? findCard(row.dataset.id) : null;
            if (card) {
                cycleCardImage(card);
            }
        } else if (action === 'reenter') {
            const cast = activeCast();
            if (cast.length) {
                generateEntrance(cast);
            }
        } else if (action === 'reenter-card') {
            const row = actionEl.closest('.ttcd-card');
            const card = row ? findCard(row.dataset.id) : null;
            if (card) {
                generateEntrance([card]);
            }
        } else if (action === 'unqueue-card') {
            const row = actionEl.closest('.ttcd-card');
            if (row) {
                removePendingCard(row.dataset.id);
            }
        } else if (action === 'pending-clear') {
            clearPending();
        } else if (action === 'remove-active') {
            removeActiveCard();
        } else if (action === 'select-bring') {
            queueCast(selectedCards(), false);
        } else if (action === 'select-bring-image') {
            queueCast(selectedCards(), true);
        } else if (action === 'select-clear') {
            toggleSelectMode(false);
        }
    });

    els.editor.addEventListener('submit', event => {
        event.preventDefault();
        saveEditor();
    });

    els.entrance.addEventListener('change', () => {
        syncEntranceFields();
    });

    els.search.addEventListener('input', () => {
        searchQuery = els.search.value.trim().toLowerCase();
        renderList();
    });

    els.fileImages.addEventListener('change', async () => {
        const files = Array.from(els.fileImages.files || []);
        els.fileImages.value = '';
        if (!files.length || !editing) {
            return;
        }
        for (const file of files) {
            try {
                const blob = await normalizeImage(file);
                editing.images.push({ blob, mime: blob.type || 'image/png', key: null, dataUrl: null });
            } catch (error) {
                toast(`图片读取失败：${shortError(error)}`);
            }
        }
        if (editing.activeImage >= editing.images.length) {
            editing.activeImage = Math.max(0, editing.images.length - 1);
        }
        renderGallery();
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

function syncEntranceFields() {
    const mode = els.entrance.value;
    els.customField.hidden = mode !== ENTRANCE_MODES.CUSTOM;
    els.inputField.hidden = mode !== ENTRANCE_MODES.INPUT;
}

function selectedCards() {
    return [...selectedIds].map(findCard).filter(Boolean);
}

function toggleSelectMode(force) {
    selecting = typeof force === 'boolean' ? force : !selecting;
    if (!selecting) {
        selectedIds.clear();
    }
    if (els.selectBtn) {
        els.selectBtn.classList.toggle('is-active', selecting);
    }
    if (selecting && els.root?.dataset.view === 'editor') {
        showList();
        return;
    }
    renderList();
}

function toggleSelected(id) {
    if (selectedIds.has(id)) {
        selectedIds.delete(id);
    } else {
        selectedIds.add(id);
    }
    renderList();
}

function renderSelectBar() {
    if (!els.selectBar) {
        return;
    }
    els.selectBar.hidden = !selecting;
    if (selecting && els.selectedCount) {
        els.selectedCount.textContent = String(selectedIds.size);
    }
}

function openPanel() {
    if (!els.root) {
        return;
    }
    els.root.hidden = false;
    setFabVisible(false);
    selecting = false;
    selectedIds.clear();
    if (els.selectBtn) {
        els.selectBtn.classList.remove('is-active');
    }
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
    setFabVisible(true);
    window.setTimeout(() => {
        if (!els.root.classList.contains('is-open')) {
            els.root.hidden = true;
        }
    }, 180);
}

function showList() {
    editing = null;
    clearPendingUrls();
    els.root.dataset.view = 'list';
    renderList();
}

function openEditor(card) {
    if (card) {
        editing = {
            ...card,
            images: card.images.map(image => ({ ...image })),
            originalImages: card.images.map(image => ({ ...image })),
            entrance: { ...card.entrance },
        };
    } else {
        editing = {
            id: '',
            name: '',
            text: '',
            images: [],
            originalImages: [],
            activeImage: 0,
            folderId: currentFolderId,
            firstMessage: '',
            entrance: { mode: ENTRANCE_MODES.NATURAL, custom: '' },
            createdAt: 0,
            updatedAt: 0,
        };
    }

    clearPendingUrls();
    els.name.value = editing.name || '';
    els.text.value = editing.text || '';
    if (els.folderSelect) {
        els.folderSelect.textContent = '';
        for (const folder of folders) {
            const option = document.createElement('option');
            option.value = folder.id;
            option.textContent = folder.name;
            els.folderSelect.appendChild(option);
        }
        els.folderSelect.value = folders.some(folder => folder.id === editing.folderId)
            ? editing.folderId
            : currentFolderId;
    }
    els.entrance.value = editing.entrance?.mode || ENTRANCE_MODES.NATURAL;
    els.custom.value = editing.entrance?.custom || '';
    syncEntranceFields();
    els.delete.hidden = !card;
    els.imageStory.checked = Boolean(card && isArmedFor(card.id));
    els.root.dataset.view = 'editor';
    renderGallery();
    els.editor.scrollTop = 0;
}

function setEditorImage(index) {
    if (!editing || !Number.isInteger(index) || index < 0 || index >= editing.images.length) {
        return;
    }
    editing.activeImage = index;
    renderGallery();
}

function removeEditorImage(index) {
    if (!editing || !Number.isInteger(index) || index < 0 || index >= editing.images.length) {
        return;
    }
    editing.images.splice(index, 1);
    if (editing.activeImage >= editing.images.length) {
        editing.activeImage = Math.max(0, editing.images.length - 1);
    }
    renderGallery();
}

function renderGallery() {
    if (!els.gallery || !editing) {
        return;
    }
    els.gallery.textContent = '';

    editing.images.forEach((image, index) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = `ttcd-tile${index === editing.activeImage ? ' is-current' : ''}`;
        tile.dataset.act = 'set-image';
        tile.dataset.index = String(index);
        tile.title = index === editing.activeImage ? '当前图片' : '设为当前图片';

        const img = new Image();
        img.alt = '';
        tile.appendChild(img);
        imageUrlFor(image).then(url => {
            if (url && img.isConnected) {
                img.src = url;
            }
        });

        const remove = document.createElement('span');
        remove.className = 'ttcd-tile-remove';
        remove.dataset.act = 'remove-image';
        remove.dataset.index = String(index);
        remove.title = '移除这张图';
        remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        tile.appendChild(remove);

        els.gallery.appendChild(tile);
    });

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ttcd-tile ttcd-tile-add';
    add.dataset.act = 'pick-images';
    add.title = '添加图片';
    add.innerHTML = '<i class="fa-solid fa-plus"></i>';
    els.gallery.appendChild(add);

    els.galleryCount.textContent = editing.images.length
        ? `${editing.images.length} 张`
        : '还没有图片';
}

/* ------------------------------------------------------------------ *
 * UI — card list
 * ------------------------------------------------------------------ */

function folderCounts() {
    const counts = new Map();
    for (const card of cards) {
        counts.set(card.folderId, (counts.get(card.folderId) || 0) + 1);
    }
    return counts;
}

function renderFolders() {
    if (!els.folders) {
        return;
    }
    els.folders.textContent = '';
    const counts = folderCounts();
    for (const folder of folders) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `ttcd-folder${folder.id === currentFolderId ? ' is-active' : ''}`;
        chip.title = folderEditing ? '点击重命名' : `切到「${folder.name}」`;

        const name = document.createElement('span');
        name.textContent = folder.name;
        const count = document.createElement('em');
        count.textContent = String(counts.get(folder.id) || 0);
        chip.append(name, count);

        if (folderEditing && folder.id !== DEFAULT_FOLDER_ID) {
            const remove = document.createElement('span');
            remove.className = 'ttcd-folder-x';
            remove.dataset.act = 'delete-folder';
            remove.dataset.id = folder.id;
            remove.title = '删除文件夹';
            remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
            chip.appendChild(remove);
        }

        chip.addEventListener('click', event => {
            if (event.target.closest('[data-act]')) {
                return;
            }
            if (folderEditing) {
                renameFolder(folder);
            } else {
                selectFolder(folder.id);
            }
        });

        els.folders.appendChild(chip);
    }
    if (els.folderEditBtn) {
        els.folderEditBtn.classList.toggle('is-active', folderEditing);
    }
}

function selectFolder(folderId) {
    if (!folders.some(folder => folder.id === folderId)) {
        return;
    }
    currentFolderId = folderId;
    persistFolders().catch(error => console.warn('[card-deck] save folders failed', error));
    renderList();
}

async function promptText(title, defaultValue = '') {
    try {
        if (ctx?.callGenericPopup && ctx?.POPUP_TYPE && ctx.POPUP_TYPE.INPUT !== undefined) {
            const result = await ctx.callGenericPopup(title, ctx.POPUP_TYPE.INPUT, defaultValue);
            return typeof result === 'string' ? result.trim() : '';
        }
    } catch (error) {
        console.warn('[card-deck] input popup failed', error);
    }
    const result = window.prompt(title, defaultValue);
    return String(result || '').trim();
}

async function createFolder() {
    const name = await promptText('文件夹名字', '新文件夹');
    if (!name) {
        return;
    }
    const folder = { id: makeId(), name: name.slice(0, 48) };
    folders.push(folder);
    currentFolderId = folder.id;
    await persistFolders();
    renderList();
    toast(`已新建「${folder.name}」`);
}

async function renameFolder(folder) {
    const name = await promptText('重命名文件夹', folder.name);
    if (!name || name === folder.name) {
        return;
    }
    folder.name = name.slice(0, 48);
    await persistFolders();
    renderFolders();
}

async function deleteFolder(folder) {
    if (!folder || folder.id === DEFAULT_FOLDER_ID) {
        return;
    }
    const confirmed = await confirmDialog(`删除文件夹「${folder.name}」？里面的角色会移到「默认」。`);
    if (!confirmed) {
        return;
    }
    for (const card of cards) {
        if (card.folderId === folder.id) {
            card.folderId = DEFAULT_FOLDER_ID;
        }
    }
    folders = folders.filter(item => item.id !== folder.id);
    if (currentFolderId === folder.id) {
        currentFolderId = DEFAULT_FOLDER_ID;
    }
    await persistCards();
    await persistFolders();
    renderList();
    toast('文件夹已删除，角色移到了「默认」');
}

function renderList() {
    if (!els.list) {
        return;
    }
    const query = searchQuery;
    const inFolder = cards.filter(card => card.folderId === currentFolderId);
    const filtered = inFolder.filter(card => {
        if (!query) {
            return true;
        }
        return `${card.name}\n${card.text}`.toLowerCase().includes(query);
    });

    els.list.textContent = '';
    for (const card of filtered) {
        els.list.appendChild(renderCardRow(card));
    }

    els.empty.hidden = inFolder.length > 0;
    els.nomatch.hidden = !(inFolder.length > 0 && filtered.length === 0);
    if (els.count) {
        els.count.textContent = cards.length ? String(cards.length) : '';
    }
    renderActiveBanner();
    renderPending();
    renderFolders();
    renderSelectBar();
}

function renderCardRow(card) {
    const isActive = activeCardIds.includes(card.id);
    const picked = selecting && selectedIds.has(card.id);
    const row = document.createElement('article');
    row.className = `ttcd-card${isActive ? ' is-active' : ''}${picked ? ' is-picked' : ''}${selecting ? ' is-selecting' : ''}`;
    row.dataset.id = card.id;

    const cover = document.createElement('div');
    cover.className = 'ttcd-cover';
    const fallback = document.createElement('i');
    fallback.className = 'fa-solid fa-user';
    cover.appendChild(fallback);
    if (card.images.length > 1) {
        const count = document.createElement('span');
        count.className = 'ttcd-cover-count';
        count.textContent = `${Math.min(card.activeImage + 1, card.images.length)}/${card.images.length}`;
        cover.appendChild(count);
    }

    const main = document.createElement('div');
    main.className = 'ttcd-card-main';
    const nameLine = document.createElement('div');
    nameLine.className = 'ttcd-card-name';
    const nameText = document.createElement('span');
    nameText.textContent = card.name;
    nameLine.appendChild(nameText);
    if (selecting) {
        const pick = document.createElement('span');
        pick.className = `ttcd-pick${picked ? ' is-picked' : ''}`;
        pick.innerHTML = picked ? '<i class="fa-solid fa-check"></i>' : '';
        nameLine.appendChild(pick);
    }
    if (isActive) {
        const badge = document.createElement('span');
        badge.className = 'ttcd-badge';
        badge.textContent = '在场';
        nameLine.appendChild(badge);
    }
    if (isArmedFor(card.id)) {
        const badge = document.createElement('span');
        badge.className = 'ttcd-badge ttcd-badge-image';
        badge.textContent = '图待发';
        nameLine.appendChild(badge);
    }
    const isPending = readPendingIds().includes(card.id);
    if (isPending) {
        const badge = document.createElement('span');
        badge.className = 'ttcd-badge ttcd-badge-pending';
        badge.textContent = '待发';
        nameLine.appendChild(badge);
    }
    const desc = document.createElement('div');
    desc.className = 'ttcd-card-desc';
    desc.textContent = previewText(card.text) || '（还没写设定）';
    main.append(nameLine, desc);

    const actions = document.createElement('div');
    actions.className = 'ttcd-card-actions';
    if (!selecting) {
        const label = isPending ? '取消待发' : (isActive ? '再出场' : '待发');
        const icon = isPending ? 'fa-hourglass-half' : (isActive ? 'fa-rotate-right' : 'fa-user-plus');
        const action = isPending ? 'unqueue-card' : (isActive ? 'reenter-card' : 'bring-in');
        const title = isPending
            ? '取消这个角色的待发'
            : (isActive ? '让这张卡再出场一次' : '待发：发下一条消息时注入');
        const bring = makeButton(label, icon, action, title);
        bring.classList.add('ttcd-btn-primary');
        actions.appendChild(bring);
    }

    if (!selecting && card.images.length > 1) {
        const cycle = document.createElement('span');
        cycle.className = 'ttcd-cover-cycle';
        cycle.dataset.act = 'cycle-image';
        cycle.title = '换下一张图';
        cycle.innerHTML = '<i class="fa-solid fa-rotate"></i>';
        cover.appendChild(cycle);
    }

    row.append(cover, main, actions);
    loadCover(cover, card);
    return row;
}

function makeButton(label, icon, action, title) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ttcd-btn ttcd-btn-small';
    button.dataset.act = action;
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
    const overlays = Array.from(cover.children).filter(element =>
        element.classList.contains('ttcd-cover-count') || element.classList.contains('ttcd-cover-cycle'));
    cover.textContent = '';
    cover.appendChild(img);
    for (const overlay of overlays) {
        cover.appendChild(overlay);
    }
    cover.classList.add('has-image');
}

function renderActiveBanner() {
    if (!els.active) {
        return;
    }
    const cast = activeCast();
    if (!cast.length) {
        els.active.hidden = true;
        return;
    }
    const names = cast.map(card => card.name).join('、');
    els.activeName.textContent = names.length > 42 ? `${names.slice(0, 41)}…` : names;
    els.active.hidden = false;
}

function renderPending() {
    if (!els.pending) {
        return;
    }
    const ids = readPendingIds();
    const cast = ids.map(findCard).filter(Boolean);
    if (ids.length !== cast.length) {
        writePendingIds(cast.map(card => card.id));
    }
    if (!cast.length) {
        els.pending.hidden = true;
        return;
    }
    const names = cast.map(card => card.name).join('、');
    els.pendingName.textContent = names.length > 36 ? `${names.slice(0, 35)}…` : names;
    els.pending.hidden = false;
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
    const createdKeys = [];
    const finalImages = [];

    try {
        for (const image of editing.images) {
            if (image.blob) {
                const saved = await saveImageBlob(id, image.blob);
                createdKeys.push(saved.key);
                finalImages.push(saved);
            } else {
                finalImages.push({
                    key: image.key || null,
                    dataUrl: image.dataUrl || null,
                    mime: image.mime || 'image/png',
                });
            }
        }
    } catch (error) {
        console.error('[card-deck] image save failed', error);
        for (const key of createdKeys) {
            await deleteImageBlob({ key });
        }
        toast(`图片保存失败：${shortError(error)}`);
        return;
    }

    let activeImage = Number(editing.activeImage) || 0;
    activeImage = finalImages.length
        ? Math.min(Math.max(0, activeImage), finalImages.length - 1)
        : 0;

    const now = Date.now();
    const record = {
        id,
        name,
        text,
        images: finalImages,
        activeImage,
        folderId: folders.some(folder => folder.id === els.folderSelect?.value)
            ? els.folderSelect.value
            : currentFolderId,
        firstMessage: editing?.firstMessage || '',
        entrance: {
            mode: els.entrance.value || ENTRANCE_MODES.NATURAL,
            custom: els.custom.value.trim(),
        },
        createdAt: editing?.createdAt || now,
        updatedAt: now,
    };

    const index = cards.findIndex(card => card.id === id);
    if (index >= 0) {
        cards[index] = record;
    } else {
        cards.unshift(record);
    }
    if (record.folderId !== currentFolderId) {
        currentFolderId = record.folderId;
        persistFolders().catch(error => console.warn('[card-deck] save folders failed', error));
    }

    try {
        await persistCards();
    } catch (error) {
        console.error('[card-deck] persist failed', error);
        for (const key of createdKeys) {
            await deleteImageBlob({ key });
        }
        toast(`保存失败：${shortError(error)}`);
        return;
    }

    for (const old of editing.originalImages || []) {
        if (old.key && !finalImages.some(image => image.key === old.key)) {
            await deleteImageBlob(old);
        }
    }

    if (activeCardIds.includes(id)) {
        applyCharacterPrompt(activeCast());
    }

    if (record.images.length && els.imageStory.checked) {
        armImage(record, activeImageOf(record), true);
    } else if (isArmedFor(record.id)) {
        disarmImageFor(record.id, true);
    }

    clearPendingUrls();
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
    if (card) {
        for (const image of card.images) {
            await deleteImageBlob(image);
        }
    }
    cards = cards.filter(item => item.id !== editing.id);
    if (readPendingIds().includes(editing.id)) {
        writePendingIds(readPendingIds().filter(id => id !== editing.id));
    }
    if (activeCardIds.includes(editing.id)) {
        activeCardIds = activeCardIds.filter(id => id !== editing.id);
        writeActiveIds(activeCardIds);
        applyCharacterPrompt(activeCast());
    }
    if (isArmedFor(editing.id)) {
        disarmImageFor(editing.id, true);
    }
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
 * Bring the character in
 * ------------------------------------------------------------------ */

function bringIn(card) {
    return queueCast([card], false);
}

function queueCast(cards, withImages = false) {
    const cast = [...new Map((Array.isArray(cards) ? cards : [cards])
        .filter(Boolean)
        .map(card => [card.id, card])).values()];
    if (!cast.length) {
        toast('先选至少一个角色');
        return;
    }
    if (!ctx) {
        toast('酒馆还没就绪，稍后再试');
        return;
    }
    if (!ctx.getCurrentChatId?.()) {
        toast('先打开一个聊天，再让角色待发');
        return;
    }

    const ids = new Set(readPendingIds());
    for (const card of cast) {
        ids.add(card.id);
    }
    writePendingIds([...ids]);

    if (withImages) {
        for (const card of cast) {
            const image = activeImageOf(card);
            if (image) {
                armImage(card, image, true);
            }
        }
    }

    if (selecting) {
        toggleSelectMode(false);
    }
    closePanel();
    renderList();
    renderPending();

    const names = cast.map(card => card.name).join('、');
    toast(`已待发：${names}，发下一条消息时注入`);
}

function removePendingCard(cardId) {
    const next = readPendingIds().filter(id => id !== cardId);
    writePendingIds(next);
    renderPending();
    renderList();
    toast('已取消待发');
}

function clearPending() {
    if (!readPendingIds().length) {
        return;
    }
    writePendingIds([]);
    renderPending();
    renderList();
    toast('已取消全部待发角色');
}

function removeActiveCard() {
    activeCardIds = [];
    writeActiveIds([]);
    applyCharacterPrompt([]);
    clearEntrancePrompt();
    disarmAllArmed(true);
    renderActiveBanner();
    renderList();
    toast('已撤下全部角色');
}

async function cycleCardImage(card) {
    if (!card.images || card.images.length < 2) {
        return;
    }
    card.activeImage = (card.activeImage + 1) % card.images.length;
    card.updatedAt = Date.now();
    try {
        await persistCards();
    } catch (error) {
        toast(`换图失败：${shortError(error)}`);
        return;
    }
    renderList();
    toast(`已换成第 ${card.activeImage + 1}/${card.images.length} 张`);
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
            images: image ? [image] : [],
            activeImage: 0,
            folderId: currentFolderId,
            firstMessage: card.firstMessage || '',
            entrance: { mode: ENTRANCE_MODES.NATURAL, custom: '' },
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
        <small class="ttcd-note">待发的角色会在你发送下一条消息时注入，不再需要额外设置。</small>
        <div class="menu_button menu_button_icon" id="ttcd-open-from-settings">
            <i class="fa-solid fa-id-card"></i><span>打开角色卡面板</span>
        </div>
        <small class="ttcd-note">角色卡只会注入给 AI，不会变成聊天里的消息。AI 是剧情叙述者，不会代入角色演。关掉上面的选项后，「上场」只做注入，等你下次发言时角色再出场。</small>
    </div>
</div>`;
        host.appendChild(block);

        block.querySelector('#ttcd-open-from-settings').addEventListener('click', openPanel);
    });
}

/* ------------------------------------------------------------------ *
 * Entry points
 * ------------------------------------------------------------------ */

function mountFloatingButton() {
    if (document.getElementById('ttcd-fab')) {
        return;
    }
    const button = document.createElement('div');
    button.id = 'ttcd-fab';
    button.className = 'ttcd-fab';
    button.title = '角色卡小库';
    button.setAttribute('role', 'button');
    button.setAttribute('aria-label', '打开角色卡小库');
    button.tabIndex = 0;
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-id-card';
    button.appendChild(icon);
    button.addEventListener('click', openPanel);
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPanel();
        }
    });
    document.body.appendChild(button);
}

function setFabVisible(visible) {
    const fab = document.getElementById('ttcd-fab');
    if (fab) {
        fab.classList.toggle('is-hidden', !visible);
    }
}

function mountEntryPoints() {
    mountFloatingButton();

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
 * Attach the armed image to the next user message
 * ------------------------------------------------------------------ */

async function onMessageSent(messageId) {
    if (!ctx) {
        return;
    }

    const index = Number(messageId);
    const message = Number.isInteger(index)
        ? ctx.chat?.[index]
        : ctx.chat?.[ctx.chat.length - 1];
    if (!message || !message.is_user) {
        return;
    }

    /* characters that were queued as pending are injected with this message */
    const pendingIds = readPendingIds();
    if (pendingIds.length) {
        const cast = pendingIds.map(findCard).filter(Boolean);
        if (cast.length) {
            const inputCard = cast.find(card => card.entrance?.mode === ENTRANCE_MODES.INPUT);
            const direction = inputCard ? String(message.mes || '') : '';
            const mode = cast.length === 1
                ? (cast[0].entrance?.mode || ENTRANCE_MODES.NATURAL)
                : (inputCard ? ENTRANCE_MODES.INPUT : ENTRANCE_MODES.NATURAL);
            const custom = cast.length === 1 ? (cast[0].entrance?.custom || '') : '';
            const instruction = buildCastEntranceInstruction(cast, mode, custom, direction);
            try {
                ctx.setExtensionPrompt(
                    KEY_ENTRANCE,
                    instruction,
                    POSITION_IN_CHAT,
                    ENTRANCE_DEPTH,
                    false,
                    ROLE_SYSTEM,
                );
            } catch (error) {
                console.warn('[card-deck] injecting pending entrance failed', error);
            }

            activeCardIds = cast.map(card => card.id);
            writeActiveIds(activeCardIds);
            applyCharacterPrompt(cast);
            writePendingIds([]);
            renderActiveBanner();
            renderPending();
            renderList();

            const names = cast.map(card => card.name).join('、');
            toast(`已注入：${names}`);
        } else {
            writePendingIds([]);
        }
    }

    /* images armed for the next message */
    const armed = readArmedImages();
    if (!armed.length) {
        return;
    }

    const media = [];
    const seenCards = new Set();
    for (const entry of armed) {
        if (seenCards.has(entry.cardId)) {
            continue;
        }
        seenCards.add(entry.cardId);
        const card = findCard(entry.cardId);
        if (!card) {
            continue;
        }
        let image = null;
        if (entry.imageKey) {
            image = card.images.find(item => item.key === entry.imageKey) || null;
        }
        if (!image && Number.isInteger(entry.imageIndex)) {
            image = card.images[entry.imageIndex] || null;
        }
        if (!image) {
            image = activeImageOf(card);
        }
        if (!image) {
            continue;
        }
        try {
            const url = await uploadImageFor(card, image);
            media.push({ url, type: 'image', title: card.name, source: 'upload' });
        } catch (error) {
            console.warn('[card-deck] uploading character image failed', error);
        }
    }

    if (!media.length) {
        toast('图片没带上：读取或上传失败了');
        disarmAllArmed(true);
        return;
    }

    message.extra = message.extra || {};
    const existing = Array.isArray(message.extra.media) ? message.extra.media : [];
    message.extra.media = [...existing, ...media];
    message.extra.inline_image = true;
    try {
        await ctx.saveChat?.();
        if (ctx.powerUserSettings?.media_inlining === false) {
            toast('图片已随消息发出，但「媒体内联」关着，模型可能看不到');
        } else {
            toast(media.length > 1 ? `已带上 ${media.length} 张图` : '图片已随这条消息发给 AI');
        }
    } catch (error) {
        console.warn('[card-deck] saveChat failed', error);
    } finally {
        disarmAllArmed(true);
    }
}

/* ------------------------------------------------------------------ *
 * Chat lifecycle
 * ------------------------------------------------------------------ */

function bindChatEvents() {
    if (!ctx?.eventSource) {
        return;
    }
    try {
        if (ctx.eventTypes?.CHAT_CHANGED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
                window.setTimeout(syncActiveCast, 250);
            });
        }
        if (ctx.eventTypes?.CHAT_LOADED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_LOADED, () => {
                window.setTimeout(syncActiveCast, 0);
            });
        }
        if (ctx.eventTypes?.MESSAGE_RECEIVED) {
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, () => {
                clearEntrancePrompt();
            });
        }
        if (ctx.eventTypes?.MESSAGE_SENT) {
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_SENT, onMessageSent);
        }
        if (ctx.eventTypes?.MESSAGE_DELETED) {
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_DELETED, () => {
                // 玩家回退 / 重置剧情消息后，宿主可能已经清掉扩展提示，
                // 这里把在场角色的资料重新注入一遍。
                window.setTimeout(reinjectActiveCast, 0);
            });
        }
        if (ctx.eventTypes?.GENERATION_STARTED) {
            ctx.eventSource.on(ctx.eventTypes.GENERATION_STARTED, () => {
                // 每次生成前兜底确认一次：不管消息重置、重新加载把
                // extension_prompts 清了多少次，角色资料都会补回来。
                reinjectActiveCast();
            });
        }
    } catch (error) {
        console.warn('[card-deck] binding chat events failed', error);
    }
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
