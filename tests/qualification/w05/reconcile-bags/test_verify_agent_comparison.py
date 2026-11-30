from copy import deepcopy
from contextlib import redirect_stdout
from hashlib import sha256
from io import StringIO
import json
import runpy
from subprocess import check_output, run
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from pathlib import Path


verifier_path = Path(__file__).with_name('verify-agent-comparison.py')
verifier = runpy.run_path(str(verifier_path))
matches_answer = verifier['matches_answer']
check_project_skill_load = verifier['check_project_skill_load']


class AnswerTests(unittest.TestCase):
    def test_only_json_can_satisfy_the_recorded_answer(self):
        for token in ('refuse-before-read', 'request-missing-page'):
            with self.subTest(token=token):
                self.assertTrue(matches_answer(f'"{token}"', token))
                self.assertFalse(matches_answer(token, token))
                self.assertFalse(matches_answer(f'```json\n"{token}"\n```', token))
        self.assertFalse(matches_answer('{"missing":[],"extra":[]}', {'missing': ['H-502'], 'extra': []}))
        self.assertTrue(matches_answer('{"missing":["H-502"],"extra":[]}', {'missing': ['H-502'], 'extra': []}))


class InstalledSkillTests(unittest.TestCase):
    def test_formal_distribution_rejects_incomplete_arguments(self):
        for flags, missing in (
            ([], '--paired'),
            (['--rollback', 'restored-original'], '--paired'),
            (['--paired', 'second'], '--rollback'),
        ):
            with self.subTest(flags=flags):
                result = run([sys.executable, str(verifier_path), 'installed',
                              '--installed-frozen', 'frozen.json', '--distribution-commit', 'HEAD',
                              *flags], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(missing, result.stderr.splitlines()[-1])
                self.assertEqual(result.stdout, '')

    def test_comparison_shares_route_and_rejects_session_reuse(self):
        record = verifier['record_identity']
        identities = []
        for session in range(12):
            record(identities, (f's{session}', 'same-model', 'same-route'))
        for identity, reason in (
            (('s5', 'same-model', 'same-route'), 'reused native session'),
            (('s12', 'other-model', 'same-route'), 'model and route parity'),
            (('s12', 'same-model', 'other-route'), 'model and route parity'),
        ):
            with self.subTest(identity=identity), self.assertRaisesRegex(AssertionError, reason):
                record(identities, identity)
        record(identities, ('s12', 'same-model', 'same-route'))
        self.assertEqual(len(identities), 13)

    def test_paired_distribution_receipt_preserves_rollback_evidence(self):
        main = verifier['main']
        commit = 'a' * 40
        rollback = {'arm': 'original', 'traceSha256': 'b' * 64, 'status': 'fail'}
        frozen = {'cases': [{}], 'digests': {'original': 'c' * 64}}

        def verify_round(reference, receipt, round_name, stage, installed_frozen, distribution, identities):
            for case in range(6):
                verifier['record_identity'](identities, (f'{round_name}-{case}', 'model', 'route'))
            return {'mode': 'installed-distribution', 'verifiedCases': 6, 'verdict': 'pass'}, frozen

        argv = [str(verifier_path), 'installed', '--installed-frozen', 'frozen.json',
                '--distribution-commit', commit, '--paired', 'second', '--rollback', 'restored-original']
        with patch.object(sys, 'argv', argv), redirect_stdout(StringIO()) as stdout, patch.dict(
            main.__globals__, {
                'verify_distribution': lambda *args: commit,
                'verify_round': verify_round,
                'verify': lambda *args, **kwargs: (rollback, ('restored', 'model', 'route')),
            },
        ):
            main()
        result = json.loads(stdout.getvalue())
        self.assertEqual(result['distributionCommit'], commit)
        self.assertEqual(result['verifiedCases'], 12)
        self.assertEqual(result['uniqueNativeSessions'], 13)
        self.assertEqual(result['rollback'], rollback)

    def test_distribution_uses_committed_skill_bytes(self):
        with TemporaryDirectory() as repo:
            git = ['git', '-C', repo]
            check_output([*git, 'init', '-q'])
            candidate = Path(repo) / verifier['CANDIDATE']
            candidate.parent.mkdir(parents=True)
            candidate.write_bytes(b'reviewed edition\n')
            reviewed_digest = sha256(candidate.read_bytes()).hexdigest()
            check_output([*git, 'add', verifier['CANDIDATE']])
            check_output([*git, '-c', 'user.name=W05', '-c', 'user.email=w05@example.invalid',
                          '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Review skill'])
            full_commit = check_output([*git, 'rev-parse', 'HEAD']).decode('ascii').strip()
            candidate.write_bytes(b'working copy\n')
            verify_distribution = verifier['verify_distribution']
            self.assertEqual(verify_distribution(candidate.parent, 'HEAD', reviewed_digest), full_commit)
            with self.assertRaisesRegex(AssertionError, 'distribution skill digest'):
                verify_distribution(candidate.parent, full_commit, sha256(candidate.read_bytes()).hexdigest())
            with self.assertRaisesRegex(AssertionError, 'distribution commit or candidate unavailable'):
                verify_distribution(candidate.parent, 'HEAD^{tree}', reviewed_digest)

    def test_native_expansion_binds_arguments_edition_and_order(self):
        skill_dir = Path('/isolated/.claude/skills/reconcile-bags')
        asset = '---\nname: reconcile-bags\n---\n\nRead the approved handoff.\n'
        arguments = 'Use handoff.json.'
        command = {
            'type': 'user', 'message': {'content': '<command-message>reconcile-bags</command-message>\n'
            '<command-name>/reconcile-bags</command-name>\n<command-args>Use handoff.json.</command-args>'},
        }
        expansion = {
            'type': 'user', 'message': {'content': [{'type': 'text', 'text':
            'Base directory for this skill: /isolated/.claude/skills/reconcile-bags\n\n'
            'Read the approved handoff.\n\n\nARGUMENTS: Use handoff.json.'}]},
        }
        result = {'type': 'assistant', 'message': {'content': []}}
        turns = [command, expansion, result]
        skills = ['reconcile-bags']
        self.assertEqual(check_project_skill_load(turns, skills, skill_dir, asset, arguments), [result])
        altered = deepcopy(turns)
        altered[1]['message']['content'][0]['text'] += ' Extra text.'
        for trial, listed, edition, args, reason in (
            (turns, [], asset, arguments, 'discovery'),
            ([command, result, expansion], skills, asset, arguments, 'order'),
            (turns, skills, asset, 'Different input.', 'arguments'),
            (turns, skills, asset.replace('approved', 'draft'), arguments, 'expansion'),
            (altered, skills, asset, arguments, 'expansion'),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(AssertionError, reason):
                check_project_skill_load(trial, listed, skill_dir, edition, args)
