import test from 'tape';
import { join } from 'path';
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { readFile } from '../src/utils.mjs';
import remotes from './data/remotes.mjs';
import releases from './data/releases.mjs';
import { tags, commitsMap } from './data/commits-map.mjs';
import { run } from '../src/run.mjs';
import { parseReleases } from '../src/releases.mjs';
import { fetchTags } from '../src/tags.mjs';
import getOptions from '../src/options.mjs';
import { captureStderr } from './utils/stderr.mjs';
import noRemote from './data/commits-no-remote.mjs';

import pkg from '../package.json' with { type: 'json' };

const { version } = pkg;

const deps = {
	fileExists: () => false,
	readJson: () => null,
	fetchRemote: () => remotes.github,
	fetchTags: () => Promise.resolve(tags),
	parseReleases: () => Promise.resolve(releases),
	writeFile() {},
};

test('getOptions: parses commit limit correctly', async (t) => {
	const options = await getOptions(['', '', '--commit-limit', '10']);
	t.equal(options.commitLimit, 10);
});

// `help()` reports `--help`/`--version` through `console.log`, which is also how tape emits TAP,
// so the capture has to be restored before any assertion or its result line is swallowed.
function captureLog(t) {
	const capture = t.capture(console, 'log');
	return () => {
		capture.restore?.();
		return capture().map((call) => call.args.join(' '));
	};
}

async function rejectedWith(t, args) {
	const { exitCode } = process;
	const errors = t.capture(console, 'error');
	const logs = captureLog(t);
	const options = await getOptions(['', '', ...args], deps);
	logs();
	errors.restore?.();
	const failedWith = process.exitCode;
	process.exitCode = exitCode;
	t.equal(options, null, 'returns null so the caller stops');
	t.equal(failedWith, 1, 'sets a failing exit code');
	return errors().map((call) => call.args.join(' ')).join('\n');
}

test('getOptions: --commit-limit and --backfill-limit take only an integer', async (t) => {
	t.match(await rejectedWith(t, ['--commit-limit', 'false']), /Invalid integer value for option "commit-limit"/);
	t.match(await rejectedWith(t, ['--backfill-limit', 'false']), /Invalid integer value for option "backfill-limit"/);
	t.match(await rejectedWith(t, ['--commit-limit', '1.5']), /Invalid integer value for option "commit-limit"/);
});

test('getOptions: --commit-limit and --backfill-limit reject an empty value', async (t) => {
	t.match(await rejectedWith(t, ['--commit-limit=']), /Invalid integer value for option "commit-limit"/);
	t.match(await rejectedWith(t, ['--backfill-limit', ' ']), /Invalid integer value for option "backfill-limit"/);
});

test('getOptions: parses --issue-url correctly when given --issue-url', async (t) => {
	const options = await getOptions(['', '', '--issue-url', 'https://test.issue.local/issues/{id}']);
	t.equal(options.issueUrl, 'https://test.issue.local/issues/{id}');
});

test('getOptions: -i is not a short flag for --issue-url', async (t) => {
	t.match(await rejectedWith(t, ['-i', 'https://test.issue.local/issues/{id}']), /Unknown option '-i'/);
});

test('getOptions: -v is not a short flag for --latest-version', async (t) => {
	t.match(await rejectedWith(t, ['-v', '1.2.3']), /Unknown option '-v'/);
});

test('getOptions: --package takes no value', async (t) => {
	t.match(await rejectedWith(t, ['-p', '9.9.9']), /Unexpected argument '9.9.9'/);
	t.match(await rejectedWith(t, ['--package=package.json']), /Option '-p, --package' does not take an argument/);

	const options = await getOptions(['', '', '-pu'], {
		...deps,
		fileExists: () => true,
		readJson: (file) => (file === 'package.json' ? { version: '2.0.0' } : null),
	});
	t.equal(options.latestVersion, '2.0.0', '-p in a short cluster reads package.json');
	t.equal(options.unreleased, true, 'the rest of the cluster is its own flags');
});

test('getOptions: --package-file uses the version from that file', async (t) => {
	const options = await getOptions(['', '', '--package-file', 'test.json'], {
		...deps,
		fileExists: (file) => file === 'test.json',
		readJson: (file) => (file === 'test.json' ? { version: '3.1.4' } : null),
	});
	t.equal(options.latestVersion, '3.1.4');
});

test('getOptions: rejects a file path in the `package` config option', async (t) => {
	try {
		await getOptions(['', ''], {
			...deps,
			readJson: (file) => (file === 'package.json' ? { 'auto-changelog': { package: 'test.json' } } : null),
		});
		t.fail('should throw');
	} catch (error) {
		t.equal(error.name, 'TypeError');
		t.match(error.message, /use `packageFile`/);
	}
});

test('getOptions: autodetects a monorepo via repository.directory and derives the tag prefix', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: false } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.tagPrefix, 'my-package@');
	t.equal(options.stripTagPrefix, true);
});

async function optionsInTempDir({
	gitRoot,
	workspacesRoot,
	cwd,
}) {
	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	function readJson(file) {
		if (file === 'package.json') { return { name: 'my-package', 'auto-changelog': { autodetectMonorepoDisabled: false } }; }
		if (file === join(tmp, workspacesRoot, 'package.json')) { return { workspaces: ['packages/*'] }; }
		return null;
	}
	try {
		if (gitRoot) {
			mkdirSync(join(tmp, gitRoot), { recursive: true });
			execFileSync('git', ['init', '-q'], { cwd: join(tmp, gitRoot) });
		}
		mkdirSync(join(tmp, cwd), { recursive: true });
		process.chdir(join(tmp, cwd));
		return await getOptions(['', ''], { readJson, fetchRemote: deps.fetchRemote });
	} finally {
		process.chdir(original);
		rmSync(tmp, { recursive: true, force: true });
	}
}

