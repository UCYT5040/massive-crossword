import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Header } from '../src/lib/header';
import { loadDictionary, type Dictionary } from './lib/dictionaries';
import {
	assertAllCompatibleEmbeddings,
	cosineSimilarityBetween,
	type EmbeddingRef
} from './lib/embeddings';

type Direction = 'horizontal' | 'vertical';
type Position = [number, number];

interface PuzzleTerm {
	termPair: [string, string];
	ref: EmbeddingRef;
}

interface PuzzleEntry {
	termPair: [string, string];
	position: Position;
	direction: Direction;
}

interface TaggedDictionary {
	dict: Dictionary;
	isPrimary: boolean;
}

interface AxisConstraints {
	negative: string;
	positive: string;
}

interface Candidate {
	score: number;
	termPair: [string, string];
	direction: Direction;
	shift: number;
}

interface Bounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

const OUTPUT_DIR = './static/chunks';
const N = 10;
const R = 300;
const PRIMARY_DICTIONARIES = ['dictionary1'];
const SECONDARY_DICTIONARIES = ['dictionary2'];
const FILL_IN_ROUNDS = 1000; // TODO: make automatic
const MAX_FILL_IN_LENGTH = 16;
const NUM_CANDIDATES = 10;

function resolveChunkSize(): number {
	const parsed = parseInt(process.env.CHUNK_SIZE ?? '') || 257;
	return parsed % 2 === 0 ? parsed + 1 : parsed;
}

/* Seed words:
- Pick the N longest words from the primary dictionaries
- Arrange them in a circle of radius R
- Start with the first seed word, then place the most cosine similar word next to it, and the next most similar on the other side, and continue until all seed words are placed
*/
function selectSeedTerms(dictionaries: Dictionary[], count: number): PuzzleTerm[] {
	const seedTerms: PuzzleTerm[] = [];
	let shortestSeedWordLength = 0;

	for (const dict of dictionaries) {
		for (const [index, termPair] of dict.terms.entries()) {
			if (termPair[0].length <= shortestSeedWordLength) continue;
			seedTerms.push({
				termPair,
				ref: {
					embeddings: dict.embeddings,
					index
				}
			});
			seedTerms.sort((a, b) => b.termPair[0].length - a.termPair[0].length);
			if (seedTerms.length > count) {
				seedTerms.pop();
				shortestSeedWordLength = seedTerms[seedTerms.length - 1].termPair[0].length;
			}
		}
	}

	if (seedTerms.length === 0) return [];

	const firstSeedTerm = seedTerms[0];
	const cosineSimilarities: number[] = [];

	for (let i = 1; i < seedTerms.length; i++) {
		cosineSimilarities.push(cosineSimilarityBetween(firstSeedTerm.ref, seedTerms[i].ref));
	}

	return [
		firstSeedTerm,
		...seedTerms
			.slice(1)
			.map((term, i) => ({ term, i }))
			.sort((a, b) => cosineSimilarities[b.i] - cosineSimilarities[a.i])
			.map(({ term }) => term)
	];
}

function placeSeedTermsInCircle(seedTerms: PuzzleTerm[], radius: number): PuzzleEntry[] {
	const puzzle: PuzzleEntry[] = [];

	for (const [index, seedTerm] of seedTerms.entries()) {
		const angle = 2 * Math.PI * (index / seedTerms.length);
		const slope = Math.tan(angle);
		const direction: Direction = Math.abs(slope) < 1 ? 'vertical' : 'horizontal';
		let x = Math.round(radius * Math.cos(angle));
		let y = Math.round(radius * Math.sin(angle));

		if (direction === 'horizontal') {
			x -= Math.floor(seedTerm.termPair[0].length / 2);
		} else {
			y -= Math.floor(seedTerm.termPair[0].length / 2);
		}

		puzzle.push({
			termPair: seedTerm.termPair,
			position: [x, y],
			direction
		});
	}

	return puzzle;
}

function getEntryBounds(entry: PuzzleEntry): Bounds {
	const [x, y] = entry.position;
	const span = entry.termPair[0].length - 1;
	return {
		minX: x,
		maxX: entry.direction === 'horizontal' ? x + span : x,
		minY: y,
		maxY: entry.direction === 'vertical' ? y + span : y
	};
}

function getPuzzleBounds(puzzle: PuzzleEntry[]): Bounds {
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;

	for (const entry of puzzle) {
		const bounds = getEntryBounds(entry);
		if (bounds.minX < minX) minX = bounds.minX;
		if (bounds.minY < minY) minY = bounds.minY;
		if (bounds.maxX > maxX) maxX = bounds.maxX;
		if (bounds.maxY > maxY) maxY = bounds.maxY;
	}

	return { minX, maxX, minY, maxY };
}

