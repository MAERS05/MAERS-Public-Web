/** 项目共用的记录密文读写与二进制编码封装。 */

import { webcrypto as crypto } from 'node:crypto';

const ALGO = 'AES-GCM';
const KEY_BITS = 256;
const ENC_PREFIX = 'enc:';
const ENC_SEP = '.';

export function importDataKey(rawBytes) {
    return crypto.subtle.importKey('raw', rawBytes, { name: ALGO, length: KEY_BITS }, false, ['encrypt', 'decrypt']);
}

export async function encryptRecord(obj, key) {
    const iv        = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(obj));
    const ct        = await crypto.subtle.encrypt({ name: ALGO, iv }, key, plaintext);

    return ENC_PREFIX + toB64(iv) + ENC_SEP + toB64(new Uint8Array(ct));
}

export async function decryptRecord(encStr, key, { silent = false } = {}) {
    try {
        if (!isEncryptedString(encStr)) return null;
        const body   = encStr.slice(ENC_PREFIX.length);
        const sepIdx = body.indexOf(ENC_SEP);
        if (sepIdx === -1) return null;

        const iv = fromB64(body.slice(0, sepIdx));
        const ct = fromB64(body.slice(sepIdx + 1));

        const plain = await crypto.subtle.decrypt({ name: ALGO, iv }, key, ct);
        return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) {
        if (!silent) console.warn('[Crypto] 解密失败（密钥错误或数据损坏）:', e.message);
        return null;
    }
}

export function isEncryptedString(str) {
    return typeof str === 'string' && str.startsWith(ENC_PREFIX);
}

export function toB64(bytes) {
    let s = '';
    // 分段拼接，避免大数组展开超出调用栈
    for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
}

export function fromB64(b64) {
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

