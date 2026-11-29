import 'dotenv/config';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { stringify } from 'csv-stringify/sync';

interface WiktextractSense {
	glosses?: string[];
	tags?: string[];
}

interface WiktextractEntry {
	word?: string;
	lang_code?: string;
	pos?: string;
	tags?: string[];
	senses?: WiktextractSense[];
}

const INPUT_PATH = './raw_dictionaries/';
const OUTPUT_PATH = './dictionaries/';
const DICTIONARY2_NAME = 'dictionary2';

const MAX_TERM_LENGTH = 25;
const MAX_DEFINITIONS_PER_TERM = 5;
const PROGRESS_INTERVAL = 250_000;
const WRITE_BATCH_SIZE = 5000;

const SKIP_POS = new Set([
	'affix',
	'prefix',
	'suffix',
	'infix',
	'interfix',
	'circumfix',
	'combining_form',
	'symbol',
	'punct',
	'character',
	'proverb'
]);

const SKIP_SENSE_TAGS = new Set([
	'no-gloss',
	'obsolete',
	'archaic',
	'dated',
	'rare',
	'uncommon',
	'misspelling',
	'nonstandard',
	'dialectal',
	'alt-of',
	'alternative',
	'morpheme',
	'pronunciation-spelling',
	'eye-dialect',
	'proscribed',
	'typo'
]);

function hasSkippedTag(tags?: string[]): boolean {
	return tags?.some((tag) => SKIP_SENSE_TAGS.has(tag)) ?? false;
}

function hasNonAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) > 0x7f) return true;
	}
	return false;
}

function processTerm(rawWord: string): string | null {
	if (!rawWord || rawWord.startsWith('-') || rawWord.endsWith('-')) {
		return null;
	}

	const normalized = rawWord.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
	if (/[0-9]/.test(normalized) || hasNonAscii(normalized)) {
		return null;
	}

	const cleaned = normalized.replace(/[^a-zA-Z]/g, '').toLowerCase();
	if (cleaned.length === 0 || cleaned.length > MAX_TERM_LENGTH) {
		return null;
	}

	return cleaned;
}

function addDefinitions(
	map: Map<string, string[]>,
	term: string,
	senses: WiktextractSense[]
): void {
	let definitions = map.get(term);
	if (definitions && definitions.length >= MAX_DEFINITIONS_PER_TERM) {
		return;
	}

	for (const sense of senses) {
		if (hasSkippedTag(sense.tags)) continue;

		const rawGloss = sense.glosses?.[sense.glosses.length - 1];
		const definition = rawGloss?.replace(/\s+/g, ' ').trim();
		if (!definition) continue;

		if (!definitions) {
			definitions = [definition];
			map.set(term, definitions);
		} else if (!definitions.includes(definition)) {
			definitions.push(definition);
		}

		if (definitions.length >= MAX_DEFINITIONS_PER_TERM) {
			break;
		}
	}
}

async function writeDictionaryCsv(outputPath: string, map: Map<string, string[]>): Promise<void> {
	const sortedTerms = Array.from(map.keys()).sort();
	const outStream = createWriteStream(outputPath, { encoding: 'utf-8' });

	for (let i = 0; i < sortedTerms.length; i += WRITE_BATCH_SIZE) {
		const end = Math.min(i + WRITE_BATCH_SIZE, sortedTerms.length);
		const batch: [string, string][] = [];
		for (let j = i; j < end; j++) {
			const term = sortedTerms[j];
			const definitions = map.get(term);
			if (definitions) {
				batch.push([term, definitions.join(' | ')]);
			}
		}
		const csvChunk = stringify(batch, { header: false });
		if (!outStream.write(csvChunk)) {
			await once(outStream, 'drain');
		}
	}

	outStream.end();
	await finished(outStream);
}

await mkdir(OUTPUT_PATH, { recursive: true });

const inputFile = `${INPUT_PATH}${DICTIONARY2_NAME}.jsonl`;
const outputFile = `${OUTPUT_PATH}${DICTIONARY2_NAME}.csv`;
const dictionary2Map = new Map<string, string[]>();

const rl = createInterface({
	input: createReadStream(inputFile, { encoding: 'utf-8' }),
	crlfDelay: Infinity
});

let lineCount = 0;
for await (const line of rl) {
	lineCount++;
	if (!line.trim()) continue;

	const entry = JSON.parse(line) as WiktextractEntry;
	if (entry.lang_code && entry.lang_code !== 'en') continue;
	if (entry.pos && SKIP_POS.has(entry.pos)) continue;
	if (hasSkippedTag(entry.tags)) continue;
	if (!entry.word || !Array.isArray(entry.senses)) continue;

	const term = processTerm(entry.word);
	if (!term) continue;

	addDefinitions(dictionary2Map, term, entry.senses);

	if (lineCount % PROGRESS_INTERVAL === 0) {
		console.log(
			`Processed ${lineCount.toLocaleString()} lines (${dictionary2Map.size.toLocaleString()} unique terms)...`
		);
	}
}

console.log(`Writing ${dictionary2Map.size.toLocaleString()} unique terms to ${outputFile}...`);
await writeDictionaryCsv(outputFile, dictionary2Map);
console.log(`Wrote ${dictionary2Map.size.toLocaleString()} unique terms to ${outputFile}.`);
