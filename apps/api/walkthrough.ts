// P11 self-host manual walkthrough.
// Runs one complete synthetic case through the real local API in manual mode:
// evidence -> case -> finding -> hold request -> operator decision -> hold ->
// release request -> operator decision -> release -> handoff and acknowledgement.
// Uses a scratch socket-only PostgreSQL cluster and a loopback fake ERP.
// No hosted inference, no model calls and no real business system.
import { P11_CASE_INVOICE, P11_PEER_INVOICE, withP11Scenario } from './scenario.js';

function line(text = ''): void {
  process.stdout.write(`${text}\n`);
}

async function main(): Promise<void> {
  line('ARES self-host manual walkthrough');
  line('Mode: manual (disconnected defender), synthetic lab, fake money.');
  line('No hosted inference, no model calls, no real ERP connection.');
  line('');
  await withP11Scenario((scenario) => {
    scenario.steps.forEach((item, index) => {
      line(`${index + 1}. ${item.step}`);
      line(`   ${item.detail}`);
    });
    line('');
    line('Recorded facts:');
    line(`  case              ${scenario.caseOpened.case_id} (revision ${scenario.final.caseRead.case.revision})`);
    line(`  evidence          ${scenario.observation.ref} (${scenario.observation.operation})`);
    line(`  finding           ${scenario.finding.finding_id} by ${scenario.finding.authored_by} (${scenario.finding.severity})`);
    line(`  hold request      ${scenario.holdRequested.action_id} ${scenario.holdRequested.status} (${scenario.holdRequested.reason ?? 'no reason'})`);
    line(`  hold decision     ${scenario.holdDecided.decision.state} by ${scenario.holdDecided.decision.principal_id ?? 'none'}`);
    line(`  hold outcome      ${scenario.holdDecided.targets[0]?.outcome ?? 'none'}, invoice on hold: ${scenario.holdDecided.targets[0]?.after?.on_hold ?? 'unknown'}`);
    line(`  release request   ${scenario.releaseRequested.action_id} ${scenario.releaseRequested.status} (${scenario.releaseRequested.reason ?? 'no reason'})`);
    line(`  release decision  ${scenario.releaseDecided.decision.state} by ${scenario.releaseDecided.decision.principal_id ?? 'none'}`);
    line(`  release outcome   ${scenario.releaseDecided.targets[0]?.outcome ?? 'none'}, confirmed: ${scenario.releaseDecided.release?.confirmed ?? false}, peer untouched: ${scenario.releaseDecided.release?.peer_untouched ?? false}`);
    line(`  native readback   ${P11_CASE_INVOICE}: on_hold=${scenario.final.nativeInvoice.on_hold}, workflow_state=${scenario.final.nativeInvoice.workflow_state}`);
    line(`  peer readback     ${P11_PEER_INVOICE}: on_hold=${scenario.final.peerInvoice.on_hold}, unchanged=${scenario.final.peerUnchanged}`);
    line(`  native applies    ${scenario.final.erpApplyAttempts} (one hold, one release)`);
    line(`  standing grants   ${scenario.final.grants.length}`);
    line(`  handoff           ${scenario.handoff.handoff_id} to ${scenario.handoff.receiver_principal_id}, acknowledged=${scenario.handoffAcknowledged.acknowledged}`);
    line('');
    line('Walkthrough complete. The scratch database and fake ERP are stopped when this command exits.');
    return undefined;
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`Walkthrough failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