test('getOptions: autodetects a monorepo via an ancestor workspaces field', async (t) => {
	const options = await optionsInTempDir({ gitRoot: 'repo', workspacesRoot: 'repo', cwd: 'repo/packages/my-package' });
	t.equal(options.tagPrefix, 'my-package@');
	t.equal(options.stripTagPrefix, true);
});

test('getOptions: does not autodetect a monorepo via a workspaces field outside the git repository', async (t) => {
	const options = await optionsInTempDir({ gitRoot: 'outer/solo', workspacesRoot: 'outer', cwd: 'outer/solo' });
	t.equal(options.tagPrefix, '');
	t.notOk(options.stripTagPrefix);
});

test('getOptions: outside a git repository, autodetects a monorepo via any ancestor workspaces field', async (t) => {
	const options = await optionsInTempDir({ gitRoot: null, workspacesRoot: '', cwd: 'packages/my-package' });
	t.equal(options.tagPrefix, 'my-package@');
	t.equal(options.stripTagPrefix, true);
});

test('getOptions: does not override an explicitly configured tag prefix', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: false, tagPrefix: 'custom/' } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.tagPrefix, 'custom/');
	t.equal(options.stripTagPrefix, true);
});

test('getOptions: does not autodetect when the package is not in a monorepo', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', 'auto-changelog': { autodetectMonorepoDisabled: false } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.tagPrefix, '');
	t.notOk(options.stripTagPrefix);
});

test('getOptions: autodetects a monorepo by default', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.autodetectMonorepoDisabled, false);
	t.equal(options.tagPrefix, 'my-package@');
	t.equal(options.stripTagPrefix, true);
});

test('getOptions: in-repo config can disable monorepo autodetection', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: true } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.autodetectMonorepoDisabled, true);
	t.equal(options.tagPrefix, '');
	t.notOk(options.stripTagPrefix);
});

test('getOptions: stripTagPrefix in config keeps the prefix in a detected monorepo', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { stripTagPrefix: false } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.tagPrefix, 'my-package@', 'still derives the prefix');
	t.equal(options.stripTagPrefix, false);
});

test('getOptions: --no-strip-tag-prefix keeps the prefix in a detected monorepo', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' } }
			: null;
	}
	const options = await getOptions(['', '', '--no-strip-tag-prefix'], { readJson });
	t.equal(options.tagPrefix, 'my-package@', 'still derives the prefix');
	t.equal(options.stripTagPrefix, false);
});

test('getOptions: --strip-tag-prefix strips an explicit prefix outside a monorepo', async (t) => {
	const options = await getOptions(['', '', '--strip-tag-prefix', '--tag-prefix', 'my-package@'], deps);
	t.equal(options.tagPrefix, 'my-package@');
	t.equal(options.stripTagPrefix, true);
});

test('getOptions: --no-autodetect-monorepo-disabled enables autodetection', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' } }
			: null;
	}
	const options = await getOptions(['', '', '--no-autodetect-monorepo-disabled'], { readJson });
	t.equal(options.autodetectMonorepoDisabled, false);
	t.equal(options.tagPrefix, 'my-package@');
	t.ok(options.stripTagPrefix);
});

test('getOptions: --autodetect-monorepo-disabled still disables autodetection', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: false } }
			: null;
	}
	const options = await getOptions(['', '', '--autodetect-monorepo-disabled'], { readJson });
	t.equal(options.autodetectMonorepoDisabled, true);
	t.equal(options.tagPrefix, '');
	t.notOk(options.stripTagPrefix);
});

test('getOptions: --release-limit takes a positive integer', async (t) => {
	t.equal((await getOptions(['', ''], deps)).releaseLimit, undefined, 'no limit by default');
	t.equal((await getOptions(['', '', '--release-limit', '5'], deps)).releaseLimit, 5);
	t.match(await rejectedWith(t, ['--release-limit', 'five']), /Invalid integer value for option "release-limit"/, 'not an integer');

	async function rejects(args, overrides, pattern, message) {
		try {
			await getOptions(['', '', ...args], { ...deps, ...overrides });
			t.fail(`${message}: should throw`);
		} catch (error) {
			t.match(error.message, pattern, message);
		}
	}
	await rejects(['--release-limit', '0'], {}, /`releaseLimit` must be a positive integer; got `0`/, 'zero');
	await rejects(['--release-limit=-1'], {}, /got `-1`/, 'negative');
	function readJson(file) {
		return file === 'package.json' ? { 'auto-changelog': { releaseLimit: '5' } } : null;
	}
	await rejects([], { readJson }, /got `5`/, 'a string from config');
});

test('getOptions: --verbose says which config was read', async (t) => {
	const quiet = await captureStderr(t, () => getOptions(['', ''], deps));
	t.deepEqual(quiet.lines, [], 'nothing without --verbose');

	const none = await captureStderr(t, () => getOptions(['', '', '--verbose'], deps));
	t.deepEqual(none.lines, ['config read from: none']);

	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	function readJson(file) {
		if (file === 'package.json') { return { 'auto-changelog': { verbose: true } }; }
		return file === '.auto-changelog' ? { extends: './base.json' } : null;
	}
	try {
		execFileSync('git', ['init', '-q'], { cwd: tmp });
		writeFileSync(join(tmp, 'base.json'), '{}');
		process.chdir(tmp);
		const all = await captureStderr(t, () => getOptions(['', ''], { ...deps, readJson }));
		t.deepEqual(all.lines, ['config read from: .auto-changelog, the package.json "auto-changelog" key, extended config ./base.json'], 'and in-repo config can turn it on');
	} finally {
		process.chdir(original);
		rmSync(tmp, { recursive: true, force: true });
	}
});

