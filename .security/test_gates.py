#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('gate', HERE / 'scan.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class Gates(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / '.security').mkdir()
        for name in ['scan.py', 'semgrep.yml', 'languages.py']:
            shutil.copyfile(HERE / name, self.root / '.security' / name)
        (self.root / '.security/policy.json').write_text('{"audit":[],"semgrep":[]}')
        (self.root / '.semgrepignore').write_text('node_modules/\ndist/\n')
        (self.root / 'package.json').write_text('{"name":"security-probe","version":"0.0.0"}')
        (self.root / 'package-lock.json').write_text('{"name":"security-probe","lockfileVersion":3,"packages":{}}')
        self.oldroot = gate.ROOT
        gate.ROOT = self.root
        self.cmd(['git', 'init', '-q'])
        self.cmd(['git', 'add', '.'])

    def tearDown(self):
        gate.ROOT = self.oldroot
        self.temp.cleanup()

    def cmd(self, args):
        r = subprocess.run(args, cwd=self.root, capture_output=True)
        self.assertEqual(r.returncode, 0, 'Probe setup command failed')

    def fake(self, name, value, status):
        path = self.root / 'fake-bin' / name
        path.parent.mkdir(exist_ok=True)
        path.write_text('#!/bin/sh\ncat <<\'JSON\'\n' + json.dumps(value) + '\nJSON\nexit ' + str(status) + '\n')
        path.chmod(0o755)
        old = os.environ['PATH']
        os.environ['PATH'] = str(path.parent) + os.pathsep + old
        self.addCleanup(os.environ.__setitem__, 'PATH', old)

    def test_the_hook_scans_the_staged_text_not_the_worktree(self):
        self.fake('npm', {'vulnerabilities': {}}, 0)
        probe = self.root / 'probe.js'
        safe, unsafe = 'JSON.parse(userInput);\n', 'eval(userInput);\n'
        probe.write_text(safe)
        self.cmd(['git', 'add', 'probe.js'])
        probe.write_text(unsafe)
        gate.staged()
        self.cmd(['git', 'add', 'probe.js'])
        probe.write_text(safe)
        with self.assertRaises(RuntimeError):
            gate.staged()

    def test_only_a_reviewed_and_unchanged_finding_passes_the_audit(self):
        finding = {'severity': 'high', 'nodes': ['node_modules/probe-dep'], 'via': []}
        found = {'vulnerabilities': {'probe-dep': finding}}
        reviewed = {'packages': {'node_modules/probe-dep': {'version': '1.0.0'}}}
        changed = {'packages': {'node_modules/probe-dep': {'version': '1.0.1'}}}
        entry = {'package': 'probe-dep', 'sha256': gate.audit_key('probe-dep', finding, reviewed), 'expires': '2099-01-01',
                 'reason': 'probe', 'tracking': 'probe'}
        for answer, status, lock, accepted, passes in (
                ({'vulnerabilities': {}}, 0, reviewed, [], True),
                (found, 1, reviewed, [entry], True),
                (found, 1, reviewed, [], False),
                (found, 1, changed, [entry], False),
                (found, 1, reviewed, [dict(entry, expires='2000-01-01')], False),
                ({'error': {'code': 'ENETUNREACH'}}, 1, reviewed, [], False)):
            with self.subTest(answer=answer, lock=lock, accepted=accepted):
                (self.root / 'package-lock.json').write_text(json.dumps(lock))
                self.fake('npm', answer, status)
                if passes:
                    gate.audit(self.root, {'audit': accepted})
                else:
                    with self.assertRaises(RuntimeError):
                        gate.audit(self.root, {'audit': accepted})

    def test_an_exception_that_matches_nothing_is_named_without_blocking(self):
        entry = {'expires': '2099-01-01', 'reason': 'probe', 'tracking': 'probe'}
        pins = [dict(entry, package='twice-dep', sha256=digest * 64) for digest in 'ab']
        code = [dict(entry, file='gone.js', rule='gone-rule', sha256='x', source_sha256='x', line=1, column=1)]
        finding = {'severity': 'high', 'nodes': [], 'via': []}
        pins.append(dict(entry, package='held-dep', sha256=gate.audit_key('held-dep', finding, {})))
        self.fake('npm', {'vulnerabilities': {'held-dep': finding}}, 1)
        self.fake('semgrep', {'results': [], 'errors': []}, 0)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate.audit(self.root, {'audit': pins})
            gate.semgrep(self.root, {'semgrep': code}, None)
        warnings = [line for line in out.getvalue().splitlines() if line.startswith('WARNING')]
        self.assertEqual(len(warnings), 3)
        for text, line in zip(('twice-dep (pin aaaaaaaaaaaa)', 'twice-dep (pin bbbbbbbbbbbb)', 'gone.js gone-rule'), warnings):
            self.assertIn(text, line)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            gate.semgrep(self.root, {'semgrep': code}, ['probe.js'])
        self.assertNotIn('WARNING', out.getvalue())

    def test_semgrep_parse_error_names_file_and_line_without_source(self):
        error = {'type': 'PartialParsing', 'path': 'src/a.ts', 'message': 'secret-looking source text',
                 'spans': [{'start': {'line': 7, 'col': 3}}]}
        self.fake('semgrep', {'results': [], 'errors': [error]}, 2)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(RuntimeError):
            gate.semgrep(self.root, {'semgrep': []}, None)
        self.assertIn('Semgrep error: PartialParsing src/a.ts:7', out.getvalue())
        self.assertNotIn('secret-looking', out.getvalue())

    def test_rules_reject_security_sinks(self):
        js = self.root / 'probe.js'
        js.write_text('import {exec} from "child_process";\nconst req = getRequest();\nexec(req.body);\nnew Function(userInput);\nspawn("tool", [], {shell:true});\nconst options = {rejectUnauthorized:false};\nprocess.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";\ncrypto.createHash("md5");\nexecFileSync("/usr/bin/security", ["add-generic-password", "-w", secret]);\n')
        py = self.root / 'probe.py'
        py.write_text('import subprocess, requests, pickle, yaml, hashlib\neval(userInput)\nsubprocess.run(cmd, shell=True)\nrequests.get(url, verify=False)\npickle.loads(data)\nyaml.load(data)\nhashlib.md5(data)\n')
        r = subprocess.run(['semgrep','scan','--config','.security/semgrep.yml','--error','--strict','--metrics','off','--disable-version-check','--json','probe.js','probe.py'],cwd=self.root,capture_output=True,text=True)
        self.assertEqual(r.returncode, 1)
        data = json.loads(r.stdout)
        self.assertFalse(data.get('errors'))
        found = {x['check_id'].split('.')[-1] for x in data['results']}
        expected = {'javascript-secret-in-argv','javascript-dynamic-eval','javascript-shell-mode','javascript-disabled-tls','javascript-tls-env-bypass','javascript-weak-password-hash','javascript-command-injection','python-dynamic-eval','python-shell-mode','python-disabled-tls','python-unsafe-deserialization','python-unsafe-yaml','python-weak-password-hash'}
        self.assertEqual(found, expected)

    def test_invalid_rule_blocks(self):
        (self.root / '.security/semgrep.yml').write_text('invalid: true')
        (self.root / 'probe.js').write_text('const safe = 1;')
        with self.assertRaises(RuntimeError):
            gate.semgrep(self.root, {'semgrep': []}, ['probe.js'])


if __name__ == '__main__':
    unittest.main()
