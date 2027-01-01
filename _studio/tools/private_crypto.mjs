/** 本机后台通过标准输入输出调用的密钥与记录处理入口。 */

/** 本机内存加密桥：使用后端加密实现，密钥仅经标准输入传入，不写文件或日志。 */
import { importDataKey, fromB64, encryptRecord, decryptRecord } from './crypto-records.mjs';
import { generateKeyPairSync } from 'node:crypto';

try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const { key: raw, operation, values } = JSON.parse(input);
    const key = await importDataKey(fromB64(raw));
    if (!['encrypt', 'decrypt', 'category-key'].includes(operation) || !Array.isArray(values)) throw Error();
    let result;
    if (operation === 'category-key') {
        const { publicKey, privateKey } = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'der' },
            privateKeyEncoding: { type: 'pkcs8', format: 'der' },
        });
        result = [{ publicKey: publicKey.toString('base64'),
            privateKey: await encryptRecord({ pkcs8: privateKey.toString('base64') }, key) }];
    } else result = await Promise.all(values.map(async value => {
        if (operation === 'encrypt') return encryptRecord(value, key);
        const plain = await decryptRecord(value, key);
        if (!plain || typeof plain !== 'object') throw Error();
        return plain;
    }));
    process.stdout.write(JSON.stringify(result));
} catch {
    process.stderr.write('Private crypto operation failed');
    process.exitCode = 1;
}