test('getOptions: --verbose says when it detected a monorepo package', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: false } }
			: null;
	}
	const { lines } = await captureStderr(t, () => getOptions(['', '', '--verbose'], { ...deps, readJson }));
	t.deepEqual(lines, [
		'config read from: the package.json "auto-changelog" key',
		'detected a monorepo package (tag prefix: "my-package@")',
	]);
});

test('getOptions: --rollup-prereleases-disabled takes no value, or a version', async (t) => {
	t.equal((await getOptions(['', ''], deps)).rollupPrereleasesDisabled, undefined, 'off by default');
	t.equal((await getOptions(['', '', '--rollup-prereleases-disabled'], deps)).rollupPrereleasesDisabled, true, 'no value');
	t.equal((await getOptions(['', '', '--rollup-prereleases-disabled', '--stdout'], deps)).rollupPrereleasesDisabled, true, 'followed by another option');
	t.equal((await getOptions(['', '', '--rollup-prereleases-disabled=2.0.0'], deps)).rollupPrereleasesDisabled, '2.0.0', 'a version');
	t.equal((await getOptions(['', '', '--rollup-prereleases-disabled', '2.0.0'], deps)).rollupPrereleasesDisabled, '2.0.0', 'a separate version');
});

test('getOptions: neither flag leaves in-repo config in charge', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { name: 'my-package', repository: { directory: 'packages/my-package' }, 'auto-changelog': { autodetectMonorepoDisabled: false } }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.autodetectMonorepoDisabled, false);
	t.equal(options.tagPrefix, 'my-package@');
});

test('run: generates a changelog', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-compact.md'));

	await run(['', ''], {
		...deps,
		writeFile(output, log) {
			t.equal(output, 'CHANGELOG.md');
			t.equal(log, expected);
		},
	});
});

// The real `parseReleases`, given each release's commits.
function releasesFrom(getCommits) {
	return (tagList, options, onParsed) => parseReleases(tagList, options, onParsed, {
		fetchCommits: (diff) => Promise.resolve(getCommits(diff)),
	});
}

// The real `fetchTags`, given what `git tag` lists, on a detached `HEAD`.
function tagsFrom(tagList) {
	const listed = tagList.map(({ tag, date }) => `${tag}---${date.slice(0, 10)}`).join('\n');
	return (options) => fetchTags(options, {
		cmd: (command) => (command.startsWith('git tag') ? Promise.resolve(listed) : Promise.reject(new Error('not a symbolic ref'))),
	});
}

// The same commits as `commitsMap`, parsed without a remote.
function commitsWithoutRemote(diff) {
	return commitsMap[diff].map(({ hash }) => noRemote.find((commit) => commit.hash === hash));
}

test('run: generates a changelog with no remote', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-compact-no-remote.md'));
	let written;
	await run(['', ''], {
		...deps,
		fetchRemote: () => remotes.null,
		fetchTags: tagsFrom(tags),
		parseReleases: releasesFrom(commitsWithoutRemote),
		writeFile(output, log) {
			written = log;
		},
	});
	t.equal(written, expected);
});

test('run: uses options from package.json', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-keepachangelog.md'));

	await run(['', ''], {
		...deps,
		fileExists: () => true,
		readJson: () => ({
			'auto-changelog': {
				template: 'keepachangelog',
			},
		}),
		writeFile(output, log) {
			t.equal(output, 'CHANGELOG.md');
			t.equal(log, expected);
		},
	});
});

async function runWritten(argv, overrides) {
	let written;
	await run(['', '', ...argv], {
		...deps,
		...overrides,
		writeFile(output, log) {
			written = log;
		},
	});
	return written;
}

test('run: uses version from package.json', async (t) => {
	const written = await runWritten(['--package'], {
		fileExists: (file) => file === 'package.json',
		readJson: (file) => (file === 'package.json' ? { version: '2.0.0' } : null),
		fetchTags: tagsFrom(tags),
		parseReleases: releasesFrom((diff) => commitsMap[diff]),
	});
	t.ok(written.includes('#### [v2.0.0](https://github.com/user/repo/compare/v1.0.0...v2.0.0)'));
});

test('run: uses version from custom package file', async (t) => {
	const written = await runWritten(['--package-file', 'test.json'], {
		fileExists: (file) => file === 'test.json',
		readJson: (file) => (file === 'test.json' ? { version: '2.0.0' } : null),
		fetchTags: tagsFrom(tags),
		parseReleases: releasesFrom((diff) => commitsMap[diff]),
	});
	t.ok(written.includes('#### [v2.0.0](https://github.com/user/repo/compare/v1.0.0...v2.0.0)'));
});

test('run: uses version from package.json with no prefix', async (t) => {
	const written = await runWritten(['--package'], {
		fileExists: (file) => file === 'package.json',
		readJson: (file) => (file === 'package.json' ? { version: '2.0.0' } : null),
		fetchTags: tagsFrom(tags.map((tag) => ({ ...tag, tag: tag.tag.replace('v', '') }))),
		parseReleases: releasesFrom(() => []),
	});
	t.ok(written.includes('#### [2.0.0](https://github.com/user/repo/compare/1.0.0...2.0.0)'));
	t.notOk(written.includes('v2.0.0'));
});

