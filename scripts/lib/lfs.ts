import { open } from 'node:fs/promises';

const POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

/** True when the file is missing or still the small text pointer Git leaves without LFS. */
export async function isLfsPointer(filePath: string): Promise<boolean> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, 'r');
		const buf = Buffer.alloc(POINTER_PREFIX.length);
		const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
		return buf.subarray(0, bytesRead).toString('utf8').startsWith(POINTER_PREFIX);
	} catch {
		return true;
	} finally {
		await handle?.close();
	}
}
