import css from './ChatView.module.css'

/**
 * Render the decorative activity indicator beside the localized running status.
 * @returns a spinner with a static ring under reduced motion.
 */
export function RunningWhaleTail() {
  return (
    <span className={css.runningIcon} aria-hidden="true">
      <svg width="100%" height="100%" viewBox="0 0 16 16" fill="none">
        <circle cx={8} cy={8} r={5.5} stroke="currentColor" strokeWidth={1.5} strokeDasharray="25 10" strokeLinecap="round" />
      </svg>
    </span>
  )
}
