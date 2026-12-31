import type { Header } from './header';

export interface Chunk {
	header: Header;
	rows: string[];
	preview: string;
	key: string;
}

export type ChunkPreview = Omit<Chunk, 'rows'>;
export type ChunkFull = Omit<Chunk, 'preview'>;

export function chunkIndexForCoord(coord: number, chunkSize: number): number {
	const half = Math.floor(chunkSize / 2);
	return Math.floor((coord + half) / chunkSize);
}

export function getChunkKey(chunkX: number, chunkY: number): string {
	const chunkXStr = chunkX.toString().replace('-', 'm');
	const chunkYStr = chunkY.toString().replace('-', 'm');
	return `${chunkXStr}_${chunkYStr}`;
}

export function getChunkPath(chunkX: number, chunkY: number): string {
	return `/chunks/chunk_${getChunkKey(chunkX, chunkY)}`;
}

export function getPreviewPath(chunkX: number, chunkY: number): string {
	return `/previews/chunk_${getChunkKey(chunkX, chunkY)}`;
}

/** Parses a preview file: a header JSON line, then the run-length-encoded grid. */
export function parseChunkPreview(text: string, key: string): ChunkPreview {
	const newline = text.indexOf('\n');
	if (newline === -1) {
		throw new Error(`Preview ${key} is missing a header`);
	}

	const header = JSON.parse(text.slice(0, newline)) as Header;
	const nextNewline = text.indexOf('\n', newline + 1);
	const preview = text.slice(newline + 1, nextNewline === -1 ? undefined : nextNewline);

	return { header, preview, key };
}
