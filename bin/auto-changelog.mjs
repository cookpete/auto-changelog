#!/usr/bin/env node

import { run } from '../src/run.mjs';

run(process.argv).catch((error) => {
	console.error('\n');
	// a cause often holds the actual reason, like the network error behind `fetch failed`
	let reason = error;
	let prefix = '';
	while (reason instanceof Error) {
		console.error(`${prefix}${reason}`);
		reason = reason.cause;
		prefix = 'caused by: ';
	}
	if (reason !== undefined) {
		console.error('%s%O', prefix, reason);
	}
	process.exit(1);
});
