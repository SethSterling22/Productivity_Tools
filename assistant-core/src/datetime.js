// Deterministic natural-language date/time resolution for calendar events.
//
// Why this exists: create_event used to require a full ISO 8601 timestamp with
// the -04:00 offset. That forces the LLM to do calendar arithmetic ("tomorrow"
// -> which weekday? which date?) and string formatting in a single shot, which
// small local models get wrong often enough to be useless. Now the model passes
// the user's own words ("mañana", "viernes", "25/11") and the server resolves
// them. Zero inference, always correct.
//
// America/Puerto_Rico is UTC-04:00 all year (no DST), so fixed-offset
// arithmetic is safe here. If that ever changes, swap in a tz library.

const OFFSET = "-04:00";
const OFFSET_MS = 4 * 3600 * 1000;

const WEEKDAYS = {
  domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
  dom: 0, lun: 1, mar: 2, mie: 3, jue: 4, vie: 5, sab: 6,
};

const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
  agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
  ene: 1, feb: 2, mzo: 3, abr: 4, jun: 6, jul: 7, ago: 8, sep: 9, sept: 9,
  oct: 10, nov: 11, dic: 12, jan: 1, mar2: 3, apr: 4, aug: 8, dec: 12,
};

const WD_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MO_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio",
  "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

