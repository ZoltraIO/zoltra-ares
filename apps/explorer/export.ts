// Exports the frozen anonymous explorer snapshot from one synthetic case, or an
// approved delegated export from a redacted candidate plus its approval record.
// Run with: npm run explorer:export
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  P11_CASE_INVOICE, P11_PEER_INVOICE, withP11Scenario, type P11Scenario,
} from '../api/scenario.js';
import {
  buildExplorerBundle, serializeBundleJson, serializeBundleScript,
  type ExplorerBundle,
} from './bundle.js';
import {
  buildApprovedDelegatedFrozenExport, checkApprovedDelegatedFrozenExport,
  serializeApprovedDelegatedFrozenJson, serializeApprovedDelegatedFrozenScript,
  type ApprovedDelegatedFrozenExport,
} from './delegated-public-export.js';

// Compiled output lives in dist/apps/explorer; the static explorer files live in apps/explorer.
const OUT_DIR = new URL('../../../apps/explorer/', import.meta.url);
const REPO_ROOT = new URL('../../../', import.meta.url);

// Private delegated-export inputs stay outside this public repository. A missing
// path is left to the reader, which reports that it could not be read.
async function rejectInsideRepository(path: string, label: string): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(path);
  } catch {
    return;
  }
  const root = await realpath(fileURLToPath(REPO_ROOT));
  const inside = relative(root, resolved);
  if (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
    throw new Error(`approved delegated export rejected: keep the ${label} outside the repository`);
  }
}

// The only fixture the exporter may publish. The guard rejects any other
// scenario before serialization; the bundle cleanliness assertion is a
// supplementary regex check, not the authorization boundary.
export const APPROVED_EXPLORER_FIXTURE = Object.freeze({
  lab_id: 'copperline',
  operator_principal_id: 'analyst',
  owner_principal_id: 'admin',
  org_id: 'org-a',
  source: 'billing',
  invoice: P11_CASE_INVOICE,
  peer_invoice: P11_PEER_INVOICE,
  case_owner_alias: 'operator-1',
  step_names: Object.freeze([
    'Prepare synthetic evidence',
    'Open the case',
    'Record a finding',
    'Request a hold',
    'Lab owner approves the hold',
    'Request a release',
    'Lab owner approves the release',
    'Hand off the shift',
  ]),
});

export function assertApprovedExplorerScenario(scenario: P11Scenario): void {
  const reject = (reason: string): never => {
    throw new Error(`explorer export only accepts the approved synthetic fixture: ${reason}`);
  };
  if (!scenario || typeof scenario !== 'object') reject('missing scenario');
  if (scenario.actors.operator.labId !== APPROVED_EXPLORER_FIXTURE.lab_id ||
      scenario.actors.operator.principalId !== APPROVED_EXPLORER_FIXTURE.operator_principal_id ||
      scenario.actors.owner.labId !== APPROVED_EXPLORER_FIXTURE.lab_id ||
      scenario.actors.owner.principalId !== APPROVED_EXPLORER_FIXTURE.owner_principal_id) {
    reject('actors');
  }
  if (scenario.me.lab_id !== APPROVED_EXPLORER_FIXTURE.lab_id ||
      scenario.me.principal_id !== APPROVED_EXPLORER_FIXTURE.operator_principal_id ||
      scenario.me.role !== 'operator' || scenario.me.defender_mode !== 'manual') {
    reject('profile');
  }
  const subject = scenario.observation.subject;
  if (subject.org_id !== APPROVED_EXPLORER_FIXTURE.org_id ||
      subject.source !== APPROVED_EXPLORER_FIXTURE.source ||
      subject.native_invoice_id !== APPROVED_EXPLORER_FIXTURE.invoice) {
    reject('observation subject');
  }
  if (scenario.caseOpened.evidence_refs.length !== 1 ||
      scenario.caseOpened.evidence_refs[0] !== scenario.observation.ref ||
      scenario.final.caseRead.case.evidence_refs[0] !== scenario.observation.ref ||
      scenario.final.caseRead.case.owner !== APPROVED_EXPLORER_FIXTURE.operator_principal_id) {
    reject('case evidence binding');
  }
  if (scenario.finding.evidence_refs.length !== 1 ||
      scenario.finding.evidence_refs[0] !== scenario.observation.ref ||
      scenario.finding.authored_by !== APPROVED_EXPLORER_FIXTURE.operator_principal_id) {
    reject('finding binding');
  }
  const hold = scenario.holdRequested;
  const release = scenario.releaseRequested;
  if (hold.request.capability !== 'bill.hold' || release.request.capability !== 'bill.release' ||
      scenario.final.actions.length !== 2 ||
      scenario.final.grants.length !== 0 || scenario.final.peerUnchanged !== true ||
      scenario.final.nativeInvoice.on_hold !== false ||
      scenario.final.erpApplyAttempts !== 2) {
    reject('action outcome');
  }
  if (scenario.handoff.receiver_principal_id !== APPROVED_EXPLORER_FIXTURE.owner_principal_id ||
      scenario.handoff.acknowledged !== false ||
      scenario.handoffAcknowledged.handoff_id !== scenario.handoff.handoff_id ||
      scenario.handoffAcknowledged.acknowledged !== true ||
      scenario.handoffAcknowledged.acknowledgement?.acknowledged_by !== APPROVED_EXPLORER_FIXTURE.owner_principal_id) {
    reject('handoff');
  }
  const stepNames = scenario.steps.map((step) => step.step);
  if (stepNames.length !== APPROVED_EXPLORER_FIXTURE.step_names.length ||
      stepNames.some((name, index) => name !== APPROVED_EXPLORER_FIXTURE.step_names[index])) {
    reject('scenario steps');
  }
}

