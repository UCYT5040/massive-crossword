import {
	getChunkKey,
	getChunkPath,
	getPreviewPath,
	parseChunkPreview,
	type ChunkFull,
	type ChunkPreview
} from '#lib/chunk.ts';
import type { Header } from './header';

const FULL_CHUNK_PADDING = 1; // Number of chunks to load around the camera view for preview data

/**
 * Gets the preview data for a given camera position and size.
 * @param cameraX Camera x position (in chunks, accepts decimal values)
 * @param cameraY Camera y position (in chunks, accepts decimal values)
 * @param cameraWidth Camera width (in chunks, accepts decimal values)
 * @param cameraHeight Camera height (in chunks, accepts decimal values)
 * @param alreadyHaveChunks An array of chunk keys that the client already has, to avoid reloading them
 */
export async function getFullChunks(
	fetch: typeof window.fetch,
	cameraX: number,
	cameraY: number,
	cameraWidth: number,
	cameraHeight: number,
	alreadyHaveChunks: string[] = []
): Promise<ChunkFull[]> {
	const startX = Math.floor(cameraX) - FULL_CHUNK_PADDING;
	const endX = Math.ceil(cameraX + cameraWidth) + FULL_CHUNK_PADDING;
	const startY = Math.floor(cameraY) - FULL_CHUNK_PADDING;
	const endY = Math.ceil(cameraY + cameraHeight) + FULL_CHUNK_PADDING;

	const chunkPromises: Promise<ChunkFull | null>[] = [];

	for (let x = startX; x <= endX; x++) {
		for (let y = startY; y <= endY; y++) {
			if (alreadyHaveChunks.includes(getChunkKey(x, y))) {
				continue; // Skip chunks that the client already has
			}
			chunkPromises.push(
				fetch(getChunkPath(x, y)).then(async (response) => {
					if (!response.ok) {
						return null;
					}

					const chunk = await response.text();

					const [header, preview, ...rows] = chunk.split('\n');

					const headerData = JSON.parse(header) as Header;

					return {
						header: headerData,
						rows,
                        key: getChunkKey(x, y),
					};
				})
			);
		}
	}

	const chunks = (await Promise.all(chunkPromises)).filter((chunk): chunk is ChunkFull => !!chunk);
	return chunks;
}

const PREVIEW_CHUNK_PADDING = 2; // Number of chunks to load around the camera view for preview data

/**
 * Loads zoomed-out preview data for the camera.
 * Each preview is a static file, same as a full chunk, so this works on hosts
 * that serve `static/` from a CDN and do not expose it to the server runtime.
 * @param alreadyHaveChunks Chunk keys the client already has
 */
export async function getPreviews(
	fetch: typeof window.fetch,
	cameraX: number,
	cameraY: number,
	cameraWidth: number,
	cameraHeight: number,
	alreadyHaveChunks: string[] = []
): Promise<ChunkPreview[]> {
	const startX = Math.floor(cameraX) - PREVIEW_CHUNK_PADDING;
	const endX = Math.ceil(cameraX + cameraWidth) + PREVIEW_CHUNK_PADDING;
	const startY = Math.floor(cameraY) - PREVIEW_CHUNK_PADDING;
	const endY = Math.ceil(cameraY + cameraHeight) + PREVIEW_CHUNK_PADDING;

	const previewPromises: Promise<ChunkPreview | null>[] = [];

	for (let x = startX; x <= endX; x++) {
		for (let y = startY; y <= endY; y++) {
			const key = getChunkKey(x, y);
			if (alreadyHaveChunks.includes(key)) {
				continue;
			}

			previewPromises.push(
				fetch(getPreviewPath(x, y)).then(async (response) => {
					if (!response.ok) {
						return null;
					}

					return parseChunkPreview(await response.text(), key);
				})
			);
		}
	}

	const previews = (await Promise.all(previewPromises)).filter(
		(preview): preview is ChunkPreview => !!preview
	);
	return previews;
}
