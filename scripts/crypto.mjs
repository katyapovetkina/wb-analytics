// Шифрование данных паролем: AES-256-GCM, ключ из пароля через PBKDF2-SHA256.
// Формат совместим с WebCrypto в браузере (тег аутентификации в конце шифртекста).
import crypto from 'node:crypto';

const ITER = 200000;

export function encrypt(obj, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(password, salt, ITER, 32, 'sha256');
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
  return { v: 1, iter: ITER, salt: salt.toString('base64'), iv: iv.toString('base64'), data: body.toString('base64') };
}

export function decrypt(enc, password) {
  const salt = Buffer.from(enc.salt, 'base64');
  const iv = Buffer.from(enc.iv, 'base64');
  const all = Buffer.from(enc.data, 'base64');
  const key = crypto.pbkdf2Sync(password, salt, enc.iter || ITER, 32, 'sha256');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(all.subarray(all.length - 16));
  const out = Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]);
  return JSON.parse(out.toString('utf8'));
}