function getCharAtPosition(puzzle: PuzzleEntry[], x: number, y: number): string | null {
	for (const entry of puzzle) {
		const [entryX, entryY] = entry.position;
		if (entry.direction === 'horizontal') {
			if (y === entryY && x >= entryX && x < entryX + entry.termPair[0].length) {
				return entry.termPair[0][x - entryX];
			}
		} else {
			if (x === entryX && y >= entryY && y < entryY + entry.termPair[0].length) {
				return entry.termPair[0][y - entryY];
			}
		}
	}
	return null;
}

function isPositionBlocked(blockedPositions: Position[], x: number, y: number): boolean {
	return blockedPositions.some(([bx, by]) => bx === x && by === y);
}

function isPositionAvailable(
	puzzle: PuzzleEntry[],
	blockedPositions: Position[],
	x: number,
	y: number
): boolean {
	return !isPositionBlocked(blockedPositions, x, y) && getCharAtPosition(puzzle, x, y) === null;
}

function getManhattanRing(origin: Position, radius: number): Position[] {
	const positions: Position[] = [];
	for (let dx = -radius; dx <= radius; dx++) {
		for (let dy = -radius; dy <= radius; dy++) {
			if (Math.abs(dx) + Math.abs(dy) !== radius) continue;
			positions.push([origin[0] + dx, origin[1] + dy]);
		}
	}
	return positions;
}

/* Constraints
space = any char
A-Z = must be that char
End once we run into a block or hit MAX_FILL_IN_LENGTH
Negative constraints: from -1 to -MAX_FILL_IN_LENGTH
Constraints: from 0 to MAX_FILL_IN_LENGTH
*/
function scanAxisConstraints(
	x: number,
	y: number,
	direction: Direction,
	puzzle: PuzzleEntry[],
	blockedPositions: Position[]
): AxisConstraints {
	const stepX = direction === 'horizontal' ? 1 : 0;
	const stepY = direction === 'vertical' ? 1 : 0;
	let negative = '';
	let positive = '';

	for (let d = -1; d > -MAX_FILL_IN_LENGTH; d--) {
		const px = x + d * stepX;
		const py = y + d * stepY;
		if (isPositionBlocked(blockedPositions, px, py)) break;
		const char = getCharAtPosition(puzzle, px, py);
		negative = (char ?? ' ') + negative;
	}

	for (let d = 0; d < MAX_FILL_IN_LENGTH; d++) {
		const px = x + d * stepX;
		const py = y + d * stepY;
		if (isPositionBlocked(blockedPositions, px, py)) break;
		const char = getCharAtPosition(puzzle, px, py);
		positive += char ?? ' ';
	}

	return { negative, positive };
}

function matchesConstraints(word: string, shift: number, constraints: AxisConstraints): boolean {
	for (let j = 0; j < word.length; j++) {
		const char = word[j];
		const pos = j + shift;
		if (pos < 0) {
			const constraintChar = constraints.negative[-pos - 1];
			if (constraintChar !== ' ' && constraintChar !== char) {
				return false;
			}
		} else if (pos < constraints.positive.length) {
			const constraintChar = constraints.positive[pos];
			if (constraintChar !== ' ' && constraintChar !== char) {
				return false;
			}
		} else {
			break;
		}
	}
	return true;
}

/* Scoring:
- Primary dictionaries receive a bonus
- Very slight bonus for longer words
- Cosine similarity to the seed term bonus
*/
function scoreCandidate(
	word: string,
	isPrimary: boolean,
	seedRef: EmbeddingRef,
	termRef: EmbeddingRef
): number {
	return (isPrimary ? 10 : 0) + word.length * 0.1 + cosineSimilarityBetween(seedRef, termRef);
}

function insertTopCandidate(
	candidates: Candidate[],
	candidate: Candidate,
	maxCandidates: number
): void {
	if (
		candidates.length >= maxCandidates &&
		candidate.score <= candidates[candidates.length - 1].score
	) {
		return;
	}
	candidates.push(candidate);
	candidates.sort((a, b) => b.score - a.score);
	if (candidates.length > maxCandidates) {
		candidates.pop();
	}
}

function collectAxisCandidates(
	candidates: Candidate[],
	taggedDict: TaggedDictionary,
	termPair: [string, string],
	termIndex: number,
	direction: Direction,
	constraints: AxisConstraints,
	seedRef: EmbeddingRef
): void {
	const termRef: EmbeddingRef = { embeddings: taggedDict.dict.embeddings, index: termIndex };
	for (let shift = -constraints.negative.length; shift < constraints.positive.length; shift++) {
		if (!matchesConstraints(termPair[0], shift, constraints)) continue;
		const score = scoreCandidate(termPair[0], taggedDict.isPrimary, seedRef, termRef);
		insertTopCandidate(
			candidates,
			{
				score,
				termPair,
				direction,
				shift
			},
			NUM_CANDIDATES
		);
	}
}

