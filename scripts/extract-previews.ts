import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CHUNKS_DIR = 'static/chunks';
const PREVIEWS_DIR = 'static/previews';

/**
 * Reads the header and run-length preview from a chunk file.
 * Chunk files keep the full grid after those two lines; previews stop there.
 */
async function readPreviewSection(filePath: string): Promise<string> {
	const stream = createReadStream(filePath, { encoding: 'utf8' });
	let text = '';

	try {
		for await (const chunk of stream) {
			text += chunk;
			const firstNewline = text.indexOf('\n');
			if (firstNewline !== -1 && text.indexOf('\n', firstNewline + 1) !== -1) {
				break;
			}
		}
	} finally {
		stream.destroy();
	}

	const firstNewline = text.indexOf('\n');
	if (firstNewline === -1) {
		throw new Error(`Chunk file ${filePath} is missing a preview line`);
	}

	const secondNewline = text.indexOf('\n', firstNewline + 1);
	return secondNewline === -1 ? text : text.slice(0, secondNewline + 1);
}

/**
 * Writes one small static file per chunk containing only the header and preview.
 * Serverless hosts serve `static/` from a CDN and do not include it in the function filesystem.
 */
export async function extractPreviews(
	root = path.resolve(import.meta.dirname, '..')
): Promise<void> {
	const chunksDir = path.join(root, CHUNKS_DIR);
	const previewsDir = path.join(root, PREVIEWS_DIR);

	let names: string[];
	try {
		names = await readdir(chunksDir);
	} catch {
		return;
	}

	await mkdir(previewsDir, { recursive: true });

	await Promise.all(
		names.map(async (name) => {
			const source = path.join(chunksDir, name);
			const sourceStat = await stat(source);
			if (!sourceStat.isFile()) return;

			const dest = path.join(previewsDir, name);
			try {
				const destStat = await stat(dest);
				if (destStat.mtimeMs >= sourceStat.mtimeMs) return;
			} catch {
				// Preview file does not exist yet.
			}

			await writeFile(dest, await readPreviewSection(source));
		})
	);
}