test('run: command line options override options from package.json', async (t) => {
	await run(['', '', '--output', 'should-be-this.md'], {
		...deps,
		fileExists: (path) => path === '.auto-changelog',
		readJson: () => ({
			'auto-changelog': {
				output: 'should-not-be-this.md',
			},
		}),
		writeFile(output, log) {
			t.equal(output, 'should-be-this.md');
		},
	});
});

test('run: uses options from .auto-changelog', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-keepachangelog.md'));

	await run(['', ''], {
		...deps,
		fileExists: (path) => path === '.auto-changelog',
		readJson(path) {
			return path === '.auto-changelog' ? { template: 'keepachangelog' } : null;
		},
		writeFile(output, log) {
			t.equal(log, expected);
		},
	});
});

test('run: command line options override options from .auto-changelog', async (t) => {
	await run(['', '', '--output', 'should-be-this.md'], {
		...deps,
		fileExists: (path) => path === '.auto-changelog',
		readJson(path) {
			return path === '.auto-changelog' ? { output: 'should-not-be-this.md' } : null;
		},
		writeFile(output, log) {
			t.equal(output, 'should-be-this.md');
		},
	});
});

function rejectsConfig(label, config, fromPackage = false) {
	test(`getOptions: refuses to run when in-repo config ${label}`, (t) => {
		const value = fromPackage ? { 'auto-changelog': config } : config;
		function readJson(file) {
			return (fromPackage ? file === 'package.json' : file === '.auto-changelog')
				? value
				: null;
		}
		return getOptions(['', ''], { readJson })
			.then(() => t.fail('should refuse to run'))
			.catch(() => t.pass('refused'));
	});
}

rejectsConfig('sets handlebarsSetup', { handlebarsSetup: 'evil.js' }, true);
rejectsConfig('sets plugins', { plugins: ['evil'] });
rejectsConfig('sets a URL template', { template: 'http://attacker.example/evil.hbs' });
rejectsConfig('sets an argument-injecting remote', { remote: 'origin --output=/tmp/pwned' });
rejectsConfig('sets a traversing output path', { output: '../../.git/hooks/pre-commit' });
rejectsConfig('sets an absolute output path', { output: '/tmp/pwned.md' });
rejectsConfig('sets an appendGitLog with --output', { appendGitLog: '--output=../pwned' });
rejectsConfig('sets an appendGitTag with --output', { appendGitTag: '--first-parent --output ../pwned' });

test('run: a failing git command is an error, and leaves the changelog alone', async (t) => {
	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	function git(...args) {
		execFileSync('git', args, { cwd: tmp });
	}
	git('init', '-q');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '-q', '--allow-empty', '-m', 'First commit');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'tag.gpgSign=false', 'tag', '-m', 'v1.0.0', 'v1.0.0');
	writeFileSync(join(tmp, 'CHANGELOG.md'), 'old content');
	try {
		process.chdir(tmp);
		await run(['', '', '--append-git-log=--no-such-flag'], { fetchRemote: deps.fetchRemote });
		t.fail('should reject');
	} catch (error) {
		t.match(error.message, /^`git log refs\/tags\/v1\.0\.0 .+--no-such-flag` failed: .*--no-such-flag/, 'with git\'s error');
	} finally {
		process.chdir(original);
	}
	t.equal(await readFile(join(tmp, 'CHANGELOG.md')), 'old content', 'the changelog is not overwritten');
	rmSync(tmp, { recursive: true, force: true });
});

