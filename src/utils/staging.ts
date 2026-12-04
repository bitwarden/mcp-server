/**
 * Staged file access for `bw` commands that read or write a user-supplied
 * path.
 *
 * `bw` opens files by name in a separate process, some time after
 * validateFilePath() has checked the name, and follows symlinks when it does.
 * Handing it the validated string would let anything that can write to an
 * allowed directory substitute a link in between. Instead, `bw` only ever
 * sees a fresh staging directory that the server created for the call and
 * that no other user can write to. The server itself opens the validated
 * file without following links and proves the open file is the one at the
 * validated location before any data moves.
 */

import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validateFilePath } from './security.js';
import type { CliResponse } from './types.js';

const COPY_CHUNK_BYTES = 1024 * 1024;

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
// Absent on Windows, where links are caught by the lstat comparison instead.
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// Keeps an open of a FIFO swapped in for the file from blocking.
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/**
 * The directory staging directories are created in. `BW_STAGING_DIRECTORY`
 * overrides os.tmpdir() for a `bw` that cannot see the system temp directory,
 * such as the strictly confined snap, which has a private /tmp.
 */
function stagingRoot(): string {
  return process.env['BW_STAGING_DIRECTORY'] || os.tmpdir();
}

class StagingError extends Error {}

/**
 * Creates a staging directory, runs `use` with it, and removes it whether
 * `use` succeeds or fails. mkdtemp creates the directory with mode 0700, and
 * os.tmpdir() is per-user on Windows.
 */
async function withStagingDirectory<T>(
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(stagingRoot(), 'bw-mcp-'));
  try {
    return await use(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function isSameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Proves that `handle` is the regular file found at `filePath`, with no link
 * at or below the allowlist entry: the path still validates, and lstat on it
 * names the same file as the open handle. This catches a link swapped in at
 * any component before the open, whether or not it was swapped back.
 */
async function assertOpenedAt(
  handle: fs.promises.FileHandle,
  filePath: string,
): Promise<void> {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile()) {
    throw new StagingError(`${filePath} is not a regular file`);
  }
  if (!validateFilePath(filePath)) {
    throw new StagingError(
      `${filePath} changed after validation and is no longer an allowed path`,
    );
  }
  const current = await fs.promises.lstat(filePath, { bigint: true });
  if (!isSameFile(opened, current)) {
    throw new StagingError(`${filePath} changed after validation`);
  }
}

/** Copies all of `from` into `to` through the open handles. */
async function copyHandle(
  from: fs.promises.FileHandle,
  to: fs.promises.FileHandle,
): Promise<void> {
  const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
  for (;;) {
    const { bytesRead } = await from.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      return;
    }
    let offset = 0;
    while (offset < bytesRead) {
      const { bytesWritten } = await to.write(
        buffer,
        offset,
        bytesRead - offset,
      );
      offset += bytesWritten;
    }
  }
}

function toErrorResponse(error: unknown): CliResponse {
  const message = error instanceof Error ? error.message : String(error);
  return { errorOutput: `Error: ${message}` };
}

/**
 * Copies the validated file at `filePath` into a staging directory under its
 * own base name (which `bw` uses as the attachment or Send file name) and
 * runs `run` with the staged copy's path.
 */
export async function runWithStagedUpload(
  filePath: string,
  run: (stagedPath: string) => Promise<CliResponse>,
): Promise<CliResponse> {
  try {
    return await withStagingDirectory(async (dir) => {
      const stagedPath = path.join(dir, path.basename(filePath));
      const source = await fs.promises.open(
        filePath,
        O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
      );
      try {
        await assertOpenedAt(source, filePath);
        const staged = await fs.promises.open(
          stagedPath,
          O_WRONLY | O_CREAT | O_EXCL,
          0o600,
        );
        try {
          await copyHandle(source, staged);
        } finally {
          await staged.close();
        }
      } finally {
        await source.close();
      }
      return await run(stagedPath);
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * A single file name: not empty, not `.` or `..`, and free of separators, so
 * joining it to a directory names an entry directly inside that directory.
 */
export function isPlainFileName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

/** lstat that reports a missing entry as undefined. */
async function lstatIfPresent(entry: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Moves the file `bw` wrote at `{stagingDir}/{name}` to `{outputDir}{name}`
 * and returns that path. The output directory is validated, and the name is a
 * plain file name, so the target is an entry directly inside a validated
 * directory; an existing entry there must be a regular file, never a link.
 * The data is written through a newly created temporary file that is proven
 * to sit in the validated directory, then renamed into place. rename replaces
 * whatever is at the target rather than following it.
 */
async function moveStagedFile(
  stagingDir: string,
  name: string,
  outputDir: string,
): Promise<string> {
  const names = await fs.promises.readdir(stagingDir);
  const stagedPath = path.join(stagingDir, name);
  const stagedStats = await lstatIfPresent(stagedPath);
  if (names.length !== 1 || !stagedStats?.isFile()) {
    throw new StagingError('bw did not produce the attachment file');
  }

  const target = path.join(outputDir, name);
  const assertTargetAllowed = async (): Promise<void> => {
    if (!validateFilePath(outputDir)) {
      throw new StagingError(`${outputDir} is not an allowed path`);
    }
    const existing = await lstatIfPresent(target);
    if (existing && !existing.isFile()) {
      throw new StagingError(`${target} exists and is not a regular file`);
    }
  };
  await assertTargetAllowed();
  // `bw` creates a missing output directory itself; keep that behavior.
  await fs.promises.mkdir(outputDir, { recursive: true, mode: 0o700 });
  await assertTargetAllowed();

  const tempPath = path.join(
    outputDir,
    `.bw-mcp-${randomBytes(8).toString('hex')}.tmp`,
  );
  const temp = await fs.promises.open(
    tempPath,
    O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW,
    0o600,
  );
  let moved = false;
  try {
    await assertOpenedAt(temp, tempPath);
    const staged = await fs.promises.open(
      stagedPath,
      O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
    );
    try {
      await copyHandle(staged, temp);
    } finally {
      await staged.close();
    }
    await assertTargetAllowed();
    await fs.promises.rename(tempPath, target);
    moved = true;
  } finally {
    await temp.close();
    if (!moved) {
      await fs.promises.unlink(tempPath).catch(() => undefined);
    }
  }
  return target;
}

/**
 * Runs `run` with `{staging directory}/{fileName}` as `bw`'s output, a full
 * file path that `bw` writes as given, then moves that file to
 * `{outputDir}{fileName}`, where `outputDir` is a validated directory ending
 * in a separator. Success is judged by `bw`'s exit code: nothing is written
 * to `outputDir` unless `bw` exits 0, and anything `bw` printed to stderr on
 * a successful run is passed on after the saved path.
 */
export async function runWithStagedDownload(
  outputDir: string,
  fileName: string,
  run: (stagedFile: string) => Promise<CliResponse>,
): Promise<CliResponse> {
  if (!isPlainFileName(fileName)) {
    return {
      errorOutput: `Error: attachment name ${JSON.stringify(fileName)} is not a plain file name`,
    };
  }
  try {
    return await withStagingDirectory(async (dir) => {
      const response = await run(path.join(dir, fileName));
      if (response.exitCode !== 0) {
        return {
          ...response,
          errorOutput: response.errorOutput ?? 'Error: bw did not complete',
        };
      }
      const target = await moveStagedFile(dir, fileName, outputDir);
      const saved = `Saved ${target}`;
      return {
        output: response.errorOutput
          ? `${saved}\nbw also reported: ${response.errorOutput}`
          : saved,
      };
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
