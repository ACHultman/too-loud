import os from 'node:os';
import path from 'node:path';

/**
 * A setting the server cannot start with. The message is for the person who
 * wrote the client's config file: it names the variable and what would be right.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * One rule for every path this server reads from its environment.
 *
 * It has to be absolute. `~` and a leading `~/` (or `~\` on Windows) are
 * expanded to the home directory, because MCP client config files pass
 * environment values through without a shell, and an unexpanded `~` would
 * otherwise be a directory named `~`. Anything else is refused: a relative
 * path would be taken from the working directory, and a server's working
 * directory is whatever the client happened to start it in.
 *
 * Pure: the platform and home directory are arguments, so the Windows rules
 * are tested on Linux and the other way round.
 */
export function absolutePathSetting(
  variable: string,
  value: string,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  what = `${variable} is`,
): string {
  const rules = platform === 'win32' ? path.win32 : path.posix;
  if (value === '~') return home;
  if (value.startsWith('~/') || (platform === 'win32' && value.startsWith('~\\'))) {
    return rules.join(home, value.slice(2));
  }
  if (!rules.isAbsolute(value)) {
    throw new ConfigError(
      `${what} ${JSON.stringify(value)}. It has to be an absolute path, or start with ~/. ` +
        'A relative path would depend on the directory the MCP client started the server in.',
    );
  }
  return value;
}
