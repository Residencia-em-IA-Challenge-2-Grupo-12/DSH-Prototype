import { createHash, randomUUID } from 'node:crypto';
import { calendarBoundaryMs as millis, intervalsOverlap as overlaps, isBusyCalendarEvent } from '../calendar-time.mjs';
import { DEFAULT_TIMEZONE_OFFSET, FIXED_TODAY, addDaysIso, localTime, validateClock } from './runtime.mjs';

const clone = value => structuredClone(value);

export function significant(event) {
  return {
    id: event.id,
    summary: event.summary,
    description: event.description || '',
    start: event.start,
    end: event.end,
    location: event.location || '',
    attendees: event.attendees || [],
    status: event.status || 'confirmed',
    transparency: event.transparency || 'opaque',
    extendedProperties: event.extendedProperties || {},
  };
}

export function snapshot(events) {
  return events.map(significant).sort((a, b) => a.id.localeCompare(b.id));
}

export function digest(events) {
  return createHash('sha256').update(JSON.stringify(snapshot(events))).digest('hex');
}

export function diffSnapshots(before, after) {
  const leftMap = new Map(snapshot(before).map(event => [event.id, event]));
  const rightMap = new Map(snapshot(after).map(event => [event.id, event]));
  const result = [];
  for (const id of new Set([...leftMap.keys(), ...rightMap.keys()])) {
    const left = leftMap.get(id);
    const right = rightMap.get(id);
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      result.push({ id, before: left || null, after: right || null });
    }
  }
  return result;
}

export function planningHorizon(student, { weeks = 4, today: date = FIXED_TODAY, timezoneOffset = DEFAULT_TIMEZONE_OFFSET } = {}) {
  validateClock(date, timezoneOffset);
  const { requestedThrough } = student;
  const optionWeeks = Number(weeks);
  if (!Number.isInteger(optionWeeks) || optionWeeks < 1 || optionWeeks > 16) {
    throw new Error('Weeks must be between 1 and 16');
  }
  if (requestedThrough !== undefined) {
    validateClock(requestedThrough, timezoneOffset);
    if (new Date(requestedThrough).toISOString().slice(0, 10) !== requestedThrough) throw new Error('Invalid requested plan end date');
    if (requestedThrough < date) throw new Error('The requested plan end date is before the planning date');
  }
  const today = Date.parse(`${date}T00:00:00${timezoneOffset}`);
  const upcomingDeadlines = student.courses.map(c => Date.parse(c.deadline)).filter(deadline => deadline > today);
  const deadline = upcomingDeadlines.length ? Math.min(...upcomingDeadlines) : today;
  const maxWeeks = Math.max(1, Math.ceil((deadline - today) / (7 * 86_400_000)));
  const scopedEnd = student.availabilityThrough
    ? Date.parse(`${student.availabilityThrough}T00:00:00${timezoneOffset}`) + 86_400_000
    : Infinity;
  const weekMs = 7 * 86_400_000;
  const requestedEnd = requestedThrough === undefined
    ? today + optionWeeks * weekMs
    : Date.parse(`${requestedThrough}T00:00:00${timezoneOffset}`) + 86_400_000;
  const deadlineEnd = today + maxWeeks * weekMs;
  const limitEnd = today + 16 * weekMs;
  const horizonEnd = Math.min(requestedEnd, scopedEnd, deadlineEnd, limitEnd);
  const count = Math.ceil((horizonEnd - today) / weekMs);
  const effectiveThrough = addDaysIso(date, (horizonEnd - today) / 86_400_000 - 1);
  let clampedBy = 'requested';
  if (horizonEnd < requestedEnd) {
    if (horizonEnd === scopedEnd) clampedBy = 'availability_through';
    else if (horizonEnd === deadlineEnd) clampedBy = 'earliest_deadline';
    else clampedBy = 'planner_limit';
  }
  return { weeks: count, through: effectiveThrough, clampedBy,
    ...(requestedThrough !== undefined ? { requestedThrough } : {}) };
}