test('run: a repository with no commits yet has no unreleased changes', async (t) => {
	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	execFileSync('git', ['init', '-q'], { cwd: tmp });
	const stdout = t.capture(process.stdout, 'write');
	try {
		process.chdir(tmp);
		await run(['', '', '--stdout', '-u', '--latest-version', '1.0.0'], { fetchRemote: deps.fetchRemote });
	} finally {
		process.chdir(original);
		rmSync(tmp, { recursive: true, force: true });
	}
	const output = stdout().map((call) => call.args[0]).join('');
	stdout.restore?.();
	t.match(output, /#### 1\.0\.0\n/, 'an empty section');
});

test('run: progress messages are only shown on a terminal, and the result always is', async (t) => {
	const { isTTY } = process.stderr;
	async function stderrOf(tty) {
		process.stderr.isTTY = tty;
		const { lines } = await captureStderr(t, () => run(['', ''], deps));
		return lines;
	}
	try {
		t.deepEqual(await stderrOf(false), ['1 kB written to CHANGELOG.md'], 'piped');
		const shown = await stderrOf(true);
		t.equal(shown[0], 'Fetching tags…', 'on a terminal, progress');
		t.equal(shown[shown.length - 1], '1 kB written to CHANGELOG.md', 'and the result');
	} finally {
		process.stderr.isTTY = isTTY;
	}
});

async function optionsInRepo(setup, args = []) {
	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	const repo = join(tmp, 'repo');
	const outside = join(tmp, 'outside');
	mkdirSync(repo);
	mkdirSync(outside);
	execFileSync('git', ['init', '-q'], { cwd: repo });
	writeFileSync(join(outside, 'secret.hbs'), 'secret');
	writeFileSync(join(outside, 'secret.json'), '{ "version": "9.9.9" }');
	setup({ repo, outside });
	try {
		process.chdir(repo);
		return { options: await getOptions(['', '', ...args], { fetchRemote: deps.fetchRemote }) };
	} catch (error) {
		return { error };
	} finally {
		process.chdir(original);
		rmSync(tmp, { recursive: true, force: true });
	}
}

function writeConfig(config) {
	return ({ repo }) => writeFileSync(join(repo, '.auto-changelog'), JSON.stringify(config));
}

test('getOptions: refuses in-repo files that resolve outside the repository', async (t) => {
	const refusals = [
		['a relative template', writeConfig({ template: '../outside/secret.hbs' }), /"template" \(\.\.\/outside\/secret\.hbs\)/],
		['a symlinked template', ({ repo, outside }) => {
			symlinkSync(join(outside, 'secret.hbs'), join(repo, 'notes.hbs'));
			writeConfig({ template: 'notes.hbs' })({ repo });
		}, /"template" \(notes\.hbs\)/],
		['a symlink named like a built-in template', ({ repo, outside }) => symlinkSync(join(outside, 'secret.hbs'), join(repo, 'compact')), /"template" \(compact\)/],
		['a packageFile', writeConfig({ packageFile: '../outside/secret.json' }), /"packageFile" \(\.\.\/outside\/secret\.json\)/],
		['a symlinked default output', ({ repo, outside }) => symlinkSync(join(outside, 'victim.md'), join(repo, 'CHANGELOG.md')), /"output" \(CHANGELOG\.md\)/],
		['an output in a symlinked directory', ({ repo, outside }) => {
			symlinkSync(outside, join(repo, 'docs'));
			writeConfig({ output: 'docs/CHANGELOG.md' })({ repo });
		}, /"output" \(docs\/CHANGELOG\.md\)/],
		['a symlinked config file', ({ repo, outside }) => symlinkSync(join(outside, 'secret.json'), join(repo, '.auto-changelog')), /"config" \(\.auto-changelog\)/],
		['a symlinked package.json', ({ repo, outside }) => symlinkSync(join(outside, 'secret.json'), join(repo, 'package.json')), /"package\.json" \(package\.json\)/],
		['a package.json that is not JSON, without showing it', ({ repo, outside }) => {
			writeFileSync(join(outside, 'token'), 'TOKEN=secret');
			symlinkSync(join(outside, 'token'), join(repo, 'package.json'));
		}, /"package\.json" \(package\.json\)/],
		['a dangling output symlink that goes back up through a symlinked directory', ({ repo, outside }) => {
			mkdirSync(join(outside, 'sub'));
			symlinkSync('../outside/sub', join(repo, 'dlink'));
			symlinkSync('dlink/../pwned.md', join(repo, 'CHANGELOG.md'));
		}, /"output" \(CHANGELOG\.md\)/],
		['a dangling output symlink in a symlinked directory', ({ repo }) => {
			mkdirSync(join(repo, 'real'));
			mkdirSync(join(repo, 'x'));
			symlinkSync('../real', join(repo, 'x', 'd'));
			symlinkSync('../../outside/pwned.md', join(repo, 'real', 'CHANGELOG.md'));
			writeConfig({ output: 'x/d/CHANGELOG.md' })({ repo });
		}, /"output" \(x\/d\/CHANGELOG\.md\)/],
		['a template that goes back up through a symlinked directory', ({ repo, outside }) => {
			mkdirSync(join(outside, 'sub'));
			symlinkSync('../outside/sub', join(repo, 'dlink'));
			writeConfig({ template: 'dlink/../secret.hbs' })({ repo });
		}, /"template" \(dlink\/\.\.\/secret\.hbs\)/],
		['a packageFile that goes back up through a symlinked directory', ({ repo, outside }) => {
			mkdirSync(join(outside, 'sub'));
			symlinkSync('../outside/sub', join(repo, 'dlink'));
			writeConfig({ packageFile: 'dlink/../secret.json' })({ repo });
		}, /"packageFile" \(dlink\/\.\.\/secret\.json\)/],
	];
	const loop = await optionsInRepo(({ repo }) => {
		symlinkSync(join(repo, 'b.md'), join(repo, 'a.md'));
		symlinkSync(join(repo, 'a.md'), join(repo, 'b.md'));
		writeConfig({ output: 'a.md' })({ repo });
	});
	t.equal(loop.error && loop.error.code, 'ELOOP', 'a symlink loop is an error');

	// One at a time, since each changes the working directory.
	const errors = await refusals.reduce(
		async (previous, [, setup]) => [...await previous, (await optionsInRepo(setup)).error],
		Promise.resolve([]),
	);
	refusals.forEach(([label, , pattern], i) => {
		const error = errors[i];
		t.match(error && error.message, /^Refusing to run: these files resolve outside the repository: /, label);
		t.match(error && error.message, pattern, `${label}: names it`);
	});
});

test('getOptions: an unsafe option\'s refusal names the config it came from', async (t) => {
	const fromEach = await optionsInRepo(({ repo }) => {
		writeFileSync(join(repo, 'package.json'), JSON.stringify({ 'auto-changelog': { handlebarsSetup: 'evil.js' } }));
		writeConfig({ plugins: ['evil'], remote: 'origin --evil' })({ repo });
	});
	t.match(fromEach.error && fromEach.error.message, /^Refusing to run: in-repo config sets unsafe options: "handlebarsSetup" loads code, in the package\.json "auto-changelog" key; "plugins" loads code, in \.auto-changelog; "remote" contains whitespace .+, in \.auto-changelog\./);

	const extended = await optionsInRepo(({ repo }) => {
		mkdirSync(join(repo, 'cfg'));
		writeFileSync(join(repo, 'cfg', 'shared.json'), JSON.stringify({ handlebarsSetup: 'evil.js' }));
	}, ['--extends', './cfg/shared.json']);
	t.match(extended.error && extended.error.message, /"handlebarsSetup" loads code, in the extended config \.\/cfg\/shared\.json\./, 'an extended config');
});

test('getOptions: in-repo files inside the repository, or given on the command line, are honored', async (t) => {
	const inside = await optionsInRepo(({ repo }) => {
		writeFileSync(join(repo, 'notes.hbs'), 'notes');
		symlinkSync(join(repo, 'notes.hbs'), join(repo, 'linked.hbs'));
		writeConfig({ template: 'linked.hbs', output: 'docs/CHANGELOG.md' })({ repo });
	});
	t.equal(inside.error, undefined, 'a symlink within the repository, and an output directory that does not exist yet');

	function symlinkedOutput({ repo, outside }) {
		symlinkSync(join(outside, 'victim.md'), join(repo, 'CHANGELOG.md'));
	}
	t.equal((await optionsInRepo(symlinkedOutput, ['--stdout'])).error, undefined, 'nothing is written with --stdout');
	t.equal((await optionsInRepo(symlinkedOutput, ['--output', 'CHANGELOG.md'])).error, undefined, '--output');
	t.equal((await optionsInRepo(symlinkedOutput, ['--unsafe-config'])).error, undefined, '--unsafe-config');

	const outsideTemplate = await optionsInRepo(() => {}, ['--template', '../outside/secret.hbs']);
	t.equal(outsideTemplate.error, undefined, '--template');
});

test('getOptions: keeps a non-URL template from in-repo config', async (t) => {
	function readJson(file) {
		return file === '.auto-changelog'
			? { template: 'keepachangelog' }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.template, 'keepachangelog');
});

test('getOptions: keeps a normal remote from in-repo config', async (t) => {
	function readJson(file) {
		return file === '.auto-changelog'
			? { remote: 'upstream' }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.remote, 'upstream');
});

test('getOptions: keeps an in-repo output path from in-repo config', async (t) => {
	function readJson(file) {
		return file === '.auto-changelog'
			? { output: 'docs/HISTORY.md' }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.output, 'docs/HISTORY.md');
});

test('getOptions: honors a safe appendGitLog and appendGitTag from in-repo config', async (t) => {
	function readJson(file) {
		return file === '.auto-changelog'
			? { appendGitLog: '--first-parent', appendGitTag: '--sort=-creatordate' }
			: null;
	}
	const options = await getOptions(['', ''], { readJson });
	t.equal(options.appendGitLog, '--first-parent');
	t.equal(options.appendGitTag, '--sort=-creatordate');
});

test('getOptions: honors handlebarsSetup from the command line', async (t) => {
	const options = await getOptions(['', '', '--handlebars-setup', 'setup.js']);
	t.equal(options.handlebarsSetup, 'setup.js');
});

test('getOptions: honors a URL template from the command line', async (t) => {
	const options = await getOptions(['', '', '--template', 'http://example.local/template.hbs']);
	t.equal(options.template, 'http://example.local/template.hbs');
});

test('getOptions: --unsafe-config honors unsafe options from in-repo config', async (t) => {
	function readJson(file) {
		return file === 'package.json'
			? { 'auto-changelog': { handlebarsSetup: 'setup.js', appendGitLog: '--output=anywhere' } }
			: null;
	}
	const options = await getOptions(['', '', '--unsafe-config'], { readJson });
	t.equal(options.handlebarsSetup, 'setup.js');
	t.equal(options.appendGitLog, '--output=anywhere');
});

test('getOptions: in-repo config can not set options that only apply on the command line', async (t) => {
	function inRepo(file, config) {
		return getOptions(['', ''], {
			...deps,
			readJson: (f) => (f === file ? config : null),
		}).then(() => null, (error) => error.message);
	}
	const messages = await Promise.all([
		inRepo('.auto-changelog', { unsafeConfig: true, handlebarsSetup: 'setup.js' }),
		inRepo('.auto-changelog', { unsafeConfig: false }),
		inRepo('.auto-changelog', { unsafeConfig: true, template: '../outside/x.hbs' }),
		inRepo('package.json', { 'auto-changelog': { unsafeConfig: true, handlebarsSetup: 'setup.js' } }),
		inRepo('package.json', { 'auto-changelog': { config: 'other', help: true, version: true } }),
		inRepo('package.json', { 'auto-changelog': 'a string' }),
		inRepo('package.json', { 'auto-changelog': ['an', 'array'] }),
		inRepo('.auto-changelog', 7),
		inRepo('.auto-changelog', true),
	]);
	t.deepEqual(messages, [
		'.auto-changelog sets `unsafeConfig`, which only apply on the command line',
		'.auto-changelog sets `unsafeConfig`, which only apply on the command line',
		'.auto-changelog sets `unsafeConfig`, which only apply on the command line',
		'the package.json "auto-changelog" key sets `unsafeConfig`, which only apply on the command line',
		'the package.json "auto-changelog" key sets `config`, `help`, `version`, which only apply on the command line',
		'the package.json "auto-changelog" key must be a JSON object',
		'the package.json "auto-changelog" key must be a JSON object',
		'.auto-changelog must be a JSON object',
		'.auto-changelog must be a JSON object',
	], 'each is an error, before any unsafe option or outside file is used');
});

async function withPlugins(fn) {
	const original = process.cwd();
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'auto-changelog-')));
	try {
		for (const name of ['foo', 'bar']) {
			const plugin = join(tmp, 'node_modules', `auto-changelog-${name}`);
			mkdirSync(plugin, { recursive: true });
			writeFileSync(join(plugin, 'index.js'), `module.exports = { name: '${name}' };`);
		}
		mkdirSync(join(tmp, 'packages', 'nested'), { recursive: true });
		process.chdir(join(tmp, 'packages', 'nested'));
		return await fn((argv) => getOptions(['', '', ...argv], deps));
	} finally {
		process.chdir(original);
		rmSync(tmp, { recursive: true, force: true });
	}
}

