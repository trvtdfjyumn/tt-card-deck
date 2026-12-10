/**
 * Image Deck — 图片库
 *
 * A local image library for TauriTavern (and SillyTavern):
 * folders, many images, thumbnails, windowed rendering, and one image
 * riding along with your next chat message.
 */

const NS = 'image-deck';
const LS_PREFIX = 'imgdeck.';
const PANEL_ID = 'imgdeck-root';
const DEFAULT_FOLDER_ID = 'default';
const PAGE_SIZE = 60;
const THUMB_EDGE = 320;
const THUMB_QUALITY = 0.76;
const UPLOAD_MAX_EDGE = 1600;
const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const THUMB_CONCURRENCY = 2;
const STRIP_COLUMNS = 10;
const STRIP_CELL_MIN = 64;
const STRIP_CELL_MAX = 160;
const STRIP_CELL_DEFAULT = 110;
const GRID_MIN = 1;
const GRID_MAX = 6;

let ctx = null;
let store = null;
let library = { folders: [], images: [], currentFolderId: DEFAULT_FOLDER_ID };
let folderEditing = false;
let armedIds = [];
let liftedId = null;
let els = {};
let toastTimer = null;
let imageSalt = 0;

let visibleCount = 0;
let gridObserver = null;
let persistTimer = null;

const thumbUrlCache = new Map();
const originalUrlCache = new Map();
const uploadCache = new Map();
const thumbQueue = [];
const thumbQueued = new Set();
let thumbActive = 0;

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    boot().catch(error => console.error('[image-deck] failed to start', error));
}

async function boot() {
    try {
        const ready = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
        if (ready && typeof ready.then === 'function') {
            await ready;
        }
    } catch (error) {
        console.warn('[image-deck] host ready rejected', error);
    }

    ctx = await waitFor(() => window.SillyTavern?.getContext?.(), 15000, 100);
    store = window.__TAURITAVERN__?.api?.extension?.store ?? null;
    await loadLibrary();
    buildPanel();
    mountFloatingButton();
    bindChatEvents();
    syncArmed();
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

/* ------------------------------------------------------------------ *
 * Storage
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
        console.warn('[image-deck] localStorage write failed', error);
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
        console.warn(`[image-deck] store read failed: ${key}`, error);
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

async function loadLibrary() {
    const raw = await storeGet('library');
    library = normalizeLibrary(raw);
    if (raw === null) {
        await persistLibrary();
    }
}

function normalizeLibrary(raw) {
    const folders = [];
    const seenFolders = new Set();
    if (raw && Array.isArray(raw.folders)) {
        for (const folder of raw.folders) {
            if (!folder || typeof folder !== 'object') {
                continue;
            }
            const id = typeof folder.id === 'string' && folder.id ? folder.id : makeId();
            if (seenFolders.has(id)) {
                continue;
            }
            seenFolders.add(id);
            const name = typeof folder.name === 'string' && folder.name.trim()
                ? folder.name.trim().slice(0, 48)
                : '未命名文件夹';
            folders.push({ id, name });
        }
    }
    if (!folders.length) {
        folders.push({ id: DEFAULT_FOLDER_ID, name: '默认' });
    }

    const images = [];
    if (raw && Array.isArray(raw.images)) {
        const seenImages = new Set();
        for (const image of raw.images) {
            if (!image || typeof image !== 'object' || typeof image.id !== 'string' || seenImages.has(image.id)) {
                continue;
            }
            if (typeof image.key !== 'string' && typeof image.dataUrl !== 'string') {
                continue;
            }
            seenImages.add(image.id);
            const folderId = folders.some(folder => folder.id === image.folderId)
                ? image.folderId
                : DEFAULT_FOLDER_ID;
            images.push({
                id: image.id,
                folderId,
                key: typeof image.key === 'string' ? image.key : null,
                dataUrl: typeof image.dataUrl === 'string' ? image.dataUrl : null,
                thumbKey: typeof image.thumbKey === 'string' ? image.thumbKey : null,
                thumbDataUrl: typeof image.thumbDataUrl === 'string' ? image.thumbDataUrl : null,
                thumbFailed: Boolean(image.thumbFailed),
                mime: typeof image.mime === 'string' ? image.mime : 'image/png',
                name: typeof image.name === 'string' && image.name.trim()
                    ? image.name.trim().slice(0, 80)
                    : '图片',
                createdAt: Number(image.createdAt) || Date.now(),
            });
        }
    }

    const current = raw?.currentFolderId;
    const layout = raw?.layout === 'grid' ? 'grid' : 'ten';
    const stripCell = Math.min(STRIP_CELL_MAX, Math.max(STRIP_CELL_MIN, Math.round(Number(raw?.stripCell) || STRIP_CELL_DEFAULT)));
    const gridColumns = Math.min(GRID_MAX, Math.max(GRID_MIN, Math.round(Number(raw?.gridColumns) || 2)));
    return {
        folders,
        images,
        currentFolderId: folders.some(folder => folder.id === current) ? current : folders[0].id,
        layout,
        stripCell,
        gridColumns,
    };
}

async function persistLibrary() {
    await storeSet('library', library);
}

function schedulePersist() {
    if (persistTimer) {
        return;
    }
    persistTimer = window.setTimeout(() => {
        persistTimer = null;
        persistLibrary().catch(error => console.warn('[image-deck] save failed', error));
    }, 800);
}

/* ------------------------------------------------------------------ *
 * Armed image — lives in the chat metadata
 * ------------------------------------------------------------------ */

function readArmedIds() {
    try {
        const extension = ctx?.chatMetadata?.extensions?.[NS];
        if (Array.isArray(extension?.armedImageIds)) {
            return extension.armedImageIds.filter(id => typeof id === 'string');
        }
        if (typeof extension?.armedImageId === 'string' && extension.armedImageId) {
            return [extension.armedImageId];
        }
        return [];
    } catch {
        return [];
    }
}

function writeArmedIds(ids) {
    const metadata = ctx?.chatMetadata;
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
        armedImageIds: Array.isArray(ids) ? ids : [],
        armedImageId: null,
    };
    try {
        (ctx.saveMetadataDebounced || ctx.saveMetadata)?.();
    } catch (error) {
        console.warn('[image-deck] saving armed images failed', error);
    }
}

