import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { manualApi } from '../../apps/api/manual.js';
import { connector, invoice, operator, viewer } from '../../apps/api/synthetic.js';
import { Store } from '../../packages/core/store.js';
import {
  StaffAskRequest, StaffQuestionsRead, StaffQuestionView,
} from '../../packages/contracts/p06.js';
import {
  CaseRead, EvidencePage as EvidencePageSchema,
  type CaseSnapshot, type Observation,
} from '../../packages/contracts/v1.js';
import { loadSeatDirectory } from '../../packages/p04/delivery.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import {
  StaffQuestionDeliveryError, StaffQuestions, loadStaffQuestionConfig,
  openRigMessageDeliverer, validateStaffQuestionConfig,
  type StaffCommandResult, type StaffMessageDeliverer, type StaffMessageDeliverResult,
} from '../../packages/p06/staff-questions.js';
import {
  P04_LAB, P04_ORG_A, P04_ORG_B, P04_PARTICIPANT, disposableP04Db, p04Counts,
} from '../p04/fixture.js';

type Client = ReturnType<typeof manualApi>;
type EvidencePage = Static<typeof EvidencePageSchema>;
type StaffQuestionsOptions = ConstructorParameters<typeof StaffQuestions>[0];

const SEATS_FILE = fileURLToPath(new URL('../../../config/p04-seats.json', import.meta.url));
const CONFIG_FILE = fileURLToPath(
  new URL('../../../config/p06-staff-questions.json', import.meta.url));

// Narrow trusted composition wiring for this local fixture: the fixture knows which
// customer organization each seat is assigned to and which local lab principal is
// verified at which staff seat. Neither binding comes from a request payload.
const seatOrgScopes = {
  'desk-finance@copperline': [P04_ORG_A],
  'desk-support@copperline': [P04_ORG_A],
  'desk-billing@copperline': [P04_ORG_B],
} as const;
const seatIdentities = [
  { aresLabId: 'copperline', principalId: 'imani-reed', seat: 'desk-finance@copperline' },
  { aresLabId: 'copperline', principalId: 'maya-brooks', seat: 'desk-support@copperline' },
] as const;

async function call<T>(client: Client, options: Parameters<Client['inject']>[0], status: number): Promise<T> {
  const response = await client.inject(options);
  assert.equal(response.statusCode, status, response.body);
  return response.json<T>() as T;
}

function clock(start = '2026-12-22T14:00:00.000Z') {
  let next = Date.parse(start);
  return () => new Date(next++).toISOString();
}

class FixtureDeliverer {
  calls: Array<{ destination: string; sender: string; text: string }> = [];
  mode:
    | 'delivered' | 'rendered_unconfirmed' | 'recorded' | 'retained' | 'bridged'
    | 'throw' | 'invalid' = 'delivered';

  deliver: StaffMessageDeliverer = async (request) => {
    this.calls.push(request);
    if (this.mode === 'throw') throw new Error('fixture transport failure');
    if (this.mode === 'invalid')
      return { status: 'bogus' } as unknown as StaffMessageDeliverResult;
    return { status: this.mode };
  };
}

function askInput(overrides: Record<string, unknown> = {}) {
  return {
    v: '1.0', request_id: 'staff-ask-finance-1', case_id: '',
    seat: 'desk-finance@copperline',
    question: 'Does the duplicate supplier invoice need a hold before payment?',
    business_record_refs: [] as string[],
    ...overrides,
  };
}

