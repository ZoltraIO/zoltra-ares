import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { request } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import {
  CollectorNoticeList, ConnectorAck, ConnectorSourceFailure, ConnectorSourceFailureAck,
  ConnectorSourceReadAck, ConnectorUpload, isUtc,
} from '../../packages/contracts/v1.js';
import {
  ConnectorWorkResponse, WorkBeginInput, WorkBeginResponse, WorkReceiptAck, type ConnectorReceipt,
} from '../../packages/contracts/connector-work.js';
import {
  connectorSocketName, maxConnectorBytes, observationPath, privateConnectorDirectory,
  sourceFailurePath, sourceReadPath, workBeginPath, workClaimPath, workReceiptPath,
} from './boundary.js';

const checkpointName = 'accepted.json';

export async function readCheckpoint(directory: string) {
  await privateConnectorDirectory(directory);
  let raw: string;
  try { raw = await readFile(join(directory, checkpointName), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const result: unknown = JSON.parse(raw);
  if (!Value.Check(ConnectorAck, result) || !isUtc(result.observation.received_at))
    throw new Error('Invalid connector checkpoint');
  return result;
}

async function saveCheckpoint(directory: string, ack: ConnectorAck) {
  const temporary = join(directory, `accepted-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(ack) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, checkpointName));
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    try { await unlink(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

// The source supplies a stable cursor and record across attempts. One connector
// process owns its private checkpoint directory; do not share across streams.
export async function localConnector(socketDirectory: string, stateDirectory: string, token: string) {
  await privateConnectorDirectory(socketDirectory);
  return connector(stateDirectory, token, { socketPath: join(socketDirectory, connectorSocketName) }, request);
}

export async function loopbackHttpsConnector(port: number, ca: Buffer, stateDirectory: string, token: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !ca.length)
    throw new Error('Invalid loopback HTTPS configuration');
  return connector(stateDirectory, token, {
    hostname: '127.0.0.1', port, ca, rejectUnauthorized: true,
  }, httpsRequest);
}

export function configuredHttpsConnector(origin: string, stateDirectory: string, token: string, ca?: Buffer) {
  const url = new URL(origin);
  const railwayHost = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:up\.railway\.app|test)$/.test(url.hostname);
  const hostedOrigin = url.hostname === 'ares.zoltra.io';
  if (origin !== url.origin || url.protocol !== 'https:' || url.port ||
      !(railwayHost || hostedOrigin) ||
      (railwayHost && url.hostname.endsWith('.test') !== Boolean(ca?.length)) ||
      (hostedOrigin && Boolean(ca?.length)))
    throw new Error('Invalid R3 HTTPS origin');
  return connector(stateDirectory, token, {
    hostname: url.hostname, port: 443, ca, rejectUnauthorized: true,
  }, httpsRequest);
}

async function connector(stateDirectory: string, token: string, destination: RequestOptions,
  send: typeof httpsRequest) {
  await privateConnectorDirectory(stateDirectory);
  function call(method: 'POST' | 'PUT', path: string, body: unknown, signal?: AbortSignal) {
    const bytes = Buffer.from(JSON.stringify(body));
    return new Promise<unknown>((resolve, reject) => {
      const req = send({ ...destination, path, method, agent: false, signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
          'content-length': bytes.length } }, async (res) => {
        try {
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of res) {
            length += chunk.length;
            if (length > maxConnectorBytes) throw new Error('Connector response too large');
            chunks.push(chunk);
          }
          if (!res.complete) throw new Error('Incomplete connector response');
          if (res.statusCode !== 200) throw new Error(`Connector response: ${res.statusCode}`);
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) { reject(error); }
      });
      req.once('error', reject);
      req.end(bytes);
    });
  }

  let uploading = false;
  return {
    async upload(input: ConnectorUpload, signal?: AbortSignal) {
      if (uploading) throw new Error('Connector upload already in progress');
      uploading = true;
      try {
        if (!Value.Check(ConnectorUpload, input)) throw new Error('Invalid connector upload');
        // Check the same JSON representation the receiver sees (e.g. -0 becomes 0).
        const bytes = Buffer.from(JSON.stringify(input));
        const upload: unknown = JSON.parse(bytes.toString('utf8'));
        if (!Value.Check(ConnectorUpload, upload)) throw new Error('Invalid connector upload');
        const saved = await readCheckpoint(stateDirectory);
        const previous = saved?.accepted_cursor ?? 0;
        if (upload.cursor !== previous && upload.cursor !== previous + 1)
          throw new Error('Connector checkpoint does not match source cursor');
        const result = await call('POST', observationPath, upload, signal);
        if (!Value.Check(ConnectorAck, result) || result.accepted_cursor !== upload.cursor)
          throw new Error('Invalid connector acknowledgment');
        const { ref: _ref, received_at, ...record } = result.observation;
        if (!isUtc(received_at) || !isDeepStrictEqual(record, upload.record) ||
            (saved && upload.cursor === previous && (!result.duplicate || !isDeepStrictEqual(saved.observation, result.observation))))
          throw new Error('Connector acknowledgment did not match the uploaded record');
        await saveCheckpoint(stateDirectory, result);
        return result;
      } finally {
        uploading = false;
      }
    },
    async reportRead(source: string, acknowledged?: readonly string[], signal?: AbortSignal) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(source)) throw new Error('Invalid source identifier');
      const notices = [...new Set(acknowledged ?? [])];
      if (!Value.Check(CollectorNoticeList, notices)) throw new Error('Invalid collector notice');
      const body = notices.length > 0 ? { v: '1.0', acknowledged: notices } : { v: '1.0' };
      const result = await call('POST', sourceReadPath, body, signal);
      if (!Value.Check(ConnectorSourceReadAck, result) || result.source !== source || !isUtc(result.read_at))
        throw new Error('Invalid source read acknowledgment');
      return result;
    },
    async reportFailure(source: string, reason: string, signal?: AbortSignal) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(source)) throw new Error('Invalid source identifier');
      if (!Value.Check(ConnectorSourceFailure, { v: '1.0', reason })) throw new Error('Invalid source failure');
      const result = await call('POST', sourceFailurePath, { v: '1.0', reason }, signal);
      if (!Value.Check(ConnectorSourceFailureAck, result) || result.source !== source || !isUtc(result.attempted_at))
        throw new Error('Invalid source failure acknowledgment');
      return result;
    },
    async poll(signal?: AbortSignal) {
      const result = await call('POST', workClaimPath, { v: '1.0' }, signal);
      if (!Value.Check(ConnectorWorkResponse, result)) throw new Error('Unsupported connector work response');
      return result;
    },
    async begin(workId: string, attemptId: string, signal?: AbortSignal) {
      if (!Value.Check(WorkBeginInput, { v: '1.0', attempt_id: attemptId }))
        throw new Error('Invalid connector work begin');
      const result = await call('POST', workBeginPath(workId), { v: '1.0', attempt_id: attemptId }, signal);
      if (!Value.Check(WorkBeginResponse, result) || result.work_id !== workId || result.attempt_id !== attemptId)
        throw new Error('Invalid connector work begin response');
      return result;
    },
    async receipt(workId: string, receipt: ConnectorReceipt, signal?: AbortSignal) {
      if (!Value.Check(WorkReceiptAck, {
        v: '1.0', work_id: workId, attempt_id: receipt.attempt_id, completed: true, duplicate: false,
      })) throw new Error('Invalid connector work identifier');
      const result = await call('PUT', workReceiptPath(workId), receipt, signal);
      if (!Value.Check(WorkReceiptAck, result) || result.work_id !== workId ||
          result.attempt_id !== receipt.attempt_id || !result.completed)
        throw new Error('Invalid connector receipt acknowledgment');
      return result;
    },
  };
}
