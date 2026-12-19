export function isReminderTextWithinLimit(value: string): boolean {
  const limit = 500
  // Each Unicode code point occupies one or two UTF-16 units.
  return value.length <= limit || (value.length <= 2 * limit && Array.from(value).length <= limit)
}
