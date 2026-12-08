import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

// POSIX uses kernel-atomic O_RDONLY | O_NONBLOCK | O_NOFOLLOW.
// Windows lacks O_NOFOLLOW in Node's fs.open, so Windows relies on best-effort
// pre+post lstat/fstat dev+ino identity binding within Node API limits.
export async function openRegular(path: string) {
  if (process.platform !== 'win32')
    return open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const entry = await lstat(path, { bigint: true });
  if (entry.isSymbolicLink() || !entry.isFile()) throw new Error('file_not_regular');
  const file = await open(path, 'r');
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile()) throw new Error('file_not_regular');
    if (entry.dev !== actual.dev || entry.ino !== actual.ino) throw new Error('file_changed');
    const post = await lstat(path, { bigint: true });
    if (post.isSymbolicLink() || !post.isFile()) throw new Error('file_not_regular');
    if (post.dev !== actual.dev || post.ino !== actual.ino) throw new Error('file_changed');
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
