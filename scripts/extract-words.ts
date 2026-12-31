import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'csv-parse';
import { chunkIndexForCoord, getChunkKey } from '../src/lib/chunk.ts';
import type { Header } from '../src/lib/header.ts';
import { extractBuckets } from './extract-buckets.ts';
import { isLfsPointer } from './lib/lfs.ts';

const MIN_WORD_LENGTH = 3;
const CLUE_LIMIT = 400;
const CHUNKS_DIR = 'static/chunks';
const WORDS_DIR = 'static/words';
const DICTIONARIES = ['dictionaries/dictionary1.csv', 'dictionaries/dictionary2.csv'];

interface Run {
	x: number;
	y: number;
	direction: 'across' | 'down';
	answer: string;
}

interface NumberedRun extends Run {
	number: number;
}

function cleanClue(raw: string): string {
	const first = raw.split('|')[0]?.trim().replace(/\s+/g, ' ') ?? '';
	if (!first) return 'No clue.';
	return first.length > CLUE_LIMIT ? `${first.slice(0, CLUE_LIMIT - 1)}…` : first;
}

async function hasClueFiles(wordsDir: string): Promise<boolean> {
	try {
		const names = await readdir(wordsDir);
		return names.some((name) => name.startsWith('clues_') && name.endsWith('.json'));
	} catch {
		return false;
	}
}

async function newestMtime(paths: string[]): Promise<number> {
	let newest = 0;
	for (const filePath of paths) {
		const info = await stat(filePath);
		if (info.mtimeMs > newest) newest = info.mtimeMs;
	}
	return newest;
}

async function collectNeededWords(
	root: string
): Promise<{ runs: Run[]; chunkSize: number } | null> {
	const chunksDir = path.join(root, CHUNKS_DIR);
	let names: string[];
	try {
		names = await readdir(chunksDir);
	} catch {
		return null;
	}

	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let chunkSize = 0;
	const chunkRows: { header: Header; rows: string[] }[] = [];

	for (const name of names) {
		const text = await readFile(path.join(chunksDir, name), 'utf8');
		const firstBreak = text.indexOf('\n');
		const secondBreak = text.indexOf('\n', firstBreak + 1);
		if (firstBreak === -1 || secondBreak === -1) continue;
		const header = JSON.parse(text.slice(0, firstBreak)) as Header;
		const rows = text.slice(secondBreak + 1).split('\n');
		if (rows.at(-1) === '') rows.pop();
		chunkSize = header.chunkSize;
		minX = Math.min(minX, header.topLeft[0]);
		minY = Math.min(minY, header.topLeft[1]);
		maxX = Math.max(maxX, header.topLeft[0] + rows[0].length - 1);
		maxY = Math.max(maxY, header.topLeft[1] + rows.length - 1);
		chunkRows.push({ header, rows });
	}

	if (!chunkSize || chunkRows.length === 0) return null;

	const width = maxX - minX + 1;
	const height = maxY - minY + 1;
	const grid = new Uint8Array(width * height);

	for (const { header, rows } of chunkRows) {
		for (let ly = 0; ly < rows.length; ly++) {
			const row = rows[ly];
			const gy = header.topLeft[1] + ly;
			for (let lx = 0; lx < row.length; lx++) {
				const char = row[lx];
				if (char === header.blockChar || char === ' ') continue;
				const gx = header.topLeft[0] + lx;
				grid[(gy - minY) * width + (gx - minX)] = char.charCodeAt(0);
			}
		}
	}

	const runs: Run[] = [];

	for (let y = 0; y < height; y++) {
		let x = 0;
		while (x < width) {
			if (grid[y * width + x] === 0) {
				x++;
				continue;
			}
			const start = x;
			let answer = '';
			while (x < width && grid[y * width + x] !== 0) {
				answer += String.fromCharCode(grid[y * width + x]);
				x++;
			}
			if (answer.length >= MIN_WORD_LENGTH) {
				runs.push({ x: start + minX, y: y + minY, direction: 'across', answer });
			}
		}
	}

	for (let x = 0; x < width; x++) {
		let y = 0;
		while (y < height) {
			if (grid[y * width + x] === 0) {
				y++;
				continue;
			}
			const start = y;
			let answer = '';
			while (y < height && grid[y * width + x] !== 0) {
				answer += String.fromCharCode(grid[y * width + x]);
				y++;
			}
			if (answer.length >= MIN_WORD_LENGTH) {
				runs.push({ x: x + minX, y: start + minY, direction: 'down', answer });
			}
		}
	}

	return { runs, chunkSize };
}

async function loadClues(root: string, needed: Set<string>): Promise<Map<string, string>> {
	const clues = new Map<string, string>();
	for (const relativePath of DICTIONARIES) {
		const parser = createReadStream(path.join(root, relativePath)).pipe(
			parse({ relax_column_count: true })
		);
		for await (const row of parser) {
			const record = row as string[];
			const term = record[0];
			if (!term || !needed.has(term) || clues.has(term)) continue;
			clues.set(term, cleanClue(record[1] ?? ''));
			if (clues.size === needed.size) return clues;
		}
	}
	return clues;
}