test('getOptions: honors plugins from the command line', async (t) => {
	await withPlugins(async (getPluginOptions) => {
		const options = await getPluginOptions(['--plugins', 'foo']);
		t.deepEqual(options.plugins, [{ name: 'foo' }]);
	});
});

test('getOptions: a missing plugin throws', async (t) => {
	await withPlugins(async (getPluginOptions) => {
		try {
			await getPluginOptions(['--plugins', 'missing']);
			t.fail('should throw');
		} catch (error) {
			t.equal(error.code, 'MODULE_NOT_FOUND');
		}
	});
});

test('getOptions: --plugins requires a plugin name', async (t) => {
	t.match(await rejectedWith(t, ['--plugins']), /Option '--plugins <value>' argument missing/);

	function readJson(file) {
		return file === 'package.json' ? { 'auto-changelog': { plugins: 'foo' } } : null;
	}
	try {
		await getOptions(['', '', '--unsafe-config'], { ...deps, readJson });
		t.fail('should throw');
	} catch (error) {
		t.equal(error.message, '`plugins` must be an array of plugin names; got `"foo"`', 'a config value that is not an array');
	}
});

test('run: supports unreleased option', async (t) => {
	const written = await runWritten(['--unreleased'], {
		fetchTags: tagsFrom(tags),
		parseReleases: releasesFrom((diff) => commitsMap[diff]),
	});
	t.ok(written.includes('#### [Unreleased](https://github.com/user/repo/compare/v1.0.0...HEAD)'));
	t.ok(written.includes('- Unreleased commit'));
});

