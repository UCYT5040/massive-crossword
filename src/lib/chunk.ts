import type { Header } from './header';

export interface Chunk {
	header: Header;
	rows: string[];
	preview: string;
}