function assertApprovedBundle(bundle: ExplorerBundle): void {
  const reject = (reason: string): never => {
    throw new Error(`explorer bundle is not the approved fixture: ${reason}`);
  };
  if (bundle.frozen.kind !== 'approved_frozen_case' || bundle.frozen.read_only !== true) reject('frozen header');
  if (bundle.case.invoice !== APPROVED_EXPLORER_FIXTURE.invoice ||
      bundle.evidence.invoice !== APPROVED_EXPLORER_FIXTURE.invoice ||
      bundle.case.org !== 'org-north' || bundle.case.evidence_ref !== 'ref-001' ||
      bundle.evidence.ref !== 'ref-001') reject('fixture anchors');
  if (bundle.case.owner !== APPROVED_EXPLORER_FIXTURE.case_owner_alias ||
      bundle.finding.authored_by !== APPROVED_EXPLORER_FIXTURE.case_owner_alias ||
      bundle.actions.length !== 2 ||
      bundle.actions[0]?.capability !== 'bill.hold' ||
      bundle.actions[1]?.capability !== 'bill.release' ||
      bundle.outcome.native_on_hold !== false ||
      bundle.outcome.peer_untouched !== true ||
      bundle.outcome.native_applies !== 2 ||
      bundle.outcome.standing_grants !== 0 ||
      bundle.outcome.actions_recorded !== 2) reject('fixture outcome');
}

export async function exportExplorer(): Promise<{ bundle: ExplorerBundle; exportedAt: string }> {
  let exportedAt = '';
  const bundle = await withP11Scenario((scenario) => {
    // Stamped after the case has run, so the export never predates its own records.
    exportedAt = new Date().toISOString();
    assertApprovedExplorerScenario(scenario);
    const built = buildExplorerBundle(scenario, exportedAt);
    assertApprovedBundle(built);
    return built;
  });
  await writeFile(new URL('snapshot.json', OUT_DIR), serializeBundleJson(bundle), 'utf8');
  await writeFile(new URL('snapshot.js', OUT_DIR), serializeBundleScript(bundle), 'utf8');
  return { bundle, exportedAt };
}

export type ApprovedDelegatedExportResult = {
  bundle: ApprovedDelegatedFrozenExport;
  candidateSha256: string;
  exportedAt: string;
};

