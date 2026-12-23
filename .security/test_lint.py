#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SETUP = ['.security/lint.py', '.cursor/install-lint.sh', '.lint/ruff.toml', '.lint/eslint.config.mjs', '.lint/tsconfig.json',
         '.lint/reader.mjs', '.lint/package.json', '.lint/package-lock.json', 'pyrightconfig.json', 'package.json']
HELD = {
    'src/legacy.ts': 'export const legacy: number = "text";\n// an old note\nexport const kept = 1;\n',
    'src/reworded.ts': '// first wording\nexport const reworded = 1;\n',
    'tests/helper.ts': 'export const helper = 1;\n',
    '.security/old.py': 'import os\n\n\ndef ok():\n    return 1\n',
    '.githooks/old': '#!/bin/sh\n# an old shell note\necho ok\n',
}


class LintStep(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix='lint-probe-')
        cls.addClassCleanup(temp.cleanup)
        cls.dir = Path(temp.name)
        cls.git('init', '-q', '-b', 'main')
        cls.write({name: (ROOT / name).read_text() for name in SETUP})
        cls.write({'.gitignore': 'node_modules\n', **HELD})
        (cls.dir / 'node_modules').symlink_to(ROOT / 'node_modules')
        cls.commit({})
        code, out = cls.lint('baseline')
        if code:
            raise AssertionError(out)
        cls.base = cls.commit({})

    def setUp(self):
        self.git('checkout', '-q', '-f', '-B', 'change', self.base)

    @classmethod
    def git(cls, *args):
        return subprocess.run(['git', '-c', 'user.email=probe@users.noreply.github.com', '-c', 'user.name=Probe',
                               '-c', 'commit.gpgsign=false'] + list(args), cwd=cls.dir, check=True, capture_output=True, text=True).stdout.strip()

    @classmethod
    def write(cls, files):
        for name, text in files.items():
            path = cls.dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)

    @classmethod
    def commit(cls, files):
        cls.write(files)
        cls.git('add', '-A')
        cls.git('commit', '-q', '--no-verify', '--allow-empty', '-m', 'change')
        return cls.git('rev-parse', 'HEAD')

    @classmethod
    def lint(cls, mode):
        env = {k: v for k, v in os.environ.items() if not k.startswith('LOCAL_GATE_')}
        if mode == 'gate':
            env['LOCAL_GATE_BASE'] = cls.base
        result = subprocess.run([sys.executable, '.security/lint.py', mode], cwd=cls.dir, env=env, capture_output=True, text=True)
        return result.returncode, result.stdout + result.stderr

    def test_the_gate_names_every_kind_of_new_finding_and_leaves_out_what_the_baseline_holds(self):
        self.commit({
            'src/wrong.ts': 'export const wrong: number = "text";\n',
            'scripts/dup.js': 'export const settings = { mode: 1, mode: 2 };\n',
            'src/commented.ts': 'export const x = 1; // says what the code does\n',
            'src/reworded.ts': '// second wording\nexport const reworded = 1;\n',
            'src/off.ts': '// @ts-ignore\nexport const bad: number = "text";\n',
            'src/uses.ts': "import { helper } from '../tests/helper.js';\nexport const v = helper;\n",
            '.security/broken.py': 'import os\nos.nope(1)\nprint(missing_name)\n',
            '.security/commented.py': 'VALUE = 1  # says what the code does\n',
            '.security/doc.py': 'def f():\n    """Explains f."""\n    return 1\n',
            '.githooks/commented': '#!/bin/sh\n# says what the code does\necho ok\n',
        })
        code, out = self.lint('gate')
        self.assertEqual(code, 1, out)
        for finding in ('tsc TS2322 src/wrong.ts:1', 'eslint no-dupe-keys scripts/dup.js:1',
                        'comments no-comment src/commented.ts:1', 'comments no-comment src/reworded.ts:1',
                        'suppress inline-suppression src/off.ts:1', 'imports no-test-or-fixture-import src/uses.ts:1',
                        'pyright reportAttributeAccessIssue:module .security/broken.py:2', 'ruff F821 .security/broken.py:3',
                        'comments no-comment .security/commented.py:1', 'comments no-docstring .security/doc.py:2',
                        'comments no-comment .githooks/commented:2'):
            self.assertIn('lint BLOCKED: ' + finding, out)
        for held in ('legacy.ts', '.security/old.py', '.githooks/old'):
            self.assertNotIn(held, out)

    def test_moved_findings_allowed_comments_and_text_that_only_looks_like_one_pass(self):
        self.commit({
            'src/legacy.ts': '\n\nexport const legacy: number = "text";\n// an old note\nexport const kept = 1;\n',
            '.githooks/old': '#!/bin/sh\n\n# an old shell note\necho ok\n',
            'src/license.ts': '/* SPDX-License-Identifier: MIT */\nexport const l = 1;\n',
            'src/upstream.ts': '// https://github.com/microsoft/TypeScript/issues/12345\nexport const u = 1;\n',
            'bin/tool': '#!/usr/bin/env python3\nprint(1)\n',
            'src/strings.ts': 'export const url = "http://example.com//path";\nexport const pattern = /a\\/\\/b|\\/\\*x/;\n'
                              'export const note = `// inside a template ${url} /* not a comment */`;\nexport const hash = "#!/bin/sh";\n',
            '.security/strings.py': 'TEXT = "# not a comment"\nOTHER = """\n# inside\n"""\n',
        })
        code, out = self.lint('gate')
        self.assertEqual(code, 0, out)

    def test_a_grown_baseline_and_an_unreviewed_rule_change_are_refused(self):
        baseline = json.loads((self.dir / '.lint/baseline.json').read_text())
        baseline['findings'][0]['count'] += 1
        self.commit({'.lint/baseline.json': json.dumps(baseline), '.lint/ruff.toml': (ROOT / '.lint/ruff.toml').read_text() + '\n# widened\n'})
        code, out = self.lint('gate')
        self.assertEqual(code, 1, out)
        self.assertIn('the baseline grew', out)
        self.assertIn('lint-policy-review', out)

    def test_the_commit_hook_blocks_new_staged_findings_and_passes_a_held_one(self):
        self.write({'src/legacy.ts': '\n' + HELD['src/legacy.ts']})
        self.git('add', '-A')
        code, out = self.lint('staged')
        self.assertEqual(code, 0, out)
        self.write({'src/commented.ts': 'export const x = 1; // says what the code does\n', 'scripts/dup.js': 'export const settings = { mode: 1, mode: 2 };\n',
                    'src/broken.ts': 'export const = ;\n'})
        self.git('add', '-A')
        code, out = self.lint('staged')
        self.assertEqual(code, 1, out)
        self.assertIn('comments no-comment src/commented.ts:1', out)
        self.assertIn('eslint no-dupe-keys scripts/dup.js:1', out)
        self.assertIn('comments unreadable-javascript src/broken.ts', out)

    def test_missing_dependencies_block_instead_of_passing_unread(self):
        modules = self.dir / 'node_modules'
        modules.unlink()
        self.addCleanup(modules.symlink_to, ROOT / 'node_modules')
        code, out = self.lint('gate')
        self.assertEqual(code, 1, out)
        self.assertIn('npm ci', out)


if __name__ == '__main__':
    unittest.main()
