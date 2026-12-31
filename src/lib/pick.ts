import { clueKey, type Direction } from './words.ts';

/** One placed word inside a topic bucket. Primary entries are offered first. */
export interface BucketEntry {
	number: number;
	x: number;
	y: number;
	direction: Direction;
}

export interface BucketLists {
	primary: BucketEntry[];
	secondary: BucketEntry[];
}

export interface Taste {
	shown: number[];
	solved: number[];
}

const INDEX_PATH = '/words/buckets/index.json';
const IDS_PATH = '/words/bucket-ids.bin';
const TASTE_KEY = 'massive-crossword-taste';
const EMPTY_BUCKET = 255;
/** Offers in a bucket with no solves before that direction is set aside. */
const REJECT_AFTER = 4;
const EXPLORE_RATE = 0.25;

let readSolved: () => string[] = () => [];
let gate: Promise<boolean> | null = null;
let count = 0;
let ids: Uint8Array | null = null;
let taste: StoredTaste | null = null;
let credited: Set<string> | null = null;
const pendingExclude = new Set<string>();
const bucketCache = new Map<number, BucketLists | null>();

/** Solved clue keys, including ones restored from a previous visit. */
export function bindSolvedKeys(read: () => string[]): void {
	readSolved = read;
}

export function chooseBucket(
	profile: Taste,
	bucketCount: number,
	current: number | null,
	random: () => number
): number {
	const rejected = (bucket: number) =>
		profile.shown[bucket] >= REJECT_AFTER && profile.solved[bucket] === 0;

	const pool: number[] = [];
	for (let bucket = 0; bucket < bucketCount; bucket++) {
		if (profile.solved[bucket] > 0 && !rejected(bucket)) pool.push(bucket);
	}
	if (pool.length === 0 && current !== null && current < bucketCount && !rejected(current)) {
		pool.push(current);
	}

	if (pool.length > 0 && random() >= EXPLORE_RATE) {
		let total = 0;
		const weights: number[] = [];
		for (const bucket of pool) {
			const weight = profile.solved[bucket] > 0 ? profile.solved[bucket] : 1;
			weights.push(weight);
			total += weight;
		}
		let roll = random() * total;
		for (let i = 0; i < pool.length; i++) {
			roll -= weights[i];
			if (roll <= 0) return pool[i];
		}
		return pool[pool.length - 1];
	}

	let bestShown = Infinity;
	let best: number[] = [];
	const consider = (skipRejected: boolean) => {
		bestShown = Infinity;
		best = [];
		for (let bucket = 0; bucket < bucketCount; bucket++) {
			if (skipRejected && rejected(bucket)) continue;
			const shown = profile.shown[bucket] ?? 0;
			if (shown < bestShown) {
				bestShown = shown;
				best = [bucket];
			} else if (shown === bestShown) best.push(bucket);
		}
	};
	consider(true);
	if (best.length === 0) consider(false);
	if (best.length === 0) return 0;
	return best[Math.floor(random() * best.length)];
}

/** Primary words in the bucket first. Secondary words fill in once those are used. */
export function selectEntry(
	lists: BucketLists,
	taken: (entry: BucketEntry) => boolean,
	random: () => number
): BucketEntry | null {
	const primary: BucketEntry[] = [];
	for (const entry of lists.primary) {
		if (!taken(entry)) primary.push(entry);
	}
	const pool = primary.length > 0 ? primary : lists.secondary.filter((entry) => !taken(entry));
	if (pool.length === 0) return null;
	return pool[Math.floor(random() * pool.length)];
}

export async function pickNext(args: {
	current: { number: number; x: number; y: number; direction: Direction };
	solved: Iterable<string>;
	blocked: (x: number, y: number, direction: Direction) => boolean;
}): Promise<{ x: number; y: number; direction: Direction } | null> {
	const ready = await ensure();
	if (!ready || !ids || !taste || count === 0) {
		gate = null;
		return null;
	}

	const solved = new Set(args.solved);
	const currentBucket = bucketId(args.current.number, args.current.direction);
	const tried = new Set<number>();
	for (let attempt = 0; attempt < 8; attempt++) {
		let bucket = chooseBucket(taste, count, currentBucket, Math.random);
		if (tried.has(bucket)) {
			let other = -1;
			for (let i = 0; i < count; i++) {
				if (!tried.has(i)) {
					other = i;
					break;
				}
			}
			if (other < 0) break;
			bucket = other;
		}
		tried.add(bucket);

		const lists = await loadBucket(bucket);
		if (!lists) continue;
		const entry = selectEntry(lists, (candidate) => isTaken(candidate, args, solved), Math.random);
		if (!entry) continue;
		taste.shown[bucket] = (taste.shown[bucket] ?? 0) + 1;
		writeTaste(taste);
		return { x: entry.x, y: entry.y, direction: entry.direction };
	}
	return null;
}

/** A word just became correct. Past solves are counted once, when the profile is first created. */
export function creditSolved(word: { number: number; direction: Direction }): void {
	const key = clueKey(word);
	pendingExclude.add(key);
	void ensure()
		.then(() => {
			pendingExclude.delete(key);
			if (!ids || !taste || !credited || credited.has(key)) return;
			credited.add(key);
			const bucket = bucketId(word.number, word.direction);
			if (bucket === null) return;
			taste.solved[bucket] = (taste.solved[bucket] ?? 0) + 1;
			writeTaste(taste);
		})
		.catch(() => {
			pendingExclude.delete(key);
		});
}