// Lowercase + strip diacritics so "miércoles" and "miercoles" both match.
function norm(s) {
  return String(s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().trim();
}

const pad = (n) => String(n).padStart(2, "0");

// Civil date in Puerto Rico for a given instant.
export function todayPR(at = new Date()) {
  const d = new Date(at.getTime() - OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

const toUTC = ({ y, m, d }) => Date.UTC(y, m - 1, d);
const fromUTC = (ms) => {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
};
const addDays = (date, n) => fromUTC(toUTC(date) + n * 86400000);
export const weekdayOf = (date) => new Date(toUTC(date)).getUTCDay();

// Real calendar date? (rejects 31/02 and friends)
function valid({ y, m, d }) {
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

// Pick the year that puts a month/day on or after today (so "25 de noviembre"
// in December means next year, not ten months ago).
function inferYear(m, d, base) {
  const candidate = { y: base.y, m, d };
  if (!valid(candidate)) return base.y + 1;
  const daysOff = (toUTC(candidate) - toUTC(base)) / 86400000;
  // Future this year, or only just behind us: "el 21 de noviembre" said on the
  // 24th means three days ago, not eleven months out.
  if (daysOff >= -14) return base.y;
  return base.y + 1;
}

/**
 * Resolve a natural date expression to { y, m, d }, or null if unparseable.
 * Accepts: hoy/today, mañana, pasado mañana, weekday names, "en 3 días",
 * 2026-11-25, 25/11/2026, 25/11, "25 de noviembre [de 2026]", "november 25".
 * Day-first for numeric forms (Spanish convention): 05/11 is 5 November.
 */
export function resolveDate(raw, base = todayPR()) {
  let t = norm(raw);
  if (!t) return null;

  // The model sometimes still sends a full ISO timestamp; take its date part.
  const iso = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ]|$)/);
  if (iso) {
    const got = { y: +iso[1], m: +iso[2], d: +iso[3] };
    return valid(got) ? got : null;
  }

  if (/^(hoy|today|esta noche|tonight|ahora|now)\b/.test(t)) return base;
  if (/^(pasado\s*manana|day after tomorrow)\b/.test(t)) return addDays(base, 2);
  if (/^(manana|tomorrow)\b/.test(t)) return addDays(base, 1);
  if (/^(ayer|yesterday)\b/.test(t)) return addDays(base, -1);

  const inN = t.match(/^(?:en|dentro de|in)\s+(\d{1,3})\s*(dias?|days?)\b/);
  if (inN) return addDays(base, +inN[1]);
  const inWeek = t.match(/^(?:en|dentro de|in)\s+(\d{1,2})\s*(semanas?|weeks?)\b/);
  if (inWeek) return addDays(base, +inWeek[1] * 7);

  // dd/mm[/yyyy] — day-first. Also tolerates dd-mm and dd.mm.
  const num = t.match(/^(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?$/);
  if (num) {
    const d = +num[1], m = +num[2];
    let y = num[3] ? +num[3] : null;
    if (y !== null && y < 100) y += 2000;
    if (y === null) y = inferYear(m, d, base);
    const got = { y, m, d };
    return valid(got) ? got : null;
  }

  // "25 de noviembre de 2026" | "25 noviembre" | "25 nov"
  const dMonth = t.match(/\b(\d{1,2})\s*(?:de\s+)?([a-z]{3,10})\.?(?:\s*(?:de|del)?\s*(\d{4}))?\b/);
  if (dMonth && MONTHS[dMonth[2]]) {
    const d = +dMonth[1], m = MONTHS[dMonth[2]];
    const y = dMonth[3] ? +dMonth[3] : inferYear(m, d, base);
    const got = { y, m, d };
    if (valid(got)) return got;
  }

  // "november 25[, 2026]" | "noviembre 25"
  const monthD = t.match(/\b([a-z]{3,10})\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/);
  if (monthD && MONTHS[monthD[1]]) {
    const m = MONTHS[monthD[1]], d = +monthD[2];
    const y = monthD[3] ? +monthD[3] : inferYear(m, d, base);
    const got = { y, m, d };
    if (valid(got)) return got;
  }

  // Weekday: next occurrence. "próximo viernes" / "next friday" skips today.
  const strictlyNext = /\b(proximo|proxima|que viene|siguiente|next)\b/.test(t);
  for (const [word, dow] of Object.entries(WEEKDAYS)) {
    if (!new RegExp(`\\b${word}\\b`).test(t)) continue;
    let delta = (dow - weekdayOf(base) + 7) % 7;
    if (delta === 0 && strictlyNext) delta = 7;
    return addDays(base, delta);
  }

  return null;
}

/**
 * Resolve a natural time to { h, min, assumedPM }, or null.
 * Accepts: 9:30am, 9 am, 14:00, 9h30, mediodía, medianoche,
 * "9 de la mañana", "3 de la tarde", "8 de la noche".
 * Bare hours 1–7 with no meridiem are read as PM (nobody schedules 3 a.m.);
 * the caller surfaces that assumption in the confirmation.
 */
export function resolveTime(raw) {
  const t = norm(raw);
  if (!t) return null;

  if (/\b(mediodia|noon)\b/.test(t)) return { h: 12, min: 0, assumedPM: false };
  if (/\b(medianoche|midnight)\b/.test(t)) return { h: 0, min: 0, assumedPM: false };

  // Pull the time out of a fuller ISO timestamp if that is what we were given.
  const iso = t.match(/t(\d{1,2}):(\d{2})/);
  if (iso) return { h: +iso[1], min: +iso[2], assumedPM: false };

  const m = t.match(/(\d{1,2})\s*(?::|\.|h)?\s*(\d{2})?\s*(a\.?m\.?|p\.?m\.?)?/);
  if (!m) return null;

  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  if (h > 23 || min > 59) return null;

  const mer = (m[3] || "").replace(/\./g, "");
  const esAfternoon = /\b(de la tarde|de la noche|por la tarde|por la noche|pm)\b/.test(t);
  const esMorning = /\b(de la manana|por la manana|de la madrugada|am)\b/.test(t);

  let assumedPM = false;
  if (mer === "pm" || (!mer && esAfternoon)) {
    if (h < 12) h += 12;
  } else if (mer === "am" || (!mer && esMorning)) {
    if (h === 12) h = 0;
  } else if (!mer && !esAfternoon && !esMorning && h >= 1 && h <= 7) {
    // "a las 3" -> 3 p.m., not 3 a.m.
    h += 12;
    assumedPM = true;
  }
  return { h, min, assumedPM };
}

const isoStamp = ({ y, m, d }, h, min) =>
  `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${pad(min)}:00${OFFSET}`;

function clock(h, min) {
  const suffix = h < 12 ? "a.m." : "p.m.";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad(min)} ${suffix}`;
}

/** "miércoles 25 de noviembre de 2026, 9:30 a.m. – 10:30 a.m." */
export function formatHuman(date, h, min, endH, endMin) {
  const head = `${WD_ES[weekdayOf(date)]} ${date.d} de ${MO_ES[date.m - 1]} de ${date.y}`;
  return `${head}, ${clock(h, min)} – ${clock(endH, endMin)}`;
}

/**
 * Turn loose create_event input into the strict { start, end } the Google
 * Calendar node needs, plus a human string the assistant can quote verbatim
 * (so the weekday in the confirmation is computed, never guessed).
 *
 * Returns { ok: true, start, end, human, ... } or { ok: false, error, ask }.
 */
export function buildEvent(input = {}, now = new Date()) {
  const base = todayPR(now);
  const duration = Math.max(5, Math.min(1440, Number(input.duration_minutes) || 60));

  // Legacy / advanced path: a well-formed ISO start was supplied directly.
  const legacy = String(input.start || "");
  const legacyOk = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(legacy);

  let date = null;
  let time = null;

  if (input.date) date = resolveDate(input.date, base);
  if (input.time) time = resolveTime(input.time);

  // A full ISO timestamp handed to `date` carries the time too. Only trust it
  // when it really looks like a timestamp: "21 de noviembre" must not be read
  // as 21:00.
  if (!time && /\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}/i.test(String(input.date || ""))) {
    time = resolveTime(input.date);
  }

  // Fall back to whatever the ISO fields carry.
  if (!date && legacyOk) date = resolveDate(legacy, base);
  if (!time && legacyOk) time = resolveTime(legacy);

  if (!date) {
    return {
      ok: false,
      error: "No pude entender la fecha.",
      ask: "¿Para qué día es? Puedes decirlo como 'mañana', 'el viernes' o '25/11/2026'.",
      got: { date: input.date ?? null, start: input.start ?? null },
    };
  }
  if (!time) {
    return {
      ok: false,
      error: "No pude entender la hora.",
      ask: "¿A qué hora empieza? Por ejemplo '9:30am', '14:00' o 'mediodía'.",
      got: { time: input.time ?? null, start: input.start ?? null },
    };
  }

  const startMs = Date.UTC(date.y, date.m - 1, date.d, time.h, time.min);
  const endAt = new Date(startMs + duration * 60000);
  const endDate = { y: endAt.getUTCFullYear(), m: endAt.getUTCMonth() + 1, d: endAt.getUTCDate() };
  const endH = endAt.getUTCHours(), endMin = endAt.getUTCMinutes();

  const notes = [];
  if (time.assumedPM) notes.push(`Interpreté "${input.time}" como ${clock(time.h, time.min)}.`);
  if (!input.duration_minutes) notes.push("Duración asumida: 1 hora.");

  return {
    ok: true,
    start: isoStamp(date, time.h, time.min),
    end: isoStamp(endDate, endH, endMin),
    human: formatHuman(date, time.h, time.min, endH, endMin),
    weekday: WD_ES[weekdayOf(date)],
    duration_minutes: duration,
    notes,
  };
}
