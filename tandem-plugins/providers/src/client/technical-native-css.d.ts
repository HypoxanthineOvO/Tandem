/** Class maps from native fallback CSS modules; plain plugin styles remain strings. */
declare module '*.module.css' { const classes: Readonly<Record<string, string>>; export default classes; }
