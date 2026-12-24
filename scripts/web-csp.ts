/**
 * GitHub Pages cannot send headers, so the policy is a meta element. Nothing
 * may load from anywhere but this site, nothing inline runs, and the page may
 * not open a connection at all: `connect-src 'none'` is what makes "the file
 * never leaves your machine" something the browser enforces.
 */
export const CSP: string = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'none'",
  "media-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
