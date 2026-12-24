import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { SERVER_NAME } from './server.ts';

type ServeOptions = NonNullable<Parameters<typeof serveStdio>[1]>;

/**
 * serveStdio with the one option that must not be left out. It reads the
 * client's opening message and serves whichever protocol era it speaks, and
 * it reports what goes wrong on the way (a factory that throws, a message
 * that is not JSON-RPC) to `onerror` and nowhere else. v0.1.0 passed no
 * `onerror`, so those failures were invisible: the client saw a server that
 * never answered and the server's log said nothing.
 *
 * stderr, because stdout belongs to the protocol.
 */
export function serve(
  factory: () => McpServer,
  options: Pick<ServeOptions, 'transport'> = {},
): StdioServerHandle {
  return serveStdio(factory, {
    ...options,
    onerror: (error) => {
      console.error(`${SERVER_NAME}:`, error);
    },
  });
}
