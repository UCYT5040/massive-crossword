import { getChunkKey } from './chunk.ts';

export type Direction = 'across' | 'down';

/** One placed word. Clues live in a separate file so panning does not download them. */
export interface WordEntry {
	number: number;
	direction: Direction;
	x: number;
	y: number;
	length: number;
	prevX: number;
	prevY: number;
	prevDirection: Direction;
	nextX: number;
	nextY: number;
	nextDirection: Direction;
}

type RawWord = [
	number,
	'a' | 'd',
	number,
	number,
	number,
	number,
	number,
	'a' | 'd',
	number,
	number,
	'a' | 'd'
];

const MIN_WORD_LENGTH = 3;

export function directionCode(direction: Direction): 'a' | 'd' {
	return direction === 'across' ? 'a' : 'd';
}

export function directionFromCode(code: string): Direction | null {
	if (code === 'a') return 'across';
	if (code === 'd') return 'down';
	return null;
}

export function clueKey(word: Pick<WordEntry, 'number' | 'direction'>): string {
	return `${word.number}${directionCode(word.direction)}`;
}

export function getWordPath(chunkX: number, chunkY: number): string {
	return `/words/chunk_${getChunkKey(chunkX, chunkY)}.json`;
}

export function getCluePath(chunkX: number, chunkY: number): string {
	return `/words/clues_${getChunkKey(chunkX, chunkY)}.json`;
}

export function cellKey(x: number, y: number): string {
	return `${x},${y}`;
}

function startKey(x: number, y: number, direction: Direction): string {
	return `${x},${y},${directionCode(direction)}`;
}

export function parseWordFile(text: string): WordEntry[] {
	const raw: unknown = JSON.parse(text);
	if (!Array.isArray(raw)) return [];

	const words: WordEntry[] = [];
	for (const item of raw) {
		if (!Array.isArray(item) || item.length !== 11) continue;
		const row = item as RawWord;
		const direction = directionFromCode(row[1]);
		const prevDirection = directionFromCode(row[7]);
		const nextDirection = directionFromCode(row[10]);
		if (!direction || !prevDirection || !nextDirection) continue;
		if (row[4] < MIN_WORD_LENGTH) continue;
		words.push({
			number: row[0],
			direction,
			x: row[2],
			y: row[3],
			length: row[4],
			prevX: row[5],
			prevY: row[6],
			prevDirection,
			nextX: row[8],
			nextY: row[9],
			nextDirection
		});
	}
	return words;
}

export function parseClueFile(text: string): Record<string, string> {
	const raw: unknown = JSON.parse(text);
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
	const clues: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === 'string') clues[key] = value;
	}
	return clues;
}

interface CellSlot {
	across?: WordEntry;
	down?: WordEntry;
}

/** Geometry for the chunks fetched so far. Clues are not stored here. */
export class WordIndex {
	private readonly loaded = new Set<string>();
	private readonly byStart = new Map<string, WordEntry>();
	private readonly byCell = new Map<string, CellSlot>();
	private readonly byClue = new Map<string, WordEntry>();

	hasChunk(key: string): boolean {
		return this.loaded.has(key);
	}

	loadedKeys(): string[] {
		return [...this.loaded];
	}

	add(chunkKey: string, words: WordEntry[]): void {
		if (this.loaded.has(chunkKey)) return;
		this.loaded.add(chunkKey);

		for (const word of words) {
			this.byStart.set(startKey(word.x, word.y, word.direction), word);
			this.byClue.set(clueKey(word), word);
			const stepX = word.direction === 'across' ? 1 : 0;
			const stepY = word.direction === 'down' ? 1 : 0;
			for (let i = 0; i < word.length; i++) {
				const key = cellKey(word.x + stepX * i, word.y + stepY * i);
				let slot = this.byCell.get(key);
				if (!slot) {
					slot = {};
					this.byCell.set(key, slot);
				}
				slot[word.direction] = word;
			}
		}
	}

	wordByClue(key: string): WordEntry | undefined {
		return this.byClue.get(key);
	}

	wordAt(x: number, y: number, direction: Direction): WordEntry | undefined {
		return this.byCell.get(cellKey(x, y))?.[direction];
	}

	wordsAt(x: number, y: number): CellSlot | undefined {
		return this.byCell.get(cellKey(x, y));
	}

	nearest(x: number, y: number): WordEntry | undefined {
		let best: WordEntry | undefined;
		let bestDistance = Infinity;
		for (const word of this.byStart.values()) {
			const distance = (word.x - x) ** 2 + (word.y - y) ** 2;
			if (distance < bestDistance) {
				best = word;
				bestDistance = distance;
			}
		}
		return best;
	}
}

/** Number order. Personalized mode uses this only when topic buckets are unavailable. */
export function standardStep(
	word: WordEntry,
	delta: -1 | 1
): Pick<WordEntry, 'x' | 'y' | 'direction'> {
	if (delta < 0) {
		return { x: word.prevX, y: word.prevY, direction: word.prevDirection };
	}
	return { x: word.nextX, y: word.nextY, direction: word.nextDirection };
}
