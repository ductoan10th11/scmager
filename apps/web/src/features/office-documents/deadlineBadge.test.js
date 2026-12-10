import { describe, expect, it } from 'vitest'
import { deadlineBadge } from './deadlineBadge'

// Deadlines are stored as the end of the day in Vietnam.
const due = (day) => `${day}T23:59:59.999+07:00`
const at = (time) => new Date(`2026-12-10T${time}+07:00`)
const open = (day, time = '09:00:00') => deadlineBadge({ deadlineStatus: 'PENDING', dueAt: due(day) }, at(time))

describe('deadlineBadge', () => {
  it('counts calendar days in Vietnam, whatever the hour', () => {
    for (const time of ['00:05:00', '09:00:00', '23:50:00']) {
      expect(open('2026-12-14', time)).toMatchObject({ label: '4 ngày', title: 'Còn hạn 4 ngày' })
      expect(open('2026-12-10', time)).toMatchObject({ label: 'Hôm nay' })
      expect(open('2026-12-09', time)).toMatchObject({ label: '1 ngày', title: 'Quá hạn 1 ngày' })
    }
  })

  it('is blue with time left, yellow on the day and red when late', () => {
    expect(open('2026-12-11').class).toContain('sky')
    expect(open('2026-12-10').class).toContain('yellow')
    expect(open('2026-12-07').class).toContain('rose')
  })

  it('keeps the wording of finished tasks and shows nothing without a deadline', () => {
    expect(deadlineBadge({ deadlineStatus: 'DONE_LATE', dueAt: due('2026-12-01') }).label).toBe('Đã làm chậm hạn')
    expect(deadlineBadge({ deadlineStatus: 'NO_DEADLINE' })).toBe(null)
    expect(deadlineBadge(undefined)).toBe(null)
  })
})