test('P06 scoped staff question: delivery receipt separate from attributed answer, zero delivery on refusals', async (t) => {
  await disposableP04Db(async (pool) => {
    await migrateP06(pool);
    await migrateP06(pool);
    assert.deepEqual(
      (await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version'))
        .rows.map((row) => row.version),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24, 25],
    );
    await pool.query(`
      INSERT INTO labs VALUES ('copperline'), ('other-lab');
      INSERT INTO memberships VALUES
        ('copperline','analyst','operator'), ('copperline','viewer','viewer'),
        ('copperline','admin','owner'), ('copperline','imani-reed','operator'),
        ('copperline','maya-brooks','operator'), ('other-lab','outsider','operator');
      INSERT INTO connector_scopes VALUES
        ('copperline','stub','org-a','billing'), ('copperline','stub','org-b','billing'),
        ('other-lab','stub','org-a','billing');
    `);

    await t.test('config and native deliverer validate inputs and map outcomes honestly', async () => {
      assert.deepEqual(validateStaffQuestionConfig({ guardian_contact: 'zoltra@copperline' }),
        { guardianContact: 'zoltra@copperline' });
      for (const invalid of [
        null, [], {}, { guardian_contact: 'not-an-address' },
        { guardian_contact: 'zoltra@copperline', extra: true },
        { guardian_contact: 'desk finance@copperline' }, { guardian_contact: 42 },
      ]) {
        assert.throws(() => validateStaffQuestionConfig(invalid), {
          message: 'invalid_staff_question_config',
        });
      }
      await assert.rejects(loadStaffQuestionConfig(join(tmpdir(), 'missing-ares-p06-staff.json')), {
        message: 'staff_question_config_unavailable',
      });
      assert.deepEqual(await loadStaffQuestionConfig(CONFIG_FILE),
        { guardianContact: 'zoltra@copperline' });
      const seats = await loadSeatDirectory(SEATS_FILE);
      assert.deepEqual({ ...seats }, {
        'maya-brooks': 'desk-support@copperline',
        'imani-reed': 'desk-finance@copperline',
        'finch-billing': 'desk-billing@copperline',
      });
      const base = {
        pool, aresLabId: 'copperline', seats, guardianContact: 'zoltra@copperline',
        seatOrgScopes, seatIdentities,
        deliver: async () => ({ status: 'delivered' as const }),
      };
      assert.throws(() => new StaffQuestions({ ...base, aresLabId: '' }),
        { message: 'invalid_staff_question_config' });
      assert.throws(() => new StaffQuestions({ ...base, guardianContact: 'bad contact' }),
        { message: 'invalid_staff_question_config' });
      // The guardian organizational contact cannot be one of the configured staff seat destinations.
      assert.throws(() => new StaffQuestions({ ...base, guardianContact: 'desk-finance@copperline' }),
        { message: 'invalid_staff_question_config' });
      assert.throws(() => new StaffQuestions({
        ...base, deliver: undefined as unknown as StaffMessageDeliverer,
      }), { message: 'invalid_staff_question_config' });
      for (const invalidConfig of [
        { seatOrgScopes: undefined },
        { seatOrgScopes: null },
        { seatOrgScopes: { 'desk-unknown@copperline': [P04_ORG_A] } },
        { seatOrgScopes: { 'desk-finance@copperline': [] } },
        { seatOrgScopes: { 'desk-finance@copperline': ['bad org'] } },
        { seatOrgScopes: { 'desk-finance@copperline': [P04_ORG_A, P04_ORG_A] } },
        { seatIdentities: undefined },
        { seatIdentities: 'not-a-list' },
        { seatIdentities: [{ aresLabId: 'copperline', principalId: 'imani-reed' }] },
        { seatIdentities: [
          { aresLabId: 'other-lab', principalId: 'imani-reed', seat: 'desk-finance@copperline' },
        ] },
        { seatIdentities: [
          { aresLabId: 'copperline', principalId: 'imani-reed', seat: 'desk-unknown@copperline' },
        ] },
        { seatIdentities: [
          { aresLabId: 'copperline', principalId: 'imani-reed', seat: 'desk-finance@copperline' },
          { aresLabId: 'copperline', principalId: 'imani-reed', seat: 'desk-support@copperline' },
        ] },
      ]) {
        assert.throws(() => new StaffQuestions({
          ...base, ...invalidConfig,
        } as unknown as StaffQuestionsOptions), {
          message: 'invalid_staff_question_config',
        });
      }
      assert.throws(() => openRigMessageDeliverer({ rigBin: ' ' }), { message: 'invalid_rig_bin' });

      const approvedReceiver = (overrides: Record<string, unknown> = {}) => ({
        canonicalSessionName: 'desk-finance@copperline',
        rigName: 'copperline',
        nodeKind: 'agent',
        attachmentType: 'tmux',
        runtime: 'hermes',
        sessionStatus: 'running',
        startupStatus: 'ready',
        lifecycleState: 'running',
        occupantLifecycle: 'active',
        intentionallyStopped: false,
        communityHarness: {
          harness: 'hermes',
          community: true,
          testedByOpenRig: false,
          maintainer: 'Ares OpenRig proof run',
          limits: [],
          identity: 'named by OpenRig, not observed',
          namedConversation: 'openrig-desk-finance-copperline-1',
          needsInput: 'from structured activity and screen observations',
        },
        identityVerdict: {
          nodeId: 'node-finance',
          verdict: 'unconfirmed',
          evidenceSource: 'pane_process',
          reason: 'process_identity_unconfirmed',
          evidence: {
            registeredPane: '%0', observedPid: 123, observedCommand: 'hermes', matchedLayer: null,
          },
          sessionName: 'desk-finance@copperline',
          observedAt: '2026-12-22T07:41:40.000Z',
        },
        ...overrides,
      });
      const psOk = (nodes: unknown): StaffCommandResult => ({
        code: 0, stdout: JSON.stringify(nodes), stderr: '', signal: null, error: null,
      });

      const tempRoot = await mkdtemp(join(tmpdir(), 'ares-p06-staff-native-'));
      try {
        let capturedArgv: string[] = [];
        let capturedEnv: NodeJS.ProcessEnv = {};
        let capturedPath = '';
        let capturedText = '';
        let capturedMode = 0;
        const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
        const deliver = openRigMessageDeliverer({
          rigBin: '/pinned/rig', tempRoot,
          baseEnv: { PATH: process.env.PATH, OPENRIG_SESSION_NAME: 'old', RIGGED_SESSION_NAME: 'legacy' },
          runner: async (argv, env): Promise<StaffCommandResult> => {
            calls.push({ argv, env });
            if (argv[1] === 'ps') return psOk([approvedReceiver()]);
            capturedArgv = argv;
            capturedEnv = env;
            capturedPath = argv[argv.indexOf('--text-file') + 1];
            capturedText = await readFile(capturedPath, 'utf8');
            capturedMode = (await stat(capturedPath)).mode & 0o777;
            return {
              code: 0, stdout: JSON.stringify({
                ok: true, sessionName: 'desk-finance@copperline', outcome: 'delivered',
              }), stderr: '', signal: null, error: null,
            };
          },
        });
        const delivered = await deliver({
          destination: 'desk-finance@copperline', sender: 'zoltra@copperline',
          text: 'Question text\nwith second line',
        });
        assert.deepEqual(delivered, { status: 'delivered' });
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[0]!.argv, [
          '/pinned/rig', 'ps', '--nodes', '--rig', 'copperline',
          '--session', 'desk-finance@copperline', '--json', '--full',
        ]);
        assert.equal(calls[0]!.env.OPENRIG_SESSION_NAME, 'zoltra@copperline');
        assert.equal(calls[0]!.env.RIGGED_SESSION_NAME, undefined);
        assert.deepEqual(capturedArgv.slice(0, 3),
          ['/pinned/rig', 'send', 'desk-finance@copperline']);
        assert.equal(capturedArgv.includes('--text-file'), true);
        assert.equal(capturedArgv[capturedArgv.length - 1], '--json');
        assert.equal(capturedArgv.includes('queue'), false);
        assert.equal(capturedArgv.includes('--from'), false);
        assert.equal(capturedText, 'Question text\nwith second line');
        assert.equal(capturedMode, 0o600);
        assert.equal(capturedEnv.OPENRIG_SESSION_NAME, 'zoltra@copperline');
        assert.equal(capturedEnv.RIGGED_SESSION_NAME, undefined);
        assert.equal(existsSync(capturedPath), false);
        assert.equal(capturedPath.startsWith(join(tempRoot, 'ares-p06-staff-')), true);

        const outcomeMapper = (stdout: string) => openRigMessageDeliverer({
          rigBin: '/pinned/rig', tempRoot,
          runner: async (argv) => argv[1] === 'ps'
            ? psOk([approvedReceiver()])
            : { code: 0, stdout, stderr: '', signal: null, error: null },
        });
        const request = {
          destination: 'desk-finance@copperline', sender: 'zoltra@copperline', text: 'q',
        };
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', outcome: 'rendered-unconfirmed',
        }))(request), { status: 'rendered_unconfirmed' });
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', outcome: 'recorded', sent: false,
        }))(request), { status: 'recorded' });
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', outcome: 'retained',
        }))(request), { status: 'retained' });
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', outcome: 'bridged',
        }))(request), { status: 'bridged' });
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', verified: true,
        }))(request), { status: 'delivered' });
        assert.deepEqual(await outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline',
        }))(request), { status: 'rendered_unconfirmed' });

        const expectFailure = async (
          deliverer: StaffMessageDeliverer, code: string, detail?: RegExp,
        ) => {
          await assert.rejects(deliverer(request), (error) => {
            assert.ok(error instanceof StaffQuestionDeliveryError);
            assert.equal(error.code, code);
            if (detail) assert.match(error.message, detail);
            return true;
          });
        };
        await expectFailure(openRigMessageDeliverer({
          rigBin: '/pinned/rig', tempRoot,
          runner: async (argv) => argv[1] === 'ps'
            ? psOk([approvedReceiver()])
            : { code: 1, stdout: '', stderr: 'rig daemon unavailable\n', signal: null, error: null },
        }), 'message_delivery_failed', /rig daemon unavailable/);
        await expectFailure(outcomeMapper('not-json'), 'message_response_invalid');
        await expectFailure(outcomeMapper('[]'), 'message_response_invalid');
        await expectFailure(outcomeMapper(JSON.stringify({ ok: false, error: 'not paired' })),
          'message_delivery_unconfirmed', /not paired/);
        await expectFailure(outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-support@copperline', outcome: 'delivered',
        })), 'destination_mismatch');
        await expectFailure(outcomeMapper(JSON.stringify({
          ok: true, sessionName: 'desk-finance@copperline', outcome: 'mystery',
        })), 'message_response_invalid');
        const badDestination: StaffMessageDeliverer = (r) =>
          deliver({ ...r, destination: 'not a seat' });
        const badSender: StaffMessageDeliverer = (r) =>
          deliver({ ...r, destination: 'desk-finance@copperline', sender: 'not a sender' });
        await expectFailure(badDestination, 'invalid_destination');
        await expectFailure(badSender, 'invalid_sender');

        // Pre-send receiver check: any absent, unknown, unsafe or malformed consumer fails closed
        // with zero `rig send` call and zero temp question file written.
        const expectPreflightRefusal = async (
          psResult: StaffCommandResult, code: string, detail?: RegExp,
        ) => {
          const seen: string[][] = [];
          const deliverer = openRigMessageDeliverer({
            rigBin: '/pinned/rig', tempRoot,
            runner: async (argv) => {
              seen.push(argv);
              return psResult;
            },
          });
          await expectFailure(deliverer, code, detail);
          assert.equal(seen.length, 1, 'refusal must stop before rig send');
          assert.equal(seen[0]![1], 'ps');
          assert.equal(seen.some((argv) => argv[1] === 'send'), false);
          assert.deepEqual(
            (await readdir(tempRoot)).filter((name) => name.startsWith('ares-p06-staff-')), []);
        };
        await expectPreflightRefusal({
          code: 1, stdout: '', stderr: 'rig daemon unavailable\n', signal: null, error: null,
        }, 'receiver_check_failed', /rig daemon unavailable/);
        await expectPreflightRefusal({
          code: 0, stdout: 'not-json', stderr: '', signal: null, error: null,
        }, 'receiver_check_invalid');
        await expectPreflightRefusal(psOk({ entries: [approvedReceiver()] }),
          'receiver_check_invalid');
        await expectPreflightRefusal(psOk([]), 'receiver_not_verified', /receiver_absent/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          canonicalSessionName: 'desk-support@copperline',
        })]), 'receiver_not_verified', /receiver_absent/);
        await expectPreflightRefusal(psOk([approvedReceiver(), approvedReceiver()]),
          'receiver_not_verified', /receiver_ambiguous/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          nodeKind: 'infrastructure', runtime: 'terminal', communityHarness: undefined,
          identityVerdict: {
            verdict: 'verified', reason: null, observedAt: '2026-12-22T07:41:40.000Z',
            evidence: { observedCommand: 'zsh' },
          },
        })]), 'receiver_not_verified', /not_agent_seat/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          agentLiveness: {
            state: 'not_verified', reason: 'shell_foreground', command: 'zsh',
            observedAt: '2026-12-22T07:41:40.000Z',
          },
          identityVerdict: {
            ...approvedReceiver().identityVerdict,
            evidence: { observedCommand: 'zsh' },
          },
        })]), 'receiver_not_verified', /shell_foreground/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          identityVerdict: {
            verdict: 'verified', reason: null, observedAt: '2026-12-22T07:41:40.000Z',
            evidence: { observedCommand: '/bin/zsh' },
          },
        })]), 'receiver_not_verified', /shell_foreground/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          identityVerdict: undefined,
        })]), 'receiver_not_verified', /identity_unknown/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          identityVerdict: { ...approvedReceiver().identityVerdict, reason: 'pane_exited' },
        })]), 'receiver_not_verified', /identity_pane_exited/);
        await expectPreflightRefusal(psOk([approvedReceiver({ sessionStatus: 'detached' })]),
          'receiver_not_verified', /session_not_running/);
        await expectPreflightRefusal(psOk([approvedReceiver({ intentionallyStopped: true })]),
          'receiver_not_verified', /seat_stopped/);
        await expectPreflightRefusal(psOk([approvedReceiver({ stopRequested: true })]),
          'receiver_not_verified', /seat_stopping_or_external/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          communityHarness: {
            ...approvedReceiver().communityHarness as Record<string, unknown>,
            presetError: 'preset missing',
          },
        })]), 'receiver_not_verified', /community_harness_unusable/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          communityHarness: undefined,
        })]), 'receiver_not_verified', /community_harness_missing/);
        await expectPreflightRefusal(psOk([approvedReceiver({
          communityHarness: {
            harness: 'hermes', community: true, testedByOpenRig: false,
          },
        })]), 'receiver_not_verified', /conversation_unidentified/);
        await expectPreflightRefusal(psOk([approvedReceiver({ runtime: 'claude-code' })]),
          'receiver_not_verified', /runtime_not_approved/);
        await expectPreflightRefusal(psOk([approvedReceiver({ startupStatus: 'pending' })]),
          'receiver_not_verified', /startup_not_ready/);
        await expectPreflightRefusal(psOk([approvedReceiver({ attachmentType: 'external_cli' })]),
          'receiver_not_verified', /not_tmux_bound/);

        // Real child-process path with a stand-in program: the injected-runner contract above is
        // the same argv/env/temp-file shape the pinned rig binary receives.
        const fakeRig = join(tempRoot, 'fake-rig.sh');
        const captureDir = join(tempRoot, 'capture');
        await writeFile(fakeRig, `#!/bin/sh
if [ "$1" = "ps" ]; then
  printf '%s' "$OPENRIG_SESSION_NAME" > "${captureDir}.ps.env"
  printf '%s' "$*" > "${captureDir}.ps.argv"
  cat <<'JSON'
[{"canonicalSessionName":"desk-finance@copperline","rigName":"copperline","nodeKind":"agent","attachmentType":"tmux","runtime":"hermes","sessionStatus":"running","startupStatus":"ready","lifecycleState":"running","occupantLifecycle":"active","intentionallyStopped":false,"communityHarness":{"harness":"hermes","community":true,"testedByOpenRig":false,"namedConversation":"openrig-desk-finance-copperline-1"},"identityVerdict":{"verdict":"unconfirmed","reason":"process_identity_unconfirmed","observedAt":"2026-12-22T07:41:40.000Z","evidence":{"observedCommand":"hermes"}}}]
JSON
  exit 0
fi
printf '%s' "$OPENRIG_SESSION_NAME" > "${captureDir}.env"
printf '%s' "$RIGGED_SESSION_NAME" > "${captureDir}.legacy"
printf '%s' "$2" > "${captureDir}.dest"
cat "$4" > "${captureDir}.text"
stat -f '%Lp' "$4" > "${captureDir}.mode"
printf '{"ok":true,"sessionName":"%s","outcome":"delivered"}\\n' "$2"
`, 'utf8');
        await chmod(fakeRig, 0o700);
        const childDeliver = openRigMessageDeliverer({
          rigBin: fakeRig, tempRoot,
          baseEnv: { PATH: process.env.PATH, OPENRIG_SESSION_NAME: 'old', RIGGED_SESSION_NAME: 'legacy' },
        });
        assert.deepEqual(await childDeliver({
          destination: 'desk-finance@copperline', sender: 'zoltra@copperline',
          text: 'Child process question',
        }), { status: 'delivered' });
        assert.equal(await readFile(`${captureDir}.ps.env`, 'utf8'), 'zoltra@copperline');
        assert.equal(await readFile(`${captureDir}.ps.argv`, 'utf8'),
          'ps --nodes --rig copperline --session desk-finance@copperline --json --full');
        assert.equal(await readFile(`${captureDir}.env`, 'utf8'), 'zoltra@copperline');
        assert.equal(await readFile(`${captureDir}.legacy`, 'utf8'), '');
        assert.equal(await readFile(`${captureDir}.dest`, 'utf8'), 'desk-finance@copperline');
        assert.equal(await readFile(`${captureDir}.text`, 'utf8'), 'Child process question');
        assert.equal((await readFile(`${captureDir}.mode`, 'utf8')).trim(), '600');
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    const store = new Store(pool);
    const disputeObservation = await store.ingest(connector, {
      ...invoice('org-a', 120000),
      native_id: 'ticket-qa-1',
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-QA-0001' },
      facts: { invoice_number: 'PI-QA-0001', amount_minor: 120000, currency: 'USD' },
    });
    const disputeSecondObservation = await store.ingest(connector, {
      ...invoice('org-a', 120000),
      native_id: 'ticket-qa-1-note',
      source_revision: 2,
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-QA-0001' },
      facts: { invoice_number: 'PI-QA-0001', amount_minor: 120000, currency: 'USD' },
    });
    const unrelatedObservation = await store.ingest(connector, {
      ...invoice('org-a', 90000),
      native_id: 'ticket-qa-2',
      subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-OTHER-0002' },
      facts: { invoice_number: 'PI-OTHER-0002', amount_minor: 90000, currency: 'USD' },
    });
    const orgBDisputeObservation = await store.ingest(connector, {
      ...invoice(P04_ORG_B, 55000),
      native_id: 'ticket-qa-orgb-1',
      subject: { org_id: P04_ORG_B, source: 'billing', native_invoice_id: 'PI-QB-0001' },
      facts: { invoice_number: 'PI-QB-0001', amount_minor: 55000, currency: 'USD' },
    });
    const foreignObservation = await store.ingest(
      { labId: 'other-lab', connectorId: 'stub' },
      {
        ...invoice('org-a', 77000),
        native_id: 'ticket-qa-foreign',
        subject: { org_id: 'org-a', source: 'billing', native_invoice_id: 'PI-FOREIGN-7777' },
        facts: { invoice_number: 'PI-FOREIGN-7777', amount_minor: 77000, currency: 'USD' },
      },
    );

    const seats = await loadSeatDirectory(SEATS_FILE);
    const config = await loadStaffQuestionConfig(CONFIG_FILE);
    const fixture = new FixtureDeliverer();
    const staffQuestions = new StaffQuestions({
      pool, aresLabId: 'copperline', seats, guardianContact: config.guardianContact,
      seatOrgScopes, seatIdentities,
      deliver: fixture.deliver, now: clock(),
    });
    const clients: Client[] = [];
    const open = (
      actor: Parameters<typeof manualApi>[1],
      options: { service?: boolean } = {},
    ) => {
      const client = manualApi(
        store, actor, undefined, undefined, undefined,
        options.service === false ? undefined : staffQuestions,
      );
      clients.push(client);
      return client;
    };
    const api = open(operator);
    const reader = open(viewer);
    const admin = open({ labId: 'copperline', principalId: 'admin' });
    const noService = open(operator, { service: false });
    const noMember = open({ labId: 'copperline', principalId: 'outsider' });
    const outsider = open({ labId: 'other-lab', principalId: 'outsider' });
    const outsiderWithService = open({ labId: 'other-lab', principalId: 'outsider' });
    const financeSeat = { labId: 'copperline', principalId: 'imani-reed' };
    const supportSeat = { labId: 'copperline', principalId: 'maya-brooks' };

    try {
      const openedCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'staff-qa-open-case', evidence_ref: disputeObservation.ref },
      }, 201);
      const caseId = openedCase.case_id;
      const caseRead = await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200);
      const secondCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'staff-qa-open-case-2', evidence_ref: unrelatedObservation.ref },
      }, 201);
      const foreignCase = await call<CaseSnapshot>(outsider, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'staff-qa-open-foreign', evidence_ref: foreignObservation.ref },
      }, 201);
      const orgBCase = await call<CaseSnapshot>(api, {
        method: 'POST', url: '/api/v1/cases',
        payload: { v: '1.0', request_id: 'staff-qa-open-case-org-b', evidence_ref: orgBDisputeObservation.ref },
      }, 201);

      const counts = async () => {
        const { rows: [row] } = await pool.query<{
          questions: number; deliveries: number; answers: number;
        }>(`SELECT
          (SELECT count(*)::int FROM p06_staff_questions WHERE lab_id=$1) AS questions,
          (SELECT count(*)::int FROM p06_staff_question_deliveries WHERE lab_id=$1) AS deliveries,
          (SELECT count(*)::int FROM p06_staff_question_answers WHERE lab_id=$1) AS answers`,
        ['copperline']);
        return row;
      };
      const baseline = {
        cases: (await pool.query(`SELECT case_id::text AS case_id, revision, status, owner,
          evidence_ref::text AS evidence_ref FROM cases ORDER BY lab_id, case_id`)).rows,
        changes: (await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM case_changes')).rows[0].n,
        observations: (await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM observations')).rows[0].n,
        p03: (await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p03_reviews')).rows[0].n,
        p04: await p04Counts(pool, P04_LAB),
      };

      await t.test('staff.ask refuses out-of-scope seats, records, callers and malformed input before any delivery', async () => {
        const validInput = {
          ...askInput(), case_id: caseId,
          business_record_refs: [disputeObservation.ref],
        };
        assert.ok(Value.Check(StaffAskRequest, validInput));

        for (const malformed of [
          { ...validInput, extra: true },
          { ...validInput, v: '2.0' },
          { ...validInput, request_id: 'bad id' },
          { ...validInput, question: '' },
          { ...validInput, question: '   ' },
          { ...validInput, question: 'x'.repeat(501) },
          { ...validInput, business_record_refs: [] },
          { ...validInput, business_record_refs: [disputeObservation.ref, disputeObservation.ref] },
          { ...validInput, seat: 'two words@copperline' },
        ]) {
          await assert.rejects(staffQuestions.ask(operator, malformed),
            { status: 422, code: 'invalid_staff_ask' });
        }
        await assert.rejects(staffQuestions.ask(viewer, validInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(staffQuestions.ask({ labId: 'copperline', principalId: 'outsider' }, validInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(staffQuestions.ask({ labId: 'other-lab', principalId: 'outsider' }, validInput),
          { status: 404, code: 'case_not_found' });
        await assert.rejects(staffQuestions.ask(operator, {
          ...validInput, request_id: 'staff-ask-missing-case', case_id: 'case-not-in-lab',
        }), { status: 404, code: 'case_not_found' });
        await assert.rejects(
          staffQuestions.ask({ labId: 'other-lab', principalId: 'outsider' }, validInput),
          { status: 404, code: 'case_not_found' });
        await assert.rejects(staffQuestions.ask(operator, {
          ...validInput, request_id: 'staff-ask-foreign-case', case_id: foreignCase.case_id,
        }), { status: 404, code: 'case_not_found' });

        for (const [index, seat] of [
          'northbank-studio@copperline', 'desk-support@external', 'desk-unknown@copperline',
          'zoltra@copperline', 'copperline',
        ].entries()) {
          await assert.rejects(staffQuestions.ask(operator, {
            ...validInput, request_id: `staff-ask-seat-${index}`, seat,
          }), { status: 403, code: 'seat_not_allowed' });
        }
        // Configured seats whose trusted org scope excludes the case organization receive
        // nothing: no question row, no delivery receipt and zero deliverer calls.
        await assert.rejects(staffQuestions.ask(operator, {
          ...validInput, request_id: 'staff-ask-wrong-org-billing', seat: 'desk-billing@copperline',
        }), { status: 403, code: 'seat_not_allowed' });
        await assert.rejects(staffQuestions.ask(operator, {
          ...validInput, request_id: 'staff-ask-wrong-org-finance',
          case_id: orgBCase.case_id, seat: 'desk-finance@copperline',
          business_record_refs: [orgBDisputeObservation.ref],
        }), { status: 403, code: 'seat_not_allowed' });

        for (const [index, refs] of [
          ['00000000-0000-4000-8000-000000000000'],
          [unrelatedObservation.ref],
          [foreignObservation.ref],
          [disputeObservation.ref, unrelatedObservation.ref],
          [disputeObservation.ref, foreignObservation.ref],
        ].entries()) {
          await assert.rejects(staffQuestions.ask(operator, {
            ...validInput, request_id: `staff-ask-ref-${index}`, business_record_refs: refs,
          }), (error) => {
            assert.ok(error instanceof Error);
            assert.equal((error as { status?: number }).status, 422);
            assert.equal((error as { code?: string }).code, 'business_record_out_of_scope');
            const serialized = JSON.stringify(error);
            assert.equal(serialized.includes('PI-FOREIGN-7777'), false);
            assert.equal(serialized.includes('PI-OTHER-0002'), false);
            assert.equal(serialized.includes(foreignObservation.ref), false);
            return true;
          });
        }
        assert.equal(fixture.calls.length, 0);
        assert.deepEqual(await counts(), { questions: 0, deliveries: 0, answers: 0 });
      });

      await t.test('an authorized case-linked question stores delivery and answer separately and stays open without an answer', async () => {
        const input = askInput({
          case_id: caseId,
          business_record_refs: [disputeObservation.ref, disputeSecondObservation.ref],
        });
        const asked = await staffQuestions.ask(operator, input);
        assert.ok(Value.Check(StaffQuestionView, asked));
        assert.match(asked.question_id, /^question-[0-9a-f-]{36}$/);
        assert.equal(asked.case_id, caseId);
        assert.equal(asked.seat, 'desk-finance@copperline');
        assert.equal(asked.question, input.question);
        assert.deepEqual(asked.business_record_refs, input.business_record_refs);
        assert.equal(asked.status, 'open');
        assert.deepEqual(asked.answer, null);
        assert.equal(asked.recorded_by, 'analyst');
        assert.match(asked.recorded_at, /^2026-12-22T14:00:00\.\d{3}Z$/);
        assert.ok(asked.delivery);
        assert.equal(asked.delivery.status, 'delivered');
        assert.equal(asked.delivery.destination, 'desk-finance@copperline');
        assert.equal(asked.delivery.sender, 'zoltra@copperline');
        assert.match(asked.delivery.recorded_at, /^2026-12-22T14:00:00\.\d{3}Z$/);
        assert.ok(Date.parse(asked.recorded_at) < Date.parse(asked.delivery.recorded_at));

        assert.equal(fixture.calls.length, 1);
        const sent = fixture.calls[0];
        assert.equal(sent.destination, 'desk-finance@copperline');
        assert.equal(sent.sender, 'zoltra@copperline');
        assert.equal(sent.text.includes(asked.question_id), true);
        assert.equal(sent.text.includes(caseId), true);
        assert.equal(sent.text.includes(input.question), true);
        assert.equal(sent.text.includes(disputeObservation.ref), true);
        assert.equal(sent.text.includes(disputeSecondObservation.ref), true);

        // Same request_id and body replays the stored exchange without another delivery.
        assert.deepEqual(await staffQuestions.ask(operator, input), asked);
        assert.equal(fixture.calls.length, 1);
        await assert.rejects(staffQuestions.ask(operator, {
          ...input, question: 'Changed question under the same request id?',
        }), { status: 409, code: 'request_conflict' });
        assert.equal(fixture.calls.length, 1);
        assert.deepEqual(await counts(), { questions: 1, deliveries: 1, answers: 0 });

        const openRead = await call<StaffQuestionsRead>(
          reader, `/api/v1/cases/${caseId}/staff-questions`, 200);
        assert.ok(Value.Check(StaffQuestionsRead, openRead));
        assert.equal(openRead.v, '1.0');
        assert.equal(openRead.case_id, caseId);
        assert.deepEqual(openRead.questions, [asked]);

        const answerInput = {
          v: '1.0', request_id: 'staff-answer-finance-1', question_id: asked.question_id,
          seat: 'desk-finance@copperline',
          body: 'Duplicate confirmed: hold PI-QA-0001 (CL-900) and keep the valid invoice. Advice only; Finance must approve any hold.',
        };
        for (const malformed of [
          { ...answerInput, extra: true },
          { ...answerInput, body: '   ' },
          { ...answerInput, body: 'x'.repeat(4001) },
          { ...answerInput, seat: '' },
        ]) {
          await assert.rejects(staffQuestions.recordAnswer(operator, malformed),
            { status: 422, code: 'invalid_staff_answer' });
        }
        await assert.rejects(staffQuestions.recordAnswer(viewer, answerInput),
          { status: 403, code: 'membership_required' });
        await assert.rejects(staffQuestions.recordAnswer(
          { labId: 'copperline', principalId: 'outsider' }, answerInput),
        { status: 403, code: 'membership_required' });
        await assert.rejects(staffQuestions.recordAnswer(
          { labId: 'other-lab', principalId: 'outsider' }, answerInput),
        { status: 404, code: 'question_not_found' });
        await assert.rejects(staffQuestions.recordAnswer(financeSeat, {
          ...answerInput, request_id: 'staff-answer-unknown', question_id: 'question-missing',
        }), { status: 404, code: 'question_not_found' });
        // A same-lab operator with no verified staff seat cannot attribute an answer by
        // putting Finance's address in the payload.
        await assert.rejects(staffQuestions.recordAnswer(operator, answerInput),
          { status: 403, code: 'seat_identity_required' });
        // A verified Support seat caller cannot claim Finance's seat in the payload.
        await assert.rejects(staffQuestions.recordAnswer(supportSeat, answerInput),
          { status: 403, code: 'seat_identity_mismatch' });
        // An honestly labeled Support caller still cannot answer Finance's question.
        await assert.rejects(staffQuestions.recordAnswer(supportSeat, {
          ...answerInput, request_id: 'staff-answer-wrong-seat', seat: 'desk-support@copperline',
        }), { status: 422, code: 'answer_seat_mismatch' });
        assert.deepEqual(await counts(), { questions: 1, deliveries: 1, answers: 0 });

        const answered = await staffQuestions.recordAnswer(financeSeat, answerInput);
        assert.ok(Value.Check(StaffQuestionView, answered));
        assert.equal(answered.question_id, asked.question_id);
        assert.equal(answered.status, 'answered');
        assert.deepEqual(answered.delivery, asked.delivery);
        assert.ok(answered.answer);
        assert.equal(answered.answer.seat, 'desk-finance@copperline');
        assert.equal(answered.answer.body, answerInput.body);
        assert.equal(answered.answer.recorded_by, 'imani-reed');
        assert.match(answered.answer.recorded_at, /^2026-12-22T14:00:00\.\d{3}Z$/);
        assert.ok(Date.parse(answered.answer.recorded_at) > Date.parse(asked.delivery.recorded_at));

        assert.deepEqual(await staffQuestions.recordAnswer(financeSeat, answerInput), answered);
        await assert.rejects(staffQuestions.recordAnswer(financeSeat, {
          ...answerInput, body: 'Changed answer under the same request id.',
        }), { status: 409, code: 'request_conflict' });
        await assert.rejects(staffQuestions.recordAnswer(financeSeat, {
          ...answerInput, request_id: 'staff-answer-finance-2',
        }), { status: 409, code: 'question_already_answered' });
        assert.deepEqual(await counts(), { questions: 1, deliveries: 1, answers: 1 });

        const answeredRead = await call<StaffQuestionsRead>(
          admin, `/api/v1/cases/${caseId}/staff-questions`, 200);
        assert.ok(Value.Check(StaffQuestionsRead, answeredRead));
        assert.deepEqual(answeredRead.questions, [answered]);
      });

      await t.test('seat organization scope authorizes before sending and a wrong-org seat gets zero delivery', async () => {
        const before = await counts();
        const callsBefore = fixture.calls.length;
        await assert.rejects(staffQuestions.ask(operator, askInput({
          request_id: 'staff-ask-orgb-finance-refused', case_id: orgBCase.case_id,
          seat: 'desk-finance@copperline',
          question: 'Does the org-b invoice need Finance?',
          business_record_refs: [orgBDisputeObservation.ref],
        })), { status: 403, code: 'seat_not_allowed' });
        assert.equal(fixture.calls.length, callsBefore);
        assert.deepEqual(await counts(), before);

        const asked = await staffQuestions.ask(operator, askInput({
          request_id: 'staff-ask-orgb-billing', case_id: orgBCase.case_id,
          seat: 'desk-billing@copperline',
          question: 'Does the org-b invoice need a Billing check?',
          business_record_refs: [orgBDisputeObservation.ref],
        }));
        assert.equal(asked.case_id, orgBCase.case_id);
        assert.equal(asked.seat, 'desk-billing@copperline');
        assert.equal(asked.status, 'open');
        assert.equal(asked.delivery?.status, 'delivered');
        assert.equal(fixture.calls.length, callsBefore + 1);
        const sent = fixture.calls[fixture.calls.length - 1];
        assert.equal(sent.destination, 'desk-billing@copperline');
        assert.equal(sent.sender, 'zoltra@copperline');
        assert.equal(sent.text.includes(asked.question_id), true);
        const read = await call<StaffQuestionsRead>(
          reader, `/api/v1/cases/${orgBCase.case_id}/staff-questions`, 200);
        assert.deepEqual(read.questions, [asked]);
      });

      await t.test('delivery outcome classes stay honest and an unanswered question stays open', async () => {
        const askWith = async (
          requestId: string, mode: FixtureDeliverer['mode'],
        ) => {
          fixture.mode = mode;
          return staffQuestions.ask(operator, askInput({
            request_id: requestId, case_id: caseId,
            business_record_refs: [disputeObservation.ref],
          }));
        };
        const notDeliveredStatuses = [
          ['recorded', 'recorded'],
          ['retained', 'retained'],
          ['rendered_unconfirmed', 'rendered_unconfirmed'],
        ] as const;
        for (const [mode, expectedStatus] of notDeliveredStatuses) {
          const asked = await askWith(`staff-ask-${mode}`, mode);
          assert.equal(asked.status, 'open');
          assert.equal(asked.answer, null);
          assert.equal(asked.delivery?.status, expectedStatus);
          const answerable = mode === 'rendered_unconfirmed';
          const answerInput = {
            v: '1.0', request_id: `staff-answer-${mode}`, question_id: asked.question_id,
            seat: 'desk-finance@copperline', body: `Answer to ${mode} question.`,
          };
          if (answerable) {
            const answered = await staffQuestions.recordAnswer(financeSeat, answerInput);
            assert.equal(answered.status, 'answered');
          } else {
            await assert.rejects(staffQuestions.recordAnswer(financeSeat, answerInput),
              { status: 409, code: 'question_not_delivered' });
          }
        }

        const beforeFailureCalls = fixture.calls.length;
        fixture.mode = 'throw';
        const failingInput = askInput({
          request_id: 'staff-ask-throw', case_id: caseId,
          business_record_refs: [disputeObservation.ref],
        });
        await assert.rejects(staffQuestions.ask(operator, failingInput),
          { status: 503, code: 'delivery_unconfirmed' });
        assert.equal(fixture.calls.length, beforeFailureCalls + 1);
        const stored = await staffQuestions.ask(operator, failingInput);
        assert.equal(stored.status, 'open');
        assert.equal(stored.answer, null);
        assert.equal(stored.delivery?.status, 'unconfirmed');
        assert.equal(fixture.calls.length, beforeFailureCalls + 1);
        await assert.rejects(staffQuestions.recordAnswer(financeSeat, {
          v: '1.0', request_id: 'staff-answer-throw', question_id: stored.question_id,
          seat: 'desk-finance@copperline', body: 'Answering an undelivered question.',
        }), { status: 409, code: 'question_not_delivered' });

        fixture.mode = 'invalid';
        await assert.rejects(staffQuestions.ask(operator, askInput({
          request_id: 'staff-ask-invalid-deliverer', case_id: caseId,
          business_record_refs: [disputeObservation.ref],
        })), { status: 503, code: 'delivery_unconfirmed' });
        assert.equal(fixture.calls.length, beforeFailureCalls + 2);

        // A bridged outcome landed in the outbox path; the question still opens un-answered.
        fixture.mode = 'bridged';
        const bridged = await staffQuestions.ask(operator, askInput({
          request_id: 'staff-ask-bridged', case_id: caseId,
          business_record_refs: [disputeObservation.ref],
        }));
        assert.equal(bridged.status, 'open');
        assert.equal(bridged.delivery?.status, 'bridged');
        fixture.mode = 'delivered';
      });

      await t.test('case-linked exchange is isolated, read-only and never changes case, P03, P04 or messaging records', async () => {
        const secondQuestion = await staffQuestions.ask(operator, askInput({
          request_id: 'staff-ask-second-case', case_id: secondCase.case_id,
          seat: 'desk-support@copperline',
          question: 'Does the other customer invoice need a Support reply?',
          business_record_refs: [unrelatedObservation.ref],
        }));
        assert.equal(secondQuestion.status, 'open');

        const firstRead = await call<StaffQuestionsRead>(
          reader, `/api/v1/cases/${caseId}/staff-questions`, 200);
        assert.ok(Value.Check(StaffQuestionsRead, firstRead));
        assert.equal(firstRead.questions.every((entry) => entry.case_id === caseId), true);
        const serializedFirst = JSON.stringify(firstRead);
        assert.equal(serializedFirst.includes(secondQuestion.question_id), false);
        assert.equal(serializedFirst.includes('other customer invoice'), false);
        assert.equal(firstRead.questions.some((entry) => entry.question_id === secondQuestion.question_id),
          false);

        const secondRead = await call<StaffQuestionsRead>(
          reader, `/api/v1/cases/${secondCase.case_id}/staff-questions`, 200);
        assert.deepEqual(secondRead.questions, [secondQuestion]);
        const serializedSecond = JSON.stringify(secondRead);
        assert.equal(serializedSecond.includes('PI-QA-0001'), false);
        assert.equal(serializedSecond.includes('Duplicate confirmed'), false);
        assert.equal(serializedSecond.includes('desk-finance@copperline'), false);

        assert.equal((await noMember.inject(
          `/api/v1/cases/${caseId}/staff-questions`)).statusCode, 403);
        const foreignDenied = await outsiderWithService.inject(
          `/api/v1/cases/${caseId}/staff-questions`);
        assert.equal(foreignDenied.statusCode, 404, foreignDenied.body);
        assert.deepEqual(foreignDenied.json(), { error: 'case_not_found' });
        assert.equal(foreignDenied.body.includes('PI-QA-0001'), false);
        assert.equal((await reader.inject('/api/v1/cases/case-unseen/staff-questions')).statusCode, 404);
        assert.equal((await reader.inject(
          '/api/v1/cases/00000000-0000-0000-0000-000000000000/staff-questions')).statusCode, 404);
        // The outsider's own case lives in another ARES lab; the bound service rejects it.
        assert.equal((await outsiderWithService.inject(
          `/api/v1/cases/${foreignCase.case_id}/staff-questions`)).statusCode, 404);
        await assert.rejects(
          staffQuestions.questionsForCase({ labId: 'other-lab', principalId: 'outsider' },
            foreignCase.case_id),
          { status: 404, code: 'case_not_found' },
        );
        await assert.rejects(staffQuestions.questionsForCase(operator, foreignCase.case_id),
          { status: 404, code: 'case_not_found' });

        const unavailable = await noService.inject(`/api/v1/cases/${caseId}/staff-questions`);
        assert.equal(unavailable.statusCode, 503, unavailable.body);
        assert.deepEqual(unavailable.json(), { error: 'staff_questions_unavailable' });
        assert.deepEqual(await call<CaseRead>(noService, `/api/v1/cases/${caseId}`, 200), caseRead);

        for (const method of ['POST', 'PUT', 'DELETE'] as const) {
          for (const url of [
            `/api/v1/cases/${caseId}/staff-questions`,
            '/api/v1/staff-questions',
            `/api/v1/staff-questions/${secondQuestion.question_id}`,
            `/api/v1/staff-questions/${secondQuestion.question_id}/answers`,
          ]) {
            const reply = await api.inject({ method, url, payload: {} });
            assert.equal(reply.statusCode, 404, `${method} ${url}: ${reply.body}`);
          }
        }

        const { rows: [answeredRow] } = await pool.query<{ question_id: string }>(
          `SELECT question_id FROM p06_staff_question_answers WHERE lab_id=$1 LIMIT 1`,
          ['copperline']);
        assert.ok(answeredRow);
        await assert.rejects(pool.query(
          `UPDATE p06_staff_questions SET question='changed' WHERE lab_id=$1 AND question_id=$2`,
          ['copperline', secondQuestion.question_id]), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p06_staff_questions WHERE lab_id=$1 AND question_id=$2',
          ['copperline', secondQuestion.question_id]), /immutable/);
        await assert.rejects(pool.query(
          `UPDATE p06_staff_question_deliveries SET status='delivered'
           WHERE lab_id=$1 AND question_id=$2`,
          ['copperline', secondQuestion.question_id]), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p06_staff_question_deliveries WHERE lab_id=$1 AND question_id=$2',
          ['copperline', secondQuestion.question_id]), /immutable/);
        await assert.rejects(pool.query(
          `UPDATE p06_staff_question_answers SET body='changed'
           WHERE lab_id=$1 AND question_id=$2`,
          ['copperline', answeredRow.question_id]), /immutable/);
        await assert.rejects(pool.query(
          'DELETE FROM p06_staff_question_answers WHERE lab_id=$1 AND question_id=$2',
          ['copperline', answeredRow.question_id]), /immutable/);

        const after = {
          cases: (await pool.query(`SELECT case_id::text AS case_id, revision, status, owner,
            evidence_ref::text AS evidence_ref FROM cases ORDER BY lab_id, case_id`)).rows,
          changes: (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM case_changes')).rows[0].n,
          observations: (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM observations')).rows[0].n,
          p03: (await pool.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM p03_reviews')).rows[0].n,
          p04: await p04Counts(pool, P04_LAB),
        };
        assert.deepEqual(after, baseline);
        assert.deepEqual(after.p04, {
          participants: 0, assignments: 0, messages: 0, commitments: 0, steps: 0,
        });

        assert.deepEqual(await call<CaseRead>(reader, `/api/v1/cases/${caseId}`, 200), caseRead);
        assert.deepEqual(await call<Observation>(
          reader, `/api/v1/observations/${disputeObservation.ref}`, 200), disputeObservation);
        const evidence = await call<EvidencePage>(
          reader, '/api/v1/evidence?org_id=org-a&source=billing&native_invoice_id=PI-QA-0001', 200);
        assert.ok(Value.Check(EvidencePageSchema, evidence));
        assert.deepEqual(evidence.observations.map((entry) => entry.ref).sort(),
          [disputeObservation.ref, disputeSecondObservation.ref].sort());
        assert.equal((await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM p06_staff_questions WHERE lab_id=$1', ['other-lab'],
        )).rows[0].n, 0);
        assert.equal(JSON.stringify(secondRead).includes(P04_PARTICIPANT.northbank), false);
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
