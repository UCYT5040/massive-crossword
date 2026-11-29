import { getChunkKey, getChunkPath, type ChunkPreview } from '#lib/chunk.ts';
import type { Header } from '#lib/header.ts';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const chunkCache: Record<string, { header: Header; preview: string }> = {};

export async function getChunk(
	chunkX: number,
	chunkY: number
): Promise<{
	header: Header;
	preview: string;
} | null> {
	const chunkKey = getChunkKey(chunkX, chunkY);
	if (chunkCache[chunkKey]) {
		return chunkCache[chunkKey];
	}
	const chunkPath = `./static/chunks/chunk_${chunkKey}`;
	const stream = createReadStream(chunkPath);

	const rl = createInterface({
		input: stream,
		crlfDelay: Infinity
	});

	const lines: string[] = [];

	try {
		for await (const line of rl) {
			lines.push(line);

			if (lines.length === 2) {
				break;
			}
		}
	} catch (err) {
		console.error(`Error reading chunk file at ${chunkPath}:`, err);
		return null;
	} finally {
		rl.close();
		stream.destroy();
	}

	const data = {
		header: JSON.parse(lines[0]) as Header,
		preview: lines[1]
	};
	chunkCache[chunkKey] = data;
	return data;
}

const PREVIEW_CHUNK_PADDING = 2; // Number of chunks to load around the camera view for preview data

/**
 * Gets the preview data for a given camera position and size.
 * @param cameraX Camera x position (in chunks, accepts decimal values)
 * @param cameraY Camera y position (in chunks, accepts decimal values)
 * @param cameraWidth Camera width (in chunks, accepts decimal values)
 * @param cameraHeight Camera height (in chunks, accepts decimal values)
 */
export async function getServerPreviewData(
	cameraX: number,
	cameraY: number,
	cameraWidth: number,
	cameraHeight: number
): Promise<ChunkPreview[]> {
	const startX = Math.floor(cameraX) - PREVIEW_CHUNK_PADDING;
	const endX = Math.ceil(cameraX + cameraWidth) + PREVIEW_CHUNK_PADDING;
	const startY = Math.floor(cameraY) - PREVIEW_CHUNK_PADDING;
	const endY = Math.ceil(cameraY + cameraHeight) + PREVIEW_CHUNK_PADDING;

	const chunkPromises: Promise<ChunkPreview | null>[] = [];

	for (let x = startX; x <= endX; x++) {
		for (let y = startY; y <= endY; y++) {
			chunkPromises.push(
				getChunk(x, y).then((chunk) => {
					if (!chunk) {
						return null;
					}
					return chunk;
				})
			);
		}
	}

	const chunks = (await Promise.all(chunkPromises)).filter(
		(chunk): chunk is { header: Header; preview: string } => !!chunk
	);
	return chunks;
}
