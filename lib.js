/**
 * Card Deck — pure helpers.
 *
 * Kept free of DOM / SillyTavern imports so they can be unit-tested with Node.
 */

export const DEFAULT_SETTINGS = Object.freeze({
    autoReply: true,
    rolePrompt: true,
    closeAfterSend: true,
});

const MIME_TO_EXT = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
});

/** Map an image MIME type to a file extension understood by /api/images/upload. */
export function extFromMime(mime) {
    return MIME_TO_EXT[String(mime || '').toLowerCase()] || 'png';
}

/** Decode a standard or URL-safe base64 string into a UTF-8 string. */
export function decodeBase64Text(base64) {
    const normalized = String(base64 || '')
        .replace(/\s+/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
}

/** Decode a base64 JSON payload (character card embedded in a PNG). */
export function decodeBase64Json(base64) {
    return JSON.parse(decodeBase64Text(base64));
}

function readTextChunk(type, data) {
    let index = data.indexOf(0);
    if (index < 0) {
        return null;
    }
    const keyword = new TextDecoder('latin1').decode(data.subarray(0, index));
    let offset = index + 1;

    if (type === 'iTXt') {
        const compressionFlag = data[offset];
        offset += 2; // compression flag + method
        const languageEnd = data.indexOf(0, offset);
        if (languageEnd < 0) {
            return null;
        }
        offset = languageEnd + 1;
        const translatedEnd = data.indexOf(0, offset);
        if (translatedEnd < 0) {
            return null;
        }
        offset = translatedEnd + 1;
        if (compressionFlag === 1) {
            return null; // compressed iTXt is not used by character cards
        }
    }

    const value = new TextDecoder('utf-8').decode(data.subarray(offset));
    return { keyword, value };
}

/**
 * Read a Tavern character card embedded in a PNG (tEXt/iTXt "chara" or "ccv3").
 * @param {Uint8Array} bytes
 * @returns {any} Parsed card JSON (v1 or v2/v3 envelope)
 */
export function extractPngCard(bytes) {
    if (!(bytes instanceof Uint8Array)) {
        bytes = new Uint8Array(bytes);
    }
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 8 || !signature.every((value, index) => bytes[index] === value)) {
        throw new Error('这不是有效的 PNG 文件');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset);
        const type = new TextDecoder('latin1').decode(bytes.subarray(offset + 4, offset + 8));
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > bytes.length) {
            break;
        }
        if (type === 'tEXt' || type === 'iTXt') {
            const chunk = readTextChunk(type, bytes.subarray(dataStart, dataEnd));
            if (chunk && (chunk.keyword === 'chara' || chunk.keyword === 'ccv3')) {
                return decodeBase64Json(chunk.value);
            }
        }
        offset = dataEnd + 4;
        if (type === 'IEND') {
            break;
        }
    }

    throw new Error('这张 PNG 里没有角色卡数据（可能只是普通图片）');
}

function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function section(label, value) {
    const body = text(value);
    return body ? `${label}：${body}` : '';
}

function buildCardText(data) {
    const blocks = [
        text(data.description),
        section('性格', data.personality),
        section('场景', data.scenario),
        section('开场白', data.first_mes),
        section('对话示例', data.mes_example),
        section('系统提示', data.system_prompt),
        section('附加指示', data.post_history_instructions),
    ].filter(Boolean);
    return blocks.join('\n\n');
}

/**
 * Turn a Tavern card (v1/v2/v3) into the simple { name, text } shape this
 * extension edits and sends.
 * @param {any} raw
 * @returns {{ name: string, text: string }}
 */
export function normalizeTavernCard(raw) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('角色卡数据无法识别');
    }
    const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
    const name = text(data.name) || text(raw.name);
    if (!name) {
        throw new Error('这张角色卡没有名字');
    }
    return { name, text: buildCardText(data) };
}

/**
 * Compose the user message that is dropped into the chat.
 * @param {{ name?: string, text?: string }} card
 * @param {{ rolePrompt?: boolean }} [options]
 */
export function composeMessage(card, { rolePrompt = true } = {}) {
    const name = text(card?.name);
    const body = text(card?.text);
    const parts = [name ? `【角色卡：${name}】` : '【角色卡】'];
    if (body) {
        parts.push(body);
    }
    if (rolePrompt && name) {
        parts.push(`（请以「${name}」的身份和口吻与我互动。）`);
    }
    return parts.join('\n\n');
}

/** Single-line preview for the card list. */
export function previewText(value, limit = 86) {
    const flat = String(value || '').replace(/\s+/g, ' ').trim();
    if (flat.length <= limit) {
        return flat;
    }
    return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}
