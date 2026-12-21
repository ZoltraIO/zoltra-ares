"""Local stub tests for deploy/p02/connector-egress.sh.

Stub id/stat/cat/systemctl/docker/getent/iptables/ip6tables commands run in a
disposable directory. No test touches host firewall state, Copperline,
containers, listeners, or any provider.
"""
import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import unittest

REPO = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = REPO / 'deploy/p02/connector-egress.sh'
CONF_PATH = '/etc/ares/p02/egress.conf'
LOCK_ASSIGNMENT = 'LOCK=/run/ares-p02-egress.lock'
BRIDGE = 'ares-egress'
FWD = 'ARES-P02-EGRESS'
HOST = 'ARES-P02-HOST'
HOST6 = 'ARES-P02-HOST6'

FAKE = r'''
import json, os, pathlib, sys, time
tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]
log = pathlib.Path(os.environ['EGRESS_FAKE_LOG'])
with log.open('a') as f:
    f.write(json.dumps([tool, *args]) + '\n')

if tool == 'id':
    print(os.environ.get('EGRESS_FAKE_UID', '0'))
    sys.exit(0)

if tool == 'flock':
    if args != ['-n', '9']:
        sys.exit(2)
    import fcntl
    try:
        actual = os.fstat(9)
        expected = os.stat(os.environ['EGRESS_FAKE_LOCK_FILE'])
        if (actual.st_dev, actual.st_ino) != (expected.st_dev, expected.st_ino):
            sys.exit(2)
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(1)
    except OSError:
        sys.exit(2)
    # The shell still owns this same open file description when we exit.
    sys.exit(0)

if tool == 'stat':
    if os.environ.get('EGRESS_FAKE_STAT_EXIT', '0') != '0':
        sys.exit(1)
    path = args[-1] if args else ''
    defaults = {
        '/run': 'directory|0|755',
        '/etc/ares': 'directory|0|755',
        '/etc/ares/p02': 'directory|0|755',
        '/etc/ares/p02/egress.conf': 'regular file|0|644',
    }
    overrides = json.loads(os.environ.get('EGRESS_FAKE_STAT_OVERRIDES', '{}'))
    if path in overrides:
        value = overrides[path]
        if value is None:
            sys.exit(1)
        print(value)
        sys.exit(0)
    if path in defaults:
        print(defaults[path])
        sys.exit(0)
    sys.exit(1)

if tool == 'cat':
    if os.environ.get('EGRESS_FAKE_CAT_EXIT', '0') != '0':
        sys.exit(1)
    path = args[-1] if args else ''
    if path != '/etc/ares/p02/egress.conf':
        sys.exit(1)
    source = os.environ.get('EGRESS_FAKE_CONF_FILE', '')
    if not source or not pathlib.Path(source).is_file():
        sys.exit(1)
    sys.stdout.write(pathlib.Path(source).read_text())
    sys.exit(0)

if tool == 'systemctl':
    syscall_path = os.environ.get('EGRESS_FAKE_SYSCALL_FILE', '')
    count = 0
    if syscall_path:
        p = pathlib.Path(syscall_path)
        count = int(p.read_text()) if p.exists() else 0
        count += 1
        p.write_text(str(count))
    if os.environ.get('EGRESS_FAKE_SYSTEMCTL_EXIT', '0') != '0':
        sys.exit(1)
    prop = ''
    if '-p' in args:
        prop = args[args.index('-p') + 1]
    fail_prop = os.environ.get('EGRESS_FAKE_SYSTEMCTL_FAIL', '')
    if fail_prop in ('all', prop):
        sys.exit(1)
    if prop == 'LoadState':
        print(os.environ.get('EGRESS_FAKE_LOAD_STATE', 'loaded'))
        sys.exit(0)
    if prop == 'ActiveState':
        if syscall_path and os.environ.get('EGRESS_FAKE_ACTIVE_ON_CALL', '') == str(count):
            print('active')
        else:
            print(os.environ.get('EGRESS_FAKE_ACTIVE_STATE', 'inactive'))
        sys.exit(0)
    sys.exit(2)

if tool == 'docker':
    sub = args[0] if args else ''
    if sub == 'network':
        if os.environ.get('EGRESS_FAKE_DOCKER_EXIT', '0') != '0':
            sys.exit(1)
        print(os.environ.get('EGRESS_FAKE_NETWORK', 'ares-p02-egress bridge false ares-egress'))
        sys.exit(0)
    if sub == 'ps':
        if os.environ.get('EGRESS_FAKE_DOCKER_PS_EXIT', '0') != '0':
            sys.exit(1)
        running = os.environ.get('EGRESS_FAKE_DOCKER_RUNNING', '')
        if running:
            print(running)
        sys.exit(0)
    sys.exit(2)

if tool == 'getent':
    if os.environ.get('EGRESS_FAKE_GETENT_EXIT', '0') != '0':
        sys.exit(2)
    ips = os.environ.get('EGRESS_FAKE_IPS', '').split()
    if not ips:
        sys.exit(2)
    host = args[-1] if args else 'example.invalid'
    for ip in ips:
        print(ip + ' STREAM ' + host)
        print(ip + ' DGRAM ' + host)
    sys.exit(0)

if tool not in ('iptables', 'ip6tables'):
    sys.exit(2)

counter_path = os.environ.get('EGRESS_FAKE_COUNTER', '')
if counter_path:
    p = pathlib.Path(counter_path)
    count = int(p.read_text()) if p.exists() else 0
    count += 1
    p.write_text(str(count))
    if os.environ.get('EGRESS_FAKE_PAUSE_CALL', '') == str(count):
        paused = os.environ.get('EGRESS_FAKE_PAUSED_FILE', '')
        release = os.environ.get('EGRESS_FAKE_RELEASE_FILE', '')
        if paused:
            pathlib.Path(paused).write_text(str(count))
        while release and not pathlib.Path(release).exists():
            time.sleep(0.01)
    if os.environ.get('EGRESS_FAKE_FAIL_CALL', '') == str(count):
        sys.exit(1)

a = args[1:] if args and args[0] == '-w' else args
if not a:
    sys.exit(2)
verb = a[0]
if os.environ.get('EGRESS_FAKE_FAIL', '') == tool + ':' + verb:
    sys.exit(1)
state_path = pathlib.Path(os.environ['EGRESS_FAKE_STATE'])
state = json.loads(state_path.read_text())
table = state.setdefault(tool, {})
builtins = {'INPUT', 'FORWARD', 'OUTPUT', 'PREROUTING', 'POSTROUTING'}

def save():
    state_path.write_text(json.dumps(state))

def is_referenced(chain):
    for rules in table.values():
        for rule in rules:
            for i in range(len(rule) - 1):
                if rule[i] in ('-j', '-g') and rule[i + 1] == chain:
                    return True
    return False

if verb == '-S':
    out = []
    for chain, rules in table.items():
        out.append(('-P ' + chain + ' ACCEPT') if chain in builtins else ('-N ' + chain))
        for rule in rules:
            printed = rule.copy()
            if '--ctstate' in printed:
                i = printed.index('--ctstate') + 1
                if printed[i] == 'ESTABLISHED,RELATED':
                    printed[i] = 'RELATED,ESTABLISHED'  # actual Ubuntu 1.8.10 nft -S output
            out.append('-A ' + chain + ' ' + ' '.join(printed))
    if out:
        print('\n'.join(out))
    sys.exit(0)
if verb == '-N':
    chain = a[1]
    if chain in table or chain in builtins:
        sys.exit(1)
    table[chain] = []
    save()
    sys.exit(0)
if verb == '-F':
    chain = a[1]
    if chain not in table:
        sys.exit(1)
    table[chain] = []
    save()
    sys.exit(0)
if verb == '-X':
    chain = a[1]
    if chain in builtins or chain not in table or table[chain] or is_referenced(chain):
        sys.exit(1)
    del table[chain]
    save()
    sys.exit(0)
if verb == '-A':
    chain = a[1]
    if chain not in table:
        sys.exit(1)
    table[chain].append(a[2:])
    save()
    sys.exit(0)
if verb == '-C':
    chain = a[1]
    sys.exit(0 if chain in table and a[2:] in table[chain] else 1)
if verb == '-D':
    chain = a[1]
    rest = a[2:]
    if chain not in table:
        sys.exit(1)
    if rest and rest[0].isdigit():
        idx = int(rest[0])
        if 1 <= idx <= len(table[chain]):
            table[chain].pop(idx - 1)
            save()
            sys.exit(0)
        sys.exit(1)
    if rest in table[chain]:
        table[chain].remove(rest)
        save()
        sys.exit(0)
    sys.exit(1)
if verb == '-I':
    chain = a[1]
    if chain not in table:
        sys.exit(1)
    rest = a[2:]
    pos = 1
    if rest and rest[0].isdigit():
        pos = int(rest[0])
        rest = rest[1:]
    table[chain].insert(max(0, min(pos - 1, len(table[chain]))), rest)
    save()
    sys.exit(0)
sys.exit(2)
'''


