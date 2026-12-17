/**
 * The page's Content-Security-Policy: the production server and the Vite dev server both send it.
 * The page may only talk to its own origin: hand tracking's WebAssembly runs here ('wasm-unsafe-eval',
 * workers from blob:), but MediaPipe's usage logger (it tries odml.pa.googleapis.com), and any other
 * library's telemetry, cannot reach an endpoint. This is what makes "nothing about the camera leaves
 * this device" enforceable, not just a promise.
 * `dev`: Vite's dev page also needs its inline React refresh preamble and its hot-reload websocket,
 * and OpenUI's dev-only devtools widget, which react-lang loads as a script from jsDelivr. It may run,
 * but like everything else it cannot send anything anywhere (connect-src stays this origin).
 */
export function contentSecurityPolicy(dev = false): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${dev ? " 'unsafe-inline' https://cdn.jsdelivr.net" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    // photos are read from blob: URLs; three.js decodes textures from blob: and data: URLs
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob: mediastream:",
    "worker-src 'self' blob:",
    `connect-src 'self' blob: data:${dev ? " ws: wss:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}
