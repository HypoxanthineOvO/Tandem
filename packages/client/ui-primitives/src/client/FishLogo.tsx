import { useId } from 'react'
import type { IconProps } from './icons/props.ts'

/** Native dimensions of the Tandem mark in SVG user units. */
export const FISH_LOGO_VIEWBOX = { width: 100, height: 100 }

const bar = 'M13 13H87L92 18.5H60C54.5 18.5 52.5 22 52.5 29V36L47.5 39V29C47.5 22 45.5 18.5 40 18.5H8L13 13Z'
const coral = 'M8 18.5L14 25.5H37L43 34V82L38 77.5V37L34.5 31.5H12L8 18.5Z'
const spine = 'M52.5 24V38.5C52.5 41 47.5 43.5 47.5 47.5V86.5L43 91L38.5 86.5V46C38.5 41.5 45.5 38.5 47.5 35.5V24H52.5Z'
const emerald = 'M92 18.5L86 25.5H63L52.5 36.5V44L65.5 31.5H88L92 18.5Z'

/** Main filled contours of the Tandem mark for consumers that supply their own SVG presentation. */
export const FISH_LOGO_PATH = `${bar}${coral}${spine}${emerald}`

/**
 * Render the decorative Tandem mark. The export name is retained for existing consumers.
 * @param props - square pixel size (defaults to 24) and optional placement class.
 * @returns the mark SVG.
 */
export function FishLogo({ size = 24, className }: IconProps) {
  const id = useId()
  const barId = `${id}-bar`
  const spineId = `${id}-spine`
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox={`0 0 ${FISH_LOGO_VIEWBOX.width} ${FISH_LOGO_VIEWBOX.height}`}
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={barId} x1={8} y1={14} x2={92} y2={14} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F59E0B" />
          <stop offset="50%" stopColor="#FFB840" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
        <linearGradient id={spineId} x1={50} y1={18} x2={43} y2={91} gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFB840" />
          <stop offset="35%" stopColor="#7DD3FC" />
          <stop offset="100%" stopColor="#06B6D4" />
        </linearGradient>
      </defs>
      <path d={bar} fill={`url(#${barId})`} />
      <path d={coral} fill="#F2895C" />
      <path d="M22 39H30L37 46V82L37 47L30 39" stroke="#F2895C" strokeWidth={4.5} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={19} cy={39} r={5} fill="#F2895C" />
      <path d={spine} fill={`url(#${spineId})`} />
      <path d={emerald} fill="#22C98A" />
      <path d="M77 39H66L52.5 52.5V60L67.5 44.5H77" stroke="#22C98A" strokeWidth={4.5} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={80} cy={39} r={5} fill="#22C98A" />
      <path d="M68 55H58.5L48 65.5V86.5L53.5 81.5V68L60 61H68" stroke="#6366F1" strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={71} cy={55} r={5} fill="#6366F1" />
    </svg>
  )
}
