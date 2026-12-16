import test from 'tape';
import { execFileSync, spawnSync } from 'child_process';
import {
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRequire } from 'module';
import { run } from '../src/run.mjs';
import * as esm from 'auto-changelog';

// CommonJS consumers must still be able to `require` the package
const require = createRequire(import.meta.url);
const { version } = require('../package.json');
const api = require('auto-changelog');

test('package entry point: exports `run`, without running the CLI', (t) => {
	t.deepEqual(Object.keys(api), ['run'], 'exports only `run`');
	t.equal(api.run, run, '`run` is the same function `./src/run` exports');
	t.end();
});

test('package entry point: can be imported', (t) => {
	t.deepEqual(Object.keys(esm), ['run'], 'exports only `run`');
	t.equal(esm.run, run, '`run` is the same function `./src/run` exports');
	t.end();
});

test('bin: runs the CLI', (t) => {
	const output = execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'auto-changelog.mjs'), '--version'], { encoding: 'utf8' });
	t.equal(output.trim(), `v${version}`);
	t.end();
});

function runBinInRepo(t, files, args) {
	const repo = mkdtempSync(join(tmpdir(), 'auto-changelog-'));
	t.teardown(() => rmSync(repo, { recursive: true, force: true }));
	execFileSync('git', ['init', '-q'], { cwd: repo });
	execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/repo.git'], { cwd: repo });
	for (const [name, contents] of Object.entries(files)) {
		writeFileSync(join(repo, name), contents);
	}
	return spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'auto-changelog.mjs'), ...args], { cwd: repo, encoding: 'utf8' });
}

test('bin: reports a failure as its message, without a stack trace', (t) => {
	const { status, stdout, stderr } = runBinInRepo(t, { '.auto-changelog': JSON.stringify({ unsafeConfig: true }) }, []);
	t.equal(status, 1, 'exits with a failure');
	t.equal(stdout, '', 'writes nothing to stdout');
	t.equal(stderr, '\n\nTypeError: .auto-changelog sets `unsafeConfig`, which only apply on the command line\n', 'prints only the error');
	t.end();
});

test('bin: also reports each cause of a failure', (t) => {
	const { status, stderr } = runBinInRepo(t, { 'setup.cjs': 'throw new Error(\'outer\', { cause: new TypeError(\'inner\', { cause: { code: 42 } }) });' }, ['--handlebars-setup', 'setup.cjs', '--stdout']);
	t.equal(status, 1, 'exits with a failure');
	t.equal(stderr, '\n\nError: outer\ncaused by: TypeError: inner\ncaused by: { code: 42 }\n', 'prints each cause, and a cause that is not an error as-is');
	t.end();
});

test('package exports: only the entry point and package.json', (t) => {
	t.equal(require.resolve('auto-changelog/package.json'), join(import.meta.dirname, '..', 'package.json'), 'package.json');
	for (const specifier of ['auto-changelog/src', 'auto-changelog/src/run', 'auto-changelog/src/utils.mjs', 'auto-changelog/package']) {
		t.throws(() => require.resolve(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, `${specifier} is not exported`);
	}
	t.end();
});