test('run: lists breaking changes despite the commit limit', async (t) => {
	function addBreakingFlag(commit) {
		return (/Some breaking change/).test(commit.message) ? { ...commit, breaking: true } : commit;
	}
	const written = await runWritten(['--commit-limit', '0'], {
		parseReleases: releasesFrom((diff) => commitsMap[diff].map(addBreakingFlag)),
	});
	t.ok(written.includes('**Breaking change:** Some breaking change'));
});

test('run: supports releaseSummary option', async (t) => {
	const written = await runWritten(['--release-summary'], {
		parseReleases: releasesFrom((diff) => commitsMap[diff]),
	});
	t.ok(written.includes('This is my major release description.\n\n- And a bullet point'));
});

test('run: does not error when using latest version option', async (t) => {
	await run(['', '', '--latest-version', 'v3.0.0'], deps);
	t.pass('did not error');
});

test('run: writes to stdout, and no file, with the stdout option', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-compact.md'));
	let written = false;
	// tape writes its output to stdout too, so it is restored before asserting.
	const stdout = t.capture(process.stdout, 'write');
	try {
		await run(['', '', '--stdout'], {
			...deps,
			writeFile() {
				written = true;
			},
		});
	} finally {
		stdout.restore?.();
	}
	t.equal(stdout().map((call) => call.args[0]).join(''), expected);
	t.equal(written, false, 'no file');
});

const PREPEND_TOKEN = '<!-- auto-changelog-above -->';

test('run: replaces only what is above the prepend token in the output file', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-compact.md'));
	const { result: written, lines } = await captureStderr(t, () => runWritten([], {
		fileExists: (file) => file === 'CHANGELOG.md',
		readFile: () => Promise.resolve(`old changelog\n${PREPEND_TOKEN}\nkept`),
	}));
	t.equal(written, `${expected}\n${PREPEND_TOKEN}\nkept`);
	t.match(lines.join('\n'), /prepended to CHANGELOG\.md/);
});

test('run: --prepend keeps the whole output file below the changelog', async (t) => {
	const expected = await readFile(join(import.meta.dirname, 'data', 'template-compact.md'));
	const written = await captureStderr(t, () => runWritten(['--prepend'], {
		fileExists: (file) => file === 'CHANGELOG.md',
		readFile: () => Promise.resolve('older changelog\n'),
	}));
	t.equal(written.result, `${expected}\nolder changelog\n`);
});

test('run: throws an error when no package found', (t) => run(['', '', '--package'], deps)
	.then(() => t.fail('Should throw an error'))
	.catch(() => t.pass('threw')));

test('run: throws an error when no custom package found', (t) => run(['', '', '--package-file', 'does-not-exist.json'], deps)
	.then(() => t.fail('Should throw an error'))
	.catch(() => t.pass('threw')));

test('run: throws an error when no template found', (t) => run(['', '', '--template', 'not-found'], deps)
	.then(() => t.fail('Should throw an error'))
	.catch(() => t.pass('threw')));

test('getOptions: --help prints usage and parses no options', async (t) => {
	const { exitCode } = process;
	const logs = captureLog(t);
	const options = await getOptions(['', '', '--help'], deps);
	const printed = logs();
	process.exitCode = exitCode;
	t.equal(options, null, 'returns null so the caller stops');
	t.ok(printed.join('\n').includes('Usage: auto-changelog'), 'prints the usage text');
});

test('getOptions: the README usage matches --help', async (t) => {
	const { exitCode } = process;
	const logs = captureLog(t);
	await getOptions(['', '', '--help'], deps);
	const printed = logs();
	process.exitCode = exitCode;
	const readme = await readFile(join(import.meta.dirname, '..', 'README.md'));
	const { usage } = readme.match(/^```sh\n(?<usage>Usage: auto-changelog[\s\S]*?)\n```$/m).groups;
	t.equal(printed.join('\n').trimEnd(), usage);
});

