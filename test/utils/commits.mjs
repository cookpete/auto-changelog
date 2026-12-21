import { randomBytes } from 'crypto';
import { parseCommit, MESSAGE_SEPARATOR } from '../../src/parse-commits.mjs';
import { getRemote } from '../../src/remote.mjs';

const DEFAULT_REMOTE = getRemote('https://github.com/user/repo');

// `options` holds the remote's URL builders as well as any parsing options, as `parseCommit` takes them.
function generateCommit(data, options = DEFAULT_REMOTE) {
	const {
		message,
		hash = randomBytes(20).toString('hex'),
		parents = [],
		date = '2000-01-01 00:00:00 +0000',
		...extra
	} = typeof data === 'string' ? { message: data } : data;
	const author = 'Example Author';
	const email = 'email@example.com';
	const string = `${[hash, ...parents].join(' ')}\n${date}\n${author}\n${email}\n${message}\n${MESSAGE_SEPARATOR}\n`;
	return {
		...parseCommit(string, options),
		...extra,
	};
}

function generateCommits(array, options) {
	return array.map((data) => generateCommit(data, options));
}

export {
	generateCommit,
	generateCommits,
};
