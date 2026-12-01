"""Exercise the installed license policy with bundled direct dependency manifests."""

import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile


def qualify(afk, root):
    package = afk.parent.parent
    manifest = package / 'package.json'
    files = {manifest: manifest.read_bytes()}
    dependencies = json.loads(files[manifest])['dependencies']
    declared = []
    for name, specifier in sorted(dependencies.items()):
        if specifier.startswith('workspace:'):
            continue
        dependency = (package / 'node_modules' / name / 'package.json').resolve(strict=True)
        assert dependency.is_relative_to(package / 'node_modules'), name
        files[dependency] = dependency.read_bytes()
        metadata = json.loads(files[dependency])
        assert metadata['name'] == name, name
        license_ = metadata.get('license')
        assert isinstance(license_, str) and license_.strip(), name
        declared.append(dict(name=name, version=metadata['version'], license=license_,
                             manifestSha256=hashlib.sha256(files[dependency]).hexdigest()))
    expressions = sorted({item['license'] for item in declared})
    assert expressions == ['MIT'], expressions

    profile = root / 'profile'
    profile.mkdir()
    env = {'PATH': os.environ['PATH'], 'HOME': str(profile), 'AFK_HOME': str(profile / '.afk'),
           'XDG_CONFIG_HOME': str(profile / '.config'), 'NO_COLOR': '1'}
    settings = root / 'settings.json'
    payload = root / 'input.json'
    payload.write_text(json.dumps({'action': 'publish', 'context': {'worktreePath': str(package)}}))

    def cli(*args):
        return subprocess.run([afk, *args], cwd=package, env=env, text=True,
                              capture_output=True, timeout=20)

    version_check = cli('--version')
    version_check.check_returncode()
    version = version_check.stdout.strip()
    results = []
    for name, config, expected in (
        ('manifest-only', {'allowlist': ['MIT']}, (1, 'no package license supplied')),
        ('explicit-manifests-allowed', {'allowlist': ['MIT'], 'licenses': expressions}, (0, None)),
        ('explicit-manifests-denied', {'allowlist': ['Apache-2.0'], 'licenses': expressions},
         (1, 'license is not allowlisted: MIT')),
    ):
        settings.write_text(json.dumps(config))
        configured = cli('plugin', 'configure', 'policy.license-policy', '--builtin', '--file', settings)
        assert configured.returncode == 0, configured.stderr
        invoked = cli('plugin', 'invoke', 'policy.provider', 'license-policy', 'evaluate', '--input', payload, '--json')
        exit_code, reason = expected
        decision = {'allowed': exit_code == 0, 'rule': 'license-allowlist'}
        if reason is not None:
            decision['reason'] = reason
        assert invoked.returncode == exit_code and json.loads(invoked.stdout) == decision, (name, invoked.stderr, invoked.stdout)
        results.append(dict(case=name, input=config, exit=invoked.returncode, decision=decision))

    assert all(path.read_bytes() == raw for path, raw in files.items())
    return dict(afkVersion=version, platform=platform.system(), arch=platform.machine(),
                cliManifestSha256=hashlib.sha256(files[manifest]).hexdigest(),
                directThirdPartyDependencies=declared, cases=results)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='w10-license-policy.') as directory:
        result = qualify(Path(sys.argv[1]).resolve(strict=True), Path(directory))
    print(json.dumps(result, indent=2))
