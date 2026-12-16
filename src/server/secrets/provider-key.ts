import { closeSync, existsSync, fchmodSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { AgkerError } from '../../shared/errors.js';

const KEY_FILE = 'secret.key';
export interface EncryptedSecret { cipher: Buffer; iv: Buffer; tag: Buffer }

export function loadProviderKey(dataDir: string, env: NodeJS.ProcessEnv = process.env, createIfMissing = true): Buffer {
  const configured = env.AGKER_SECRET_KEY;
  if (configured !== undefined) {
    if (!/^[0-9a-fA-F]{64}$/.test(configured)) throw new AgkerError('AGKER_PROVIDER_SECRET_UNAVAILABLE','AGKER_SECRET_KEY 格式无效',{hint:'设置为 64 位十六进制（32 字节）后重启。'});
    return Buffer.from(configured,'hex');
  }
  const file = join(dataDir,KEY_FILE);
  try {
    if (!existsSync(file)) {
      if (!createIfMissing) throw new Error('key file missing');
      const key = randomBytes(32);
      const fd = openSync(file,'wx',0o600);
      try { fchmodSync(fd,0o600); writeFileSync(fd,key); } finally { closeSync(fd); }
      return key;
    }
    const key=readFileSync(file);
    if(key.length!==32) throw new Error('invalid key size');
    return key;
  } catch (cause) {
    throw new AgkerError('AGKER_PROVIDER_SECRET_UNAVAILABLE','无法安全读取或创建服务商加密密钥',{hint:'检查 AGKER_HOME/data/secret.key 权限，恢复原密钥或设置 AGKER_SECRET_KEY；不可用时不会读取/写入密钥。',cause});
  }
}

export function encryptProviderSecret(key:Buffer, providerId:string, field:string, value:string):EncryptedSecret {
  const iv=randomBytes(12); const cipher=createCipheriv('aes-256-gcm',key,iv); cipher.setAAD(Buffer.from(`${providerId}|${field}`));
  const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]); return {cipher:encrypted,iv,tag:cipher.getAuthTag()};
}
export function decryptProviderSecret(key:Buffer, providerId:string, field:string, secret:EncryptedSecret):string {
  try { const decipher=createDecipheriv('aes-256-gcm',key,secret.iv); decipher.setAAD(Buffer.from(`${providerId}|${field}`)); decipher.setAuthTag(secret.tag); return Buffer.concat([decipher.update(secret.cipher),decipher.final()]).toString('utf8'); }
  catch(cause) { throw new AgkerError('AGKER_PROVIDER_SECRET_UNAVAILABLE','服务商密钥无法解密（密钥可能已轮换）',{hint:'恢复原 AGKER_SECRET_KEY/secret.key；更换密钥后须重新录入服务商密钥。',cause}); }
}
