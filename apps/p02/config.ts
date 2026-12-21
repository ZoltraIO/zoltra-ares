import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { privateConnectorDirectory } from '../connector/boundary.js';
import { Id } from '../../packages/contracts/v1.js';

const Closed = { additionalProperties: false };
const Port = Type.Integer({ minimum: 1, maximum: 65535 });
const Path = Type.String({ minLength: 1 });
const Receiver = Type.Object({
  port: Type.Integer({ minimum: 0, maximum: 65535 }),
  db: Type.Object({ socket: Path, port: Port, database: Id, user: Id }, Closed),
  scope: Type.Object({ labId: Id, connectorId: Id, orgId: Id, source: Id }, Closed),
}, Closed);
const Connector = Type.Object({ port: Port, state: Path }, Closed);

const Scope = Receiver.properties.scope;
const PrivateDB = Type.Object({ host: Type.String({ pattern: '^[a-z0-9-]+[.]railway[.]internal$' }),
  port: Port, database: Id, user: Id }, Closed);
const Edge = Type.Object({ mode: Type.Literal('r3'), port: Port, db: PrivateDB, scope: Scope }, Closed);
const Outbound = Type.Object({ mode: Type.Literal('r3'), origin: Path, state: Path }, Closed);
const Migration = Type.Object({ mode: Type.Literal('r3'), db: PrivateDB, scope: Scope, runtimeUser: Id }, Closed);

export class ConfigError extends Error {}

async function privateFile(directory: string, name: string) {
  // Fixed filenames only; no symlink traversal at the file itself, FIFO or other special inputs.
  const fd = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
      stat.size < 1 || stat.size > 65536) throw new ConfigError();
    return await fd.readFile();
  } finally { await fd.close(); }
}

async function readConfig(role: 'receiver' | 'connector' | 'migration', args: string[]) {
  if (args.length !== 1) throw new ConfigError();
  const [directory] = args;
  await privateConnectorDirectory(directory);
  const file = (name: string) => privateFile(directory, name);
  const settings: unknown = JSON.parse((await file('settings.json')).toString('utf8'));
  const password = async () => {
    const result = (await file('db-password')).toString('utf8').replace(/\r?\n$/, '');
    if (!result || /[\r\n\0]/.test(result)) throw new ConfigError();
    return result;
  };
  if (role === 'migration') {
    if (!Value.Check(Migration, settings) || settings.runtimeUser === settings.db.user) throw new ConfigError();
    return { role, settings, password: await password() } as const;
  }
  const token = (await file('token')).toString('utf8').replace(/\r?\n$/, '');
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token) || /[\r\n]/.test(token)) throw new ConfigError();
  if (role === 'receiver') {
    if (Value.Check(Edge, settings)) return { role: 'edge', settings, token, password: await password() } as const;
    if (!Value.Check(Receiver, settings)) throw new ConfigError();
    await privateConnectorDirectory(settings.db.socket);
    return { role, settings, token, tls: { cert: await file('tls-cert.pem'), key: await file('tls-key.pem') } } as const;
  }
  if (Value.Check(Outbound, settings)) {
    await privateConnectorDirectory(settings.state);
    const url = new URL(settings.origin);
    return { role: 'outbound', settings, token,
      ca: url.hostname.endsWith('.test') ? await file('ca.pem') : undefined,
      input: JSON.parse((await file('observation.json')).toString('utf8')) as unknown } as const;
  }
  if (!Value.Check(Connector, settings)) throw new ConfigError();
  await privateConnectorDirectory(settings.state);
  const input: unknown = JSON.parse((await file('observation.json')).toString('utf8'));
  return { role, settings, token, ca: await file('ca.pem'), input } as const;
}

export async function config(role: 'receiver' | 'connector' | 'migration', args: string[]) {
  try { return await readConfig(role, args); }
  catch { throw new ConfigError(); }
}

export function report(payload: object) {
  console.log(JSON.stringify(payload));
}
