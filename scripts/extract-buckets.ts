import { open, readFile, readdir, rename, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse';
import { chunkIndexForCoord, getChunkKey } from '../src/lib/chunk.ts';
import type { Header } from '../src/lib/header.ts';
import { isLfsPointer } from './lib/lfs.ts';

const DIMS = 384;
const PROJ = 32;
const MAX_BUCKETS = 64;
const VERSION = '1';
/** Bumped when the projection changes, so a bad clustering is not reused. */
const BUILD = 2;
const STAMP = `${VERSION} buckets=${MAX_BUCKETS} proj=${PROJ} build=${BUILD} primary-first\n`;

function log(message: string): void {
	process.stderr.write(`${message}\n`);
}

const PRIMARY = ['dictionary1'];
const SECONDARY = ['dictionary2'];

interface Placement {
	number: number;
	x: number;
	y: number;
	direction: 'a' | 'd';
	answer: string;
}

interface ChunkGrid {
	originX: number;
	originY: number;
	rows: string[];
}

/**
 * Groups placed words by topic. The clusters are fit on the primary dictionaries,
 * and secondary-dictionary words join the nearest cluster. Play mode only downloads
 * one cluster at a time.
 */
export async function extractBuckets(
	root = path.resolve(import.meta.dirname, '..')
): Promise<void> {
	const wordsDir = path.join(root, 'static/words');
	const stampPath = path.join(wordsDir, '.buckets-stamp');
	const inputs = [
		path.join(wordsDir, '.stamp'),
		...[...PRIMARY, ...SECONDARY].flatMap((name) => [
			path.join(root, 'dictionaries', `${name}.embeddings.meta.json`),
			path.join(root, 'dictionaries', `${name}.embeddings.bin`)
		])
	];
	try {
		const stamp = await stat(stampPath);
		const text = await readFile(stampPath, 'utf8');
		if (text === STAMP && stamp.mtimeMs >= (await newest(inputs))) return;
	} catch {
		// No usable stamp yet.
	}

	let wordNames: string[];
	try {
		wordNames = (await readdir(wordsDir)).filter((name) => /^chunk_.*\.json$/.test(name));
	} catch {
		return;
	}
	if (wordNames.length === 0) return;

	const metas = await loadMetas(root);
	if (!metas) {
		log('Skipping topic buckets: dictionary embeddings are not available.');
		return;
	}
	for (const name of [...PRIMARY, ...SECONDARY]) {
		if (await isLfsPointer(path.join(root, 'dictionaries', `${name}.embeddings.bin`))) {
			log('Skipping topic buckets: dictionary embeddings are not available.');
			return;
		}
	}

	log('Building topic buckets from dictionary embeddings…');
	const grids = await loadGrids(path.join(root, 'static/chunks'));
	if (grids.chunkSize <= 0) return;
	const placements = await loadPlacements(wordsDir, wordNames, grids);
	log(`Placed words: ${placements.length.toLocaleString()}`);

	const needed = new Set(placements.map((word) => word.answer));
	const located = new Map<string, { row: number; primary: boolean }>();
	for (const name of PRIMARY) {
		await indexDictionary(path.join(root, 'dictionaries', `${name}.csv`), needed, true, located);
	}
	const beforeSecondary = located.size;
	for (const name of SECONDARY) {
		await indexDictionary(path.join(root, 'dictionaries', `${name}.csv`), needed, false, located);
	}
	log(
		`Dictionary matches: ${beforeSecondary.toLocaleString()} primary, ${(located.size - beforeSecondary).toLocaleString()} secondary.`
	);

	const projected = new Float32Array(placements.length * PROJ);
	const embedded = new Uint8Array(placements.length);
	const primaryIndexes: number[] = [];
	const primaryJobs: { row: number; index: number }[] = [];
	const secondaryJobs: { row: number; index: number }[] = [];
	let missing = 0;
	for (let index = 0; index < placements.length; index++) {
		const hit = located.get(placements[index].answer);
		const rows = hit?.primary ? metas.primaryRows : metas.secondaryRows;
		if (!hit || hit.row < 0 || hit.row >= rows) {
			missing++;
			continue;
		}
		embedded[index] = 1;
		const job = { row: hit.row, index };
		if (hit.primary) {
			primaryIndexes.push(index);
			primaryJobs.push(job);
		} else secondaryJobs.push(job);
	}

	const matrix = makeProjection();
	log('Projecting primary embeddings…');
	await projectJobs(
		path.join(root, 'dictionaries', `${PRIMARY[0]}.embeddings.bin`),
		metas.primaryRows,
		primaryJobs,
		projected,
		matrix
	);
	log('Projecting secondary embeddings…');
	await projectJobs(
		path.join(root, 'dictionaries', `${SECONDARY[0]}.embeddings.bin`),
		metas.secondaryRows,
		secondaryJobs,
		projected,
		matrix
	);

	const bucketCount = Math.min(MAX_BUCKETS, primaryIndexes.length);
	if (bucketCount === 0) {
		log('Skipping topic buckets: no primary-dictionary words were placed.');
		return;
	}

	log(
		`Clustering ${primaryIndexes.length.toLocaleString()} primary words into ${bucketCount} topics…`
	);
	const centroids = cluster(projected, primaryIndexes, bucketCount);
	const assignment = new Int16Array(placements.length);
	assignment.fill(-1);
	for (let index = 0; index < placements.length; index++) {
		if (!embedded[index]) continue;
		assignment[index] = nearest(projected, index * PROJ, centroids, bucketCount);
	}

	const groups: { p: Placement[]; s: Placement[] }[] = Array.from({ length: bucketCount }, () => ({
		p: [],
		s: []
	}));
	let maxNumber = 0;
	for (let index = 0; index < placements.length; index++) {
		const bucket = assignment[index];
		if (bucket < 0) continue;
		const word = placements[index];
		if (word.number > maxNumber) maxNumber = word.number;
		const hit = located.get(word.answer);
		if (hit?.primary) groups[bucket].p.push(word);
		else groups[bucket].s.push(word);
	}

	const bucketsDir = path.join(wordsDir, 'buckets');
	const ids = Buffer.alloc((maxNumber + 1) * 2, 255);
	for (let index = 0; index < placements.length; index++) {
		const bucket = assignment[index];
		if (bucket < 0) continue;
		const word = placements[index];
		const slot = word.number * 2 + (word.direction === 'd' ? 1 : 0);
		ids[slot] = bucket;
	}

	const primaryLeft = groups.reduce((sum, group) => sum + group.p.length, 0);
	const biggest = groups.reduce((max, group) => Math.max(max, group.p.length), 0);
	if (bucketCount > 1 && biggest > primaryLeft * 0.5) {
		log(
			`Topic buckets collapsed (${biggest.toLocaleString()} of ${primaryLeft.toLocaleString()} primary words in one topic). Not saving.`
		);
		return;
	}

	const staging = path.join(wordsDir, '.buckets-staging');
	await rm(staging, { recursive: true, force: true });
	await mkdir(staging, { recursive: true });
	await Promise.all([
		writeFile(
			path.join(staging, 'index.json'),
			JSON.stringify({ v: 1, count: bucketCount, build: BUILD })
		),
		writeFile(path.join(staging, 'bucket-ids.bin'), ids),
		...groups.map((group, bucket) => {
			group.p.sort(byNumber);
			group.s.sort(byNumber);
			return writeFile(
				path.join(staging, `${bucket}.json`),
				JSON.stringify({ p: group.p.map(pack), s: group.s.map(pack) })
			);
		})
	]);
	await rm(bucketsDir, { recursive: true, force: true });
	await rename(staging, bucketsDir);
	await rename(path.join(bucketsDir, 'bucket-ids.bin'), path.join(wordsDir, 'bucket-ids.bin'));
	await writeFile(stampPath, STAMP);

	log(
		`Topic buckets: ${bucketCount}, ${primaryLeft.toLocaleString()} primary words, ${missing.toLocaleString()} without an embedding.`
	);
}

function byNumber(a: Placement, b: Placement): number {
	return a.number - b.number || (a.direction === b.direction ? 0 : a.direction === 'a' ? -1 : 1);
}

function pack(word: Placement): [number, number, number, 'a' | 'd'] {
	return [word.number, word.x, word.y, word.direction];
}

async function loadMetas(
	root: string
): Promise<{ primaryRows: number; secondaryRows: number } | null> {
	try {
		const primary = JSON.parse(
			await readFile(path.join(root, 'dictionaries', `${PRIMARY[0]}.embeddings.meta.json`), 'utf8')
		) as { complete?: boolean; totalRows?: number };
		const secondary = JSON.parse(
			await readFile(
				path.join(root, 'dictionaries', `${SECONDARY[0]}.embeddings.meta.json`),
				'utf8'
			)
		) as { complete?: boolean; totalRows?: number };
		if (!primary.complete || !secondary.complete) return null;
		if (typeof primary.totalRows !== 'number' || typeof secondary.totalRows !== 'number')
			return null;
		return { primaryRows: primary.totalRows, secondaryRows: secondary.totalRows };
	} catch {
		return null;
	}
}

async function loadGrids(
	chunksDir: string
): Promise<{ grids: Map<string, ChunkGrid>; chunkSize: number }> {
	const grids = new Map<string, ChunkGrid>();
	let chunkSize = 0;
	const names = await readdir(chunksDir);
	for (const name of names) {
		const text = await readFile(path.join(chunksDir, name), 'utf8');
		const first = text.indexOf('\n');
		const second = text.indexOf('\n', first + 1);
		if (first === -1 || second === -1) continue;
		const header = JSON.parse(text.slice(0, first)) as Header;
		const rows = text.slice(second + 1).split('\n');
		if (rows.at(-1) === '') rows.pop();
		chunkSize = header.chunkSize;
		grids.set(name, { originX: header.topLeft[0], originY: header.topLeft[1], rows });
	}
	return { grids, chunkSize };
}

async function loadPlacements(
	wordsDir: string,
	names: string[],
	loaded: { grids: Map<string, ChunkGrid>; chunkSize: number }
): Promise<Placement[]> {
	const placements: Placement[] = [];
	for (const name of names) {
		const raw: unknown = JSON.parse(await readFile(path.join(wordsDir, name), 'utf8'));
		if (!Array.isArray(raw)) continue;
		for (const item of raw) {
			if (!Array.isArray(item) || item.length !== 11) continue;
			const number: unknown = item[0];
			const direction: unknown = item[1];
			const x: unknown = item[2];
			const y: unknown = item[3];
			const length: unknown = item[4];
			if (
				typeof number !== 'number' ||
				typeof x !== 'number' ||
				typeof y !== 'number' ||
				typeof length !== 'number' ||
				(direction !== 'a' && direction !== 'd')
			) {
				continue;
			}
			const answer = spell(loaded.grids, loaded.chunkSize, x, y, length, direction);
			if (answer.length !== length) continue;
			placements.push({ number, x, y, direction, answer });
		}
	}
	return placements;
}

function spell(
	grids: Map<string, ChunkGrid>,
	chunkSize: number,
	x: number,
	y: number,
	length: number,
	direction: 'a' | 'd'
): string {
	let answer = '';
	for (let offset = 0; offset < length; offset++) {
		const cx = direction === 'a' ? x + offset : x;
		const cy = direction === 'a' ? y : y + offset;
		const grid = grids.get(
			`chunk_${getChunkKey(chunkIndexForCoord(cx, chunkSize), chunkIndexForCoord(cy, chunkSize))}`
		);
		if (!grid) return '';
		const localX = cx - grid.originX;
		const localY = cy - grid.originY;
		const row = grid.rows[localY];
		if (!row || localX < 0 || localX >= row.length) return '';
		answer += row[localX];
	}
	return answer;
}

async function indexDictionary(
	csvPath: string,
	needed: Set<string>,
	primary: boolean,
	into: Map<string, { row: number; primary: boolean }>
): Promise<void> {
	const parser = createReadStream(csvPath).pipe(parse({ relax_column_count: true }));
	let row = 0;
	for await (const raw of parser) {
		const record = raw as string[];
		if (record.length === 0 || record.every((cell) => cell === '')) continue;
		const term = record[0]?.trim().toLowerCase();
		if (term && needed.has(term) && !into.has(term)) into.set(term, { row, primary });
		row++;
	}
}

function makeProjection(): Float32Array {
	const scale = 1 / Math.sqrt(PROJ);
	const matrix = new Float32Array(DIMS * PROJ);
	let seed = 0xdecafbad;
	for (let i = 0; i < matrix.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		// This generator's low bit only alternates, which made every column a constant
		// sign and projected every word onto one line. The high bit is the random one.
		matrix[i] = seed >>> 31 ? scale : -scale;
	}
	return matrix;
}

async function projectJobs(
	binPath: string,
	totalRows: number,
	jobs: { row: number; index: number }[],
	dest: Float32Array,
	matrix: Float32Array
): Promise<void> {
	if (jobs.length === 0) return;
	jobs.sort((a, b) => a.row - b.row);
	const handle = await open(binPath, 'r');
	try {
		const rowBytes = DIMS * 4;
		const windowRows = 4096;
		const buf = Buffer.allocUnsafe(windowRows * rowBytes);
		const row = new Float32Array(DIMS);
		const scratch = new Float32Array(PROJ);
		let ptr = 0;
		let done = 0;
		let nextLog = 50000;
		while (ptr < jobs.length) {
			const startRow = jobs[ptr].row;
			if (startRow < 0 || startRow >= totalRows) {
				ptr++;
				continue;
			}
			let end = ptr + 1;
			let last = startRow;
			while (
				end < jobs.length &&
				jobs[end].row < startRow + windowRows &&
				jobs[end].row < totalRows
			) {
				last = jobs[end].row;
				end++;
			}
			const bytes = (last - startRow + 1) * rowBytes;
			await handle.read(buf, 0, bytes, startRow * rowBytes);
			while (ptr < end) {
				const rowId = jobs[ptr].row;
				const local = (rowId - startRow) * rowBytes;
				new Uint8Array(row.buffer).set(buf.subarray(local, local + rowBytes));
				projectInto(row, matrix, scratch, 0);
				while (ptr < end && jobs[ptr].row === rowId) {
					dest.set(scratch, jobs[ptr].index * PROJ);
					ptr++;
					done++;
				}
				if (done >= nextLog) {
					log(`  ${done.toLocaleString()} / ${jobs.length.toLocaleString()}`);
					nextLog += 50000;
				}
			}
		}
	} finally {
		await handle.close();
	}
}

function projectInto(
	row: Float32Array,
	matrix: Float32Array,
	dest: Float32Array,
	offset: number
): void {
	for (let j = 0; j < PROJ; j++) dest[offset + j] = 0;
	for (let dim = 0; dim < DIMS; dim++) {
		const value = row[dim];
		const base = dim * PROJ;
		for (let j = 0; j < PROJ; j++) dest[offset + j] += value * matrix[base + j];
	}
	let norm = 0;
	for (let j = 0; j < PROJ; j++) norm += dest[offset + j] * dest[offset + j];
	norm = Math.sqrt(norm) || 1;
	for (let j = 0; j < PROJ; j++) dest[offset + j] /= norm;
}

function cluster(vectors: Float32Array, indexes: number[], bucketCount: number): Float32Array {
	const random = mulberry32(0x5eed);
	const centroids = new Float32Array(bucketCount * PROJ);
	const first = indexes[Math.floor(random() * indexes.length)];
	centroids.set(vectors.subarray(first * PROJ, first * PROJ + PROJ));

	for (let bucket = 1; bucket < bucketCount; bucket++) {
		let total = 0;
		const weights = new Float32Array(indexes.length);
		for (let i = 0; i < indexes.length; i++) {
			const distance = distanceToNearest(vectors, indexes[i] * PROJ, centroids, bucket);
			weights[i] = distance;
			total += distance;
		}
		let roll = random() * total;
		let chosen = indexes[indexes.length - 1];
		for (let i = 0; i < indexes.length; i++) {
			roll -= weights[i];
			if (roll <= 0) {
				chosen = indexes[i];
				break;
			}
		}
		centroids.set(vectors.subarray(chosen * PROJ, chosen * PROJ + PROJ), bucket * PROJ);
	}

	const counts = new Int32Array(bucketCount);
	const next = new Float32Array(bucketCount * PROJ);
	for (let iteration = 0; iteration < 12; iteration++) {
		next.fill(0);
		counts.fill(0);
		for (const index of indexes) {
			const bucket = nearest(vectors, index * PROJ, centroids, bucketCount);
			counts[bucket]++;
			const base = bucket * PROJ;
			const from = index * PROJ;
			for (let j = 0; j < PROJ; j++) next[base + j] += vectors[from + j];
		}
		for (let bucket = 0; bucket < bucketCount; bucket++) {
			if (counts[bucket] === 0) {
				const index = indexes[Math.floor(random() * indexes.length)];
				centroids.set(vectors.subarray(index * PROJ, index * PROJ + PROJ), bucket * PROJ);
				continue;
			}
			let norm = 0;
			const base = bucket * PROJ;
			for (let j = 0; j < PROJ; j++) {
				next[base + j] /= counts[bucket];
				norm += next[base + j] * next[base + j];
			}
			norm = Math.sqrt(norm) || 1;
			for (let j = 0; j < PROJ; j++) centroids[base + j] = next[base + j] / norm;
		}
	}
	return centroids;
}

function distanceToNearest(
	vectors: Float32Array,
	offset: number,
	centroids: Float32Array,
	limit: number
): number {
	let best = Infinity;
	for (let bucket = 0; bucket < limit; bucket++) {
		let sum = 0;
		const base = bucket * PROJ;
		for (let j = 0; j < PROJ; j++) {
			const delta = vectors[offset + j] - centroids[base + j];
			sum += delta * delta;
		}
		if (sum < best) best = sum;
	}
	return best;
}

function nearest(
	vectors: Float32Array,
	offset: number,
	centroids: Float32Array,
	limit: number
): number {
	let best = 0;
	let bestDot = -Infinity;
	for (let bucket = 0; bucket < limit; bucket++) {
		let dot = 0;
		const base = bucket * PROJ;
		for (let j = 0; j < PROJ; j++) dot += vectors[offset + j] * centroids[base + j];
		if (dot > bestDot) {
			bestDot = dot;
			best = bucket;
		}
	}
	return best;
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

async function newest(paths: string[]): Promise<number> {
	let max = 0;
	for (const filePath of paths) {
		try {
			const info = await stat(filePath);
			if (info.mtimeMs > max) max = info.mtimeMs;
		} catch {
			// A missing input should not look newer than the stamp.
		}
	}
	return max;
}

const invoked = process.argv[1] ?? '';
if (path.basename(invoked).includes('extract-buckets')) {
	await extractBuckets(path.resolve(path.dirname(invoked), '..'));
}