export function planScheduleDetails(
  student,
  events,
  {
    weeks = 4,
    hours,
    protectedIds = [],
    avoidDates = [],
    preferredPeriod,
    focusCourse,
    allocation,
    today: clockDate = FIXED_TODAY,
    timezoneOffset = DEFAULT_TIMEZONE_OFFSET,
    includeDiagnostics = true,
  } = {},
) {
  validateClock(clockDate, timezoneOffset);
  const target = Number(hours ?? student.targetHours);
  if (!Number.isInteger(target) || target < 0 || target > 20) throw new Error('Hours must be a whole number between 0 and 20');
  if (!Array.isArray(avoidDates) || avoidDates.length > 112 || avoidDates.some(d => typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
    throw new Error('Avoid dates must be ISO dates');
  }
  if (preferredPeriod && !['morning', 'afternoon', 'evening'].includes(preferredPeriod)) {
    throw new Error('Unknown preferred period');
  }
  if (allocation !== undefined && allocation !== 'course-coverage') throw new Error('Unknown allocation strategy');
  if (allocation && focusCourse) throw new Error('Choose course coverage or a single-course focus for this proposal');

  const focus = focusCourse
    ? student.courses.find(c => c.name.toLocaleLowerCase() === String(focusCourse).toLocaleLowerCase())
    : null;
  if (focusCourse && !focus) throw new Error('Focus course is not in the student course index');

  const windows = student.studyWindows || [];
  const maxDaily = student.maxDailyStudyHours ?? 2;
  const breakMinutes = student.studyBreakMinutes ?? 15;
  const parseTime = value => {
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Invalid study window time');
    return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  };
  if (
    !Array.isArray(windows) ||
    windows.length > 30 ||
    !Number.isInteger(maxDaily) ||
    maxDaily < 1 ||
    maxDaily > 12 ||
    !Number.isInteger(breakMinutes) ||
    breakMinutes < 0 ||
    breakMinutes > 120
  ) {
    throw new Error('Invalid study availability');
  }
  for (const window of windows) {
    if (!Number.isInteger(window.weekday) || window.weekday < 0 || window.weekday > 6 || parseTime(window.end) <= parseTime(window.start)) {
      throw new Error('Invalid study window');
    }
  }

  const start = new Date(`${clockDate}T00:00:00Z`);
  const today = Date.parse(`${clockDate}T00:00:00${timezoneOffset}`);
  const nextWeekStart = Date.parse(`${addDaysIso(clockDate, 7)}T00:00:00${timezoneOffset}`);
  const horizon = planningHorizon(student, { weeks, today: clockDate, timezoneOffset });
  const { weeks: count, through: effectiveThrough, clampedBy, requestedThrough } = horizon;
  const horizonEnd = Date.parse(`${effectiveThrough}T00:00:00${timezoneOffset}`) + 86_400_000;
  const requested = requestedThrough === undefined
    ? Number(weeks)
    : Math.ceil((Date.parse(`${requestedThrough}T00:00:00${timezoneOffset}`) + 86_400_000 - today) / (7 * 86_400_000));

  const replaceable = events.filter(
    event =>
      event.extendedProperties?.private?.studyDemo === 'true' &&
      event.extendedProperties?.private?.student === student.student &&
      !protectedIds.includes(event.id) &&
      millis(event, 'start') >= today &&
      millis(event, 'start') < horizonEnd,
  );
  const replaceIds = new Set(replaceable.map(event => event.id));
  const busy = events.filter(event => isBusyCalendarEvent(event) && !replaceIds.has(event.id)).map(clone);
  const blocks = [];
  const outlook = [];
  const capacityPerWeek = [];
  let coveredCourses = new Set();
  let rotationCursor = 0;
  const sorted = [...student.courses].sort(
    (a, b) =>
      Date.parse(a.deadline) - Date.parse(b.deadline) ||
      a.name.localeCompare(b.name, 'en') ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );

  function placeWeekBlocks({
    w,
    weekCandidates,
    weekTarget,
    usePreferredPeriod,
    priorCoveredCourses,
    priorRotationCursor,
  }) {
    let placed = 0;
    const daily = new Map();
    const weekBlocks = [];
    const covered = new Set(priorCoveredCourses);
    let cursor = priorRotationCursor;
    const candidates = [...weekCandidates];
    while (placed < weekTarget && candidates.length) {
      candidates.sort(
        (a, b) =>
          (daily.get(a.dayKey) || 0) - (daily.get(b.dayKey) || 0) ||
          (usePreferredPeriod ? Number(a.period !== usePreferredPeriod) - Number(b.period !== usePreferredPeriod) : 0) ||
          a.dt - b.dt,
      );
      const candidate = candidates.shift();
      if ((daily.get(candidate.dayKey) || 0) >= maxDaily || busy.some(event => overlaps(event, candidate))) continue;
      const cStart = millis(candidate, 'start');
      const cEnd = millis(candidate, 'end');
      const gap = breakMinutes * 60_000;
      if (weekBlocks.some(event => cStart < millis(event, 'end') + gap && millis(event, 'start') < cEnd + gap)) continue;
      // Choose among courses that can actually use this block. An expired
      // course must not consume a candidate that another course can use.
      const eligible = sorted.filter(course => cEnd <= Date.parse(course.deadline));
      if (!eligible.length) continue;
      const daysToDeadline = (Date.parse(eligible[0].deadline) - cStart) / 86_400_000;
      const focused = focus && eligible.includes(focus) ? focus : null;
      const other = focused ? eligible.find(course => course !== focused) : null;
      const uncovered = allocation === 'course-coverage' ? eligible.find(course => !covered.has(course.name)) : undefined;
      let normalCourse;
      if (focused) {
        normalCourse = placed % 3 === 2 && other ? other : focused;
      } else if (daysToDeadline <= 14 && placed % 3 !== 2) {
        normalCourse = eligible[0];
      } else {
        normalCourse = eligible[cursor % eligible.length];
        if (!uncovered) cursor++;
      }
      const course = uncovered || normalCourse;
      covered.add(course.name);
      const block = {
        id: randomUUID().replaceAll('-', ''),
        summary: `Study: ${course.name}`,
        start: candidate.start,
        end: candidate.end,
        status: w === 0 ? 'confirmed' : 'tentative',
        description: `Study planning demo. ${w === 0 ? 'Near-term study block.' : 'Tentative; review at the next checkpoint.'} Source: ${course.source}`,
        extendedProperties: { private: { studyDemo: 'true', student: student.student, course: course.name } },
      };
      weekBlocks.push(block);
      daily.set(candidate.dayKey, (daily.get(candidate.dayKey) || 0) + 1);
      placed++;
    }
    return { placed, weekBlocks, covered, cursor };
  }

  for (let w = 0; w < count; w++) {
    const candidates = [];
    for (let d = 0; d < 7; d++) {
      const day = new Date(start.getTime() + (w * 7 + d) * 86_400_000);
      const dayKey = day.toISOString().slice(0, 10);
      if (avoidDates.includes(dayKey) || dayKey > effectiveThrough) continue;
      for (const window of windows.filter(item => item.weekday === day.getUTCDay())) {
        for (let minute = parseTime(window.start); minute + 60 <= parseTime(window.end); minute += 15) {
          const dt = new Date(day.getTime() + minute * 60_000);
          const end = new Date(dt.getTime() + 3_600_000);
          const period = minute < 720 ? 'morning' : minute < 1080 ? 'afternoon' : 'evening';
          candidates.push({
            d,
            dayKey,
            dt,
            period,
            start: { dateTime: localTime(dt, timezoneOffset), timeZone: student.timezone },
            end: { dateTime: localTime(end, timezoneOffset), timeZone: student.timezone },
          });
        }
      }
    }
    const baseline = placeWeekBlocks({
      w,
      weekCandidates: candidates,
      weekTarget: target,
      usePreferredPeriod: undefined,
      priorCoveredCourses: coveredCourses,
      priorRotationCursor: rotationCursor,
    });
    let chosen = baseline;
    if (preferredPeriod) {
      const preferred = placeWeekBlocks({
        w,
        weekCandidates: candidates,
        weekTarget: target,
        usePreferredPeriod: preferredPeriod,
        priorCoveredCourses: coveredCourses,
        priorRotationCursor: rotationCursor,
      });
      if (preferred.placed >= baseline.placed) chosen = preferred;
    }
    if (includeDiagnostics) {
      const capacityRun = placeWeekBlocks({
        w,
        weekCandidates: candidates,
        weekTarget: Number.POSITIVE_INFINITY,
        usePreferredPeriod: undefined,
        priorCoveredCourses: coveredCourses,
        priorRotationCursor: rotationCursor,
      });
      capacityPerWeek.push({
        week: w + 1,
        capacityHours: Math.max(capacityRun.placed, chosen.placed),
        targetHours: target,
        scheduledHours: chosen.placed,
        shortfallHours: Math.max(0, target - chosen.placed),
      });
    }
    blocks.push(...chosen.weekBlocks);
    busy.push(...chosen.weekBlocks);
    coveredCourses = chosen.covered;
    rotationCursor = chosen.cursor;
    outlook.push({ week: w + 1, targetHours: target, scheduledHours: chosen.placed, shortfall: Math.max(0, target - chosen.placed) });
  }

  const plan = {
    id: randomUUID(),
    student: student.student,
    createdAt: new Date().toISOString(),
    fixedToday: clockDate,
    sources: student.courses,
    assumptions: [
      'Study blocks are suggestions; ask before writing.',
      'Hours are goals, not evidence of actual study.',
      windows.length
        ? 'Study windows are stated possibilities; confirm they still suit the student.'
        : 'No study availability supplied; empty calendar time is not assumed available.',
      ...(student.availabilityThrough ? [`Confirmed availability applies through ${student.availabilityThrough}.`] : []),
      ...(focus ? [`Course focus: ${focus.name}; other courses may still receive blocks.`] : []),
    ],
    ...(allocation ? { allocation } : {}),
    ...(requestedThrough !== undefined ? { horizon } : {}),
    outlook,
    near: blocks.filter(block => block.status === 'confirmed'),
    future: blocks.filter(block => block.status === 'tentative'),
    remove: {
      near: replaceable.filter(event => millis(event, 'start') < nextWeekStart).map(significant),
      future: replaceable.filter(event => millis(event, 'start') >= nextWeekStart).map(significant),
    },
    baseHash: digest(events),
    status: { near: 'pending', future: 'pending' },
  };

  if (!includeDiagnostics) {
    return { plan };
  }

  const findings = [];
  if (windows.length === 0) {
    findings.push({ code: 'NO_STUDY_WINDOWS', severity: 'error' });
  }
  const expiredCourses = sorted.filter(course => Date.parse(course.deadline) <= today);
  const activeCourses = sorted.filter(course => Date.parse(course.deadline) > today);
  if (activeCourses.length === 0) {
    findings.push({ code: 'NO_ELIGIBLE_COURSES', severity: 'error' });
  }
  for (const course of expiredCourses) {
    findings.push({ code: 'EXPIRED_COURSE', severity: 'warning', course: course.name });
  }
  if (target > 0 && blocks.length === 0) {
    findings.push({ code: 'NO_SCHEDULED_BLOCKS', severity: 'error' });
  }
  for (const entry of capacityPerWeek) {
    if (entry.shortfallHours > 0) {
      findings.push({
        code: 'WEEKLY_SHORTFALL',
        severity: 'warning',
        week: entry.week,
        targetHours: entry.targetHours,
        scheduledHours: entry.scheduledHours,
        shortfallHours: entry.shortfallHours,
        capacityHours: entry.capacityHours,
      });
    }
  }
  if (clampedBy === 'earliest_deadline') {
    findings.push({
      code: 'HORIZON_CLAMPED_BY_DEADLINE',
      severity: 'info',
      requestedWeeks: requested,
      effectiveWeeks: count,
    });
  } else if (clampedBy === 'availability_through') {
    findings.push({
      code: 'HORIZON_CLAMPED_BY_AVAILABILITY',
      severity: 'info',
      requestedWeeks: requested,
      effectiveWeeks: count,
      through: effectiveThrough,
    });
  } else if (clampedBy === 'planner_limit') {
    findings.push({ code: 'HORIZON_CLAMPED_BY_PLANNER_LIMIT', severity: 'info', requestedWeeks: requested, effectiveWeeks: count });
  }
  for (const course of activeCourses) {
    if (!coveredCourses.has(course.name)) {
      findings.push({ code: 'UNCOVERED_ELIGIBLE_COURSE', severity: 'warning', course: course.name });
    }
  }
  const ok = !findings.some(item => item.severity === 'error' || item.code === 'WEEKLY_SHORTFALL');

  return {
    ok,
    plan,
    horizon,
    capacityPerWeek,
    findings,
  };
}

export function makePlan(student, events, options = {}) {
  return planScheduleDetails(student, events, { ...options, includeDiagnostics: false }).plan;
}