function findCandidatesAtPosition(
	x: number,
	y: number,
	dictionaries: TaggedDictionary[],
	seedRef: EmbeddingRef,
	puzzle: PuzzleEntry[],
	blockedPositions: Position[]
): Candidate[] {
	const hConstraints = scanAxisConstraints(x, y, 'horizontal', puzzle, blockedPositions);
	const vConstraints = scanAxisConstraints(x, y, 'vertical', puzzle, blockedPositions);
	const candidates: Candidate[] = [];

	for (const taggedDict of dictionaries) {
		for (const [termIndex, termPair] of taggedDict.dict.terms.entries()) {
			collectAxisCandidates(
				candidates,
				taggedDict,
				termPair,
				termIndex,
				'horizontal',
				hConstraints,
				seedRef
			);
			collectAxisCandidates(
				candidates,
				taggedDict,
				termPair,
				termIndex,
				'vertical',
				vConstraints,
				seedRef
			);
		}
	}

	return candidates;
}

function placeCandidate(candidate: Candidate, x: number, y: number): PuzzleEntry {
	const newX = candidate.direction === 'horizontal' ? x - candidate.shift : x;
	const newY = candidate.direction === 'vertical' ? y - candidate.shift : y;
	return {
		termPair: candidate.termPair,
		position: [newX, newY],
		direction: candidate.direction
	};
}

function fillPosition(
	x: number,
	y: number,
	dictionaries: TaggedDictionary[],
	seedRef: EmbeddingRef,
	puzzle: PuzzleEntry[],
	blockedPositions: Position[]
): void {
	const candidates = findCandidatesAtPosition(
		x,
		y,
		dictionaries,
		seedRef,
		puzzle,
		blockedPositions
	);
	// Later, we will determine subcandidates. But for now, just pick the best candidate and place it
	if (candidates.length > 0) {
		puzzle.push(placeCandidate(candidates[0], x, y));
	} else {
		blockedPositions.push([x, y]);
	}
}

function fillNearestOpenSpaces(
	origin: Position,
	dictionaries: TaggedDictionary[],
	seedRef: EmbeddingRef,
	puzzle: PuzzleEntry[],
	blockedPositions: Position[]
): void {
	let dr = 0;
	let found = false;
	while (!found) {
		dr++;
		for (const [x, y] of getManhattanRing(origin, dr)) {
			if (!isPositionAvailable(puzzle, blockedPositions, x, y)) continue;
			found = true;
			fillPosition(x, y, dictionaries, seedRef, puzzle, blockedPositions);
		}
	}
}

function runFillInRounds(
	seedTerms: PuzzleTerm[],
	dictionaries: TaggedDictionary[],
	puzzle: PuzzleEntry[],
	blockedPositions: Position[],
	rounds: number
): void {
	const firstSeedRef = seedTerms[0].ref;
	for (let round = 0; round < rounds; round++) {
		console.log(`Round ${round + 1} of ${rounds}`);
		for (const index of seedTerms.keys()) {
			fillNearestOpenSpaces(
				puzzle[index].position,
				dictionaries,
				firstSeedRef,
				puzzle,
				blockedPositions
			);
		}
	}
}

function coordToChunkIndex(coord: number, chunkSize: number, halfChunkSize: number): number {
	return Math.floor((coord + halfChunkSize) / chunkSize);
}

function formatChunkIndex(index: number): string {
	return index.toString().replace('-', 'm');
}

function createEmptyChunkGrid(size: number, blockChar: string): string[][] {
	return Array.from({ length: size }, () => Array.from({ length: size }, () => blockChar));
}

function writeEntryToChunk(
	grid: string[][],
	entry: PuzzleEntry,
	chunkStartX: number,
	chunkStartY: number,
	chunkSize: number
): void {
	const chunkMaxX = chunkStartX + chunkSize - 1;
	const chunkMaxY = chunkStartY + chunkSize - 1;
	const bounds = getEntryBounds(entry);

	if (
		bounds.maxX < chunkStartX ||
		bounds.minX > chunkMaxX ||
		bounds.maxY < chunkStartY ||
		bounds.minY > chunkMaxY
	) {
		return;
	}

	const [x, y] = entry.position;
	const word = entry.termPair[0];
	const startI =
		entry.direction === 'horizontal' ? Math.max(0, chunkStartX - x) : Math.max(0, chunkStartY - y);
	const endI =
		entry.direction === 'horizontal'
			? Math.min(word.length - 1, chunkMaxX - x)
			: Math.min(word.length - 1, chunkMaxY - y);

	for (let i = startI; i <= endI; i++) {
		const charX = entry.direction === 'horizontal' ? x + i : x;
		const charY = entry.direction === 'horizontal' ? y : y + i;
		grid[charY - chunkStartY][charX - chunkStartX] = word[i];
	}
}

