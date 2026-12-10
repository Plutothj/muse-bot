import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

function vaultDirectory(): string {
  return resolve(process.env.MUSE_MODEL_VAULT_DIR || '.muse/model-providers');
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function masterKey(create: boolean): Promise<Buffer> {
  const directory = vaultDirectory();
  const path = join(directory, 'master.key');
  try {
    const key = await readFile(path);
    if (key.length !== 32) throw new Error('Invalid vault key');
    return key;
  } catch (error) {
    if (!create || !isMissing(error)) throw error;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await readdir(directory)).some((file) => file.endsWith('.enc'))) {
    throw new Error('已有加密配置但 master.key 丢失，请恢复原密钥');
  }
  try {
    await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  return masterKey(false);
}

function providerPath(providerId: string): string {
  if (!/^[a-z][a-z0-9-]+$/.test(providerId)) throw new Error('Invalid provider');
  return join(vaultDirectory(), `${providerId}.enc`);
}

export async function readProviderSecret(providerId: string): Promise<unknown> {
  let encrypted: Buffer;
  try {
    encrypted = await readFile(providerPath(providerId));
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error('无法读取供应商配置，请检查服务端存储权限');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', await masterKey(false), encrypted.subarray(0, 12));
    decipher.setAAD(Buffer.from(providerId));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
  } catch {
    throw new Error('供应商密钥存储无法解密，请恢复服务端 master.key 与配置文件');
  }
}

export async function writeProviderSecret(providerId: string, value: unknown): Promise<void> {
  const key = await masterKey(true);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(providerId));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  const path = providerPath(providerId);
  const temporaryPath = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporaryPath, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), { mode: 0o600, flag: 'wx' });
  await rename(temporaryPath, path);
}
