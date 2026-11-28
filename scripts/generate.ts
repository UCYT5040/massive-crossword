import { mkdir } from 'node:fs/promises';

const OUTPUT_DIR = './static/chunks';

await mkdir(OUTPUT_DIR);
