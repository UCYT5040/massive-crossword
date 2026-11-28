export interface Header {
	version: number;
	chunkSize: number;
	blockChar: string;
	nonBlockChar: string;
	topLeft: [number, number];
}