function encodeChunkPreview(grid: string[][], blockChar: string, nonBlockChar: string): string {
	let preview = '';
	let block = false;
	let count = 0;

	for (const row of grid) {
		for (const char of row) {
			if (char === blockChar) {
				if (!block) {
					block = true;
					if (count > 0) preview += `${nonBlockChar}${count}`;
					count = 0;
				}
				count++;
			} else {
				if (block) {
					block = false;
					if (count > 0) preview += `${blockChar}${count}`;
					count = 0;
				}
				count++;
			}
		}
	}

	if (count > 0) {
		preview += `${block ? blockChar : nonBlockChar}${count}`;
	}

	return preview;
}

function serializeChunk(headerData: Header, grid: string[][]): string {
	const preview = encodeChunkPreview(grid, headerData.blockChar, headerData.nonBlockChar);
	return (
		JSON.stringify(headerData) + '\n' + preview + '\n' + grid.map((row) => row.join('')).join('\n')
	);
}

async function writePuzzleChunks(
	puzzle: PuzzleEntry[],
	chunkSize: number,
	halfChunkSize: number,
	outputDir: string
): Promise<void> {
	const { minX, maxX, minY, maxY } = getPuzzleBounds(puzzle);
	const firstChunkIndexX = coordToChunkIndex(minX, chunkSize, halfChunkSize);
	const firstChunkIndexY = coordToChunkIndex(minY, chunkSize, halfChunkSize);
	const lastChunkIndexX = coordToChunkIndex(maxX, chunkSize, halfChunkSize);
	const lastChunkIndexY = coordToChunkIndex(maxY, chunkSize, halfChunkSize);

	const baseHeaderData: Header = {
		version: 1,
		chunkSize,
		blockChar: '#', // black square
		nonBlockChar: '.', // cell (contains a letter)
		topLeft: [-(chunkSize - 1) / 2, -(chunkSize - 1) / 2]
	};

	for (let chunkIndexY = firstChunkIndexY; chunkIndexY <= lastChunkIndexY; chunkIndexY++) {
		for (let chunkIndexX = firstChunkIndexX; chunkIndexX <= lastChunkIndexX; chunkIndexX++) {
			const chunkStartX = chunkIndexX * chunkSize - halfChunkSize;
			const chunkStartY = chunkIndexY * chunkSize - halfChunkSize;
			const headerData: Header = {
				...baseHeaderData,
				topLeft: [chunkStartX, chunkStartY]
			};

			const grid = createEmptyChunkGrid(chunkSize, headerData.blockChar);
			for (const entry of puzzle) {
				writeEntryToChunk(grid, entry, chunkStartX, chunkStartY, chunkSize);
			}

			const data = serializeChunk(headerData, grid);
			const filename = `chunk_${formatChunkIndex(chunkIndexX)}_${formatChunkIndex(chunkIndexY)}`;
			await writeFile(`${outputDir}/${filename}`, data);
		}
	}
}

await mkdir(OUTPUT_DIR, { recursive: true });

const chunkSize = resolveChunkSize();
const halfChunkSize = Math.floor(chunkSize / 2);

const [primaryDictionaries, secondaryDictionaries] = await Promise.all([
	Promise.all(PRIMARY_DICTIONARIES.map((dictName) => loadDictionary(dictName))),
	Promise.all(SECONDARY_DICTIONARIES.map((dictName) => loadDictionary(dictName)))
]);

assertAllCompatibleEmbeddings(
	[...primaryDictionaries, ...secondaryDictionaries].map((dict) => dict.embeddings)
);

const taggedDictionaries: TaggedDictionary[] = [
	...primaryDictionaries.map((dict) => ({ dict, isPrimary: true })),
	...secondaryDictionaries.map((dict) => ({ dict, isPrimary: false }))
];

const seedTerms = selectSeedTerms(primaryDictionaries, N);
const puzzle = placeSeedTermsInCircle(seedTerms, R);
const blockedPositions: Position[] = [];

runFillInRounds(seedTerms, taggedDictionaries, puzzle, blockedPositions, FILL_IN_ROUNDS);
await writePuzzleChunks(puzzle, chunkSize, halfChunkSize, OUTPUT_DIR);
