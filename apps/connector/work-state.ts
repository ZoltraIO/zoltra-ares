import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import {
  ConnectorReceipt, WorkIntent, type ConnectorReceipt as Receipt, type WorkIntent as Intent,
} from '../../packages/contracts/connector-work.js';
import { privateConnectorDirectory } from './boundary.js';

const workIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

function checkedWorkId(workId: string) {
  if (!workIdPattern.test(workId)) throw new Error('Invalid work id for durable state');
  return workId;
}

function intentName(workId: string) {
  return `work-${checkedWorkId(workId)}.intent.json`;
}

function receiptName(workId: string) {
  return `work-${checkedWorkId(workId)}.receipt.json`;
}

async function writePrivateJson(directory: string, name: string, value: unknown) {
  await privateConnectorDirectory(directory);
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, name));
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    try { await unlink(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

async function readPrivateJson(directory: string, name: string) {
  await privateConnectorDirectory(directory);
  let raw: string;
  try { raw = await readFile(join(directory, name), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(raw) as unknown;
}

export async function readWorkIntent(directory: string, workId: string): Promise<Intent | null> {
  const parsed = await readPrivateJson(directory, intentName(workId));
  if (parsed === null) return null;
  if (!Value.Check(WorkIntent, parsed) || parsed.work_id !== workId)
    throw new Error('Invalid work intent');
  return parsed;
}

export async function writeWorkIntent(directory: string, intent: Intent): Promise<void> {
  if (!Value.Check(WorkIntent, intent)) throw new Error('Invalid work intent');
  await writePrivateJson(directory, intentName(intent.work_id), intent);
}

export async function readWorkReceipt(directory: string, workId: string): Promise<Receipt | null> {
  const parsed = await readPrivateJson(directory, receiptName(workId));
  if (parsed === null) return null;
  if (!Value.Check(ConnectorReceipt, parsed) || parsed.work_id !== workId)
    throw new Error('Invalid work receipt');
  return parsed;
}

export async function writeWorkReceipt(directory: string, receipt: Receipt): Promise<void> {
  if (!Value.Check(ConnectorReceipt, receipt)) throw new Error('Invalid work receipt');
  await writePrivateJson(directory, receiptName(receipt.work_id), receipt);
}
