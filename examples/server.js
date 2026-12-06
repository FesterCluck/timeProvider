import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const root = join(import.meta.dirname, 'browser');
const port = Number(process.env.PORT) || 8080;

const contentTypes = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8'
};

createServer(async (request, response) => {
	const { pathname } = new URL(request.url, `http://localhost:${port}`);
	const file = join(root, normalize(decodeURIComponent(pathname === '/' ? '/index.html' : pathname)));

	if (!file.startsWith(root)) {
		response.writeHead(403).end('forbidden');
		return;
	}

	try {
		const body = await readFile(file);
		response.writeHead(200, {
			'content-type': contentTypes[extname(file)] ?? 'application/octet-stream',
			// The worker and modules are edited live during the demo.
			'cache-control': 'no-store'
		});
		response.end(body);
	} catch {
		response.writeHead(404).end('not found');
	}
}).listen(port, () => {
	console.log(`timeProvider example: http://localhost:${port}`);
});
