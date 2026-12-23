import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
} from '@jest/globals';

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  handleCreateAttachment,
  handleCreateFileSend,
  handleGet,
} from '../src/handlers/cli.js';
import { getSchema } from '../src/schemas/cli.js';
import { getTool } from '../src/tools/cli.js';
import { _resetBwInvocationCacheForTests } from '../src/utils/bw-cli.js';
import { validateFilePath } from '../src/utils/security.js';
import {
  runWithStagedDownload,
  runWithStagedUpload,
} from '../src/utils/staging.js';

// A fake `bw` that opens paths the way the real one does. `get item` prints
// the item with its attachments. `get attachment <id>` writes the attachment
// with that id to `{output}{attachment name}` when output ends in a separator
// and to `output` itself otherwise (as CliUtils.saveFile does); it does not
// sanitize the name, so a hostile name in directory form would escape. Uploads
// read `--file` by name. Before opening anything it can swap a path for a
// symlink, simulating a local principal racing the server between validation
// and the `bw` open.
const FAKE_BW = `
const fs = require('fs');
const path = require('path');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const argv = process.argv.slice(2);
const after = (flag) => argv[argv.indexOf(flag) + 1];
const record = (entry) => fs.appendFileSync(config.record, JSON.stringify(entry) + '\\n');
record({ argv });
const attachments = config.attachments || [{ id: 'att-1', fileName: config.attachmentName || 'report.pdf' }];
if (argv[0] === 'get' && argv[1] === 'item') {
  process.stdout.write(JSON.stringify({ id: argv[2], attachments }));
  process.exit(0);
}
for (const swap of config.swaps || []) {
  fs.rmSync(swap.path, { force: true });
  fs.symlinkSync(swap.target, swap.path);
}
if (config.exitCode) {
  process.stderr.write('simulated bw failure');
  process.exit(config.exitCode);
}
if (config.stderr) {
  process.stderr.write(config.stderr);
}
if (argv[0] === 'get' && argv[1] === 'attachment') {
  const attachment = attachments.find((a) => a.id === argv[2]);
  if (!attachment) {
    process.stderr.write('Attachment not found.');
    process.exit(1);
  }
  const output = after('--output');
  const target = output.endsWith(path.sep) ? path.join(output, attachment.fileName) : output;
  fs.writeFileSync(target, config.content);
  process.stdout.write('Saved ' + target);
} else {
  const file = after('--file');
  record({ file, read: fs.readFileSync(file, 'utf8') });
  process.stdout.write('{}');
}
`;

interface FakeBwConfig {
  attachmentName?: string;
  attachments?: { id: string; fileName: string }[];
  content?: string;
  swaps?: { path: string; target: string }[];
  exitCode?: number;
  stderr?: string;
}

type RecordEntry = { argv?: string[]; file?: string; read?: string };

