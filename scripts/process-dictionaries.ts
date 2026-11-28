import 'dotenv/config';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';

const NUMERALS = '0123456789';

function processTerm(term: string): string | null {
	if (!term) return null;

	for (const numeral of NUMERALS) {
		if (term.includes(numeral)) {
			return null;
		}
	}

	// Strip whitespace, non-alphabetic characters, and convert to lowercase
	return term.replace(/[^a-zA-Z]/g, '').toLowerCase();
}

const INPUT_PATH = './raw_dictionaries/';
const OUTPUT_PATH = './dictionaries/';

await mkdir(OUTPUT_PATH, { recursive: true });

// dictionary2
const DICTIONARY2_NAME = 'dictionary2';

const dictionary2Raw = await readFile(`${INPUT_PATH}${DICTIONARY2_NAME}.csv`, 'utf-8');

const dictionary2Records = parse(dictionary2Raw, {
	skip_empty_lines: true
});

const dictionary2Map = new Map<string, string[]>();

for (const record of dictionary2Records) {
	const term = processTerm(record[0]);
	const definition = record[2]?.trim();
	if (!term || !definition) continue;

	const definitions = dictionary2Map.get(term);
	if (definitions) {
		if (!definitions.includes(definition)) {
			definitions.push(definition);
		}
	} else {
		dictionary2Map.set(term, [definition]);
	}
}

const dictionary2Processed = Array.from(dictionary2Map.entries(), ([term, definitions]) => [
	term,
	definitions.join(' | ')
]);

const dictionary2Output = stringify(dictionary2Processed, {
	header: false
});

await writeFile(`${OUTPUT_PATH}${DICTIONARY2_NAME}.csv`, dictionary2Output, 'utf-8');