// The only delegated public export path. Everything is read and verified before
// the first public file is written: a missing approval record, another decision,
// a different candidate SHA-256 or changed/unbuildable candidate content stops
// the export with no file written.
export async function exportApprovedDelegatedExplorer(options: {
  candidatePath: string;
  approvalPath: string;
  outDir?: URL;
  liveTokens?: string[];
}): Promise<ApprovedDelegatedExportResult> {
  const reject = (reason: string): never => {
    throw new Error(`approved delegated export rejected: ${reason}`);
  };
  await rejectInsideRepository(options.candidatePath, 'private candidate artifact');
  let candidateBytes: Buffer;
  try {
    candidateBytes = await readFile(options.candidatePath);
  } catch {
    return reject('the redacted candidate artifact could not be read');
  }
  await rejectInsideRepository(options.approvalPath, 'publication approval record');
  let approvalText: string;
  try {
    approvalText = await readFile(options.approvalPath, 'utf8');
  } catch {
    return reject('a publication approval record is required');
  }
  let approvalValue: unknown;
  try {
    approvalValue = JSON.parse(approvalText);
  } catch {
    return reject('the approval record is not valid JSON');
  }
  const buildOptions = { liveTokens: options.liveTokens ?? [] };
  const bundle = buildApprovedDelegatedFrozenExport(candidateBytes, approvalValue, buildOptions);
  checkApprovedDelegatedFrozenExport(bundle, candidateBytes, approvalValue, buildOptions);
  const outDir = options.outDir ?? OUT_DIR;
  const json = serializeApprovedDelegatedFrozenJson(bundle);
  const script = serializeApprovedDelegatedFrozenScript(bundle);
  await writeFile(new URL('snapshot.json', outDir), json, 'utf8');
  await writeFile(new URL('snapshot.js', outDir), script, 'utf8');
  return {
    bundle,
    candidateSha256: bundle.provenance.source_candidate_sha256,
    exportedAt: bundle.frozen.exported_at,
  };
}

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  const argv = process.argv.slice(2);
  if (argv.includes('--approved')) {
    const arg = (name: string): string | undefined => {
      const at = argv.indexOf(name);
      return at === -1 ? undefined : argv[at + 1];
    };
    const candidatePath = arg('--candidate');
    const approvalPath = arg('--approval');
    const outPath = arg('--out');
    const liveTokensPath = arg('--live-tokens');
    if (!candidatePath || !approvalPath) {
      process.stderr.write(
        'Usage: node dist/apps/explorer/export.js --approved --candidate <file> --approval <file> [--out <dir>] [--live-tokens <file>]\n');
      process.exitCode = 1;
    } else {
      const outDir = outPath
        ? pathToFileURL(resolve(outPath).endsWith(sep) ? resolve(outPath) : `${resolve(outPath)}${sep}`)
        : undefined;
      (async () => {
        let liveTokens: string[] | undefined;
        if (liveTokensPath) {
          await rejectInsideRepository(liveTokensPath, 'live-token list');
          let tokenText: string;
          try {
            tokenText = await readFile(liveTokensPath, 'utf8');
          } catch {
            throw new Error('approved delegated export rejected: the live-token list could not be read');
          }
          liveTokens = tokenText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
        }
        return exportApprovedDelegatedExplorer({ candidatePath, approvalPath, outDir, liveTokens });
      })().then(({ bundle, candidateSha256 }) => {
        process.stdout.write(
          `Approved delegated explorer snapshot exported from candidate ${candidateSha256} ` +
          `(${bundle.frozen.exported_date}): ${bundle.limits.length} limits, no live identifiers.\n`);
      }).catch((error: unknown) => {
        process.stderr.write(`Explorer export failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      });
    }
  } else {
    exportExplorer().then(({ bundle, exportedAt }) => {
      process.stdout.write(
        `Explorer snapshot exported at ${exportedAt} (${bundle.frozen.exported_date}): ` +
        `${bundle.actions.length} actions, no live identifiers.\n`);
    }).catch((error: unknown) => {
      process.stderr.write(`Explorer export failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  }
}
