import { spawn } from 'child_process';

// Runs a command without a shell. Arguments are separated by whitespace, so none can contain any.
function cmd(string, onProgress) {
	const [command, ...args] = string.trim().split(/\s+/);
	return new Promise((resolve, reject) => {
		const child = spawn(command, args);
		let data = '';
		let errors = '';

		// Decode as a stream, so a character split across two chunks stays whole.
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');

		child.stdout.on('data', (chunk) => {
			data += chunk;
			if (onProgress) {
				onProgress(data.length);
			}
		});
		child.stderr.on('data', (chunk) => {
			errors += chunk;
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve(data);
			} else {
				reject(new Error(`\`${string.trim()}\` failed${errors.trim() ? `: ${errors.trim()}` : ` with exit code ${code}`}`));
			}
		});
	});
}

export default cmd;