function isArmed(id) {
    return armedIds.includes(id);
}

function syncArmed() {
    const known = new Set(library.images.map(image => image.id));
    armedIds = readArmedIds().filter(id => known.has(id));
    liftedId = null;
    writeArmedIds(armedIds);
    updateSelectionUI();
}

function addArmed(image) {
    if (!ctx?.getCurrentChatId?.()) {
        toast('先打开一个聊天，再选图片');
        return;
    }
    if (!isArmed(image.id)) {
        armedIds.push(image.id);
    }
    liftedId = null;
    writeArmedIds(armedIds);
    updateSelectionUI();
    toast(`已加入待发（${armedIds.length} 张）`);
}

function clearArmed(silent = false) {
    if (!armedIds.length) {
        return;
    }
    armedIds = [];
    writeArmedIds(armedIds);
    updateSelectionUI();
    if (!silent) {
        toast('已取消全部待发');
    }
}

function toggleImageState(image) {
    if (isArmed(image.id)) {
        armedIds = armedIds.filter(id => id !== image.id);
        writeArmedIds(armedIds);
        updateSelectionUI();
        toast(`已移出待发（还剩 ${armedIds.length} 张）`);
        return;
    }

    if (liftedId === image.id) {
        addArmed(image);
        return;
    }

    liftedId = image.id;
    updateSelectionUI();
    toast('已抽上来：再点一次加入待发');
}

function putBackImage(image) {
    let changed = false;
    if (isArmed(image.id)) {
        armedIds = armedIds.filter(id => id !== image.id);
        writeArmedIds(armedIds);
        changed = true;
    }
    if (liftedId === image.id) {
        liftedId = null;
        changed = true;
    }
    if (changed) {
        updateSelectionUI();
        toast('已放回去');
    }
}

/* ------------------------------------------------------------------ *
 * Images
 * ------------------------------------------------------------------ */

