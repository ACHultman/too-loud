#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { analyzeLimitsFromEnv } from './analyze.ts';
import { ffmpegTools } from './audio/ffmpeg.ts';
import { openOptionsFromEnv } from './audio/open.ts';
import { ConfigError } from './config.ts';
import { dataDirFromEnv } from './doselog.ts';
import { createServer, SERVER_NAME, SERVER_VERSION, type ServerConfig } from './server.ts';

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
      '',
      'Paths in these variables have to be absolute, or start with ~/. A relative',
      'path is refused at startup: it would depend on the directory the client',
      'started the server in. TOO_LOUD_FFMPEG may also be a bare command name.',
    ].join('\n'),
  );
  process.exit(0);
}

// Settings are read once, before anything is served, so a bad one stops the
// process with a sentence on stderr instead of surfacing in some later call.
let config: ServerConfig | undefined;
try {
  const env = process.env;
  // Not kept: the opener asks again when it needs ffmpeg. Asked here so a bad path is refused now.
  ffmpegTools(env);
  config = {
    open: openOptionsFromEnv(env),
    limits: analyzeLimitsFromEnv(env),
    dataDir: dataDirFromEnv(env),
  };
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  process.stderr.write(`${SERVER_NAME}: ${error.message}\n`);
  // An exit code, not process.exit(): stderr may be a pipe that has not drained.
  process.exitCode = 1;
}

if (config !== undefined) serve(config);

function serve(settings: ServerConfig): void {
  const handle = serveStdio(() => createServer(settings));

  // stdout belongs to the protocol; anything for a human goes to stderr.
  console.error(`${SERVER_NAME} ${SERVER_VERSION} listening on stdio`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void handle.close().finally(() => process.exit(0));
    });
  }
}
