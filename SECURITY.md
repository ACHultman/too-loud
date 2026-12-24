# Security

## Reporting a problem

Use GitHub's private vulnerability reporting: <https://github.com/ACHultman/too-loud/security/advisories/new>. It goes to me and nobody else. Please do not open a public issue for something exploitable.

I am one person. I will answer when I can and I will not promise a time. The latest release is the only version that gets fixes.

## What the server does

It runs on your machine as you, started by an MCP client, and talks to that client over stdio. It makes no network connections. It does three things with the outside world:

- It opens audio files for reading, at paths the client gives it.
- It may start `ffmpeg` and `ffprobe`, if installed, to decode a format it does not read itself.
- It reads and writes one JSON file, the dose log, in `~/.too-loud` or `TOO_LOUD_DATA_DIR`, with a lock file and a temporary file beside it while a write is in progress.

## What it defends against

The caller is a language model, and the path it passes may have come from a web page or a document. The files are untrusted too. So:

- **Paths.** Only absolute local paths, `~/` paths and `file://` URIs for this machine. Other URL schemes, UNC and device paths are refused. Symlinks are resolved first and the real path is checked against `TOO_LOUD_ALLOWED_DIRS` when that is set. Only regular files are opened.
- **What comes back.** The tool returns measurements and a format description. It never returns file contents. An error says whether a path exists and whether it is audio. An unexpected exception is written to the server's stderr; the model is told only that the server failed.
- **Arguments.** Every tool input is a closed schema. A parameter it does not list is refused before the tool runs.
- **Settings.** A relative path in `TOO_LOUD_DATA_DIR`, `TOO_LOUD_ALLOWED_DIRS` or `TOO_LOUD_FFMPEG` is refused at startup, so the working directory a client happens to use never decides where the log goes or which directory is allowed.
- **Hostile files.** The WAV, AIFF and FLAC decoders are written in TypeScript with no native code. Sizes and counts in headers are checked against the file. Decoding memory is bounded: audio is streamed in blocks and FLAC through a window that stops growing at 64 MiB. There are limits on file size (`TOO_LOUD_MAX_FILE_MB`), wall time (`TOO_LOUD_TIMEOUT_S`) and programme length.
- **ffmpeg.** `ffmpeg` and `ffprobe` are started without a shell, with the path as a single argument, with `-protocol_whitelist` limited to local files and `-format_whitelist` set to a fixed list of audio demuxers, so a playlist or a text file full of URLs is not followed.

## What it does not defend against

- **No allow-list, no boundary.** Unless you set `TOO_LOUD_ALLOWED_DIRS`, the server will try to open any file you can read. It reveals whether the file exists and, if it is audio, how loud it is.
- **A race.** The path is checked and then opened. Someone who can already write to your disk could swap the file in between. They do not need this server to hurt you.
- **Bugs in ffmpeg.** A file handed to ffmpeg is parsed by ffmpeg's native code. Set `TOO_LOUD_FFMPEG=off` to stop that; you then get WAV, AIFF and FLAC only.
- **The dose log.** It is plain JSON, unencrypted, readable by you and anything running as you. Its lock is advisory: it keeps copies of this server from overwriting each other, not another program from editing the file.
- **Whoever starts the server.** The environment variables are trusted. So is the MCP client.
- **Slow files.** A file built to be expensive to decode will use a CPU core until the time limit.

## The web page

<https://achultman.github.io/too-loud/> is static files on GitHub Pages. It has no backend. A file you give it is read, decoded and measured inside the tab.

- **Its policy forbids connections.** Each page carries a Content-Security-Policy with `default-src 'none'` and `connect-src 'none'`: scripts and styles only from the site itself, nothing inline, and no `fetch`, XHR, WebSocket or beacon to anywhere. A browser test records every request the page makes, and tries a `fetch` and an image request to another origin from inside it to see them refused.
- **File names and contents are never parsed as HTML.** Everything the page writes into itself goes in as text.
- **The decoder is the browser's.** A hostile audio file is parsed by the browser's native media code, in the browser's sandbox, not by anything in this repository.
- **What it does not defend against.** The policy is a `<meta>` element, because GitHub Pages cannot send headers, so it cannot stop another site framing the page. Whoever controls this repository or GitHub Pages controls what the page does; the footer names the commit it was built from. GitHub sees the request for the page itself, like any host.

## Installing

Nothing is on npm. Installing from GitHub with `npx` runs this repository's build on your machine, along with whatever its dependencies do at install time. Pin a tag, and read the code if that matters to you.
