import { describe, expect, it } from 'vitest';
import { importantDateSchema, classifyMemoryCategory, upcomingImportantDates, normalizeMemoryFact } from '../../src/services/importantDates.js';

const date = { title: '妈妈生日', person: '妈妈', date: '12-12', calendar: 'gregorian', repeat: 'yearly', timeZone: 'Asia/Shanghai', remind: true } as const;
const fact = (content = JSON.stringify(date)) => ({ id: 'fact-mom', factKey: 'mother_birthday', category: 'preference', content, confidence: 1, status: 'active', sourceRef: 'chat:main' });

describe('important dates are facts, not preference scripts', () => {
  it('reclassifies legacy birthday keys without turning cake preferences into dates', () => {
    expect(classifyMemoryCategory(fact())).toBe('important_date');
    expect(classifyMemoryCategory({ ...fact(), factKey: 'cake_preference', content: '不喜欢生日蛋糕' })).toBe('preference');
    expect(classifyMemoryCategory({ ...fact(), factKey: 'birthday_cake_preference', content: '喜欢生日蛋糕' })).toBe('preference');
    expect(classifyMemoryCategory({ ...fact(), factKey: 'birthday', content: '喜欢生日蛋糕' })).toBe('preference');
    expect(classifyMemoryCategory({ ...fact(), factKey: 'family_note', content: '妈妈的生日是农历八月初五' })).toBe('important_date');
    expect(classifyMemoryCategory({ ...fact(), factKey: 'family_note', content: '我喜欢生日蛋糕' })).toBe('preference');
    expect(classifyMemoryCategory(fact('妈妈的生日还不知道'))).toBe('important_date');
  });
  it('uses one strict normalization path without interpreting legacy prose as Gregorian', () => {
    expect(normalizeMemoryFact({ ...fact(), content: '妈妈生日还不知道' })).toMatchObject({ category: 'important_date', visibility: 'private', content: '妈妈生日还不知道' });
    expect(() => normalizeMemoryFact({ ...fact(), category: 'important_date', content: JSON.stringify({ ...date, remind: 'false' }) })).toThrow();
    expect(() => normalizeMemoryFact({ ...fact(), category: 'invented' })).toThrow();
  });
  it('rejects impossible Gregorian dates, missing one-off years and invalid timezones', () => {
    for (const patch of [{ date: '02-30' }, { date: '2025-02-29' }, { repeat: 'once' }, { timeZone: 'Mars/Test' }]) {
      expect(importantDateSchema.safeParse({ ...date, ...patch }).success).toBe(false);
    }
    expect(importantDateSchema.safeParse({ ...date, date: '02-29' }).success).toBe(true);
  });
  it('computes upcoming dates in the event timezone and across year rollover', () => {
    expect(upcomingImportantDates([fact()], new Date('2026-12-09T23:30:00Z'))[0]).toMatchObject({ daysUntil: 2, occurrence: '2026-12-12', person: '妈妈' });
    const nextYear = fact(JSON.stringify({ ...date, date: '01-01' }));
    expect(upcomingImportantDates([nextYear], new Date('2026-12-30T00:00:00Z'))[0]?.daysUntil).toBe(2);
  });
  it('does not invent a solar date for lunar, unclear or unstructured legacy memory', () => {
    expect(upcomingImportantDates([fact('妈妈生日是农历八月初五'), fact(JSON.stringify({ ...date, calendar: 'lunar' })), fact(JSON.stringify({ ...date, calendar: 'unknown' }))], new Date('2026-12-09'))).toEqual([]);
  });
  it('excludes forgotten, uncertain, opted-out and out-of-window facts', () => {
    const facts = [{ ...fact(), status: 'deleted' }, { ...fact(), confidence: 0.5 }, fact(JSON.stringify({ ...date, remind: false })), fact(JSON.stringify({ ...date, date: '07-01' }))];
    expect(upcomingImportantDates(facts, new Date('2026-12-09'))).toEqual([]);
  });
  it('does not shift leap-day birthdays to a different day', () => {
    const leap = fact(JSON.stringify({ ...date, date: '02-29' }));
    expect(upcomingImportantDates([leap], new Date('2027-02-27'))).toEqual([]);
    expect(upcomingImportantDates([leap], new Date('2028-02-27'))[0]?.occurrence).toBe('2028-02-29');
  });
});