function isTaken(
	entry: BucketEntry,
	args: {
		current: { x: number; y: number; direction: Direction };
		blocked: (x: number, y: number, direction: Direction) => boolean;
	},
	solved: Set<string>
): boolean {
	if (
		entry.x === args.current.x &&
		entry.y === args.current.y &&
		entry.direction === args.current.direction
	) {
		return true;
	}
	if (solved.has(clueKey(entry))) return true;
	return args.blocked(entry.x, entry.y, entry.direction);
}

function bucketId(number: number, direction: Direction): number | null {
	if (!ids) return null;
	const index = number * 2 + (direction === 'down' ? 1 : 0);
	if (index < 0 || index >= ids.length) return null;
	const value = ids[index];
	return value === EMPTY_BUCKET ? null : value;
}

function ensure(): Promise<boolean> {
	if (!gate) {
		gate = loadAndSeed().catch((error: unknown) => {
			gate = null;
			throw error;
		});
	}
	return gate;
}

async function loadAndSeed(): Promise<boolean> {
	if (!ids || !taste) {
		const loaded = await loadIndex();
		if (!loaded || !ids || !taste) return false;
	}

	if (!taste.seeded) {
		for (const key of readSolved()) {
			if (pendingExclude.has(key)) continue;
			const parsed = parseClue(key);
			if (!parsed) continue;
			const bucket = bucketId(parsed.number, parsed.direction);
			if (bucket === null) continue;
			taste.solved[bucket] = (taste.solved[bucket] ?? 0) + 1;
		}
		taste.seeded = true;
		writeTaste(taste);
	}

	if (!credited) {
		credited = new Set();
		for (const key of readSolved()) {
			if (!pendingExclude.has(key)) credited.add(key);
		}
	}
	return true;
}

async function loadIndex(): Promise<boolean> {
	if (typeof fetch === 'undefined') return false;
	try {
		const indexResponse = await fetch(INDEX_PATH);
		if (!indexResponse.ok) return false;
		const index: unknown = await indexResponse.json();
		if (!index || typeof index !== 'object') return false;
		const record = index as Record<string, unknown>;
		if (record.v !== 1 || typeof record.count !== 'number' || record.count < 1) return false;
		if (typeof record.build !== 'number' || !Number.isInteger(record.build)) return false;
		count = record.count;

		const idsResponse = await fetch(IDS_PATH);
		if (!idsResponse.ok) return false;
		ids = new Uint8Array(await idsResponse.arrayBuffer());
		taste = readTaste(count, record.build);
		return true;
	} catch {
		return false;
	}
}

async function loadBucket(bucket: number): Promise<BucketLists | null> {
	if (bucketCache.has(bucket)) return bucketCache.get(bucket) ?? null;
	try {
		const response = await fetch(`/words/buckets/${bucket}.json`);
		if (!response.ok) {
			bucketCache.set(bucket, null);
			return null;
		}
		const payload: unknown = await response.json();
		if (!payload || typeof payload !== 'object') {
			bucketCache.set(bucket, null);
			return null;
		}
		const record = payload as Record<string, unknown>;
		const lists = { primary: parseEntries(record.p), secondary: parseEntries(record.s) };
		bucketCache.set(bucket, lists);
		return lists;
	} catch {
		return null;
	}
}

function parseEntries(value: unknown): BucketEntry[] {
	if (!Array.isArray(value)) return [];
	const entries: BucketEntry[] = [];
	for (const item of value) {
		if (!Array.isArray(item) || item.length !== 4) continue;
		const number: unknown = item[0];
		const x: unknown = item[1];
		const y: unknown = item[2];
		const direction: unknown = item[3];
		if (
			typeof number !== 'number' ||
			typeof x !== 'number' ||
			typeof y !== 'number' ||
			!Number.isInteger(number) ||
			!Number.isInteger(x) ||
			!Number.isInteger(y)
		) {
			continue;
		}
		if (direction !== 'a' && direction !== 'd') continue;
		entries.push({
			number,
			x,
			y,
			direction: direction === 'd' ? 'down' : 'across'
		});
	}
	return entries;
}

function parseClue(key: string): { number: number; direction: Direction } | null {
	const match = /^(\d+)([ad])$/.exec(key);
	if (!match) return null;
	return { number: Number(match[1]), direction: match[2] === 'd' ? 'down' : 'across' };
}

interface StoredTaste extends Taste {
	v: 1;
	build: number;
	seeded: boolean;
}

function readTaste(bucketCount: number, build: number): StoredTaste {
	const empty = (): StoredTaste => ({
		v: 1,
		build,
		seeded: false,
		shown: Array(bucketCount).fill(0) as number[],
		solved: Array(bucketCount).fill(0) as number[]
	});
	if (typeof localStorage === 'undefined') return empty();
	try {
		const text = localStorage.getItem(TASTE_KEY);
		if (!text) return empty();
		const data: unknown = JSON.parse(text);
		if (!data || typeof data !== 'object') return empty();
		const record = data as Record<string, unknown>;
		const shown = numberList(record.shown, bucketCount);
		const solved = numberList(record.solved, bucketCount);
		if (!shown || !solved || record.v !== 1 || record.build !== build) return empty();
		return { v: 1, build, seeded: record.seeded === true, shown, solved };
	} catch {
		return empty();
	}
}

function numberList(value: unknown, length: number): number[] | null {
	if (!Array.isArray(value) || value.length !== length) return null;
	const numbers: number[] = [];
	for (const item of value) {
		if (typeof item !== 'number' || !Number.isFinite(item)) return null;
		numbers.push(item);
	}
	return numbers;
}

function writeTaste(profile: StoredTaste): void {
	if (typeof localStorage === 'undefined') return;
	try {
		localStorage.setItem(TASTE_KEY, JSON.stringify(profile));
	} catch {
		// A full quota should not stop the walk. The previous profile stays.
	}
}