/**
 * Builds per-chunk word geometry and clue files from the solved grid.
 * Clues are resolved here, at build time, so play mode never ships a dictionary.
 */
export async function extractWords(root = path.resolve(import.meta.dirname, '..')): Promise<void> {
	const chunksDir = path.join(root, CHUNKS_DIR);
	const wordsDir = path.join(root, WORDS_DIR);
	let chunkNames: string[];
	try {
		chunkNames = await readdir(chunksDir);
	} catch {
		return;
	}

	const inputs = [
		...chunkNames.map((name) => path.join(chunksDir, name)),
		...DICTIONARIES.map((file) => path.join(root, file))
	];
	const stampPath = path.join(wordsDir, '.stamp');
	try {
		const stamp = await stat(stampPath);
		if (stamp.mtimeMs >= (await newestMtime(inputs))) {
			await extractBuckets(root);
			return;
		}
	} catch {
		// No stamp yet.
	}

	console.log('Building crossword word index…');
	const collected = await collectNeededWords(root);
	if (!collected) return;
	const { runs, chunkSize } = collected;

	const needed = new Set(runs.map((run) => run.answer));
	let dictionariesReady = true;
	for (const relativePath of DICTIONARIES) {
		if (await isLfsPointer(path.join(root, relativePath))) {
			console.warn(`${relativePath} is a Git LFS pointer. Keeping the checked-in clue files.`);
			dictionariesReady = false;
			break;
		}
	}
	const clues = dictionariesReady ? await loadClues(root, needed) : new Map<string, string>();
	let missing = 0;
	if (dictionariesReady) {
		for (const answer of needed) {
			if (!clues.has(answer)) missing++;
		}
	}

	interface Start {
		x: number;
		y: number;
		across?: Run;
		down?: Run;
	}
	const starts = new Map<string, Start>();
	for (const run of runs) {
		const key = `${run.x},${run.y}`;
		let start = starts.get(key);
		if (!start) {
			start = { x: run.x, y: run.y };
			starts.set(key, start);
		}
		start[run.direction] = run;
	}

	const orderedStarts = [...starts.values()].sort((a, b) => a.y - b.y || a.x - b.x);
	const ordered: NumberedRun[] = [];
	orderedStarts.forEach((start, index) => {
		const number = index + 1;
		if (start.across) ordered.push({ ...start.across, number });
		if (start.down) ordered.push({ ...start.down, number });
	});

	const geometry = new Map<string, unknown[]>();
	const clueFiles = new Map<string, Record<string, string>>();

	ordered.forEach((word, index) => {
		const prev = ordered[(index - 1 + ordered.length) % ordered.length];
		const next = ordered[(index + 1) % ordered.length];
		const chunkX = chunkIndexForCoord(word.x, chunkSize);
		const chunkY = chunkIndexForCoord(word.y, chunkSize);
		const key = getChunkKey(chunkX, chunkY);
		const code = word.direction === 'across' ? 'a' : 'd';
		const row = [
			word.number,
			code,
			word.x,
			word.y,
			word.answer.length,
			prev.x,
			prev.y,
			prev.direction === 'across' ? 'a' : 'd',
			next.x,
			next.y,
			next.direction === 'across' ? 'a' : 'd'
		];
		const bucket = geometry.get(key);
		if (bucket) bucket.push(row);
		else geometry.set(key, [row]);

		if (!dictionariesReady) return;
		const clueBucket = clueFiles.get(key) ?? {};
		clueBucket[`${word.number}${code}`] = clues.get(word.answer) ?? 'No clue.';
		clueFiles.set(key, clueBucket);
	});

	await mkdir(wordsDir, { recursive: true });
	if (dictionariesReady) {
		const existing = await readdir(wordsDir);
		await Promise.all(
			existing
				.filter((name) => name.startsWith('clues_') && name.endsWith('.json'))
				.map((name) => rm(path.join(wordsDir, name)))
		);
	} else if (!(await hasClueFiles(wordsDir))) {
		throw new Error(
			'Dictionary files are Git LFS pointers, and no clue files are checked out. Enable Git LFS or commit static/words/clues_*.json.'
		);
	}
	const existingGeometry = await readdir(wordsDir);
	await Promise.all(
		existingGeometry
			.filter((name) => name.startsWith('chunk_') && name.endsWith('.json'))
			.map((name) => rm(path.join(wordsDir, name)))
	);

	await Promise.all([
		...[...geometry.entries()].map(([key, rows]) =>
			writeFile(path.join(wordsDir, `chunk_${key}.json`), JSON.stringify(rows))
		),
		...(dictionariesReady
			? [...clueFiles.entries()].map(([key, file]) =>
					writeFile(path.join(wordsDir, `clues_${key}.json`), JSON.stringify(file))
				)
			: [])
	]);
	await writeFile(
		stampPath,
		dictionariesReady
			? `${ordered.length} words, ${missing} missing clues\n`
			: `${ordered.length} words, clues kept\n`
	);
	console.log(
		dictionariesReady
			? `Word index: ${ordered.length} words in ${geometry.size} chunks (${missing} without a dictionary clue).`
			: `Word index: ${ordered.length} words in ${geometry.size} chunks (kept the checked-in clues).`
	);
	await extractBuckets(root);
}
