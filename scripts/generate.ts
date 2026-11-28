import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Header } from '../src/lib/header';

const OUTPUT_DIR = './static/chunks';

await mkdir(OUTPUT_DIR, { recursive: true });

let chunkSize = parseInt(process.env.CHUNK_SIZE ?? '') || 257;

if (chunkSize % 2 === 0) chunkSize++;

const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function getRandomChar() {
	return chars[Math.floor(Math.random() * chars.length)];
}

// Just generate a random chunk for now

// TODO: Add clues

const header_data: Header = {
	version: 1,
	chunkSize,
	blockChar: '#',
	nonBlockChar: '.',
	topLeft: [-(chunkSize - 1) / 2, -(chunkSize - 1) / 2]
};

const chunk = [];

for (let i = 0; i < chunkSize; i++) {
	const row = [];
	for (let j = 0; j < chunkSize; j++) {
		if (Math.random() < 0.1) {
			row.push('#');
			continue;
		}
		row.push(getRandomChar());
	}
	chunk.push(row);
}

let preview = '';
let block: boolean = false;
let count = 0;

for (let i = 0; i < chunkSize * chunkSize; i++) {
	const char = chunk[Math.floor(i / chunkSize)][i % chunkSize];
	if (char === '#') {
		if (!block) {
			block = true;
			if (count > 0) {
				preview += `${header_data.nonBlockChar}${count}`;
			}
			count = 0;
		}
		count++;
	} else {
		if (block) {
			block = false;
			if (count > 0) {
				preview += `${header_data.blockChar}${count}`;
			}
			count = 0;
		}
		count++;
	}
}

if (count > 0) {
	if (block) {
		preview += `${header_data.blockChar}${count}`;
	} else {
		preview += `${header_data.nonBlockChar}${count}`;
	}
}

const data =
	JSON.stringify(header_data) + '\n' + preview + '\n' + chunk.map((row) => row.join('')).join('\n');

await writeFile(`${OUTPUT_DIR}/chunk_0_0`, data);
