import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export async function privateConnectorDirectory(directory: string) {
  if (!isAbsolute(directory)) throw new Error('Connector directory must be absolute');
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('Connector directory must be private and operator-owned');
}

export const observationPath = '/api/v1/lab/observations';
export const workClaimPath = '/api/v1/lab/work/claim';
export const connectorSocketName = 'connector.sock';
export const maxConnectorBytes = 8192;
