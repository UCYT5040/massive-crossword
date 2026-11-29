import type { Header } from './header';

export interface Chunk {
	header: Header;
	rows: string[];
	preview: string;
	key: string;
}

export type ChunkPreview = Omit<Chunk, 'rows'>;
export type ChunkFull = Omit<Chunk, 'preview'>;

export function getChunkKey(chunkX: number, chunkY: number): string {
	const chunkXStr = chunkX.toString().replace('-', 'm');
	const chunkYStr = chunkY.toString().replace('-', 'm');
	return `${chunkXStr}_${chunkYStr}`;
}

export function getChunkPath(chunkX: number, chunkY: number): string {
	return `/chunks/chunk_${getChunkKey(chunkX, chunkY)}`;
}
