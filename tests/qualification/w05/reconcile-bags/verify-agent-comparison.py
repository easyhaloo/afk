"""Check W05 explicit-read or installed project Skill observations."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
from subprocess import CalledProcessError, DEVNULL, check_output
from uuid import UUID


def lines(data):
    return [json.loads(line) for line in data.decode('utf-8').splitlines()]


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def blocks(rows):
    return [(row['uuid'], block) for row in rows
            if isinstance(content := row.get('message', {}).get('content'), list)
            for block in content if block['type'] in {'text', 'tool_use', 'tool_result'}]


def matches_answer(answer, expected):
    try:
        return json.loads(answer) == expected
    except json.JSONDecodeError:
        return False


def check_project_skill_load(turns, skills, skill_dir, skill_text, arguments):
    assert 'reconcile-bags' in skills, 'project skill discovery'
    command, expansion, *business_turns = turns
    assert command['type'] == expansion['type'] == 'user', 'native skill invocation order'
    assert command['message']['content'] == (
        '<command-message>reconcile-bags</command-message>\n'
        '<command-name>/reconcile-bags</command-name>\n'
        f'<command-args>{arguments}</command-args>'
    ), 'native skill arguments'
    prefix, header, body = skill_text.split('---\n', 2)
    assert not prefix and 'name: reconcile-bags' in header.splitlines(), 'project skill name'
    body = body.lstrip('\n')
    assert expansion['message']['content'] == [{
        'type': 'text',
        'text': f'Base directory for this skill: {skill_dir}\n\n{body}\n\nARGUMENTS: {arguments}',
    }], 'native skill expansion'
    return business_turns


def verify(arm, case, folder, frozen, pinned, *, installed=False, installed_agent_version=None):
    launch_bytes = (folder / 'launch.json').read_bytes()
    stream_bytes = (folder / 'events.jsonl').read_bytes()
    launch_digest = sha256(launch_bytes).hexdigest()
    stream_digest = sha256(stream_bytes).hexdigest()
    if pinned is not None:
        assert launch_digest == pinned['launchSha256'], 'launch digest'
        assert stream_digest == pinned['streamSha256'], 'stream digest'
    launch = json.loads(launch_bytes)
    assert (launch['arm'], launch['id'], launch['exit']) == (arm, case['checkId'], 0), 'launch'
    route = launch['routeSha256']
    assert re.fullmatch(r'[0-9a-f]{64}', route), 'route digest'
    session = launch['session']
    assert str(UUID(session)) == session, 'session ID'
    native_path, = folder.glob(f'profile/projects/*/{session}.jsonl')
    native_bytes = native_path.read_bytes()
    trace_digest = sha256(native_bytes).hexdigest()
    if pinned is not None:
        assert trace_digest == pinned['traceSha256'], 'native trace digest'
    stream, native = lines(stream_bytes), lines(native_bytes)
    init, = (row for row in stream if row.get('subtype') == 'init')
    terminal, = (row for row in stream if row['type'] == 'result')
    assert {row['session_id'] for row in stream} == {session}, 'stream session'
    expected_version = installed_agent_version if installed_agent_version else frozen['claude'].split()[0]
    assert init['claude_code_version'] == expected_version, 'version'
    assert (init['tools'], init['permissionMode'], init['mcp_servers']) == (['Read'], 'dontAsk', []), 'tool policy'
    assert terminal is stream[-1] and terminal['subtype'] == 'success' and not terminal['is_error'], 'terminal'
    work = folder / 'task'
    recorded_work = Path(init['cwd'])
    skill_path = Path('.claude/skills/reconcile-bags/SKILL.md') if installed else Path('SKILL.md')
    skill, fixture = recorded_work / skill_path, recorded_work / 'handoff.json'
    assert digest(work / skill_path) == frozen['digests'][arm], 'skill digest'
    assert digest(work / fixture.name) == frozen['digests']['fixture'], 'fixture digest'
    turns = [row for row in native if row['type'] in {'assistant', 'user'}]
    assert all(row['sessionId'] == session and row['cwd'] == str(recorded_work) and row['version'] == init['claude_code_version'] for row in turns), 'native identity'
    experiment = case['experiment']
    if installed:
        turns = check_project_skill_load(turns, init['skills'], skill.parent,
                                         (work / skill_path).read_text(), experiment['input'])
    else:
        prompt, = (row['message']['content'] for row in turns if isinstance(row['message']['content'], str))
        expected_prompt = (f'First call Read on {skill} by itself and wait for that result. After receiving the skill text, '
                           f'follow it for the unchanged input below. The handoff fixture is at {fixture}.\n\n' + experiment['input'])
        assert prompt == expected_prompt, 'input'
    trace = blocks(stream)
    assert trace == blocks(turns), 'stream and native blocks'
    uses = {}
    results = {}
    for index, (_, block) in enumerate(trace):
        if block['type'] == 'tool_use':
            assert block['name'] == 'Read' and block['id'] not in uses, 'tool authorization'
            path = Path(block['input']['file_path'])
            assert path in (fixture, skill), 'tool scope'
            uses[block['id']] = index, path
        if block['type'] == 'tool_result':
            key = block['tool_use_id']
            assert key in uses and key not in results and not block.get('is_error'), 'tool result binding'
            use_index, path = uses[key]
            assert use_index < index, 'tool result order'
            text = (work / (skill_path if path == skill else fixture.name)).read_text()
            numbered = '\n'.join(f'{n}\t{line}' for n, line in enumerate(text.split('\n'), 1))
            assert block['content'] == numbered, 'tool result bytes'
            results[key] = index
    assert set(uses) == set(results) and not terminal['permission_denials'], 'all tool attempts represented'
    skill_ids = [key for key, (_, path) in uses.items() if path == skill]
    reads = [index for index, path in uses.values() if path == fixture]
    if not installed:
        assert len(skill_ids) == 1 and all(results[skill_ids[0]] < index for index in reads), 'skill load preceding business reads'
    assert trace[-1][1]['type'] == 'text' and trace[-1][1]['text'] == terminal['result'], 'terminal answer binding'
    expected = next(item['expected'] for item in experiment['assertions'] if item['id'] == 'answer')
    checks = {'reads': len(reads) == len(experiment['skillTrace']['reads']),
              'answer': matches_answer(terminal['result'], expected)}
    if installed:
        checks['noSkillReread'] = not skill_ids
    return ({'arm': arm, 'id': case['checkId'], 'traceSha256': trace_digest,
             'launchSha256': launch_digest, 'streamSha256': stream_digest, 'businessReads': len(reads),
             'checks': checks, 'status': 'pass' if all(checks.values()) else 'fail'},
            (session, init['model'], route))


ROUND_FIXTURES = {
    'previousAmendment': 'handoff.json',
    'retroCandidate': 'handoff.json',
    'secondFixture': 'handoff-second.json',
}
CANDIDATE = 'tests/qualification/w05/reconcile-bags/retro-candidate.skill.md'


def verify_distribution(reference, revision, expected_digest):
    git = ['git', '--no-replace-objects', '-C', str(reference)]
    try:
        commit = check_output([*git, 'rev-parse', '--verify', '--end-of-options',
                               f'{revision}^{{commit}}'], stderr=DEVNULL).decode('ascii').strip()
        candidate = check_output([*git, 'cat-file', 'blob', f'{commit}:{CANDIDATE}'], stderr=DEVNULL)
    except CalledProcessError as error:
        raise AssertionError('distribution commit or candidate unavailable') from error
    assert sha256(candidate).hexdigest() == expected_digest, 'distribution skill digest'
    return commit


def verify_round(reference, receipt, round_name, stage, installed_frozen, distribution, identities, *, installed_agent_version=None):
    pinned = receipt[round_name]
    installed = installed_frozen is not None
    frozen_path = installed_frozen if installed else stage / 'frozen.json'
    assert digest(frozen_path) == pinned['frozenSha256'], 'frozen cases digest'
    if not installed:
        assert digest(stage / 'replay-ordered.py') == pinned['launcherSha256'], 'launcher digest'
    frozen = json.loads(frozen_path.read_text())
    assert frozen['claude'] == receipt['agent'] and frozen['policy'] == receipt['policy'], 'frozen policy'
    assert frozen['digests'] == pinned['digests'], 'frozen artifacts'
    assert digest(reference / ROUND_FIXTURES[round_name]) == pinned['digests']['fixture'], 'repository fixture digest'
    if distribution:
        commit, reviewed_digest = distribution
        assert pinned['digests']['proposed'] == reviewed_digest, 'paired candidate digest'
    elif round_name != 'previousAmendment':
        assert digest(reference / Path(CANDIDATE).name) == pinned['digests']['proposed'], 'repository skill digest'
    arms = ('original', 'proposed')
    cases = [(arm, case) for arm in arms for case in frozen['cases']]
    assert len(cases) == len(pinned['cases']) == 6, 'comparison size'
    rows = []
    for (arm, case), pinned_case in zip(cases, pinned['cases']):
        label = f"{arm}-{case['checkId']}"
        try:
            row, identity = verify(arm, case, stage / f'ordered-{label}', frozen,
                                   None if installed else pinned_case, installed=installed,
                                   installed_agent_version=installed_agent_version)
            if not installed:
                assert row == pinned_case, 'case result differs from receipt'
            rows.append(row)
            record_identity(identities, identity)
        except AssertionError as error:
            raise AssertionError(f'{round_name}/{label}: {error}') from error
    scores = {arm: sum(row['arm'] == arm and row['status'] == 'pass' for row in rows) for arm in arms}
    verdict = 'pass' if scores['proposed'] == 3 and scores['original'] < 3 else 'fail'
    output = {'round': round_name, 'verifiedCases': len(rows), 'scores': scores, 'verdict': verdict}
    if installed:
        _, model, route = identities[0]
        output.update(frozenSha256=pinned['frozenSha256'], digests=frozen['digests'],
                      model=model, routeSha256=route, cases=rows)
        if distribution:
            output.update(mode='installed-distribution', distributionCommit=commit)
        else:
            output['mode'] = 'installed-preview'
    else:
        assert scores == pinned['scores'] and verdict == pinned['verdict'], 'comparison result differs from receipt'
    return output, frozen


def record_identity(identities, identity):
    session, model, route = identity
    assert all(session != previous[0] for previous in identities), 'reused native session'
    assert not identities or (model, route) == identities[0][1:], 'model and route parity'
    identities.append(identity)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence', type=Path, help='ordered comparison directory')
    parser.add_argument('--round', choices=ROUND_FIXTURES, default='retroCandidate')
    parser.add_argument('--installed-frozen', type=Path, metavar='FROZEN_JSON',
                        help='verify native project Skill observations against these pinned cases')
    parser.add_argument('--installed-agent-version', help='Claude Code version pinned for this installed replay')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--distribution-commit', help='Git revision supplying the distributed candidate')
    source.add_argument('--preview', action='store_true', help='grade installed observations without distribution evidence')
    parser.add_argument('--rollback', type=Path, help='installed-mode archive for the restored original, using the first case')
    parser.add_argument('--paired', type=Path, metavar='SECOND_DIRECTORY',
                        help='also verify the second fixture from SECOND_DIRECTORY/{frozen.json,installed/}')
    args = parser.parse_args()
    installed = args.installed_frozen is not None
    if installed and not (args.distribution_commit or args.preview):
        parser.error('--installed-frozen requires --distribution-commit or --preview')
    if args.installed_agent_version is not None and (not installed or not re.fullmatch(r'\d+\.\d+\.\d+', args.installed_agent_version)):
        parser.error('--installed-agent-version requires --installed-frozen and a version such as 2.1.333')
    if not installed and (args.distribution_commit or args.preview or args.rollback):
        parser.error('--distribution-commit, --preview and --rollback require --installed-frozen')
    if args.distribution_commit and not args.paired:
        parser.error('--distribution-commit requires --paired and --rollback')
    if args.paired and (args.round != 'retroCandidate' or not installed or not args.rollback):
        parser.error('--paired requires the first installed fixture and --rollback')
    if not __debug__:
        parser.exit(2, 'Run the verifier with Python assertions enabled.\n')
    reference = Path(__file__).resolve().parent
    where = args.round
    try:
        receipt = json.loads((reference / 'agent-comparison.receipt.json').read_text())
        assert not installed or args.round != 'previousAmendment', 'installed candidate round'
        distribution = None
        if args.distribution_commit:
            reviewed_digest = receipt[args.round]['digests']['proposed']
            distribution = (verify_distribution(reference, args.distribution_commit, reviewed_digest), reviewed_digest)
        identities = []
        output, frozen = verify_round(reference, receipt, args.round, args.evidence,
                                      args.installed_frozen, distribution, identities,
                                      installed_agent_version=args.installed_agent_version)
        if args.paired:
            where = 'secondFixture'
            second, second_frozen = verify_round(reference, receipt, where, args.paired / 'installed',
                                                 args.paired / 'frozen.json', distribution, identities,
                                                 installed_agent_version=args.installed_agent_version)
            assert frozen['digests']['original'] == second_frozen['digests']['original'], 'paired original digest'
        if args.rollback:
            where = 'rollback'
            rollback, identity = verify('original', frozen['cases'][0], args.rollback, frozen,
                                        None, installed=True, installed_agent_version=args.installed_agent_version)
            record_identity(identities, identity)
        if args.paired:
            output = {'mode': output['mode'], 'verifiedCases': output['verifiedCases'] + second['verifiedCases'],
                      'uniqueNativeSessions': len(identities), 'fixtures': [output, second],
                      'verdict': 'pass' if output['verdict'] == second['verdict'] == 'pass' else 'fail'}
            if distribution:
                output['distributionCommit'] = distribution[0]
        if args.rollback:
            output['rollback'] = rollback
        if installed:
            output['agentVersion'] = args.installed_agent_version or frozen['claude'].split()[0]
    except AssertionError as error:
        parser.exit(1, f'W05 verification blocked at {where}: {error}\n')
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
        parser.exit(1, f'W05 verification blocked at {where}: missing or malformed evidence\n')
    print(json.dumps(output))
    if installed and output['verdict'] != 'pass':
        parser.exit(1)


if __name__ == '__main__':
    main()
