import type { SourceFailureReason } from '../../packages/contracts/v1.js';

// Local collector output may name only these fixed safe internal literals or
// one of the closed SourceFailureReason codes below. Raw error text (OS paths,
// hostnames, response bodies, credentials) is never returned.
const SAFE_COLLECTOR_DETAILS = [
  'invalid_openrig_path',
  'invalid_native_config',
  'invalid_private_file',
  'invalid_secret_file',
  'invalid_settings',
  'private_file_unavailable',
] as const;
export type SafeCollectorDetail = (typeof SAFE_COLLECTOR_DETAILS)[number];
const safeCollectorDetails: ReadonlySet<string> = new Set(SAFE_COLLECTOR_DETAILS);

// Maps any collector failure to a closed, safe reason code. Raw error text
// (OS paths, hostnames, response bodies, credentials) never leaves this
// function: only one of the fixed codes below is returned.
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'EPIPE', 'ENOENT', 'EPROTO', 'ERR_SOCKET_CLOSED',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR']);
const AUTH_CODES = new Set(['28P01', '28000']);

function errorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return '';
}

function causeName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const name = (cause as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

export function safeSourceFailureReason(error: unknown): SourceFailureReason {
  const message = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.name : '';
  const code = errorCode(error);
  if (message === 'source_not_configured') return 'source_not_configured';
  if (message === 'invalid_native_config' || message === 'invalid_settings' ||
      message === 'invalid_openrig_path') return 'config_invalid';
  if (message === 'invalid_private_file' || message === 'invalid_secret_file' ||
      message === 'private_file_unavailable') return 'credential_unavailable';
  if (message === 'erp_timeout' || message === 'mail_timeout' || name === 'TimeoutError' ||
      causeName(error) === 'TimeoutError' || TIMEOUT_CODES.has(code)) return 'source_timeout';
  const http = /^(?:erp|zammad|mail|keycloak)_read_(\d{3})$/.exec(message);
  if (http) {
    const status = Number(http[1]);
    return status === 401 || status === 403 ? 'source_auth_failed' : 'source_http_error';
  }
  if (AUTH_CODES.has(code)) return 'source_auth_failed';
  if (UNREACHABLE_CODES.has(code) || code.startsWith('CERT_') || code.startsWith('ERR_TLS_') ||
      code.startsWith('ERR_SSL_') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
      code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return 'source_unreachable';
  }
  if (message === 'fetch failed') return 'source_unreachable';
  if (/^(?:erp|zammad|mail|keycloak)_/.test(message)) return 'source_response_invalid';
  if (message.startsWith('native_')) return 'source_data_invalid';
  return 'source_read_failed';
}

// Local CLI reasons are bounded to the fixed safe literals above or a closed
// safe reason code. Unknown errors, including unwrapped filesystem errors and
// arbitrary messages, fall back to a closed code.
export function safeCollectorReason(error: unknown): SourceFailureReason | SafeCollectorDetail {
  const message = error instanceof Error ? error.message : '';
  if (safeCollectorDetails.has(message)) return message as SafeCollectorDetail;
  return safeSourceFailureReason(error);
}

// Top-level CLI failure payload. Status is derived only from the bounded safe
// reason, never from raw error text.
export function safeCollectorFailure(error: unknown): {
  status: 'invalid_settings' | 'failed'; reason: SourceFailureReason | SafeCollectorDetail;
} {
  const reason = safeCollectorReason(error);
  const invalidSettings = reason === 'invalid_settings' || reason.startsWith('invalid_native') ||
    reason === 'invalid_private_file' || reason === 'invalid_secret_file' ||
    reason === 'private_file_unavailable';
  return { status: invalidSettings ? 'invalid_settings' : 'failed', reason };
}