def ip_in_rule(ip, cidr):
    if not cidr.endswith('/32'):
        return False
    return ip == cidr[:-3]


def rule_matches(rule, packet):
    i = 0
    while i < len(rule):
        token = rule[i]
        if token == '-j' or token == '-g':
            break
        if token == '-i':
            if packet.get('in') != rule[i + 1]:
                return False
            i += 2
        elif token == '-d':
            if not ip_in_rule(packet.get('dst', ''), rule[i + 1]):
                return False
            i += 2
        elif token == '-s':
            if not ip_in_rule(packet.get('src', ''), rule[i + 1]):
                return False
            i += 2
        elif token == '-p':
            if packet.get('proto') != rule[i + 1]:
                return False
            i += 2
        elif token == '--dport':
            if str(packet.get('dport')) != rule[i + 1]:
                return False
            i += 2
        elif token == '--ctstate':
            states = rule[i + 1].split(',')
            if packet.get('state', 'NEW') not in states:
                return False
            i += 2
        elif token in ('-m',):
            i += 2
        else:
            i += 1
    return True


def target_of(rule):
    for i in range(len(rule) - 1):
        if rule[i] in ('-j', '-g'):
            return rule[i + 1], rule[i] == '-g'
    return None, False


def eval_chain(state, tool, chain, packet, visiting=None):
    if visiting is None:
        visiting = set()
    if chain in visiting:
        return 'RETURN'
    table = state.get(tool, {})
    if chain not in table:
        return 'RETURN'
    visiting = visiting | {chain}
    for rule in table[chain]:
        if not rule_matches(rule, packet):
            continue
        target, goto = target_of(rule)
        if target is None:
            continue
        if target == 'DROP':
            return 'DROP'
        if target == 'ACCEPT':
            return 'ACCEPT'
        if target == 'RETURN':
            return 'RETURN'
        result = eval_chain(state, tool, target, packet, visiting)
        if goto:
            if result == 'RETURN':
                return 'RETURN'
            return result
        if result == 'RETURN':
            continue
        return result
    return 'RETURN'


def allowed(state, family, parent, packet):
    tool = 'iptables' if family == 'ip4' else 'ip6tables'
    return eval_chain(state, tool, parent, packet) != 'DROP'


def forward_verdict(state, packet):
    return eval_chain(state, 'iptables', 'FORWARD', packet)


def forward_allowed_ips(state, candidates):
    return frozenset(ip for ip in candidates if allowed(
        state, 'ip4', 'FORWARD',
        {'in': BRIDGE, 'dst': ip, 'proto': 'tcp', 'dport': 443, 'state': 'NEW'}))


def assert_forward_closed(state, allowed_set, old_ips, new_ips, case):
    if allowed_set not in (frozenset(old_ips), frozenset(new_ips), frozenset()):
        raise AssertionError('unexpected allowed set %r (%s)' % (tuple(sorted(allowed_set)), case))
    for ip in ('192.0.2.77', '203.0.113.250'):
        for port, proto in ((443, 'tcp'), (80, 'tcp'), (53, 'udp'), (53, 'tcp')):
            pkt = {'in': BRIDGE, 'dst': ip, 'proto': proto, 'dport': port, 'state': 'NEW'}
            if allowed(state, 'ip4', 'FORWARD', pkt):
                raise AssertionError('disallowed flow open %s:%s/%s (%s)' % (ip, port, proto, case))
    for ip in sorted(set(old_ips) | set(new_ips)):
        for port, proto in ((80, 'tcp'), (53, 'udp'), (53, 'tcp')):
            pkt = {'in': BRIDGE, 'dst': ip, 'proto': proto, 'dport': port, 'state': 'NEW'}
            if allowed(state, 'ip4', 'FORWARD', pkt):
                raise AssertionError('non-HTTPS port open %s:%s/%s (%s)' % (ip, port, proto, case))
    for dst in ('192.0.2.10', '127.0.0.1', '169.254.169.254'):
        if allowed(state, 'ip4', 'INPUT',
                   {'in': BRIDGE, 'dst': dst, 'proto': 'tcp', 'dport': 22, 'state': 'NEW'}):
            raise AssertionError('container-to-host open (%s)' % case)
    if allowed(state, 'ip6', 'INPUT',
               {'in': BRIDGE, 'dst': 'fe80::1', 'proto': 'tcp', 'dport': 22, 'state': 'NEW'}):
        raise AssertionError('IPv6 container-to-host open (%s)' % case)


class EgressPolicyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.bin = root / 'bin'
        self.bin.mkdir(mode=0o700)
        for name in ('id', 'flock', 'stat', 'cat', 'systemctl', 'docker', 'getent',
                     'iptables', 'ip6tables'):
            wrapper = self.bin / name
            wrapper.write_text('#!%s -S\n%s' % (sys.executable, FAKE))
            wrapper.chmod(0o755)
        self.log = root / 'calls.jsonl'
        self.state = root / 'state.json'
        self.counter = root / 'counter'
        self.syscalls = root / 'syscalls'
        self.lockstate = root / 'egress.lock'
        # Use a scratch lock inode, without allowing a production env/arg override.
        self.script = root / SCRIPT.name
        production = SCRIPT.read_text()
        self.assertEqual(production.count(LOCK_ASSIGNMENT), 1)
        self.script.write_text(production.replace(LOCK_ASSIGNMENT, 'LOCK="$EGRESS_FAKE_LOCK_FILE"'))
        self.conf = root / 'egress.conf'
        self.write_conf('ARES_EDGE_HOST=edge.ares.test\n')
        self.seed_state()

    def tearDown(self):
        self.tmp.cleanup()

    def seed_state(self):
        initial = {
            'iptables': {
                'FORWARD': [['-j', 'DOCKER-USER'], ['-i', BRIDGE, '-j', 'ACCEPT']],
                'DOCKER-USER': [['-j', 'DOCKER-SENTINEL']],
                'INPUT': [['-j', 'INPUT-SENTINEL']],
            },
            'ip6tables': {
                'INPUT': [['-j', 'INPUT-SENTINEL']],
            },
        }
        self.state.write_text(json.dumps(initial))

    def write_conf(self, text):
        self.conf.write_text(text)

    def read_state(self):
        return json.loads(self.state.read_text())

    def write_state(self, state):
        self.state.write_text(json.dumps(state))

    def calls(self, path=None):
        path = self.log if path is None else path
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def build_env(self, action='apply', ips='203.0.113.10', fail_call=None,
                  log=None, counter=None, syscalls=None, **extra):
        log = self.log if log is None else log
        counter = self.counter if counter is None else counter
        syscalls = self.syscalls if syscalls is None else syscalls
        env = dict(os.environ)
        env['PATH'] = str(self.bin) + os.pathsep + env['PATH']
        env['EGRESS_FAKE_LOG'] = str(log)
        env['EGRESS_FAKE_STATE'] = str(self.state)
        env['EGRESS_FAKE_COUNTER'] = str(counter)
        env['EGRESS_FAKE_SYSCALL_FILE'] = str(syscalls)
        env['EGRESS_FAKE_LOCK_FILE'] = str(self.lockstate)
        env['EGRESS_FAKE_CONF_FILE'] = str(self.conf)
        if action == 'apply':
            env['EGRESS_FAKE_IPS'] = ips
        if fail_call is not None:
            env['EGRESS_FAKE_FAIL_CALL'] = str(fail_call)
        env.update({k: str(v) for k, v in extra.items()})
        return env

    def run_script(self, action='apply', ips='203.0.113.10', fail_call=None, **extra):
        self.log.unlink(missing_ok=True)
        self.counter.unlink(missing_ok=True)
        self.syscalls.unlink(missing_ok=True)
        env = self.build_env(action=action, ips=ips, fail_call=fail_call, **extra)
        return subprocess.run(['/bin/sh', str(self.script), action], env=env,
                              capture_output=True, text=True)

    def iptables_calls(self, calls=None):
        calls = self.calls() if calls is None else calls
        out = []
        count = 0
        for call in calls:
            if call[0] in ('iptables', 'ip6tables'):
                count += 1
                out.append((count, call))
        return out

    def mutations(self, calls=None):
        out = []
        for count, call in self.iptables_calls(calls):
            args = call[1:]
            if args and args[0] == '-w':
                args = args[1:]
            if args and args[0] in ('-N', '-F', '-X', '-A', '-I', '-D'):
                out.append((count, call))
        return out

    def apply_ok(self, ips='203.0.113.10', **extra):
        result = self.run_script('apply', ips=ips, **extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('egress-apply-ok', result.stdout)
        return result

    def stat_override(self, overrides):
        return {'EGRESS_FAKE_STAT_OVERRIDES': json.dumps(overrides)}

    def test_apply_installs_scoped_ipv4_policy_and_ipv6_guard(self):
        result = self.apply_ok(ips='203.0.113.10 203.0.113.11 203.0.113.11')
        self.assertEqual(result.stdout.strip(), 'egress-apply-ok addresses=2')
        self.assertNotIn('203.0.113', result.stdout + result.stderr)
        self.assertNotIn('edge.ares.test', result.stdout + result.stderr)
        state = self.read_state()
        self.assertEqual(state['iptables']['ARES-P02-EGRESS-A'], [
            ['-d', '203.0.113.10/32', '-p', 'tcp', '-m', 'tcp', '--dport', '443', '-j', 'RETURN'],
            ['-d', '203.0.113.11/32', '-p', 'tcp', '-m', 'tcp', '--dport', '443', '-j', 'RETURN'],
            ['-j', 'DROP'],
        ])
        self.assertEqual(state['iptables'][FWD], [
            ['-g', 'ARES-P02-EGRESS-A'], ['-j', 'DROP']])
        self.assertEqual(state['iptables'][HOST], [
            ['-g', 'ARES-P02-HOST-A'], ['-j', 'DROP']])
        self.assertEqual(state['iptables']['ARES-P02-HOST-A'], [
            ['-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'],
            ['-j', 'DROP'],
        ])
        self.assertEqual(state['iptables']['DOCKER-USER'], [
            ['-i', BRIDGE, '-j', FWD], ['-j', 'DOCKER-SENTINEL']])
        self.assertEqual(state['iptables']['INPUT'], [
            ['-i', BRIDGE, '-j', HOST], ['-j', 'INPUT-SENTINEL']])
        self.assertEqual(state['ip6tables'][HOST6], [
            ['-g', 'ARES-P02-HOST6-A'], ['-j', 'DROP']])
        self.assertEqual(state['ip6tables']['ARES-P02-HOST6-A'], [['-j', 'DROP']])
        self.assertEqual(state['ip6tables']['INPUT'][0], ['-i', BRIDGE, '-j', HOST6])
        self.assertNotIn('ARES-P02-EGRESS-B', state['iptables'])
        self.assertEqual(forward_allowed_ips(state, ['203.0.113.10', '203.0.113.11', '192.0.2.77']),
                         frozenset(['203.0.113.10', '203.0.113.11']))
        assert_forward_closed(state, forward_allowed_ips(
            state, ['203.0.113.10', '203.0.113.11']),
            ['203.0.113.10', '203.0.113.11'], ['203.0.113.10', '203.0.113.11'], 'apply')

    def test_reapply_switches_generations_and_cleans_old_chain(self):
        self.apply_ok(ips='203.0.113.10')
        result = self.apply_ok(ips='203.0.113.20 203.0.113.21',
                               EGRESS_FAKE_ACTIVE_STATE='active')
        self.assertEqual(result.stdout.strip(), 'egress-apply-ok addresses=2')
        state = self.read_state()
        self.assertEqual(state['iptables'][FWD], [
            ['-g', 'ARES-P02-EGRESS-B'], ['-j', 'DROP']])
        self.assertNotIn('ARES-P02-EGRESS-A', state['iptables'])
        self.assertEqual(forward_allowed_ips(state, [
            '203.0.113.10', '203.0.113.20', '203.0.113.21', '192.0.2.77']),
            frozenset(['203.0.113.20', '203.0.113.21']))
        self.assertEqual(state['iptables']['DOCKER-USER'][0], ['-i', BRIDGE, '-j', FWD])
        self.assertEqual(state['iptables']['DOCKER-USER'][1], ['-j', 'DOCKER-SENTINEL'])

    def test_invalid_inputs_fail_closed_before_firewall_mutation(self):
        before = self.state.read_text()
        cases = [
            ('non-root', {'EGRESS_FAKE_UID': '1000'}, None),
            ('missing config', {}, lambda: self.conf.unlink()),
            ('config stat failure', self.stat_override({CONF_PATH: None}), None),
            ('config read failure', {'EGRESS_FAKE_CAT_EXIT': '1'}, None),
            ('config symlink', self.stat_override({CONF_PATH: 'symbolic link|0|777'}), None),
            ('config directory', self.stat_override({CONF_PATH: 'directory|0|755'}), None),
            ('config non-root', self.stat_override({CONF_PATH: 'regular file|1000|600'}), None),
            ('config group-writable', self.stat_override({CONF_PATH: 'regular file|0|664'}), None),
            ('config other-writable', self.stat_override({CONF_PATH: 'regular file|0|646'}), None),
            ('lock parent non-root', self.stat_override({'/run': 'directory|1000|755'}), None),
            ('lock parent group-writable with stale marker', {**self.stat_override({'/run': 'directory|0|775'}),
                                                        'ARES_P02_LOCKED': '1'}, None),
            ('top parent non-root', self.stat_override({'/etc/ares': 'directory|1000|755'}), None),
            ('parent non-root', self.stat_override({'/etc/ares/p02': 'directory|1000|755'}), None),
            ('parent group-writable', self.stat_override({'/etc/ares/p02': 'directory|0|775'}), None),
            ('extra config line', {}, lambda: self.write_conf('ARES_EDGE_HOST=edge.ares.test\nEXTRA=1\n')),
            ('invalid host', {}, lambda: self.write_conf('ARES_EDGE_HOST=Edge.ares.test\n')),
            ('ipv6 docker network', {'EGRESS_FAKE_NETWORK': 'ares-p02-egress bridge true ares-egress'}, None),
            ('wrong bridge', {'EGRESS_FAKE_NETWORK': 'ares-p02-egress bridge false other'}, None),
            ('docker unavailable', {'EGRESS_FAKE_DOCKER_EXIT': '1'}, None),
            ('resolve failure', {'EGRESS_FAKE_GETENT_EXIT': '2'}, None),
            ('empty resolution', {'EGRESS_FAKE_IPS': ''}, None),
            ('bad address', {'EGRESS_FAKE_IPS': '203.0.113.999'}, None),
            ('too many addresses', {'EGRESS_FAKE_IPS': ' '.join(
                '203.0.113.%d' % i for i in range(1, 18))}, None),
            ('iptables down', {'EGRESS_FAKE_FAIL': 'iptables:-S'}, None),
            ('ip6tables down', {'EGRESS_FAKE_FAIL': 'ip6tables:-S'}, None),
            ('systemctl down', {'EGRESS_FAKE_SYSTEMCTL_FAIL': 'all'}, None),
            ('service active', {'EGRESS_FAKE_ACTIVE_STATE': 'active'}, None),
            ('unit not loaded', {'EGRESS_FAKE_LOAD_STATE': 'not-found'}, None),
            ('container running', {'EGRESS_FAKE_DOCKER_RUNNING': 'abc123'}, None),
            ('docker ps failure', {'EGRESS_FAKE_DOCKER_PS_EXIT': '1'}, None),
        ]
        for name, env, setup in cases:
            with self.subTest(name):
                self.seed_state()
                self.write_conf('ARES_EDGE_HOST=edge.ares.test\n')
                if setup:
                    setup()
                result = self.run_script('apply', ips='203.0.113.10', **env)
                self.assertNotEqual(result.returncode, 0, name)
                self.assertEqual(self.mutations(), [], name)
                self.assertNotIn('egress-apply-ok', result.stdout, name)
                self.assertEqual(self.state.read_text(), before, name)

    def test_config_path_override_env_is_ignored(self):
        alt = pathlib.Path(self.tmp.name) / 'alt.conf'
        alt.write_text('ARES_EDGE_HOST=alt.ares.test\n')
        result = self.apply_ok(ips='203.0.113.10', ARES_P02_EGRESS_CONF=str(alt))
        self.assertEqual(result.returncode, 0)
        self.seed_state()
        result = self.run_script('apply', ips='203.0.113.10',
                                 ARES_P02_EGRESS_CONF=str(alt),
                                 **self.stat_override({CONF_PATH: None}))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.mutations(), [])

    def test_duplicate_and_misplaced_jumps_are_repaired_only_when_stopped(self):
        self.apply_ok(ips='203.0.113.10')
        state = self.read_state()
        jump = ['-i', BRIDGE, '-j', FWD]
        state['iptables']['DOCKER-USER'] = [
            ['-i', BRIDGE, '-j', 'ACCEPT'], jump, jump, ['-j', 'DOCKER-SENTINEL']]
        host_jump = ['-i', BRIDGE, '-j', HOST]
        state['iptables']['INPUT'] = [['-j', 'ACCEPT'], host_jump, ['-j', 'INPUT-SENTINEL']]
        self.write_state(state)
        before = self.state.read_text()
        refused = self.run_script('apply', ips='203.0.113.10', EGRESS_FAKE_ACTIVE_STATE='active')
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(self.mutations(), [])
        self.assertEqual(self.state.read_text(), before)
        fixed = self.apply_ok(ips='203.0.113.10')
        self.assertEqual(fixed.returncode, 0)
        state = self.read_state()
        self.assertEqual(state['iptables']['DOCKER-USER'][0], jump)
        self.assertEqual(state['iptables']['DOCKER-USER'].count(jump), 1)
        self.assertIn(['-i', BRIDGE, '-j', 'ACCEPT'], state['iptables']['DOCKER-USER'])
        self.assertEqual(state['iptables']['INPUT'][0], host_jump)
        self.assertEqual(state['iptables']['INPUT'].count(host_jump), 1)
        self.assertIn(['-j', 'ACCEPT'], state['iptables']['INPUT'])
        self.assertEqual(forward_allowed_ips(state, ['203.0.113.10', '192.0.2.77']),
                         frozenset(['203.0.113.10']))

    def assert_safe_reapply_state(self, state, old_ips, new_ips, case):
        candidates = list(old_ips) + list(new_ips) + ['192.0.2.77', '203.0.113.250']
        allowed_set = forward_allowed_ips(state, candidates)
        assert_forward_closed(state, allowed_set, old_ips, new_ips, case)

    def args_of(self, call):
        args = call[1:]
        if args and args[0] == '-w':
            args = args[1:]
        return args

    def pick_mutation(self, selected, muts, label, tool, verb, chain=None, extra=None):
        for call_no, call in muts:
            args = self.args_of(call)
            if call[0] != tool or args[0] != verb:
                continue
            if chain is not None and args[1] != chain:
                continue
            if extra is not None and not extra(args):
                continue
            selected.append((call_no, call, label))
            return
        self.fail('no mutation matched %s' % label)

    def test_reapply_fault_injection_never_opens_policy(self):
        old_ips = ['203.0.113.10']
        new_ips = ['203.0.113.20', '203.0.113.21']
        self.apply_ok(ips=' '.join(old_ips))
        baseline = self.read_state()
        self.apply_ok(ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active')
        calls = self.calls()
        muts = self.mutations(calls)
        selected = []
        pick = lambda *a, **k: self.pick_mutation(selected, muts, *a, **k)
        pick('forward generation create', 'iptables', '-N', chain='ARES-P02-EGRESS-B')
        pick('forward allow rule', 'iptables', '-A', chain='ARES-P02-EGRESS-B',
             extra=lambda a: '--dport' in a)
        pick('forward deny fallback', 'iptables', '-A', chain='ARES-P02-EGRESS-B',
             extra=lambda a: a[-2:] == ['-j', 'DROP'])
        pick('host generation create', 'iptables', '-N', chain='ARES-P02-HOST-B')
        pick('IPv6 generation create', 'ip6tables', '-N', chain='ARES-P02-HOST6-B')
        pick('IPv6 generation drop', 'ip6tables', '-A', chain='ARES-P02-HOST6-B')
        pick('forward dispatch switch', 'iptables', '-I', chain=FWD,
             extra=lambda a: '-g' in a)
        pick('forward old-goto cleanup', 'iptables', '-D', chain=FWD)
        pick('host dispatch switch', 'iptables', '-I', chain=HOST,
             extra=lambda a: '-g' in a)
        pick('IPv6 switch after IPv4 switches', 'ip6tables', '-I', chain=HOST6,
             extra=lambda a: '-g' in a)
        pick('IPv6 old-goto cleanup', 'ip6tables', '-D', chain=HOST6)
        pick('old chain flush', 'iptables', '-F', chain='ARES-P02-EGRESS-A')
        pick('old chain delete', 'iptables', '-X', chain='ARES-P02-EGRESS-A')
        switch_calls = [n for n, c, label in selected if label in (
            'forward dispatch switch', 'host dispatch switch')]
        ip6_switch = [n for n, c, label in selected
                      if label == 'IPv6 switch after IPv4 switches'][0]
        self.assertGreater(ip6_switch, max(switch_calls))
        names = {call_no: label for call_no, call, label in selected}
        self.assertGreater(len(muts), len(selected))
        for call_no, call in muts:
            label = names.get(call_no, 'mutation %d' % call_no)
            with self.subTest(label=label, call=call_no, cmd=' '.join(call)):
                self.write_state(baseline)
                result = self.run_script('apply', ips=' '.join(new_ips),
                                         fail_call=call_no)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-apply-ok', result.stdout + result.stderr)
                self.assert_safe_reapply_state(self.read_state(), old_ips, new_ips,
                                               'reapply fail at %s' % label)

    def test_reapply_read_failures_fail_without_success(self):
        old_ips = ['203.0.113.10']
        new_ips = ['203.0.113.20']
        self.apply_ok(ips=' '.join(old_ips))
        baseline = self.read_state()
        self.apply_ok(ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active')
        all_calls = self.iptables_calls(self.calls())
        last_call = all_calls[-1][0]
        for where, call_no in (('initial read', 1), ('final read', last_call)):
            with self.subTest(where):
                self.write_state(baseline)
                result = self.run_script('apply', ips=' '.join(new_ips),
                                         fail_call=call_no)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-apply-ok', result.stdout + result.stderr)
                state = self.read_state()
                if where == 'initial read':
                    self.assertEqual(state, baseline)
                else:
                    self.assert_safe_reapply_state(state, old_ips, new_ips, 'final read')
                    self.assertEqual(forward_allowed_ips(state, old_ips + new_ips),
                                     frozenset(new_ips))

    def test_first_apply_faults_keep_connector_stopped_and_guards_complete(self):
        new_ips = ['203.0.113.20']
        self.apply_ok(ips=' '.join(new_ips))
        calls = self.calls()
        muts = self.mutations(calls)
        selected = []
        pick = lambda *a, **k: self.pick_mutation(selected, muts, *a, **k)
        pick('forward generation create', 'iptables', '-N', chain='ARES-P02-EGRESS-A')
        pick('host generation create', 'iptables', '-N', chain='ARES-P02-HOST-A')
        pick('IPv6 generation drop', 'ip6tables', '-A', chain='ARES-P02-HOST6-A')
        pick('forward dispatch create', 'iptables', '-N', chain=FWD)
        pick('forward dispatch fallback', 'iptables', '-A', chain=FWD,
             extra=lambda a: a[-2:] == ['-j', 'DROP'])
        pick('first parent jump', 'iptables', '-I', chain='DOCKER-USER')
        pick('second parent jump after first succeeds', 'iptables', '-I', chain='INPUT')
        pick('IPv6 parent jump after IPv4 jumps', 'ip6tables', '-I', chain='INPUT')
        self.assertEqual(len(selected), 8)
        names = {call_no: label for call_no, call, label in selected}
        self.assertGreater(len(muts), len(selected))
        for call_no, call in muts:
            label = names.get(call_no, 'mutation %d' % call_no)
            with self.subTest(label=label, call=call_no, cmd=' '.join(call)):
                self.seed_state()
                result = self.run_script('apply', ips=' '.join(new_ips),
                                         fail_call=call_no)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-apply-ok', result.stdout + result.stderr)
                seen = self.calls()
                first_mut = next((i for i, c in enumerate(seen)
                                  if c[0] in ('iptables', 'ip6tables') and
                                  any(x in c for x in ('-N', '-F', '-X', '-A', '-I', '-D'))), None)
                first_systemctl = next((i for i, c in enumerate(seen)
                                        if c[0] == 'systemctl'), None)
                self.assertIsNotNone(first_systemctl)
                self.assertIsNotNone(first_mut)
                self.assertLess(first_systemctl, first_mut)
                state = self.read_state()
                ip4 = state.get('iptables', {})
                ip6 = state.get('ip6tables', {})
                fwd_jump = ['-i', BRIDGE, '-j', FWD]
                host_jump = ['-i', BRIDGE, '-j', HOST]
                host6_jump = ['-i', BRIDGE, '-j', HOST6]
                if fwd_jump in ip4.get('DOCKER-USER', []):
                    allowed_set = forward_allowed_ips(state, new_ips + ['192.0.2.77'])
                    self.assertIn(allowed_set, (frozenset(new_ips), frozenset()))
                    for ip in new_ips:
                        for port, proto in ((80, 'tcp'), (53, 'udp')):
                            self.assertFalse(allowed(state, 'ip4', 'DOCKER-USER', {
                                'in': BRIDGE, 'dst': ip, 'proto': proto,
                                'dport': port, 'state': 'NEW'}))
                    self.assertFalse(allowed(state, 'ip4', 'DOCKER-USER', {
                        'in': BRIDGE, 'dst': '192.0.2.77', 'proto': 'tcp',
                        'dport': 443, 'state': 'NEW'}))
                if host_jump in ip4.get('INPUT', []):
                    self.assertFalse(allowed(state, 'ip4', 'INPUT', {
                        'in': BRIDGE, 'dst': '192.0.2.10', 'proto': 'tcp',
                        'dport': 22, 'state': 'NEW'}))
                if host6_jump in ip6.get('INPUT', []):
                    self.assertFalse(allowed(state, 'ip6', 'INPUT', {
                        'in': BRIDGE, 'dst': 'fe80::1', 'proto': 'tcp',
                        'dport': 22, 'state': 'NEW'}))

    def test_clear_requires_stopped_and_reports_only_after_verified_cleanup(self):
        self.apply_ok(ips='203.0.113.10')
        state = self.read_state()
        state['iptables']['ARES-P02'] = [
            ['-p', 'tcp', '--dport', '443', '-j', 'RETURN'], ['-j', 'DROP']]
        state['iptables']['DOCKER-USER'].insert(0, ['-i', BRIDGE, '-j', 'ARES-P02'])
        self.write_state(state)
        baseline = self.state.read_text()
        for name, env in (
                ('active service', {'EGRESS_FAKE_ACTIVE_STATE': 'active'}),
                ('running container', {'EGRESS_FAKE_DOCKER_RUNNING': 'abc'}),
                ('systemctl read failure', {'EGRESS_FAKE_SYSTEMCTL_FAIL': 'all'}),
                ('docker ps failure', {'EGRESS_FAKE_DOCKER_PS_EXIT': '1'})):
            with self.subTest(name):
                result = self.run_script('clear', **env)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-clear-ok', result.stdout + result.stderr)
                self.assertEqual(self.mutations(), [])
                self.assertEqual(self.state.read_text(), baseline)
        cleared = self.run_script('clear')
        self.assertEqual(cleared.returncode, 0, cleared.stderr)
        self.assertEqual(cleared.stdout.strip(), 'egress-clear-ok')
        state = self.read_state()
        self.assertEqual(state['iptables']['ARES-P02'], [
            ['-p', 'tcp', '--dport', '443', '-j', 'RETURN'], ['-j', 'DROP']])
        self.assertEqual(state['iptables']['DOCKER-USER'], [
            ['-i', BRIDGE, '-j', 'ARES-P02'], ['-j', 'DOCKER-SENTINEL']])
        self.assertNotIn(FWD, state['iptables'])
        self.assertNotIn('ARES-P02-EGRESS-A', state['iptables'])
        self.assertNotIn(HOST, state['iptables'])
        self.assertNotIn('ARES-P02-HOST-A', state['iptables'])
        self.assertNotIn(HOST6, state['ip6tables'])
        self.assertNotIn('ARES-P02-HOST6-A', state['ip6tables'])
        self.assertEqual(state['iptables']['INPUT'], [['-j', 'INPUT-SENTINEL']])
        self.assertEqual(state['ip6tables']['INPUT'], [['-j', 'INPUT-SENTINEL']])
        again = self.run_script('clear')
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(again.stdout.strip(), 'egress-clear-ok')
        syscalls = [c for c in self.calls() if c[0] == 'systemctl']
        self.assertIn('ActiveState', syscalls[-1])
        self.write_state(json.loads(baseline))
        late = self.run_script('clear', EGRESS_FAKE_ACTIVE_ON_CALL=str(len(syscalls)))
        self.assertNotEqual(late.returncode, 0)
        self.assertIn('must be stopped', late.stderr)
        self.assertNotIn('egress-clear-ok', late.stdout + late.stderr)
        state = self.read_state()
        self.assertNotIn(FWD, state['iptables'])
        self.assertEqual(state['iptables']['ARES-P02'], [
            ['-p', 'tcp', '--dport', '443', '-j', 'RETURN'], ['-j', 'DROP']])

    def test_clear_distinguishes_failed_reads_from_verified_absence(self):
        self.seed_state()
        empty = self.state.read_text()
        for tool in ('iptables', 'ip6tables'):
            with self.subTest(tool):
                failed = self.run_script('clear', EGRESS_FAKE_FAIL=tool + ':-S')
                self.assertNotEqual(failed.returncode, 0)
                self.assertNotIn('egress-clear-ok', failed.stdout + failed.stderr)
                self.assertEqual(self.mutations(), [])
                self.assertEqual(self.state.read_text(), empty)
        absent = self.run_script('clear')
        self.assertEqual(absent.returncode, 0, absent.stderr)
        self.assertEqual(absent.stdout.strip(), 'egress-clear-ok')
        self.assertEqual(self.mutations(), [])

    def test_clear_fault_injection_never_reports_success_on_failure(self):
        self.apply_ok(ips='203.0.113.10')
        baseline = self.read_state()
        cleared = self.run_script('clear')
        self.assertEqual(cleared.returncode, 0, cleared.stderr)
        calls = self.calls()
        muts = self.mutations(calls)
        last_call = self.iptables_calls(calls)[-1][0]
        selected = []
        pick = lambda *a, **k: self.pick_mutation(selected, muts, *a, **k)
        pick('forward jump delete', 'iptables', '-D', chain='DOCKER-USER')
        pick('host jump delete', 'iptables', '-D', chain='INPUT')
        pick('IPv6 jump delete', 'ip6tables', '-D', chain='INPUT')
        pick('forward dispatch flush', 'iptables', '-F', chain=FWD)
        pick('forward dispatch delete', 'iptables', '-X', chain=FWD)
        pick('forward generation flush', 'iptables', '-F', chain='ARES-P02-EGRESS-A')
        pick('forward generation delete', 'iptables', '-X', chain='ARES-P02-EGRESS-A')
        pick('IPv6 dispatch flush', 'ip6tables', '-F', chain=HOST6)
        self.assertEqual(len(selected), 8)
        names = {call_no: label for call_no, call, label in selected}
        self.assertGreater(len(muts), len(selected))
        for call_no, call in muts:
            label = names.get(call_no, 'mutation %d' % call_no)
            with self.subTest(label=label, call=call_no, cmd=' '.join(call)):
                self.write_state(baseline)
                result = self.run_script('clear', fail_call=call_no)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-clear-ok', result.stdout + result.stderr)
        self.write_state(baseline)
        failed = self.run_script('clear', fail_call=last_call)
        self.assertNotEqual(failed.returncode, 0)
        self.assertNotIn('egress-clear-ok', failed.stdout + failed.stderr)

    def test_misplaced_jump_repair_fault_injection_keeps_guard_closed(self):
        old_ips = ['203.0.113.10']
        new_ips = ['203.0.113.20', '203.0.113.21']
        self.apply_ok(ips=' '.join(old_ips))
        state = self.read_state()
        fwd_jump = ['-i', BRIDGE, '-j', FWD]
        host_jump = ['-i', BRIDGE, '-j', HOST]
        host6_jump = ['-i', BRIDGE, '-j', HOST6]
        state['iptables']['DOCKER-USER'] = [
            ['-j', 'DOCKER-SENTINEL'], fwd_jump, fwd_jump]
        state['iptables']['INPUT'] = [['-j', 'INPUT-SENTINEL'], host_jump]
        state['ip6tables']['INPUT'] = [['-j', 'INPUT-SENTINEL'], host6_jump]
        self.write_state(state)
        baseline = self.read_state()
        self.apply_ok(ips=' '.join(new_ips))
        state = self.read_state()
        self.assertEqual(state['iptables']['DOCKER-USER'][0], fwd_jump)
        self.assertEqual(state['iptables']['DOCKER-USER'].count(fwd_jump), 1)
        self.assertIn(['-j', 'DOCKER-SENTINEL'], state['iptables']['DOCKER-USER'])
        self.assertEqual(state['iptables']['INPUT'][0], host_jump)
        self.assertEqual(state['iptables']['INPUT'].count(host_jump), 1)
        self.assertEqual(state['ip6tables']['INPUT'][0], host6_jump)
        self.assertEqual(state['ip6tables']['INPUT'].count(host6_jump), 1)
        self.assertEqual(forward_allowed_ips(
            state, old_ips + new_ips + ['192.0.2.77']), frozenset(new_ips))
        muts = self.mutations(self.calls())
        self.assertGreater(len(muts), 10)
        for call_no, call in muts:
            with self.subTest(call=call_no, cmd=' '.join(call)):
                self.write_state(baseline)
                result = self.run_script('apply', ips=' '.join(new_ips),
                                         fail_call=call_no)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('egress-apply-ok', result.stdout + result.stderr)
                state = self.read_state()
                self.assertIn(fwd_jump, state['iptables']['DOCKER-USER'])
                self.assertIn(host_jump, state['iptables']['INPUT'])
                self.assertIn(host6_jump, state['ip6tables']['INPUT'])
                self.assert_safe_reapply_state(
                    state, old_ips, new_ips,
                    'misplaced repair fail at call %d' % call_no)

    def test_apply_withholds_success_if_connector_runs_after_verification(self):
        self.seed_state()
        self.apply_ok(ips='203.0.113.10')
        syscalls = [c for c in self.calls() if c[0] == 'systemctl']
        self.assertGreater(len(syscalls), 4)
        self.assertIn('ActiveState', syscalls[-1])
        final_active_call = len(syscalls)
        self.seed_state()
        refused = self.run_script(
            'apply', ips='203.0.113.10',
            EGRESS_FAKE_ACTIVE_ON_CALL=str(final_active_call))
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('must be stopped', refused.stderr)
        self.assertNotIn('egress-apply-ok', refused.stdout + refused.stderr)
        state = self.read_state()
        self.assertEqual(forward_allowed_ips(
            state, ['203.0.113.10', '192.0.2.77']), frozenset(['203.0.113.10']))
        self.assertEqual(state['iptables']['DOCKER-USER'][0],
                         ['-i', BRIDGE, '-j', FWD])

    def test_validates_full_ipv4_forward_path_from_forward_entry(self):
        self.apply_ok(ips='203.0.113.10')
        state = self.read_state()
        allowed_packet = {
            'in': BRIDGE, 'dst': '203.0.113.10', 'proto': 'tcp',
            'dport': 443, 'state': 'NEW'}
        blocked_packet = {
            'in': BRIDGE, 'dst': '192.0.2.77', 'proto': 'tcp',
            'dport': 80, 'state': 'NEW'}
        blocked_port = {
            'in': BRIDGE, 'dst': '203.0.113.10', 'proto': 'tcp',
            'dport': 80, 'state': 'NEW'}
        self.assertEqual(forward_verdict(state, allowed_packet), 'ACCEPT')
        self.assertEqual(forward_verdict(state, blocked_packet), 'DROP')
        self.assertEqual(forward_verdict(state, blocked_port), 'DROP')
        baseline = self.state.read_text()
        fixtures = (
            ('missing FORWARD chain', None),
            ('empty FORWARD chain', []),
            ('accept without DOCKER-USER hook', [['-j', 'ACCEPT']]),
            ('accept before DOCKER-USER hook', [
                ['-i', BRIDGE, '-j', 'ACCEPT'], ['-j', 'DOCKER-USER']]),
        )
        for label, rules in fixtures:
            for fresh in (False, True):
                with self.subTest(label=label, fresh=fresh):
                    if fresh:
                        self.seed_state()
                        state = self.read_state()
                    else:
                        state = json.loads(baseline)
                    if rules is None:
                        state['iptables'].pop('FORWARD', None)
                    else:
                        state['iptables']['FORWARD'] = rules
                    self.assertNotEqual(forward_verdict(state, blocked_packet), 'DROP')
                    self.write_state(state)
                    before = self.state.read_text()
                    env = {} if fresh else {'EGRESS_FAKE_ACTIVE_STATE': 'active'}
                    result = self.run_script('apply', ips='203.0.113.10', **env)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn('egress-apply-ok', result.stdout + result.stderr)
                    self.assertEqual(self.mutations(), [])
                    self.assertEqual(self.state.read_text(), before)

    def test_apply_and_clear_serialize_under_host_lock_against_paused_update(self):
        old_ips = ['203.0.113.10']
        new_ips = ['203.0.113.20', '203.0.113.21']
        self.apply_ok(ips=' '.join(old_ips))
        baseline = self.read_state()
        self.apply_ok(ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active')
        muts = self.mutations(self.calls())
        selected = []
        pick = lambda *a, **k: self.pick_mutation(selected, muts, *a, **k)
        pick('forward dispatch switch', 'iptables', '-I', chain=FWD,
             extra=lambda a: '-g' in a)
        pause_call = selected[0][0]
        root = pathlib.Path(self.tmp.name)
        paused = root / 'paused'
        release = root / 'release'
        self.write_state(baseline)
        for path in (self.log, self.counter, self.syscalls, paused, release):
            path.unlink(missing_ok=True)
        env = self.build_env(
            'apply', ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active',
            EGRESS_FAKE_PAUSE_CALL=str(pause_call),
            EGRESS_FAKE_PAUSED_FILE=str(paused),
            EGRESS_FAKE_RELEASE_FILE=str(release))
        proc = subprocess.Popen(
            ['/bin/sh', str(self.script), 'apply'], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            start_new_session=True)
        try:
            deadline = time.time() + 15
            while not paused.exists() and proc.poll() is None and time.time() < deadline:
                time.sleep(0.01)
            self.assertTrue(paused.exists(), 'paused update did not reach lock-held point')
            paused_state = self.state.read_text()
            for action in ('apply', 'clear'):
                comp_log = root / ('comp-%s.log' % action)
                comp_counter = root / ('comp-%s.counter' % action)
                comp_syscalls = root / ('comp-%s.syscalls' % action)
                comp_env = self.build_env(
                    action, ips='203.0.113.30', log=comp_log,
                    counter=comp_counter, syscalls=comp_syscalls, ARES_P02_LOCKED='1')
                comp = subprocess.run(
                    ['/bin/sh', str(self.script), action], env=comp_env,
                    capture_output=True, text=True, timeout=10)
                self.assertNotEqual(comp.returncode, 0, action)
                self.assertNotIn('egress-apply-ok', comp.stdout + comp.stderr)
                self.assertNotIn('egress-clear-ok', comp.stdout + comp.stderr)
                comp_calls = self.calls(comp_log)
                self.assertEqual(
                    [c for c in comp_calls if c[0] == 'flock'],
                    [['flock', '-n', '9']])
                self.assertIn('cannot acquire host lock', comp.stderr)
                self.assertEqual(self.mutations(comp_calls), [])
                self.assertFalse(any(
                    c[0] in ('iptables', 'ip6tables') for c in comp_calls))
                self.assertEqual(self.state.read_text(), paused_state)
            release.write_text('go')
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, err)
            self.assertIn('egress-apply-ok', out)
            final_state = self.read_state()
            self.assertEqual(forward_allowed_ips(
                final_state, old_ips + new_ips + ['192.0.2.77']),
                frozenset(new_ips))
            self.assertNotIn('ARES-P02-EGRESS-A', final_state['iptables'])
            self.apply_ok(ips=' '.join(old_ips), ARES_P02_LOCKED='1')
            self.assertIn(['flock', '-n', '9'], self.calls())
            cleared = self.run_script('clear', ARES_P02_LOCKED='1')
            self.assertEqual(cleared.returncode, 0, cleared.stderr)
            self.assertEqual(cleared.stdout.strip(), 'egress-clear-ok')
            self.assertIn(['flock', '-n', '9'], self.calls())
        finally:
            release.write_text('go')
            if proc.poll() is None:
                try:
                    proc.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    proc.communicate(timeout=5)

    def test_stale_generation_recovery_and_unhealthy_repair_requires_stopped(self):
        old_ips = ['203.0.113.10']
        new_ips = ['203.0.113.20']
        self.apply_ok(ips=' '.join(old_ips))
        old_state = self.read_state()
        self.apply_ok(ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active')
        muts = self.mutations(self.calls())
        selected = []
        pick = lambda *a, **k: self.pick_mutation(selected, muts, *a, **k)
        pick('partial target generation', 'iptables', '-A',
             chain='ARES-P02-EGRESS-B', extra=lambda a: '--dport' in a)
        pick('old-goto cleanup residue', 'iptables', '-D', chain=FWD)
        names = {label: call_no for call_no, call, label in selected}
        self.write_state(old_state)
        failed = self.run_script('apply', ips=' '.join(new_ips),
                                 fail_call=names['partial target generation'])
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn('ARES-P02-EGRESS-B', self.read_state()['iptables'])
        self.apply_ok(ips=' '.join(new_ips), EGRESS_FAKE_ACTIVE_STATE='active')
        state = self.read_state()
        self.assertEqual(forward_allowed_ips(state, old_ips + new_ips),
                         frozenset(new_ips))
        self.assertNotIn('ARES-P02-EGRESS-A', state['iptables'])
        self.write_state(old_state)
        failed = self.run_script('apply', ips=' '.join(new_ips),
                                 fail_call=names['old-goto cleanup residue'])
        self.assertNotEqual(failed.returncode, 0)
        residue_state = self.read_state()
        self.assertIn(['-g', 'ARES-P02-EGRESS-B'], residue_state['iptables'][FWD])
        residue = self.state.read_text()
        refused = self.run_script('apply', ips=' '.join(new_ips),
                                  EGRESS_FAKE_ACTIVE_STATE='active')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('must be stopped', refused.stderr)
        self.assertEqual(self.mutations(), [])
        self.assertEqual(self.state.read_text(), residue)
        self.apply_ok(ips=' '.join(new_ips))
        state = self.read_state()
        self.assertEqual(forward_allowed_ips(state, old_ips + new_ips),
                         frozenset(new_ips))