describe('bw reads and writes only the file the server validated', () => {
  const savedCliPath = process.env['BW_CLI_PATH'];
  const savedAllowlist = process.env['BW_ALLOWED_DIRECTORIES'];
  let root: string;
  let bwDir: string;
  let stagingRoot: string;
  let allowedDir: string;
  let outsideDir: string;
  let outsideFile: string;
  let recordFile: string;

  const configure = (config: FakeBwConfig): void => {
    fs.writeFileSync(
      path.join(bwDir, 'config.json'),
      JSON.stringify({ record: recordFile, ...config }),
    );
  };

  const records = (): RecordEntry[] =>
    fs.existsSync(recordFile)
      ? fs
          .readFileSync(recordFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as RecordEntry)
      : [];

  const attachmentDownloads = (): string[][] =>
    records()
      .map((entry) => entry.argv)
      .filter((argv): argv is string[] => argv?.[1] === 'attachment');

  const expectNoStagingLeft = (): void => {
    expect(fs.readdirSync(stagingRoot)).toEqual([]);
  };

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'bw-staging-spec-')),
    );
    bwDir = path.join(root, 'bw');
    stagingRoot = path.join(root, 'staging');
    allowedDir = path.join(root, 'allowed');
    outsideDir = path.join(root, 'outside');
    outsideFile = path.join(outsideDir, 'secret.txt');
    recordFile = path.join(bwDir, 'record.jsonl');
    for (const dir of [bwDir, stagingRoot, allowedDir, outsideDir]) {
      fs.mkdirSync(dir);
    }
    fs.writeFileSync(outsideFile, 'outside-secret');
    fs.writeFileSync(path.join(bwDir, 'fake-bw.cjs'), FAKE_BW);

    process.env['BW_CLI_PATH'] = path.join(bwDir, 'fake-bw.cjs');
    process.env['BW_ALLOWED_DIRECTORIES'] = allowedDir;
    _resetBwInvocationCacheForTests();
    process.env['BW_STAGING_DIRECTORY'] = stagingRoot;
  });

  afterEach(() => {
    delete process.env['BW_STAGING_DIRECTORY'];
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    if (savedCliPath === undefined) delete process.env['BW_CLI_PATH'];
    else process.env['BW_CLI_PATH'] = savedCliPath;
    if (savedAllowlist === undefined)
      delete process.env['BW_ALLOWED_DIRECTORIES'];
    else process.env['BW_ALLOWED_DIRECTORIES'] = savedAllowlist;
    _resetBwInvocationCacheForTests();
  });

  describe('get attachment', () => {
    const download = (output: string, id = 'report.pdf') =>
      handleGet({
        object: 'attachment',
        id,
        itemid: 'item-id',
        output,
      });

    it('should save a normal download at the validated path and report that path', async () => {
      configure({ attachmentName: 'report.pdf', content: 'attachment-bytes' });
      const output = allowedDir + path.sep;
      const target = path.join(allowedDir, 'report.pdf');
      expect(validateFilePath(target)).toBe(true);

      const result = await download(output);

      expect(result.isError).toBe(false);
      expect(result.content[0]!.text).toBe(`Saved ${target}`);
      expect(fs.readFileSync(target, 'utf8')).toBe('attachment-bytes');
      expect(fs.readdirSync(allowedDir)).toEqual(['report.pdf']);
      // bw was given the attachment's exact id and a full file path inside
      // the staging directory, never the output directory.
      const argv = attachmentDownloads()[0]!;
      expect(argv.slice(0, 3)).toEqual(['get', 'attachment', 'att-1']);
      const bwOutput = argv[argv.indexOf('--output') + 1]!;
      expect(path.basename(bwOutput)).toBe('report.pdf');
      expect(path.dirname(path.dirname(bwOutput))).toBe(stagingRoot);
      expectNoStagingLeft();
    });

    it.each([
      ['a parent-directory name', '../../escape.txt'],
      ['a bare ..', '..'],
      ['a name with a separator', 'sub/escape.txt'],
      ['a name with a backslash', '..\\escape.txt'],
    ])(
      'should refuse %s before bw writes anything',
      async (_label, fileName) => {
        configure({
          attachments: [{ id: 'att-1', fileName }],
          content: 'attachment-bytes',
        });

        const result = await download(allowedDir + path.sep, 'att-1');

        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain('not a plain file name');
        expect(attachmentDownloads()).toEqual([]);
        expect(fs.readdirSync(root).sort()).toEqual(
          ['allowed', 'bw', 'outside', 'staging'].sort(),
        );
        expect(fs.readdirSync(allowedDir)).toEqual([]);
        expectNoStagingLeft();
      },
    );

    it('should move only the one file it asked bw to write', async () => {
      // bw is given a full file path, so a name it would join in directory
      // form never reaches it. A bw that writes anything else is refused.
      const result = await runWithStagedDownload(
        allowedDir + path.sep,
        'report.pdf',
        async (stagedFile) => {
          fs.writeFileSync(path.join(path.dirname(stagedFile), 'other'), 'x');
          return { exitCode: 0 };
        },
      );

      expect(result.errorOutput).toContain(
        'did not produce the attachment file',
      );
      expect(fs.readdirSync(allowedDir)).toEqual([]);
      expectNoStagingLeft();
    });

    it.each([
      ['a percent sign', '100%.pdf'],
      ['a percent-encoded-looking sequence', 'a%20b.pdf'],
      ['an NFD name', 'cafe\u0301.pdf'],
      ['an NFC name', 'caf\u00e9.pdf'],
    ])(
      'should save an attachment whose name has %s',
      async (_label, fileName) => {
        configure({
          attachments: [{ id: 'att-1', fileName }],
          content: 'attachment-bytes',
        });
        const target = path.join(allowedDir, fileName);

        const result = await download(allowedDir + path.sep, 'att-1');

        expect(result.isError).toBe(false);
        expect(result.content[0]!.text).toBe(`Saved ${target}`);
        expect(fs.readFileSync(target, 'utf8')).toBe('attachment-bytes');
        expect(fs.readdirSync(allowedDir)).toHaveLength(1);
        expectNoStagingLeft();
      },
    );

    it('should keep the download and pass on stderr when bw exits 0', async () => {
      configure({
        attachmentName: 'report.pdf',
        content: 'attachment-bytes',
        stderr: 'A newer version is available',
      });
      const target = path.join(allowedDir, 'report.pdf');

      const result = await download(allowedDir + path.sep);

      expect(result.isError).toBe(false);
      expect(result.content[0]!.text).toContain(`Saved ${target}`);
      expect(result.content[0]!.text).toContain('A newer version is available');
      expect(fs.readFileSync(target, 'utf8')).toBe('attachment-bytes');
      expectNoStagingLeft();
    });

    it('should match an attachment id in any case, as bw does', async () => {
      configure({
        attachments: [{ id: 'att-1', fileName: 'report.pdf' }],
        content: 'attachment-bytes',
      });
      const target = path.join(allowedDir, 'report.pdf');

      const result = await download(allowedDir + path.sep, 'ATT-1');

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('attachment-bytes');
      expect(attachmentDownloads()[0]!.slice(0, 3)).toEqual([
        'get',
        'attachment',
        'att-1',
      ]);
      expectNoStagingLeft();
    });

    it('should report an attachment the item does not have without downloading', async () => {
      configure({ attachmentName: 'other.pdf', content: 'attachment-bytes' });

      const result = await download(allowedDir + path.sep);

      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('was not found');
      expect(attachmentDownloads()).toEqual([]);
      expectNoStagingLeft();
    });

    it('should create a missing output directory as bw does', async () => {
      configure({ attachmentName: 'report.pdf', content: 'attachment-bytes' });
      const nested = path.join(allowedDir, 'new', 'dir');

      const result = await download(nested + path.sep);

      expect(result.isError).toBe(false);
      expect(fs.readFileSync(path.join(nested, 'report.pdf'), 'utf8')).toBe(
        'attachment-bytes',
      );
      expectNoStagingLeft();
    });

    it('should reject output without a trailing separator before bw runs', async () => {
      configure({ attachmentName: 'report.pdf', content: 'attachment-bytes' });

      const result = await download(allowedDir);

      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(
        'output must be a directory ending in a separator',
      );
      expect(records()).toEqual([]);
      expect(fs.readdirSync(allowedDir)).toEqual([]);
      expectNoStagingLeft();
    });

    it('should refuse a symlink at {output}/{attachment name} and leave its target unchanged', async () => {
      configure({ attachmentName: 'x', content: 'overwritten' });
      fs.symlinkSync(outsideFile, path.join(allowedDir, 'x'));

      const result = await download(allowedDir + path.sep);

      expect(result.isError).toBe(true);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-secret');
      expect(fs.readdirSync(outsideDir)).toEqual(['secret.txt']);
      expect(fs.readdirSync(allowedDir)).toEqual(['x']);
      expectNoStagingLeft();
    });

    it('should write nothing outside the allowlist when the target is swapped for a symlink while bw runs', async () => {
      const target = path.join(allowedDir, 'report.pdf');
      fs.writeFileSync(target, 'previous');
      configure({
        attachmentName: 'report.pdf',
        content: 'overwritten',
        swaps: [{ path: target, target: outsideFile }],
      });

      const result = await download(allowedDir + path.sep);

      expect(result.isError).toBe(true);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-secret');
      expect(fs.readdirSync(outsideDir)).toEqual(['secret.txt']);
      expect(fs.readdirSync(allowedDir)).toEqual(['report.pdf']);
      expectNoStagingLeft();
    });

    it('should write nothing and remove staging when bw fails', async () => {
      configure({ exitCode: 1 });

      const result = await download(allowedDir + path.sep);

      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain('simulated bw failure');
      expect(fs.readdirSync(allowedDir)).toEqual([]);
      expectNoStagingLeft();
    });
  });

  describe.each([
    [
      'create_attachment',
      (filePath: string) =>
        handleCreateAttachment({ filePath, itemId: 'item-id' }),
    ],
    [
      'create_file_send',
      (filePath: string) => handleCreateFileSend({ name: 'Send', filePath }),
    ],
  ])('%s', (_name, upload) => {
    it('should hand bw a staged copy under the original file name', async () => {
      configure({});
      const doc = path.join(allowedDir, 'doc.txt');
      fs.writeFileSync(doc, 'inside-content');

      const result = await upload(doc);

      expect(result.isError).toBe(false);
      const read = records().find((entry) => entry.read !== undefined)!;
      expect(read.read).toBe('inside-content');
      expect(path.basename(read.file!)).toBe('doc.txt');
      expect(read.file!.startsWith(stagingRoot + path.sep)).toBe(true);
      expectNoStagingLeft();
    });

    it('should read nothing outside the allowlist when the file is swapped for a symlink before bw opens it', async () => {
      const doc = path.join(allowedDir, 'doc.txt');
      fs.writeFileSync(doc, 'inside-content');
      configure({ swaps: [{ path: doc, target: outsideFile }] });

      await upload(doc);

      const reads = records().filter((entry) => entry.read !== undefined);
      expect(reads.map((entry) => entry.read)).toEqual(['inside-content']);
      expectNoStagingLeft();
    });

    it('should remove staging when bw fails', async () => {
      configure({ exitCode: 1 });
      const doc = path.join(allowedDir, 'doc.txt');
      fs.writeFileSync(doc, 'inside-content');

      const result = await upload(doc);

      expect(result.isError).toBe(true);
      expectNoStagingLeft();
    });
  });

  describe('runWithStagedUpload', () => {
    // The handlers validate, then stage. These swap the file between those
    // two steps, before the server opens it.
    it('should refuse a file swapped for a symlink after validation', async () => {
      const doc = path.join(allowedDir, 'doc.txt');
      fs.writeFileSync(doc, 'inside-content');
      expect(validateFilePath(doc)).toBe(true);
      fs.rmSync(doc);
      fs.symlinkSync(outsideFile, doc);
      let ran = false;

      const result = await runWithStagedUpload(doc, async () => {
        ran = true;
        return {};
      });

      expect(result.errorOutput).toBeDefined();
      expect(ran).toBe(false);
      expectNoStagingLeft();
    });

    it('should refuse a parent directory swapped for a symlink after validation', async () => {
      // O_NOFOLLOW guards only the last component; the post-open check
      // catches a link earlier in the path.
      const sub = path.join(allowedDir, 'sub');
      fs.mkdirSync(sub);
      const doc = path.join(sub, 'secret.txt');
      fs.writeFileSync(doc, 'inside-content');
      expect(validateFilePath(doc)).toBe(true);
      fs.rmSync(sub, { recursive: true });
      fs.symlinkSync(outsideDir, sub);
      let ran = false;

      const result = await runWithStagedUpload(doc, async () => {
        ran = true;
        return {};
      });

      expect(result.errorOutput).toBeDefined();
      expect(ran).toBe(false);
      expectNoStagingLeft();
    });

    it('should refuse something other than a regular file', async () => {
      const dir = path.join(allowedDir, 'a-directory');
      fs.mkdirSync(dir);

      const result = await runWithStagedUpload(dir, async () => ({}));

      expect(result.errorOutput).toContain('not a regular file');
      expectNoStagingLeft();
    });
  });
});

describe('get output form', () => {
  it('should be described as a directory ending in a separator by both the tool and the schema', () => {
    const properties = getTool.inputSchema.properties as Record<
      string,
      { description: string }
    >;
    expect(properties['output']!.description).toContain(
      'ending in a separator',
    );

    const base = { object: 'attachment', id: 'a', itemid: 'i' } as const;
    const withSeparator = getSchema.safeParse({ ...base, output: '/tmp/' });
    const withoutSeparator = getSchema.safeParse({ ...base, output: '/tmp' });
    expect(withSeparator.success).toBe(true);
    expect(withoutSeparator.success).toBe(false);
    expect(withoutSeparator.error!.issues[0]!.message).toContain(
      'ending in a separator',
    );
  });
});
