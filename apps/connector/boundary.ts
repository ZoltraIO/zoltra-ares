import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export async function privateConnectorDirectory(directory: string) {
  if (!isAbsolute(directory)) throw new Error('Connector directory must be absolute');
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('Connector directory must be private and operator-owned');
}

export const observationPath = '/api/v1/lab/observations';
export const sourceReadPath = '/api/v1/lab/source-reads';
export const sourceFailurePath = '/api/v1/lab/source-failures';
export const workClaimPath = '/api/v1/lab/work/claim';
const workIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
export function workBeginPath(workId: string) {
  if (!workIdPattern.test(workId)) throw new Error('Invalid connector work id');
  return `/api/v1/lab/work/${workId}/begin`;
}
export function workReceiptPath(workId: string) {
  if (!workIdPattern.test(workId)) throw new Error('Invalid connector work id');
  return `/api/v1/lab/work/${workId}/receipt`;
}
export const connectorSocketName = 'connector.sock';
export const maxConnectorBytes = 8192;
