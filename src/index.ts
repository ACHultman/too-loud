#!/usr/bin/env node
import { analyzeLimitsFromEnv } from './analyze.ts';
import { ffmpegTools } from './audio/ffmpeg.ts';
import { openOptionsFromEnv } from './audio/open.ts';
import { ConfigError } from './config.ts';
import { dataDirFromEnv } from './doselog.ts';
import { serve } from './serve.ts';
import { createServer, SERVER_NAME, SERVER_VERSION, type ServerConfig } from './server.ts';

const HELP = `${SERVER_NAME} ${SERVER_VERSION}
An MCP server for loudness measurement and noise-dose arithmetic.
It speaks MCP over stdio and is meant to be started by an MCP client, not run by hand.

Usage: ${SERVER_NAME} [--version | --help]

Environment:
  TOO_LOUD_ALLOWED_DIRS  Only read audio under these directories (path-list).
  TOO_LOUD_MAX_FILE_MB   Largest file to open. Default 2048.
  TOO_LOUD_TIMEOUT_S     Time limit for one measurement. Default 180.
  TOO_LOUD_FFMPEG        Path to ffmpeg, or "off" to never use it.
  TOO_LOUD_DATA_DIR      Where the dose log lives. Default ~/.too-loud.

Paths in these variables have to be absolute, or start with ~/. A relative
path is refused at startup: it would depend on the directory the client
started the server in. TOO_LOUD_FFMPEG may also be a bare command name.

https://github.com/ACHultman/too-loud
`;

/** Read once, before anything is served, so a bad setting stops the process with a sentence. */
function settings(env: NodeJS.ProcessEnv): ServerConfig {
  // Not kept: the opener asks again when it needs ffmpeg. Asked here so a bad path is refused now.
  ffmpegTools(env);
  return {
    open: openOptionsFromEnv(env),
    limits: analyzeLimitsFromEnv(env),
    dataDir: dataDirFromEnv(env),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  // No process.exit() after these: it can cut off output still on its way down a pipe.
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(HELP);
    return;
  }
  if (args.length > 0) {
    // Starting anyway would leave a typo waiting on stdin for a client that is not there.
    process.stderr.write(
      `${SERVER_NAME}: unknown argument ${JSON.stringify(args[0])}. Try --help.\n`,
    );
    process.exitCode = 2;
    return;
  }

  const config = settings(process.env);
  // One factory for both protocol eras; what goes wrong inside the SDK is logged to stderr.
  const handle = serve(() => createServer(config));

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void handle.close().finally(() => process.exit(0));
    });
  }

  // stdout belongs to the protocol; anything for a human goes to stderr.
  // Said last: whoever reads this line may act on it at once, and a signal
  // sent before the handlers above were in place would kill the process outright.
  console.error(`${SERVER_NAME} ${SERVER_VERSION} listening on stdio`);
}

try {
  main();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  process.stderr.write(`${SERVER_NAME}: ${error.message}\n`);
  // An exit code, not process.exit(): stderr may be a pipe that has not drained.
  process.exitCode = 1;
}
