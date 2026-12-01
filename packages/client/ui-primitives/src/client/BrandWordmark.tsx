import { FishLogo } from './FishLogo.tsx'
import type { IconProps } from './icons/props.ts'

/** Display options for the Tandem wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the decorative Tandem wordmark.
 * @param props - height in pixels (defaults to 24), optional class and mark visibility.
 * @returns the wordmark SVG.
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const nameWidth = 73
  const markWidth = includeMark ? 26 : 0
  const width = nameWidth + markWidth
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={`0 0 ${width} 24`}
      aria-hidden="true"
    >
      {includeMark && <FishLogo />}
      <text
        x={markWidth}
        y={18}
        fill="currentColor"
        fontSize={18}
        fontWeight={500}
        textLength={nameWidth - 1}
        lengthAdjust="spacingAndGlyphs"
      >
        Tandem
      </text>
    </svg>
  )
}