test('getOptions: --version prints the v-prefixed version', async (t) => {
	const { exitCode } = process;
	const logs = captureLog(t);
	const options = await getOptions(['', '', '--version'], deps);
	const printed = logs();
	process.exitCode = exitCode;
	t.equal(options, null, 'returns null so the caller stops');
	t.deepEqual(printed, [`v${version}`], 'prints the version with a `v` prefix');
});

test('getOptions: rejects an unsupported --sort-commits', async (t) => {
	const { exitCode } = process;
	const errors = t.capture(console, 'error');
	const logs = captureLog(t);
	const options = await getOptions(['', '', '--sort-commits', 'nope'], deps);
	logs();
	errors.restore?.();
	const failedWith = process.exitCode;
	process.exitCode = exitCode;
	t.equal(options, null, 'returns null so the caller stops');
	t.equal(failedWith, 1, 'sets a failing exit code');
	t.deepEqual(errors().map((call) => call.args.join(' ')), ['Error: Invalid value for option "sort-commits"'], 'reports the invalid value');
});

test('getOptions: accepts every supported --sort-commits', async (t) => {
	const choices = ['relevance', 'date', 'date-desc', 'subject', 'subject-desc'];
	const options = await Promise.all(choices.map((sortCommits) => getOptions(['', '', '--sort-commits', sortCommits], deps)));
	t.deepEqual(options.map((o) => o.sortCommits), choices);
});

test('getOptions: rejects an unsupported sortCommits from config', async (t) => {
	function withConfig(sortCommits) {
		return getOptions(['', ''], {
			...deps,
			readJson: (file) => (file === 'package.json' ? { 'auto-changelog': { sortCommits } } : null),
		});
	}
	const cases = [['nope', '"nope"'], [null, 'null'], [['date'], '["date"]']];
	const messages = await Promise.all(cases.map(([sortCommits]) => withConfig(sortCommits).then(
		() => null,
		(error) => error.message,
	)));
	t.deepEqual(
		messages,
		cases.map(([, got]) => `\`sortCommits\` must be one of relevance, date, date-desc, subject, subject-desc; got \`${got}\``),
		'each unsupported value is an error',
	);
	t.equal((await withConfig('date')).sortCommits, 'date', 'a supported value from config is kept');
});

test('getOptions: --append-git-log and --append-git-tag take a dash-leading value attached with =', async (t) => {
	const options = await getOptions(['', '', '--append-git-log=--first-parent --no-merges', '--append-git-tag=--merged'], deps);
	t.equal(options.appendGitLog, '--first-parent --no-merges');
	t.equal(options.appendGitTag, '--merged');
});

test('getOptions: --append-git-log rejects a dash-leading value given separately', async (t) => {
	t.match(await rejectedWith(t, ['--append-git-log', '--first-parent']), /Option '--append-git-log' argument is ambiguous/);
});

test('getOptions: --append-git-tag rejects a dash-leading value given separately', async (t) => {
	t.match(await rejectedWith(t, ['--append-git-tag', '--merged']), /Option '--append-git-tag' argument is ambiguous/);
});

test('getOptions: honors repeated --plugins', async (t) => {
	await withPlugins(async (getPluginOptions) => {
		const options = await getPluginOptions(['--plugins', 'foo', '--plugins=bar']);
		t.deepEqual(options.plugins, [{ name: 'foo' }, { name: 'bar' }]);
	});
});

test('getOptions: --plugins takes one name per flag', async (t) => {
	t.match(await rejectedWith(t, ['--plugins', 'foo', 'bar']), /Unexpected argument 'bar'/);
});

test('getOptions: --no-commit-limit disables the commit limit', async (t) => {
	const options = await getOptions(['', '', '--no-commit-limit'], deps);
	t.equal(options.commitLimit, false);
	t.equal(options.backfillLimit, 3, 'leaves the backfill limit alone');
});

test('getOptions: --no-backfill-limit disables the backfill limit', async (t) => {
	const options = await getOptions(['', '', '--no-backfill-limit'], deps);
	t.equal(options.backfillLimit, false);
	t.equal(options.commitLimit, 3, 'leaves the commit limit alone');
});

test('getOptions: --commit-limit and --no-commit-limit are mutually exclusive', async (t) => {
	t.match(await rejectedWith(t, ['--commit-limit', '10', '--no-commit-limit']), /`--commit-limit` and `--no-commit-limit` are mutually exclusive/);
	t.match(await rejectedWith(t, ['--no-commit-limit', '-l', '10']), /`--commit-limit` and `--no-commit-limit` are mutually exclusive/);
});

test('getOptions: --backfill-limit and --no-backfill-limit are mutually exclusive', async (t) => {
	t.match(await rejectedWith(t, ['--no-backfill-limit', '--backfill-limit=1']), /`--backfill-limit` and `--no-backfill-limit` are mutually exclusive/);
});

test('getOptions: -h is not a short flag for --help', async (t) => {
	t.match(await rejectedWith(t, ['-h']), /Unknown option '-h'/);
});

test('getOptions: -V is not a short flag for --version', async (t) => {
	t.match(await rejectedWith(t, ['-V']), /Unknown option '-V'/);
});

test('run: does nothing when --help was handled', async (t) => {
	const { exitCode } = process;
	const logs = captureLog(t);
	function explode(name) {
		return () => t.fail(`${name} should not run`);
	}
	await run(['', '', '--help'], {
		...deps,
		fetchTags: explode('fetchTags'),
		parseReleases: explode('parseReleases'),
		writeFile: explode('writeFile'),
	});
	logs();
	process.exitCode = exitCode;
	t.pass('returned without fetching or writing anything');
});