function makeId() {
    if (window.crypto?.randomUUID) {
        return window.crypto.randomUUID();
    }
    return `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function nextKey() {
    imageSalt += 1;
    return `img_${Date.now().toString(36)}${imageSalt.toString(36)}`;
}

function imagesIn(folderId) {
    return library.images
        .filter(image => image.folderId === folderId)
        .sort((a, b) => b.createdAt - a.createdAt);
}

function folderCounts() {
    const counts = new Map();
    for (const image of library.images) {
        counts.set(image.folderId, (counts.get(image.folderId) || 0) + 1);
    }
    return counts;
}

async function imageBlob(image) {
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
    try {
        return store ? await store.getBlob({ namespace: NS, key: image.key }) : null;
    } catch (error) {
        console.warn('[image-deck] blob read failed', error);
        return null;
    }
}

async function thumbUrlNow(image) {
    if (!image) {
        return '';
    }
    if (image.thumbDataUrl) {
        return image.thumbDataUrl;
    }
    if (!image.thumbKey || !store) {
        return '';
    }
    if (thumbUrlCache.has(image.thumbKey)) {
        return thumbUrlCache.get(image.thumbKey);
    }
    try {
        const blob = await store.getBlob({ namespace: NS, key: image.thumbKey });
        if (!blob) {
            return '';
        }
        const url = URL.createObjectURL(blob);
        thumbUrlCache.set(image.thumbKey, url);
        return url;
    } catch (error) {
        console.warn('[image-deck] thumb read failed', error);
        return '';
    }
}

async function originalUrl(image) {
    if (!image) {
        return '';
    }
    if (image.dataUrl) {
        return image.dataUrl;
    }
    if (!image.key) {
        return '';
    }
    if (originalUrlCache.has(image.key)) {
        return originalUrlCache.get(image.key);
    }
    const blob = await imageBlob(image);
    if (!blob) {
        return '';
    }
    const url = URL.createObjectURL(blob);
    originalUrlCache.set(image.key, url);
    return url;
}

/* ------------------------------------------------------------------ *
 * Thumbnails — generated in the background, two at a time
 * ------------------------------------------------------------------ */

function enqueueThumb(image) {
    if (!image || image.thumbKey || image.thumbDataUrl || image.thumbFailed || thumbQueued.has(image.id)) {
        return;
    }
    thumbQueued.add(image.id);
    thumbQueue.push(image);
    pumpThumbs();
}

function pumpThumbs() {
    while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
        const image = thumbQueue.shift();
        thumbActive += 1;
        generateThumb(image)
            .catch(error => console.warn('[image-deck] thumb failed', error))
            .finally(() => {
                thumbActive -= 1;
                thumbQueued.delete(image.id);
                pumpThumbs();
            });
    }
}

async function generateThumb(image) {
    const blob = await imageBlob(image);
    if (!blob) {
        return;
    }
    const thumb = await resizeBlob(blob, THUMB_EDGE, THUMB_QUALITY);
    if (!thumb) {
        image.thumbFailed = true;
        schedulePersist();
        await applyOriginalThumb(image);
        return;
    }
    if (store) {
        const key = `thumb_${image.id}.webp`;
        await store.setBlob({ namespace: NS, key, data: thumb });
        image.thumbKey = key;
        const url = URL.createObjectURL(thumb);
        thumbUrlCache.set(key, url);
    } else {
        image.thumbDataUrl = await blobToDataUrl(thumb);
    }
    applyThumbToTiles(image);
    schedulePersist();
}

async function applyOriginalThumb(image) {
    const url = await originalUrl(image);
    if (url) {
        image.thumbDataUrl = null;
        for (const img of document.querySelectorAll(`.imgdeck-tile[data-image-id="${cssEscape(image.id)}"] img`)) {
            img.src = url;
        }
    }
}

function applyThumbToTiles(image) {
    const url = image.thumbDataUrl
        || (image.thumbKey ? thumbUrlCache.get(image.thumbKey) : '');
    if (!url) {
        return;
    }
    for (const img of document.querySelectorAll(`.imgdeck-tile[data-image-id="${cssEscape(image.id)}"] img`)) {
        img.src = url;
    }
}

function cssEscape(value) {
    if (window.CSS?.escape) {
        return window.CSS.escape(value);
    }
    return String(value).replace(/["\\]/g, '\\$&');
}

async function resizeBlob(blob, maxEdge, quality) {
    let bitmap = null;
    try {
        try {
            bitmap = await createImageBitmap(blob, { resizeWidth: maxEdge, resizeQuality: 'low' });
        } catch {
            bitmap = await createImageBitmap(blob);
        }
        const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0, width, height);
        return await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
    } catch (error) {
        console.warn('[image-deck] resize failed', error);
        return null;
    } finally {
        bitmap?.close?.();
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

function extFromMime(mime) {
    const map = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/avif': 'avif',
    };
    return map[String(mime || '').toLowerCase()] || 'png';
}

/* ------------------------------------------------------------------ *
 * UI
 * ------------------------------------------------------------------ */

function buildPanel() {
    if (document.getElementById(PANEL_ID)) {
        return;
    }
    const root = document.createElement('div');
    root.id = PANEL_ID;
    root.className = 'imgdeck-root';
    root.hidden = true;
    root.innerHTML = `
<div class="imgdeck-backdrop" data-act="close"></div>
<section class="imgdeck-panel" role="dialog" aria-modal="true" aria-label="图片库">
    <header class="imgdeck-head">
        <div class="imgdeck-title"><i class="fa-solid fa-images"></i><span>图片库</span><em id="imgdeck-count"></em></div>
        <div class="imgdeck-head-actions">
            <button type="button" class="imgdeck-icon-btn" data-act="add-images" title="添加图片" aria-label="添加图片"><i class="fa-solid fa-plus"></i></button>
            <button type="button" class="imgdeck-icon-btn" data-act="new-folder" title="新建文件夹" aria-label="新建文件夹"><i class="fa-solid fa-folder-plus"></i></button>
            <button type="button" class="imgdeck-icon-btn" data-act="toggle-folder-edit" title="管理文件夹" aria-label="管理文件夹"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="imgdeck-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </header>

    <div class="imgdeck-folder-bar">
        <div class="imgdeck-folders" id="imgdeck-folders"></div>
        <div class="imgdeck-zoom">
            <button type="button" class="imgdeck-zoom-btn" data-act="toggle-layout" id="imgdeck-layout-btn" title="切换 10 列 / 大图网格" aria-label="切换布局"><i class="fa-solid fa-grip"></i></button>
            <span class="imgdeck-zoom-controls" id="imgdeck-zoom-controls">
                <button type="button" class="imgdeck-zoom-btn" data-act="zoom-out" title="缩小缩略图" aria-label="缩小缩略图">−</button>
                <span class="imgdeck-zoom-label" id="imgdeck-zoom-label">10列</span>
                <button type="button" class="imgdeck-zoom-btn" data-act="zoom-in" title="放大缩略图" aria-label="放大缩略图">+</button>
            </span>
        </div>
    </div>

    <div class="imgdeck-armed" id="imgdeck-armed" hidden>
        <span><i class="fa-solid fa-image"></i> <b id="imgdeck-armed-text">下一条消息会带上这张图</b></span>
        <button type="button" class="imgdeck-btn imgdeck-btn-ghost" data-act="unarm">取消</button>
    </div>

    <div class="imgdeck-grid" id="imgdeck-grid"></div>

    <div class="imgdeck-empty" id="imgdeck-empty" hidden>
        <i class="fa-solid fa-images"></i>
        <p>这个文件夹还没有图片</p>
        <small>点右上角「+」添加图片，一次可以选多张。</small>
    </div>

    <div class="imgdeck-toast" id="imgdeck-toast" role="status" hidden></div>
    <input type="file" id="imgdeck-file-input" accept="image/*" multiple hidden>
</section>`;
    document.body.appendChild(root);

    els = {
        root,
        folders: root.querySelector('#imgdeck-folders'),
        zoomLabel: root.querySelector('#imgdeck-zoom-label'),
        zoomIn: root.querySelector('[data-act="zoom-in"]'),
        zoomOut: root.querySelector('[data-act="zoom-out"]'),
        zoomControls: root.querySelector('#imgdeck-zoom-controls'),
        layoutBtn: root.querySelector('#imgdeck-layout-btn'),
        grid: root.querySelector('#imgdeck-grid'),
        empty: root.querySelector('#imgdeck-empty'),
        armed: root.querySelector('#imgdeck-armed'),
        armedText: root.querySelector('#imgdeck-armed-text'),
        count: root.querySelector('#imgdeck-count'),
        toast: root.querySelector('#imgdeck-toast'),
        fileInput: root.querySelector('#imgdeck-file-input'),
    };

    els.sentinel = document.createElement('div');
    els.sentinel.className = 'imgdeck-more';
    els.sentinel.hidden = true;
    els.sentinel.addEventListener('click', loadMoreTiles);

    root.addEventListener('click', onPanelClick);
    els.grid.addEventListener('touchstart', onGridTouchStart, { passive: true });
    els.grid.addEventListener('touchmove', onGridTouchMove, { passive: false });
    els.grid.addEventListener('touchend', onGridTouchEnd);
    els.grid.addEventListener('touchcancel', onGridTouchEnd);
    els.fileInput.addEventListener('change', onFilesPicked);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && els.root && !els.root.hidden) {
            closePanel();
        }
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(applyZoom, 150);
    });
}

function onPanelClick(event) {
    if (Date.now() < pinchBlockClickUntil) {
        return;
    }
    const actionEl = event.target.closest('[data-act]');
    if (actionEl) {
        const action = actionEl.dataset.act;
        if (action === 'close') {
            closePanel();
        } else if (action === 'add-images') {
            els.fileInput.click();
        } else if (action === 'new-folder') {
            createFolder();
        } else if (action === 'toggle-folder-edit') {
            folderEditing = !folderEditing;
            renderFolders();
        } else if (action === 'unarm') {
            clearArmed();
        } else if (action === 'zoom-in') {
            adjustSize(1);
        } else if (action === 'zoom-out') {
            adjustSize(-1);
        } else if (action === 'toggle-layout') {
            toggleLayout();
        } else if (action === 'delete-image') {
            const image = library.images.find(item => item.id === actionEl.dataset.id);
            if (image) {
                if (isArmed(image.id) || liftedId === image.id) {
                    putBackImage(image);
                } else {
                    deleteImageConfirmed(image);
                }
            }
        } else if (action === 'delete-folder') {
            const folderId = actionEl.dataset.id;
            const folder = library.folders.find(item => item.id === folderId);
            if (folder) {
                deleteFolderConfirmed(folder);
            }
        }
        return;
    }

    const folderChip = event.target.closest('.imgdeck-folder');
    if (folderChip) {
        const folder = library.folders.find(item => item.id === folderChip.dataset.folderId);
        if (folder) {
            if (folderEditing) {
                renameFolder(folder);
            } else {
                selectFolder(folder.id);
            }
        }
        return;
    }

    const tile = event.target.closest('.imgdeck-tile');
    if (tile) {
        const image = library.images.find(item => item.id === tile.dataset.imageId);
        if (image) {
            toggleImageState(image);
        }
    }
}

function setGridColumns(value, persist = true) {
    const columns = Math.min(GRID_MAX, Math.max(GRID_MIN, Math.round(Number(value) || GRID_MIN)));
    if (library.gridColumns === columns) {
        return;
    }
    library.gridColumns = columns;
    if (persist) {
        schedulePersist();
    }
    applyZoom();
}

function setStripCell(value, persist = true) {
    const cell = Math.min(STRIP_CELL_MAX, Math.max(STRIP_CELL_MIN, Math.round(Number(value) || STRIP_CELL_DEFAULT)));
    if (library.stripCell === cell) {
        return;
    }
    library.stripCell = cell;
    if (persist) {
        schedulePersist();
    }
    applyZoom();
}

function adjustSize(delta) {
    if (library.layout === 'grid') {
        setGridColumns(library.gridColumns + Number(delta));
        toast(`每排 ${library.gridColumns} 个`);
    } else {
        setStripCell(library.stripCell + Number(delta) * 12);
        toast(`缩略图 ${library.stripCell}px`);
    }
}

function toggleLayout() {
    library.layout = library.layout === 'grid' ? 'ten' : 'grid';
    schedulePersist();
    applyZoom();
    toast(library.layout === 'ten' ? '已切换：横排拖动视图' : '已切换：大图网格');
}

function applyZoom() {
    if (!els.grid) {
        return;
    }
    const ten = library.layout !== 'grid';
    els.root.classList.toggle('is-ten', ten);
    els.grid.classList.toggle('is-ten', ten);

    if (ten) {
        els.grid.style.gridTemplateColumns = `repeat(${STRIP_COLUMNS}, ${library.stripCell}px)`;
        els.grid.style.overflowX = 'auto';
        els.grid.style.touchAction = 'pan-x pan-y';
        if (els.zoomLabel) {
            els.zoomLabel.textContent = `${library.stripCell}px`;
        }
        if (els.zoomIn) {
            els.zoomIn.disabled = library.stripCell >= STRIP_CELL_MAX;
        }
        if (els.zoomOut) {
            els.zoomOut.disabled = library.stripCell <= STRIP_CELL_MIN;
        }
        if (els.layoutBtn) {
            els.layoutBtn.title = '切换到大图网格';
            els.layoutBtn.innerHTML = '<i class="fa-solid fa-table-cells"></i>';
        }
        return;
    }

    els.grid.style.gridTemplateColumns = `repeat(${library.gridColumns}, minmax(0, 1fr))`;
    els.grid.style.overflowX = 'hidden';
    els.grid.style.touchAction = 'pan-y';
    if (els.zoomLabel) {
        els.zoomLabel.textContent = `${library.gridColumns}列`;
    }
    if (els.zoomIn) {
        els.zoomIn.disabled = library.gridColumns >= GRID_MAX;
    }
    if (els.zoomOut) {
        els.zoomOut.disabled = library.gridColumns <= GRID_MIN;
    }
    if (els.layoutBtn) {
        els.layoutBtn.title = '切换到横排拖动视图';
        els.layoutBtn.innerHTML = '<i class="fa-solid fa-grip"></i>';
    }
}

/* pinch to change the tile size / column count */
let pinchState = null;
let pinchBlockClickUntil = 0;

function touchDistance(a, b) {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
}

function onGridTouchStart(event) {
    if (event.touches.length !== 2) {
        return;
    }
    pinchState = {
        distance: touchDistance(event.touches[0], event.touches[1]),
        stripCell: library.stripCell,
        gridColumns: library.gridColumns,
    };
    pinchBlockClickUntil = Date.now() + 400;
}

function onGridTouchMove(event) {
    if (!pinchState || event.touches.length !== 2) {
        return;
    }
    if (event.cancelable) {
        event.preventDefault();
    }
    const distance = touchDistance(event.touches[0], event.touches[1]);
    const ratio = distance / pinchState.distance;
    if (library.layout === 'grid') {
        setGridColumns(Math.round(pinchState.gridColumns / ratio), false);
    } else {
        setStripCell(Math.round(pinchState.stripCell * ratio), false);
    }
    pinchBlockClickUntil = Date.now() + 400;
}

function onGridTouchEnd(event) {
    if (event.touches.length >= 2) {
        return;
    }
    if (pinchState) {
        pinchState = null;
        schedulePersist();
    }
}

function openPanel() {
    if (!els.root) {
        return;
    }
    els.root.hidden = false;
    setFabVisible(false);
    render();
    window.requestAnimationFrame(() => {
        els.root.classList.add('is-open');
        applyZoom();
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

function render() {
    if (!els.root) {
        return;
    }
    renderFolders();
    resetGrid();
    renderArmed();
    updateCount();
    applyZoom();
}

function updateCount() {
    els.count.textContent = library.images.length ? String(library.images.length) : '';
}

function renderFolders() {
    els.folders.textContent = '';
    const counts = folderCounts();
    for (const folder of library.folders) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `imgdeck-folder${folder.id === library.currentFolderId ? ' is-active' : ''}`;
        chip.dataset.folderId = folder.id;
        chip.title = folderEditing ? '点击重命名' : `切到「${folder.name}」`;

        const name = document.createElement('span');
        name.textContent = folder.name;
        const count = document.createElement('em');
        count.textContent = String(counts.get(folder.id) || 0);
        chip.append(name, count);

        if (folderEditing && folder.id !== DEFAULT_FOLDER_ID) {
            const remove = document.createElement('span');
            remove.className = 'imgdeck-folder-x';
            remove.dataset.act = 'delete-folder';
            remove.dataset.id = folder.id;
            remove.title = '删除文件夹';
            remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
            chip.appendChild(remove);
        }

        els.folders.appendChild(chip);
    }
}

function resetGrid() {
    if (gridObserver) {
        gridObserver.disconnect();
        gridObserver = null;
    }
    els.grid.textContent = '';
    visibleCount = 0;
    els.grid.scrollTop = 0;
    loadMoreTiles();
}

function loadMoreTiles() {
    if (!els.grid) {
        return;
    }
    const images = imagesIn(library.currentFolderId);
    if (!images.length) {
        els.grid.hidden = true;
        els.empty.hidden = false;
        els.sentinel.hidden = true;
        return;
    }

    els.grid.hidden = false;
    els.empty.hidden = true;
    if (els.sentinel.parentNode !== els.grid) {
        els.grid.appendChild(els.sentinel);
    }

    const end = Math.min(images.length, visibleCount + PAGE_SIZE);
    for (let index = visibleCount; index < end; index++) {
        appendTile(images[index]);
    }
    visibleCount = end;

    els.grid.appendChild(els.sentinel);
    els.sentinel.hidden = visibleCount >= images.length;
    els.sentinel.textContent = els.sentinel.hidden
        ? ''
        : `继续加载（${visibleCount}/${images.length}）`;

    if (!els.sentinel.hidden && 'IntersectionObserver' in window) {
        if (!gridObserver) {
            gridObserver = new IntersectionObserver(entries => {
                if (entries.some(entry => entry.isIntersecting)) {
                    loadMoreTiles();
                }
            }, { root: els.grid, rootMargin: '400px' });
        }
        gridObserver.observe(els.sentinel);
    }
}

function appendTile(image) {
    const tile = document.createElement('button');
    tile.type = 'button';
    const armed = isArmed(image.id);
    const lifted = liftedId === image.id;
    tile.className = `imgdeck-tile${armed ? ' is-armed' : ''}${lifted ? ' is-lifted' : ''}`;
    tile.dataset.imageId = image.id;
    tile.title = armed ? '待发：下一条消息带图' : (lifted ? '已抽上来：再点一次设为待发' : '点一下抽上来');

    const img = new Image();
    img.alt = image.name || '';
    img.loading = 'lazy';
    img.decoding = 'async';
    tile.appendChild(img);

    if (armed) {
        tile.appendChild(makeCheck());
    }
    if (lifted) {
        tile.appendChild(makeLiftBadge());
    }

    const remove = document.createElement('span');
    remove.className = 'imgdeck-tile-x';
    remove.dataset.act = 'delete-image';
    remove.dataset.id = image.id;
    remove.title = '删除这张图';
    remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    tile.appendChild(remove);

    els.grid.insertBefore(tile, els.sentinel);

    fillThumb(img, image);
}

function makeCheck() {
    const check = document.createElement('span');
    check.className = 'imgdeck-tile-check';
    check.innerHTML = '<i class="fa-solid fa-paper-plane"></i>';
    return check;
}

function makeLiftBadge() {
    const badge = document.createElement('span');
    badge.className = 'imgdeck-tile-lift';
    badge.innerHTML = '<i class="fa-solid fa-arrow-up"></i>';
    return badge;
}

async function fillThumb(img, image) {
    if (image.thumbFailed) {
        const fallback = await originalUrl(image);
        if (fallback && img.isConnected) {
            img.src = fallback;
        }
        return;
    }
    const url = await thumbUrlNow(image);
    if (url) {
        if (img.isConnected) {
            img.src = url;
        }
        return;
    }
    if (image.thumbKey || image.thumbDataUrl) {
        return;
    }
    enqueueThumb(image);
}

function updateSelectionUI() {
    if (!els.grid) {
        return;
    }
    for (const tile of els.grid.querySelectorAll('.imgdeck-tile')) {
        const armedNow = isArmed(tile.dataset.imageId);
        const isLifted = tile.dataset.imageId === liftedId;
        tile.classList.toggle('is-armed', armedNow);
        tile.classList.toggle('is-lifted', isLifted);
        tile.title = armedNow
            ? '待发：下一条消息带图'
            : (isLifted ? '已抽上来：再点一次设为待发' : '点一下抽上来');

        const existingCheck = tile.querySelector('.imgdeck-tile-check');
        if (armedNow && !existingCheck) {
            tile.appendChild(makeCheck());
        } else if (!armedNow && existingCheck) {
            existingCheck.remove();
        }

        const existingLift = tile.querySelector('.imgdeck-tile-lift');
        if (isLifted && !existingLift) {
            tile.appendChild(makeLiftBadge());
        } else if (!isLifted && existingLift) {
            existingLift.remove();
        }
    }
    renderArmed();
}

function renderArmed() {
    const count = armedIds.length;
    els.armed.hidden = count === 0;
    if (count && els.armedText) {
        els.armedText.textContent = count === 1
            ? '下一条消息会带上这张图'
            : `下一条消息会带上这 ${count} 张图`;
    }
}

function setFabVisible(visible) {
    const fab = document.getElementById('imgdeck-fab');
    if (fab) {
        fab.classList.toggle('is-hidden', !visible);
    }
}

function mountFloatingButton() {
    if (document.getElementById('imgdeck-fab')) {
        return;
    }
    const button = document.createElement('div');
    button.id = 'imgdeck-fab';
    button.className = 'imgdeck-fab';
    button.title = '图片库';
    button.setAttribute('role', 'button');
    button.setAttribute('aria-label', '打开图片库');
    button.tabIndex = 0;
    button.innerHTML = '<i class="fa-solid fa-images"></i>';
    button.addEventListener('click', openPanel);
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPanel();
        }
    });
    document.body.appendChild(button);
}

/* ------------------------------------------------------------------ *
 * Folders
 * ------------------------------------------------------------------ */

function selectFolder(folderId) {
    liftedId = null;
    library.currentFolderId = folderId;
    persistLibrary().catch(error => console.warn('[image-deck] save failed', error));
    render();
}

async function createFolder() {
    const name = await promptText('文件夹名字', '新文件夹');
    if (!name) {
        return;
    }
    const folder = { id: makeId(), name: name.slice(0, 48) };
    library.folders.push(folder);
    library.currentFolderId = folder.id;
    await persistLibrary();
    render();
    toast(`已新建「${folder.name}」`);
}

async function renameFolder(folder) {
    const name = await promptText('重命名文件夹', folder.name);
    if (!name || name === folder.name) {
        return;
    }
    folder.name = name.slice(0, 48);
    await persistLibrary();
    renderFolders();
}

async function deleteFolderConfirmed(folder) {
    if (folder.id === DEFAULT_FOLDER_ID) {
        return;
    }
    const confirmed = await confirmDialog(`删除文件夹「${folder.name}」？里面的图片会移到「默认」。`);
    if (!confirmed) {
        return;
    }
    for (const image of library.images) {
        if (image.folderId === folder.id) {
            image.folderId = DEFAULT_FOLDER_ID;
        }
    }
    library.folders = library.folders.filter(item => item.id !== folder.id);
    if (library.currentFolderId === folder.id) {
        library.currentFolderId = DEFAULT_FOLDER_ID;
    }
    await persistLibrary();
    render();
    toast('文件夹已删除，图片移到了「默认」');
}

/* ------------------------------------------------------------------ *
 * Import — store originals fast, thumbnails fill in later
 * ------------------------------------------------------------------ */

async function onFilesPicked() {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    if (!files.length) {
        return;
    }

    const folderId = library.currentFolderId;
    let added = 0;
    let failed = 0;
    showProgress(0, files.length);

    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        try {
            const record = await createRecord(file, folderId);
            library.images.push(record);
            added += 1;
        } catch (error) {
            console.error('[image-deck] add image failed', error);
            failed += 1;
        }

        if ((index + 1) % 8 === 0 || index === files.length - 1) {
            await persistLibrary();
        }
        showProgress(index + 1, files.length);
        await nextFrame();
    }

    await persistLibrary();
    resetGrid();
    renderFolders();
    updateCount();

    if (failed) {
        toast(`已添加 ${added} 张，${failed} 张失败`);
    } else {
        toast(`已添加 ${added} 张图片`);
    }
}

async function createRecord(file, folderId) {
    const mime = file.type || 'image/png';
    const id = makeId();
    let key = null;
    let dataUrl = null;

    if (store) {
        key = `${nextKey()}.${extFromMime(mime)}`;
        await store.setBlob({ namespace: NS, key, data: file });
    } else {
        dataUrl = await blobToDataUrl(file);
    }

    return {
        id,
        folderId,
        key,
        dataUrl,
        thumbKey: null,
        thumbDataUrl: null,
        thumbFailed: false,
        mime,
        name: String(file.name || '图片').slice(0, 80),
        createdAt: Date.now(),
    };
}

function showProgress(done, total) {
    if (!els.toast) {
        return;
    }
    els.toast.hidden = false;
    els.toast.classList.add('is-visible');
    els.toast.textContent = `正在添加 ${done}/${total}…`;
    window.clearTimeout(toastTimer);
}

function nextFrame() {
    return new Promise(resolve => {
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => resolve());
        } else {
            window.setTimeout(resolve, 16);
        }
    });
}

/* ------------------------------------------------------------------ *
 * Delete
 * ------------------------------------------------------------------ */

async function deleteImageConfirmed(image) {
    const confirmed = await confirmDialog('删除这张图片？这个操作不能撤销。');
    if (!confirmed) {
        return;
    }
    if (store) {
        if (image.key) {
            try {
                await store.deleteBlob({ namespace: NS, key: image.key });
                originalUrlCache.delete(image.key);
            } catch (error) {
                console.warn('[image-deck] blob delete failed', error);
            }
        }
        if (image.thumbKey) {
            try {
                await store.deleteBlob({ namespace: NS, key: image.thumbKey });
                thumbUrlCache.delete(image.thumbKey);
            } catch (error) {
                console.warn('[image-deck] thumb delete failed', error);
            }
        }
    }
    library.images = library.images.filter(item => item.id !== image.id);
    if (isArmed(image.id)) {
        armedIds = armedIds.filter(id => id !== image.id);
        writeArmedIds(armedIds);
    }
    await persistLibrary();
    render();
    toast('图片已删除');
}

/* ------------------------------------------------------------------ *
 * Upload — resize only when sending a huge file
 * ------------------------------------------------------------------ */

async function uploadImage(image) {
    const cacheKey = image.key || image.id;
    if (uploadCache.has(cacheKey)) {
        return uploadCache.get(cacheKey);
    }
    let blob = await imageBlob(image);
    if (!blob) {
        throw new Error('图片读取失败');
    }
    if (blob.size > UPLOAD_MAX_BYTES) {
        const smaller = await resizeBlob(blob, UPLOAD_MAX_EDGE, 0.85);
        if (smaller) {
            blob = smaller;
        }
    }
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx?.getRequestHeaders
            ? ctx.getRequestHeaders()
            : { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            image: await blobToBase64(blob),
            format: extFromMime(blob.type),
            ch_name: 'image-deck',
            filename: `img_${image.id}`,
        }),
    });
    if (!response.ok) {
        throw new Error(`上传图片失败（HTTP ${response.status}）`);
    }
    const data = await response.json().catch(() => null);
    if (!data?.path) {
        throw new Error('上传图片失败（没有返回路径）');
    }
    uploadCache.set(cacheKey, data.path);
    return data.path;
}

/* ------------------------------------------------------------------ *
 * Attach the armed image to the next user message
 * ------------------------------------------------------------------ */

async function onMessageSent(messageId) {
    if (!ctx) {
        return;
    }
    const ids = readArmedIds();
    if (!ids.length) {
        return;
    }
    const images = ids
        .map(id => library.images.find(item => item.id === id))
        .filter(Boolean);
    if (!images.length) {
        clearArmed(true);
        return;
    }

    const index = Number(messageId);
    const message = Number.isInteger(index)
        ? ctx.chat?.[index]
        : ctx.chat?.[ctx.chat.length - 1];
    if (!message || !message.is_user) {
        return;
    }

    const media = [];
    let failed = 0;
    for (const image of images) {
        try {
            const url = await uploadImage(image);
            media.push({ url, type: 'image', title: image.name, source: 'upload' });
        } catch (error) {
            console.error('[image-deck] attaching image failed', error);
            failed += 1;
        }
    }

    if (media.length) {
        message.extra = message.extra || {};
        const existing = Array.isArray(message.extra.media) ? message.extra.media : [];
        message.extra.media = [...existing, ...media];
        message.extra.inline_image = true;
        await ctx.saveChat?.();
        if (ctx.powerUserSettings?.media_inlining === false) {
            toast(`已带上 ${media.length} 张图，但「媒体内联」关着，模型可能看不到`);
        } else {
            toast(`已带上 ${media.length} 张图`);
        }
    }
    if (failed) {
        toast(`有 ${failed} 张没带上`);
    }
    clearArmed(true);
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
                window.setTimeout(syncArmed, 250);
            });
        }
        if (ctx.eventTypes?.MESSAGE_SENT) {
            ctx.eventSource.on(ctx.eventTypes.MESSAGE_SENT, onMessageSent);
        }
    } catch (error) {
        console.warn('[image-deck] binding chat events failed', error);
    }
}

/* ------------------------------------------------------------------ *
 * Dialogs / toast
 * ------------------------------------------------------------------ */

async function promptText(title, defaultValue = '') {
    try {
        if (ctx?.callGenericPopup && ctx.POPUP_TYPE && ctx.POPUP_TYPE.INPUT !== undefined) {
            const result = await ctx.callGenericPopup(title, ctx.POPUP_TYPE.INPUT, defaultValue);
            return typeof result === 'string' ? result.trim() : '';
        }
    } catch (error) {
        console.warn('[image-deck] input popup failed', error);
    }
    const result = window.prompt(title, defaultValue);
    return String(result || '').trim();
}

async function confirmDialog(text) {
    try {
        if (ctx?.callGenericPopup && ctx.POPUP_TYPE) {
            const result = await ctx.callGenericPopup(text, ctx.POPUP_TYPE.CONFIRM);
            return result === ctx.POPUP_RESULT?.AFFIRMATIVE;
        }
    } catch (error) {
        console.warn('[image-deck] confirm popup failed', error);
    }
    return window.confirm(text);
}

function toast(message) {
    if (!els.toast || els.root?.hidden) {
        if (window.toastr?.info) {
            window.toastr.info(message);
        } else {
            console.log('[image-deck]', message);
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
