/**
 * Card Deck — pure helpers.
 *
 * Kept free of DOM / SillyTavern imports so they can be unit-tested with Node.
 */

export const DEFAULT_SETTINGS = Object.freeze({
    autoGenerate: true,
});

const MIME_TO_EXT = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
});

export const ENTRANCE_MODES = Object.freeze({
    NATURAL: 'natural',
    FIRST_MESSAGE: 'first',
    NARRATION: 'narration',
    CUSTOM: 'custom',
    INPUT: 'input',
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
    const index = data.indexOf(0);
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
 * Turn a Tavern card (v1/v2/v3) into the simple shape this extension edits,
 * injects and shows.
 * @param {any} raw
 * @returns {{ name: string, text: string, firstMessage: string }}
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
    return {
        name,
        text: buildCardText(data),
        firstMessage: text(data.first_mes),
    };
}

/**
 * The persistent, invisible block injected into the model context.
 * It never becomes a chat message.
 * @param {{ name?: string, text?: string }} card
 */
export function buildCastBlock(cards) {
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    if (!list.length) {
        return '';
    }
    const sections = list.map(card => {
        const name = text(card?.name) || '这位角色';
        const body = text(card?.text) || '（这张卡没有写设定，按名字和语境自然发挥。）';
        return [`【故事角色：${name}】`, body].join('\n');
    });
    return [
        ...sections,
        '',
        '【叙述规则】',
        '1. 你是这个故事的叙述者，用第三人称描写剧情、环境、动作和对话。',
        '2. 上面这些角色都是故事中的角色，由你描写他们的言行；不要整段切换成他们的第一人称视角。',
        '3. 不要替用户行动、说话或做决定。',
        '4. 不要复述、解释或提到这些角色设定；用户看不到它们。',
    ].join('\n\n');
}

export function buildCharacterBlock(card) {
    return buildCastBlock([card]);
}

/**
 * The one-shot instruction used for the character's entrance.
 * @param {{ name?: string, firstMessage?: string }} card
 * @param {string} [mode]
 * @param {string} [custom]
 */
export function buildEntranceInstruction(card, mode = ENTRANCE_MODES.NATURAL, custom = '', playerInput = '') {
    const name = text(card?.name) || '这位角色';
    const natural = `在下一段剧情里让「${name}」自然出场：先用一小段动作或环境描写带出 ta，再描写 ta 的言行。不要解释，也不要提到角色设定。`;

    switch (mode) {
        case ENTRANCE_MODES.FIRST_MESSAGE: {
            const first = text(card?.firstMessage);
            return first
                ? `把下面这段开场白改写成第三人称叙述，作为「${name}」的出场（保留内容，不要解释，也不要照抄说明文字）：\n\n${first}`
                : natural;
        }
        case ENTRANCE_MODES.NARRATION:
            return `先用一两句第三人称旁白描写「${name}」如何进入当前场景，再描写 ta 的言行。不要提到角色设定。`;
        case ENTRANCE_MODES.CUSTOM: {
            const instruction = text(custom).replaceAll('{name}', name);
            return instruction || natural;
        }
        case ENTRANCE_MODES.INPUT: {
            const direction = text(playerInput);
            return direction
                ? `按照玩家刚刚写下的出场要求，让「${name}」出场：\n\n${direction}\n\n用第三人称叙述带出 ta，不要复述或解释这段要求。`
                : natural;
        }
        default:
            return natural;
    }
}

export function buildCastEntranceInstruction(cards, mode = ENTRANCE_MODES.NATURAL, custom = '', playerInput = '') {
    const list = (Array.isArray(cards) ? cards : [cards]).filter(Boolean);
    if (list.length <= 1) {
        return buildEntranceInstruction(list[0], mode, custom, playerInput);
    }
    const names = list.map(card => text(card?.name) || '这位角色').join('、');
    const direction = text(playerInput);
    if (mode === ENTRANCE_MODES.INPUT && direction) {
        return `按照玩家刚刚写下的出场要求，让这些角色一起出场：${names}。\n\n${direction}\n\n用第三人称叙述带出他们，不要复述或解释这段要求。`;
    }
    if (mode === ENTRANCE_MODES.CUSTOM && text(custom)) {
        return `${text(custom)}\n\n（这一段要让这些角色一起出场：${names}）`;
    }
    if (mode === ENTRANCE_MODES.NARRATION) {
        return `先用一小段第三人称旁白描写这些角色如何进入当前场景：${names}。然后分别描写他们的言行。不要提到角色设定。`;
    }
    return `在下一段剧情里让这些角色一起出场：${names}。先用一小段动作或环境描写带出他们，再分别描写他们的言行。不要解释，也不要提到角色设定。`;
}

/** Single-line preview for the card list. */
export function previewText(value, limit = 86) {
    const flat = String(value || '').replace(/\s+/g, ' ').trim();
    if (flat.length <= limit) {
        return flat;
    }
    return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}
