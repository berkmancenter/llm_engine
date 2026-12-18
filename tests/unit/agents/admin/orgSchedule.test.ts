import { weekWindow, easternWeekday, easternHour } from '../../../../src/agents/admin/orgSchedule.js'

describe('weekWindow', () => {
  it('returns the Eastern Monday-Sunday week containing a mid-week reference date', () => {
    // 2026-12-16 is a Wednesday.
    const result = weekWindow(0, new Date('2026-12-16T18:00:00Z'))
    expect(result).toEqual({ startIso: '2026-12-14', endIso: '2026-12-20', label: '2026-12-14 – 2026-12-20' })
  })

  it('returns the following week when weekOffset is 1', () => {
    const result = weekWindow(1, new Date('2026-12-16T18:00:00Z'))
    expect(result).toEqual({ startIso: '2026-12-21', endIso: '2026-12-27', label: '2026-12-21 – 2026-12-27' })
  })

  it('treats a reference date that is itself a Monday as the start of the current week', () => {
    const result = weekWindow(0, new Date('2026-12-14T05:00:00Z'))
    expect(result.startIso).toBe('2026-12-14')
    expect(result.endIso).toBe('2026-12-20')
  })

  it('treats a reference date that is itself a Sunday as the end of the current week', () => {
    const result = weekWindow(0, new Date('2026-12-20T23:00:00Z'))
    expect(result.startIso).toBe('2026-12-14')
    expect(result.endIso).toBe('2026-12-20')
  })
})

describe('easternWeekday', () => {
  it('reads Friday as 5 and Monday as 1, Date.getUTCDay()-style', () => {
    // Noon UTC keeps the Eastern calendar date unambiguous on either side of DST.
    expect(easternWeekday(new Date('2026-12-18T12:00:00Z'))).toBe(5)
    expect(easternWeekday(new Date('2026-12-14T12:00:00Z'))).toBe(1)
  })

  it('rolls a late-evening Eastern time back to the correct earlier UTC day', () => {
    // 11pm Eastern on the 17th is already the 18th in UTC.
    expect(easternWeekday(new Date('2026-12-18T04:00:00Z'))).toBe(4) // Thursday the 17th, Eastern
  })
})

describe('easternHour', () => {
  it('reads the Eastern hour for a UTC instant, accounting for EST (UTC-5) in December', () => {
    expect(easternHour(new Date('2026-12-18T20:00:00Z'))).toBe(15)
    expect(easternHour(new Date('2026-12-15T14:00:00Z'))).toBe(9)
  })

  it('reads midnight Eastern as 0, not 24', () => {
    expect(easternHour(new Date('2026-12-18T05:00:00Z'))).toBe(0)
  })
})
