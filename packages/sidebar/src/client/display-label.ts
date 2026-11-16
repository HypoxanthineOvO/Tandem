/** Remove VSP's trailing identity marker in display text only. */
export function displayTaskLabel(label: string): string {
  return label.replace(/\s\[[^\]]*:[0-9a-f-]{8,}\]$/i, '')
}
