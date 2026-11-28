import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Header } from '../src/lib/header';
import { loadDictionary } from './lib/dictionaries';
import {
	assertAllCompatibleEmbeddings,
	cosineSimilarityBetween,
	type EmbeddingRef
} from './lib/embeddings';

const OUTPUT_DIR = './static/chunks';

await mkdir(OUTPUT_DIR, { recursive: true });

let chunkSize = parseInt(process.env.CHUNK_SIZE ?? '') || 257;

if (chunkSize % 2 === 0) chunkSize++;

const halfChunkSize = Math.floor(chunkSize / 2);

/* Seed words:
- Pick the N longest words from the primary dictionaries
- Arrange them in a circle of radius R
- Start with the first seed word, then place the most cosine similar word next to it, and the next most similar on the other side, and continue until all seed words are placed
*/

const N = 10;
const R = 300;
const PRIMARY_DICTIONARIES = ['dictionary1'];
const SECONDARY_DICTIONARIES = ['dictionary2'];

const [primaryDictionaries, secondaryDictionaries] = await Promise.all([
	Promise.all(PRIMARY_DICTIONARIES.map((dictName) => loadDictionary(dictName))),
	Promise.all(SECONDARY_DICTIONARIES.map((dictName) => loadDictionary(dictName)))
]);

assertAllCompatibleEmbeddings(
	[...primaryDictionaries, ...secondaryDictionaries].map((dict) => dict.embeddings)
);

interface PuzzleTerm {
	termPair: [string, string];
	ref: EmbeddingRef;
}

let seedTerms: PuzzleTerm[] = [];
let shortestSeedWordLength = 0;

for (const dict of primaryDictionaries) {
	for (const [index, termPair] of dict.terms.entries()) {
		if (termPair[0].length > shortestSeedWordLength) {
			seedTerms.push({
				termPair,
				ref: {
					embeddings: dict.embeddings,
					index
				}
			});
			seedTerms.sort((a, b) => b.termPair[0].length - a.termPair[0].length);
			if (seedTerms.length > N) {
				seedTerms.pop();
				shortestSeedWordLength = seedTerms[seedTerms.length - 1].termPair[0].length;
			}
		}
	}
}

const puzzle: {
	termPair: [string, string];
	position: [number, number];
	direction: 'horizontal' | 'vertical';
}[] = [];

const firstSeedTerm = seedTerms[0];
const cosineSimilarities: number[] = [];

for (let i = 1; i < seedTerms.length; i++) {
	const similarity = cosineSimilarityBetween(firstSeedTerm.ref, seedTerms[i].ref);
	cosineSimilarities.push(similarity);
}

seedTerms = [
	firstSeedTerm,
	...seedTerms
		.slice(1)
		.map((term, i) => ({ term, i }))
		.sort((a, b) => cosineSimilarities[b.i] - cosineSimilarities[a.i])
		.map(({ term }) => term)
];

for (const [index, seedTerm] of seedTerms.entries()) {
	const angle = 2 * Math.PI * (index / seedTerms.length);
	const slope = Math.tan(angle);
	const direction = Math.abs(slope) < 1 ? 'vertical' : 'horizontal';
	let x = Math.round(R * Math.cos(angle));
	let y = Math.round(R * Math.sin(angle));

	if (direction === 'horizontal') {
		x -= Math.floor(seedTerm.termPair[0].length / 2);
	} else {
		y -= Math.floor(seedTerm.termPair[0].length / 2);
	}

	const position: [number, number] = [x, y];

	puzzle.push({
		termPair: seedTerm.termPair,
		position,
		direction
	});
}

let minX = Infinity;
let maxX = -Infinity;
let minY = Infinity;
let maxY = -Infinity;

for (const entry of puzzle) {
	const [x, y] = entry.position;
	let endX = x;
	let endY = y;

	if (x < minX) minX = x;
	if (y < minY) minY = y;
	if (entry.direction === 'horizontal') {
		endX = x + entry.termPair[0].length - 1;
	} else {
		endY = y + entry.termPair[0].length - 1;
	}
	if (endX > maxX) maxX = endX;
	if (endY > maxY) maxY = endY;
}

// Since the center of the center chunk is (0, 0), add halfChunkSize and just add 1 full chunk extra
const firstChunkIndexX = Math.floor((minX + halfChunkSize) / chunkSize);
const firstChunkIndexY = Math.floor((minY + halfChunkSize) / chunkSize);

const lastChunkIndexX = Math.floor((maxX + halfChunkSize) / chunkSize);
const lastChunkIndexY = Math.floor((maxY + halfChunkSize) / chunkSize);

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

		// TODO: add

		const headerData: Header = {
			...baseHeaderData,
			topLeft: [chunkStartX, chunkStartY]
		};

		const chunk = [];

		for (let i = 0; i < chunkSize; i++) {
			const row = [];
			for (let j = 0; j < chunkSize; j++) {
				row.push(headerData.blockChar);
			}
			chunk.push(row);
		}

		// We will ignore words that span multiple chunks for now
		// TODO: Future optimization: remember what chunks each word is in when placing them

		const chunkMinX = chunkStartX;
		const chunkMaxX = chunkStartX + chunkSize - 1;
		const chunkMinY = chunkStartY;
		const chunkMaxY = chunkStartY + chunkSize - 1;

		for (const entry of puzzle) {
			const [x, y] = entry.position;
			let endX = x;
			let endY = y;

			if (entry.direction === 'horizontal') {
				endX = x + entry.termPair[0].length - 1;
			} else {
				endY = y + entry.termPair[0].length - 1;
			}

			if (endX >= chunkMinX && x <= chunkMaxX && endY >= chunkMinY && y <= chunkMaxY) {
				// Place the word in the chunk
				let startI, endI;
				if (entry.direction === 'horizontal') {
					startI = Math.max(0, chunkMinX - x);
					endI = Math.min(entry.termPair[0].length - 1, chunkMaxX - x);
				} else {
					startI = Math.max(0, chunkMinY - y);
					endI = Math.min(entry.termPair[0].length - 1, chunkMaxY - y);
				}
				for (let i = startI; i <= endI; i++) {
					const char = entry.termPair[0][i];
					const charX = entry.direction === 'horizontal' ? x + i : x;
					const charY = entry.direction === 'horizontal' ? y : y + i;
					chunk[charY - chunkStartY][charX - chunkStartX] = char;
				}
			}
		}

		let preview = '';
		let block: boolean = false;
		let count = 0;

		for (let i = 0; i < chunkSize * chunkSize; i++) {
			const char = chunk[Math.floor(i / chunkSize)][i % chunkSize];
			if (char === headerData.blockChar) {
				if (!block) {
					block = true;
					if (count > 0) {
						preview += `${headerData.nonBlockChar}${count}`;
					}
					count = 0;
				}
				count++;
			} else {
				if (block) {
					block = false;
					if (count > 0) {
						preview += `${headerData.blockChar}${count}`;
					}
					count = 0;
				}
				count++;
			}
		}

		if (count > 0) {
			if (block) {
				preview += `${headerData.blockChar}${count}`;
			} else {
				preview += `${headerData.nonBlockChar}${count}`;
			}
		}

		const data =
			JSON.stringify(headerData) +
			'\n' +
			preview +
			'\n' +
			chunk.map((row) => row.join('')).join('\n');

		const chunkIndexXStr = chunkIndexX.toString().replace('-', 'm');
		const chunkIndexYStr = chunkIndexY.toString().replace('-', 'm');

		await writeFile(`${OUTPUT_DIR}/chunk_${chunkIndexXStr}_${chunkIndexYStr}`, data);
	}
}
