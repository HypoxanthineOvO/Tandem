/** CSS Modules class-map declaration (tsdown compiles .module.css at build). */
declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}
/** Global stylesheet side effects are bundled by tsdown. */
declare module '*.css'
