import type { Direction } from './words.ts';

export type WalkMode = 'standard' | 'personalized';

/** One committed word in this session's walk. */
export interface WalkStop {
	x: number;
	y: number;
	direction: Direction;
}

export interface WalkSession {
	index: number;
	words: WalkStop[];
}

const SESSION_KEY = 'massive-crossword-walk';

/**
 * The walk list lasts for this tab. A refresh keeps it. A new tab starts over.
 * The profile of what you know is stored with the rest of the progress, not here.
 */
export function readWalk(): WalkSession {
	if (typeof sessionStorage === 'undefined') return { index: 0, words: [] };
	try {
		const text = sessionStorage.getItem(SESSION_KEY);
		if (!text) return { index: 0, words: [] };
		const data: unknown = JSON.parse(text);
		if (!data || typeof data !== 'object') return { index: 0, words: [] };
		const record = data as Record<string, unknown>;
		const words = parseStops(record.w);
		let index = 0;
		if (typeof record.i === 'number' && Number.isInteger(record.i)) index = record.i;
		if (words.length === 0) index = 0;
		else if (index < 0 || index >= words.length) index = words.length - 1;
		return { index, words };
	} catch {
		return { index: 0, words: [] };
	}
}

export function writeWalk(session: WalkSession): void {
	if (typeof sessionStorage === 'undefined') return;
	try {
		const words: [number, number, 'a' | 'd'][] = [];
		for (const stop of session.words) {
			words.push([stop.x, stop.y, stop.direction === 'down' ? 'd' : 'a']);
		}
		sessionStorage.setItem(SESSION_KEY, JSON.stringify({ i: session.index, w: words }));
	} catch {
		// A full sessionStorage quota should not interrupt play.
	}
}

export function sameStop(a: WalkStop, b: WalkStop): boolean {
	return a.x === b.x && a.y === b.y && a.direction === b.direction;
}

function parseStops(value: unknown): WalkStop[] {
	if (!Array.isArray(value)) return [];
	const stops: WalkStop[] = [];
	for (const item of value) {
		if (!Array.isArray(item) || item.length !== 3) continue;
		const x: unknown = item[0];
		const y: unknown = item[1];
		const direction: unknown = item[2];
		if (
			typeof x !== 'number' ||
			typeof y !== 'number' ||
			!Number.isInteger(x) ||
			!Number.isInteger(y)
		) {
			continue;
		}
		if (direction !== 'a' && direction !== 'd') continue;
		stops.push({ x, y, direction: direction === 'd' ? 'down' : 'across' });
	}
	return stops;
}
