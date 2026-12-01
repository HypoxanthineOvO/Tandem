import { IconAgentPresetOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'

/**
 * Render the preset's decorative artwork.
 * @param props - optional image URL, size and placement class.
 * @returns the custom mark or the generic preset glyph.
 */
export function AgentPresetIcon({ icon, size = 18, className }: {
  icon?: string | undefined
  size?: number
  className?: string | undefined
}) {
  if (icon === undefined) return <IconAgentPresetOutlineRegular size={size} className={className} />
  return (
    <span aria-hidden="true" className={className} style={{
      display: 'inline-block', width: size, height: size, flex: 'none',
      backgroundColor: 'currentColor', mask: `url(${JSON.stringify(icon)}) center / contain no-repeat`,
    }} />
  )
}
