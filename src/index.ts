#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { analyzeLimitsFromEnv } from './analyze.ts';
import { openOptionsFromEnv } from './audio/open.ts';
import { dataDirFromEnv } from './doselog.ts';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.ts';

const arg = process.argv[2];
if (arg === '--version' || arg === '-v') {
  console.log(SERVER_VERSION);
  process.exit(0);
}
if (arg === '--help' || arg === '-h') {
  console.log(
    [
      `${SERVER_NAME} ${SERVER_VERSION}`,
      'An MCP server for loudness measurement and noise-dose arithmetic.',
      'It speaks MCP over stdio and is meant to be started by an MCP client.',
      '',
      'Environment:',
      '  TOO_LOUD_ALLOWED_DIRS  Only read audio under these directories (path-list).',
      '  TOO_LOUD_MAX_FILE_MB   Largest file to open. Default 2048.',
      '  TOO_LOUD_TIMEOUT_S     Time limit for one measurement. Default 180.',
      '  TOO_LOUD_FFMPEG        Path to ffmpeg, or "off" to never use it.',
      '  TOO_LOUD_DATA_DIR      Where the dose log lives. Default ~/.too-loud.',
    ].join('\n'),
  );
  process.exit(0);
}

const handle = serveStdio(() =>
  createServer({
    open: openOptionsFromEnv(),
    limits: analyzeLimitsFromEnv(),
    dataDir: dataDirFromEnv(),
  }),
);

// stdout belongs to the protocol; anything for a human goes to stderr.
console.error(`${SERVER_NAME} ${SERVER_VERSION} listening on stdio`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}
