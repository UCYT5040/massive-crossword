import { type WalkMode } from './walk.ts';
import { cellKey, type Direction } from './words.ts';

export type CheckMode = 'word' | 'cell' | 'off';

const STORAGE_KEY = 'massive-crossword-progress';

export interface SavedProgress {
	v: 1;
	mode: CheckMode;
	/** How Next and Prev choose a word. Missing saves stay on standard. */
	walk: WalkMode;
	cursor: { x: number; y: number; direction: Direction } | null;
	view: { zoom: number; x: number; y: number };
	/** Clue keys, such as "165212a", for words that match the solution. */
	solved: string[];
	cells: [number, number, string][];
}

/**
 * A correct word is stored as an id, not its letters. The solution is already in
 * the grid, so those letters are filled back in when the chunk loads. Ids are
 * delta-compressed: each newly solved word adds a few bits, not a full answer.
 */
export function readProgress(): SavedProgress | null {
	if (typeof localStorage === 'undefined') return null;
	try {
		const text = localStorage.getItem(STORAGE_KEY);
		if (!text) return null;
		const data: unknown = JSON.parse(text);
		if (!data || typeof data !== 'object') return null;
		const record = data as Record<string, unknown>;
		if (record.v !== 1) return null;
		return {
			v: 1,
			mode: isMode(record.mode) ? record.mode : 'off',
			walk: isWalk(record.walk) ? record.walk : 'standard',
			cursor: parseCursor(record.cursor),
			view: parseView(record.view),
			solved: decodeSolved(record.solved),
			cells: parseCells(record.cells)
		};
	} catch {
		return null;
	}
}

export function writeProgress(progress: SavedProgress): void {
	if (typeof localStorage === 'undefined') return;
	try {
		localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify({
				v: 1,
				mode: progress.mode,
				walk: progress.walk,
				cursor: progress.cursor
					? [progress.cursor.x, progress.cursor.y, progress.cursor.direction === 'down' ? 'd' : 'a']
					: null,
				view: [progress.view.zoom, progress.view.x, progress.view.y],
				solved: encodeSolved(progress.solved),
				cells: progress.cells
			})
		);
	} catch {
		// A full localStorage quota should not interrupt play. The previous save stays.
	}
}

export function guessesFrom(cells: [number, number, string][]): Record<string, string> {
	const guesses: Record<string, string> = {};
	for (const [x, y, letter] of cells) guesses[cellKey(x, y)] = letter;
	return guesses;
}

function isMode(value: unknown): value is CheckMode {
	return value === 'word' || value === 'cell' || value === 'off';
}

function isWalk(value: unknown): value is WalkMode {
	return value === 'standard' || value === 'personalized';
}

function parseCursor(value: unknown): SavedProgress['cursor'] {
	if (!Array.isArray(value) || value.length !== 3) return null;
	const x: unknown = value[0];
	const y: unknown = value[1];
	const direction: unknown = value[2];
	if (
		typeof x !== 'number' ||
		typeof y !== 'number' ||
		!Number.isInteger(x) ||
		!Number.isInteger(y)
	) {
		return null;
	}
	if (direction !== 'a' && direction !== 'd') return null;
	return { x, y, direction: direction === 'd' ? 'down' : 'across' };
}

function parseView(value: unknown): SavedProgress['view'] {
	if (!Array.isArray(value) || value.length !== 3) return { zoom: 1, x: 0, y: 0 };
	const zoom: unknown = value[0];
	const x: unknown = value[1];
	const y: unknown = value[2];
	if (
		typeof zoom !== 'number' ||
		typeof x !== 'number' ||
		typeof y !== 'number' ||
		!Number.isFinite(zoom) ||
		!Number.isFinite(x) ||
		!Number.isFinite(y)
	) {
		return { zoom: 1, x: 0, y: 0 };
	}
	return { zoom, x, y };
}

function parseCells(value: unknown): [number, number, string][] {
	if (!Array.isArray(value)) return [];
	const cells: [number, number, string][] = [];
	for (const item of value) {
		if (!Array.isArray(item) || item.length !== 3) continue;
		const x: unknown = item[0];
		const y: unknown = item[1];
		const letter: unknown = item[2];
		if (
			typeof x !== 'number' ||
			typeof y !== 'number' ||
			!Number.isInteger(x) ||
			!Number.isInteger(y)
		) {
			continue;
		}
		if (typeof letter !== 'string' || !/^[A-Z]$/.test(letter)) continue;
		cells.push([x, y, letter]);
	}
	return cells;
}

export function encodeSolved(keys: string[]): string {
	const packed: number[] = [];
	for (const key of keys) {
		const match = /^(\d+)([ad])$/.exec(key);
		if (!match) continue;
		packed.push(Number(match[1]) * 2 + (match[2] === 'd' ? 1 : 0));
	}
	packed.sort((a, b) => a - b);

	const bytes: number[] = [];
	let previous = 0;
	for (const value of packed) {
		let delta = value - previous;
		previous = value;
		while (delta >= 128) {
			bytes.push((delta & 127) | 128);
			delta = Math.floor(delta / 128);
		}
		bytes.push(delta);
	}

	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function decodeSolved(value: unknown): string[] {
	if (typeof value !== 'string' || value.length === 0) return [];
	let binary: string;
	try {
		binary = atob(value);
	} catch {
		return [];
	}

	const keys: string[] = [];
	let current = 0;
	let shift = 0;
	let previous = 0;
	for (let i = 0; i < binary.length; i++) {
		const byte = binary.charCodeAt(i);
		current += (byte & 127) * 2 ** shift;
		if ((byte & 128) !== 0) {
			shift += 7;
			continue;
		}
		previous += current;
		const direction = previous % 2 === 1 ? 'd' : 'a';
		keys.push(`${Math.floor(previous / 2)}${direction}`);
		current = 0;
		shift = 0;
	}
	return keys;
}
