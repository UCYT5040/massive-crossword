import type { Chunk } from '#lib/chunk.ts';
import type { Header } from '#lib/header.ts';
import type { PageLoad } from './$types';

const MIN_CHUNK_X = -5;
const MAX_CHUNK_X = 5;
const MIN_CHUNK_Y = -5;
const MAX_CHUNK_Y = 5;

async function fetchChunk(
	fetch: typeof window.fetch, // technically wrong but it matches
	chunkX: number,
	chunkY: number
): Promise<Chunk> {
	const chunkXStr = chunkX.toString().replace('-', 'm');
	const chunkYStr = chunkY.toString().replace('-', 'm');
	const chunkPath = `/chunks/chunk_${chunkXStr}_${chunkYStr}`;
	const chunk = await fetch(chunkPath).then((res) => res.text());

	const [header, preview, ...rows] = chunk.split('\n');

	const headerData = JSON.parse(header) as Header;

	return {
		header: headerData,
		preview: preview,
		rows
	};
}

export const load: PageLoad = async ({ fetch }) => {
	const chunks = await Promise.all(
		Array.from({ length: MAX_CHUNK_X - MIN_CHUNK_X + 1 }, (_, x) => x + MIN_CHUNK_X).flatMap(
			(chunkX) =>
				Array.from({ length: MAX_CHUNK_Y - MIN_CHUNK_Y + 1 }, (_, y) => y + MIN_CHUNK_Y).map(
					(chunkY) => fetchChunk(fetch, chunkX, chunkY)
				)
		)
	);

	return { chunks };
};
