import { createHash } from "node:crypto";
import { AUTHORIZED_EMAIL } from "../../auth";
import { CALENDAR_LOCKED_MESSAGE, CALENDAR_WRITE_DEADLINE_MS, calendarOwnerEmail, resolveCalendarPath, resolveCalendarTarget } from "./calendar-target";
import { calendarSettingsStore } from "./calendar-settings-store";
import { requestToken, SIGN_IN_REQUIRED_MESSAGE, tokenEmail, VIEWER_READ_ONLY_MESSAGE } from "./session";
import { userStore } from "./user-store";
import { isWriteDeadlineError, RECOVERY_LOOKUP_TIMEOUT_MS, resolveAbortedCreate, sendWithDeadline } from "./write-recovery";
import { canWrite } from "./users";
import { addDays, daysBetween, orderedStaffMembers } from "./schedule";
import { parseDurationMinutes } from "./minutes";
import {
  calendarEventDate,
  calendarTimestampDate,
  eventCreated,
  eventUpdated,
  parseLegacyCalendarEvent,
  type LegacyCalendarEvent,
} from "./legacy-calendar";

export type QueueType = "OR17" | "EXTRA";

export type CalendarBooking = {
  id: string;
  scheduleDate: string;
  queuedDate: string;
  queueType: QueueType;
  slotNo: number;
  diagnosis: string;
  isCancer: boolean;
  neoadjuvantTreatment: boolean | null;
  durationMinutes: number | null;
  hn: string;
  firstName: string;
  lastName: string;
  phone: string;
  operation: string;
  note: string;
  staffMembers: string[];
  bookedByEmail: string;
  lastMoveFrom: string;
  lastMoveTo: string;
  lastMoveAt: string;
  lastMoveBy: string;
  moveCount: number;
  importedFromCalendar?: boolean;
};

export type CalendarExtraDay = {
  id: string;
  date: string;
  capacity: number;
  note: string;
};

export type CalendarScheduleClosure = {
  id: string;
  date: string;
  name: string;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
};

export type CalendarStaffUnavailability = {
  id: string;
  staff: string;
  startDate: string;
  endDate: string;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
};

type GoogleEvent = LegacyCalendarEvent & {
  id?: string;
  summary?: string;
  description?: string;
  location?: string;
  colorId?: string;
  updated?: string;
  created?: string;
  extendedProperties?: { private?: Record<string, string> };
};

export const STAFF_EVENT_COLORS: Record<string, string> = {
  "อ อารีวรรณ": "5", // yellow
  "อ กีรติ": "10", // green
  "อ ปัญจพร": "4", // pink/coral
  "อ จักรกริช": "9", // blue
  "อ จุฬารัตน์": "3", // purple
  "อ ณิชกานต์": "6", // orange
};

export function bookingEventTiming(date: string, slotNo: number) {
  const startHour = 7 + Math.max(1, slotNo);
  const hour = (value: number) => String(value).padStart(2, "0");
  return {
    start: { dateTime: `${date}T${hour(startHour)}:00:00+07:00`, timeZone: "Asia/Bangkok" },
    end: { dateTime: `${date}T${hour(startHour + 1)}:00:00+07:00`, timeZone: "Asia/Bangkok" },
  };
}

function staffEventColor(staffMembers: readonly string[]) {
  return STAFF_EVENT_COLORS[staffMembers[0]] || "8";
}

function parseStaffMembers(data: Record<string, string>) {
  const legacyStaff = data.staff?.trim();
  try {
    const parsed = JSON.parse(data.staff_members || "[]");
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      const members = orderedStaffMembers(parsed.map((item) => item.trim()));
      if (members.length) return members;
    }
  } catch {
    // Keep reading pre-migration Calendar events through the legacy staff field.
  }
  return legacyStaff ? [legacyStaff] : [];
}

function staffLine(staffMembers: readonly string[]) {
  return staffMembers.join(", ") || "ไม่ระบุ";
}

function neoadjuvantLabel(value: boolean | null) {
  return value === true ? "ได้รับ" : value === false ? "ไม่ได้รับ" : "ไม่ระบุ";
}

function withStatus(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

type GoogleTokenResponse = { access_token?: string; expires_in?: number; error?: string; error_description?: string };

// With a server refresh token (settings master or GOOGLE_REFRESH_TOKEN), the server owns one long-lived
// Calendar grant instead of each device's session cookie carrying its own (which silently expires per device).
// Caches are per refresh token, keyed by a SHA-256 of it (never the token itself) so a master switch can't reuse
// the old calendar's access token.
const cachedServerTokens = new Map<string, { token: string; expiresAt: number }>();
const inflightServerTokens = new Map<string, Promise<string>>();
const tokenCacheKey = (refreshToken: string) => createHash("sha256").update(refreshToken).digest("hex");

// A hung token exchange must not hang every Calendar call behind the in-flight dedupe. A timeout or network
// failure is reported as a failed exchange (the callers' fixed Thai 503/502), never a raw error.
const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;

async function requestAccessToken(refreshToken: string) {
  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.AUTH_GOOGLE_ID || "",
        client_secret: process.env.AUTH_GOOGLE_SECRET || "",
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, payload: {} as GoogleTokenResponse };
  }
  const payload = (await response.json().catch(() => ({}))) as GoogleTokenResponse;
  return { ok: response.ok && Boolean(payload.access_token), payload };
}

async function serverAccessToken(refreshToken: string) {
  const key = tokenCacheKey(refreshToken);
  const cached = cachedServerTokens.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  let inflight = inflightServerTokens.get(key);
  if (!inflight) {
    inflight = (async () => {
      const { ok, payload } = await requestAccessToken(refreshToken);
      if (!ok || !payload.access_token) {
        cachedServerTokens.delete(key);
        throw withStatus(
          payload.error === "invalid_grant"
            ? "การเชื่อม Google Calendar ของระบบหมดอายุหรือถูกเพิกถอน ผู้ดูแลระบบต้องต่ออายุ ดูวิธีใน README"
            : "ต่ออายุการเชื่อม Google Calendar ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง",
          503,
        );
      }
      cachedServerTokens.set(key, { token: payload.access_token, expiresAt: Date.now() + Number(payload.expires_in || 3600) * 1000 });
      return payload.access_token;
    })().finally(() => {
      inflightServerTokens.delete(key);
    });
    inflightServerTokens.set(key, inflight);
  }
  return inflight;
}

// sendBy (writes only): the instant by which the request must have its response headers.
type AuthorizedCalendarAccess = { accessToken: string; calendarId: string; sendBy: number | undefined };

// The single chokepoint for every Calendar API call: verified session + allowlist (cached ≤30 s,
// so a removed/deactivated user loses API access within ~30 s). A deny only rejects this request.
async function authorizedAccessToken(request: Request, method = "GET"): Promise<AuthorizedCalendarAccess> {
  const token = await requestToken(request);
  const email = tokenEmail(token);
  const access = token && email ? await userStore.getAccess(email) : null;
  if (!token || !access || !access.allowed) {
    throw withStatus(SIGN_IN_REQUIRED_MESSAGE, 401);
  }
  // Backstop behind requestWriterEmail: a role that cannot write never reaches a mutating Google call.
  if (!canWrite(access.role) && method.toUpperCase() !== "GET") {
    throw withStatus(VIEWER_READ_ONLY_MESSAGE, 403);
  }
  // A write must be sent within CALENDAR_WRITE_DEADLINE_MS of the moment just before its lock-check read,
  // so a master switch's settle wait (SETTLE_MS) outlasts any write that passed the check just before the
  // lock was set. Fixed here (not when the abort timer is armed) so slow settings/token work cannot stretch it.
  const sendBy = method.toUpperCase() === "GET" ? undefined : Date.now() + CALENDAR_WRITE_DEADLINE_MS;
  // Which calendar + grant: the settings file when present, else the environment exactly as before.
  const target = await resolveCalendarTarget({
    store: calendarSettingsStore,
    env: {
      GOOGLE_CALENDAR_ID: process.env.GOOGLE_CALENDAR_ID,
      AUTHORIZED_EMAIL,
      GOOGLE_REFRESH_TOKEN: process.env.GOOGLE_REFRESH_TOKEN,
      CALENDAR_SETTINGS_KEY: process.env.CALENDAR_SETTINGS_KEY,
    },
    now: Date.now(),
    allowCached: method.toUpperCase() === "GET",
  });
  // While the Admin switches calendars, writes pause; reads keep working.
  if (target.locked && method.toUpperCase() !== "GET") {
    throw withStatus(CALENDAR_LOCKED_MESSAGE, 503);
  }
  const { calendarId } = target;
  if (target.refreshToken) {
    if (!process.env.AUTH_GOOGLE_ID || !process.env.AUTH_GOOGLE_SECRET) {
      throw withStatus("ระบบยังตั้งค่า Google OAuth ไม่ครบ ผู้ดูแลระบบต้องตรวจสอบ", 503);
    }
    return { accessToken: await serverAccessToken(target.refreshToken), calendarId, sendBy };
  }

  // Fallback while GOOGLE_REFRESH_TOKEN is not configured: per-device token from the session cookie.
  if (token.accessToken && Number(token.expiresAt || 0) * 1000 > Date.now() + 30_000) {
    return { accessToken: String(token.accessToken), calendarId, sendBy };
  }
  if (!token.refreshToken || !process.env.AUTH_GOOGLE_ID || !process.env.AUTH_GOOGLE_SECRET) {
    throw withStatus("สิทธิ์ Google Calendar หมดอายุ กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่", 401);
  }
  const { ok, payload } = await requestAccessToken(String(token.refreshToken));
  if (!ok || !payload.access_token) {
    throw withStatus(
      payload.error === "invalid_grant"
        ? "สิทธิ์ Google Calendar หมดอายุ กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่"
        : "ต่ออายุสิทธิ์ Google Calendar ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง",
      payload.error === "invalid_grant" ? 401 : 502,
    );
  }
  return { accessToken: payload.access_token, calendarId, sendBy };
}

// The main calendar's Google account email for the header chip (settings master, else the env account);
// null when the settings cannot be read. Email only: never the calendar id or a token.
export async function currentCalendarOwnerEmail(): Promise<string | null> {
  return calendarOwnerEmail({ store: calendarSettingsStore, env: { AUTHORIZED_EMAIL } });
}

async function googleFetch(request: Request, path: string, init?: RequestInit) {
  // A write must have its response headers by `sendBy` (fixed just before its lock-check read, see
  // authorizedAccessToken) or it is aborted with a flagged deadline error. The abort covers sending only:
  // it is armed after the auth/settings/token work and cleared when headers arrive, so callers' body reads
  // are never aborted. Aborting a request Google already received does NOT stop Google from committing it:
  // callers that create with a client-chosen id look the id up after a deadline error (createBookingEvent).
  // Reads keep their old behavior (no deadline).
  const { accessToken, calendarId, sendBy } = await authorizedAccessToken(request, init?.method ?? "GET");
  const resolvedPath = resolveCalendarPath(path, calendarId);
  const response = await sendWithDeadline(fetch, `https://www.googleapis.com/calendar/v3${resolvedPath}`, {
    ...init,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
    cache: "no-store",
  }, sendBy);
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    const error = new Error(payload?.error?.message || "เชื่อมต่อ Google Calendar ไม่สำเร็จ");
    Object.assign(error, { status: response.status });
    throw error;
  }
  return response;
}

async function listTaggedEvents(request: Request, tag: "booking" | "extra_day" | "schedule_closure", from: string, to: string) {
  const events: GoogleEvent[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      timeMin: `${from}T00:00:00+07:00`,
      timeMax: `${addDays(to, 1)}T00:00:00+07:00`,
      singleEvents: "true",
      maxResults: "2500",
      privateExtendedProperty: `or_queue=${tag}`,
    });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await googleFetch(
      request,
      `/calendars/@master/events?${params.toString()}`,
    );
    const payload = (await response.json()) as { items?: GoogleEvent[]; nextPageToken?: string };
    events.push(...(payload.items || []));
    pageToken = payload.nextPageToken || "";
  } while (pageToken);
  return events;
}

async function listAllEvents(request: Request, from: string, to?: string, query = "") {
  const events: GoogleEvent[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      timeMin: `${from}T00:00:00+07:00`,
      singleEvents: "true",
      maxResults: "2500",
    });
    if (to) params.set("timeMax", `${addDays(to, 1)}T00:00:00+07:00`);
    if (query) params.set("q", query);
    if (pageToken) params.set("pageToken", pageToken);
    const response = await googleFetch(request, `/calendars/@master/events?${params.toString()}`);
    const payload = (await response.json()) as { items?: GoogleEvent[]; nextPageToken?: string };
    events.push(...(payload.items || []));
    pageToken = payload.nextPageToken || "";
  } while (pageToken);
  return events;
}

export async function listUpcomingCalendarBookings(request: Request, from: string) {
  const events = await listAllEvents(request, from);
  return events
    .flatMap((event): CalendarBooking[] => {
      const booking = bookingFromEvent(event) || parseLegacyCalendarEvent(event);
      return booking && booking.scheduleDate >= from ? [booking] : [];
    })
    .sort((a, b) => a.scheduleDate.localeCompare(b.scheduleDate)
      || (a.queueType === b.queueType ? a.slotNo - b.slotNo : a.queueType === "OR17" ? -1 : 1));
}

function bookingFromEvent(event: GoogleEvent): CalendarBooking | null {
  const data = event.extendedProperties?.private;
  const date = calendarEventDate(event);
  if (!event.id || !data || !date || !["OR17", "EXTRA"].includes(data.queue_type)) return null;
  return {
    id: event.id,
    scheduleDate: date,
    queuedDate: data.queued_date || calendarTimestampDate(eventCreated(event)) || date,
    queueType: data.queue_type as QueueType,
    slotNo: Number(data.slot_no || 0),
    diagnosis: data.diagnosis || "",
    isCancer: data.is_cancer === "true",
    neoadjuvantTreatment: data.neoadjuvant_treatment === "true"
      ? true
      : data.neoadjuvant_treatment === "false"
        ? false
        : null,
    durationMinutes: parseDurationMinutes(data.duration_minutes),
    hn: data.hn || "",
    firstName: data.first_name || "",
    lastName: data.last_name || "",
    phone: data.phone || "",
    operation: data.operation || "",
    note: data.note || "",
    staffMembers: parseStaffMembers(data),
    bookedByEmail: data.booked_by || AUTHORIZED_EMAIL,
    lastMoveFrom: data.last_move_from || "",
    lastMoveTo: data.last_move_to || "",
    lastMoveAt: data.last_move_at || "",
    lastMoveBy: data.last_move_by || "",
    moveCount: Number(data.move_count || 0),
    importedFromCalendar: data.imported_from_calendar === "true",
  };
}

export async function listCalendarData(request: Request, from: string, to: string) {
  const allEvents = await listAllEvents(request, from, to);
  const bookingEvents = allEvents.filter((event) => event.extendedProperties?.private?.or_queue === "booking");
  const extraEvents = allEvents.filter((event) => event.extendedProperties?.private?.or_queue === "extra_day");
  const closureEvents = allEvents.filter((event) => event.extendedProperties?.private?.or_queue === "schedule_closure");
  const unavailableEvents = allEvents.filter((event) => event.extendedProperties?.private?.or_queue === "staff_unavailable");
  const taggedBookings = bookingEvents.flatMap((event): CalendarBooking[] => {
    const booking = bookingFromEvent(event);
    return booking ? [booking] : [];
  });
  const usedSlots = new Map<string, Set<number>>();
  for (const booking of taggedBookings) {
    const key = `${booking.scheduleDate}:${booking.queueType}`;
    if (!usedSlots.has(key)) usedSlots.set(key, new Set());
    usedSlots.get(key)!.add(booking.slotNo);
  }
  const legacyBookings = allEvents
    .sort((a, b) => `${a.start?.dateTime || a.start?.date || ""}`.localeCompare(`${b.start?.dateTime || b.start?.date || ""}`))
    .flatMap((event): CalendarBooking[] => {
      const parsed = parseLegacyCalendarEvent(event);
      if (!parsed) return [];
      const key = `${parsed.scheduleDate}:${parsed.queueType}`;
      if (!usedSlots.has(key)) usedSlots.set(key, new Set());
      const used = usedSlots.get(key)!;
      let slotNo = 1;
      while (used.has(slotNo)) slotNo += 1;
      used.add(slotNo);
      return [{ ...parsed, slotNo }];
    });
  const bookings = [...taggedBookings, ...legacyBookings];
  const extras = extraEvents.flatMap((event): CalendarExtraDay[] => {
    const data = event.extendedProperties?.private;
    const date = event.start?.date;
    if (!event.id || !data || !date) return [];
    return [{ id: event.id, date, capacity: 4, note: data.note || "" }];
  });
  const closures = closureEvents.flatMap((event): CalendarScheduleClosure[] => {
    const data = event.extendedProperties?.private;
    const date = event.start?.date;
    if (!event.id || !data || !date) return [];
    return [{
      id: event.id,
      date,
      name: data.name || event.summary?.replace(/^ปิดรับคิว\s*•\s*/, "") || "วันปิดรับคิว",
      note: data.note || "",
      createdBy: data.created_by || AUTHORIZED_EMAIL,
      createdAt: data.created_at || eventCreated(event) || eventUpdated(event) || "",
      updatedBy: data.updated_by || AUTHORIZED_EMAIL,
      updatedAt: eventUpdated(event) || data.created_at || "",
    }];
  }).sort((a, b) => a.date.localeCompare(b.date));
  const staffUnavailability = unavailableEvents.flatMap((event): CalendarStaffUnavailability[] => {
    const data = event.extendedProperties?.private;
    const startDate = event.start?.date;
    if (!event.id || !data || !startDate) return [];
    const end = event.end?.date;
    return [{
      id: event.id,
      staff: data.staff || "",
      startDate,
      endDate: end ? addDays(end, -1) : startDate,
      note: data.note || "",
      createdBy: data.created_by || AUTHORIZED_EMAIL,
      createdAt: data.created_at || eventCreated(event) || eventUpdated(event) || "",
      updatedBy: data.updated_by || AUTHORIZED_EMAIL,
      updatedAt: eventUpdated(event) || data.created_at || "",
    }];
  }).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.staff.localeCompare(b.staff));
  return { bookings, extras, closures, staffUnavailability };
}

async function deterministicId(prefix: string, value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}${hex.slice(0, 40)}`;
}

function maskedHn(hn: string) {
  return hn.length <= 4 ? hn : `••••${hn.slice(-4)}`;
}

export async function createBookingEvent(
  request: Request,
  booking: Omit<CalendarBooking, "id" | "durationMinutes" | "lastMoveFrom" | "lastMoveTo" | "lastMoveAt" | "lastMoveBy" | "moveCount"> & { durationMinutes: number },
) {
  const id = `oq${crypto.randomUUID().replaceAll("-", "")}`;
  const room = booking.queueType === "OR17" ? "OR 17" : "OR Extra";
  const timing = bookingEventTiming(booking.scheduleDate, booking.slotNo);
  try {
    await googleFetch(request, `/calendars/@master/events?sendUpdates=none`, {
      method: "POST",
      body: JSON.stringify({
        id,
        summary: `${room} #${booking.slotNo} • ${booking.operation} • HN ${maskedHn(booking.hn)}`,
        description: eventDescription({ ...booking, id, lastMoveFrom: "", lastMoveTo: "", lastMoveAt: "", lastMoveBy: "", moveCount: 0 }),
        location: room,
        ...timing,
        colorId: staffEventColor(booking.staffMembers),
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: {
          or_queue: "booking",
          queue_type: booking.queueType,
          slot_no: String(booking.slotNo),
          diagnosis: booking.diagnosis,
          is_cancer: String(booking.isCancer),
          neoadjuvant_treatment: booking.neoadjuvantTreatment === null ? "" : String(booking.neoadjuvantTreatment),
          duration_minutes: String(booking.durationMinutes),
          hn: booking.hn,
          first_name: booking.firstName,
          last_name: booking.lastName,
          phone: booking.phone,
          operation: booking.operation,
          note: booking.note,
          queued_date: booking.queuedDate,
          staff: booking.staffMembers[0] || "",
          staff_members: JSON.stringify(booking.staffMembers),
          booked_by: booking.bookedByEmail,
          last_move_from: "",
          last_move_to: "",
          last_move_at: "",
          last_move_by: "",
          move_count: "0",
        } },
      }),
    });
  } catch (error) {
    // The POST may still have been committed after its abort: look the id up before reporting a failure,
    // or a retry would book the same patient twice.
    if (isWriteDeadlineError(error)) {
      await resolveAbortedCreate(error, () =>
        googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(RECOVERY_LOOKUP_TIMEOUT_MS) }),
      );
      return id;
    }
    if ((error as { status?: number }).status === 409) {
      throw new Error("มีผู้ลงคิวช่องนี้พร้อมกัน กรุณากดบันทึกอีกครั้ง");
    }
    throw error;
  }
  return id;
}

function normalizedSearch(value: string) {
  return value.toLocaleLowerCase("th-TH").replace(/\s+/g, " ").trim();
}

export async function searchCalendarBookings(
  request: Request,
  query: string,
  from: string,
  to: string,
) {
  const events = await listAllEvents(request, from, to, query);
  const needle = normalizedSearch(query);
  return events
    .flatMap((event): CalendarBooking[] => {
      const booking = bookingFromEvent(event) || parseLegacyCalendarEvent(event);
      return booking ? [booking] : [];
    })
    .filter((booking) => normalizedSearch(`${booking.hn} ${booking.firstName} ${booking.lastName}`).includes(needle))
    .sort((a, b) => b.scheduleDate.localeCompare(a.scheduleDate))
    .slice(0, 25);
}

export async function listRecentMoves(request: Request, from: string, to: string) {
  const events = await listTaggedEvents(request, "booking", from, to);
  return events
    .flatMap((event): CalendarBooking[] => {
      const booking = bookingFromEvent(event);
      return booking?.lastMoveAt ? [booking] : [];
    })
    .sort((a, b) => b.lastMoveAt.localeCompare(a.lastMoveAt))
    .slice(0, 10);
}

export async function getCalendarBooking(request: Request, id: string) {
  const response = await googleFetch(
    request,
    `/calendars/@master/events/${encodeURIComponent(id)}`,
  );
  const event = (await response.json()) as GoogleEvent;
  const booking = bookingFromEvent(event) || parseLegacyCalendarEvent(event);
  if (!booking) {
    const error = new Error("ไม่พบเคสผ่าตัดในระบบ");
    Object.assign(error, { status: 404 });
    throw error;
  }
  return { booking, event };
}

function eventDescription(booking: CalendarBooking) {
  const room = booking.queueType === "OR17" ? "OR 17" : "OR Extra";
  return [
    `Diagnosis: ${booking.diagnosis}`,
    `Neoadjuvant treatment: ${neoadjuvantLabel(booking.neoadjuvantTreatment)}`,
    `HN: ${booking.hn}`,
    `ชื่อ-สกุล: ${booking.firstName} ${booking.lastName}`,
    `Tel: ${booking.phone}`,
    `Operation: ${booking.operation}`,
    `หมายเหตุ: ${booking.note || "-"}`,
    `วันที่ลงคิว: ${booking.queuedDate}`,
    `ระยะเวลารอผ่าตัด: ${daysBetween(booking.queuedDate, booking.scheduleDate)} วัน`,
    `ระยะเวลาผ่าตัด: ${booking.durationMinutes === null ? "-" : `${booking.durationMinutes} นาที`}`,
    `Staff: ${staffLine(booking.staffMembers)}`,
    `ประเภทคิว: ${room}`,
    `ลงคิวโดย: ${booking.bookedByEmail}`,
  ].join("\n");
}

function bookingPrivateData(booking: CalendarBooking, previousPrivate: Record<string, string>) {
  return {
    ...previousPrivate,
    or_queue: "booking",
    queue_type: booking.queueType,
    slot_no: String(booking.slotNo),
    diagnosis: booking.diagnosis,
    is_cancer: String(booking.isCancer),
    neoadjuvant_treatment: booking.neoadjuvantTreatment === null ? "" : String(booking.neoadjuvantTreatment),
    duration_minutes: booking.durationMinutes === null ? "" : String(booking.durationMinutes),
    hn: booking.hn,
    first_name: booking.firstName,
    last_name: booking.lastName,
    phone: booking.phone,
    operation: booking.operation,
    note: booking.note,
    queued_date: booking.queuedDate,
    staff: booking.staffMembers[0] || "",
    staff_members: JSON.stringify(booking.staffMembers),
    booked_by: booking.bookedByEmail,
    imported_from_calendar: String(Boolean(booking.importedFromCalendar)),
    last_move_from: booking.lastMoveFrom,
    last_move_to: booking.lastMoveTo,
    last_move_at: booking.lastMoveAt,
    last_move_by: booking.lastMoveBy,
    move_count: String(booking.moveCount),
  };
}

async function patchBookingEvent(request: Request, id: string, booking: CalendarBooking, previousPrivate: Record<string, string>) {
  const room = booking.queueType === "OR17" ? "OR 17" : "OR Extra";
  const timing = bookingEventTiming(booking.scheduleDate, booking.slotNo);
  await googleFetch(
    request,
    `/calendars/@master/events/${encodeURIComponent(id)}?sendUpdates=none`,
    {
      method: "PATCH",
      body: JSON.stringify({
        summary: `${room} #${booking.slotNo} • ${booking.operation} • HN ${maskedHn(booking.hn)}`,
        description: eventDescription(booking),
        location: room,
        ...timing,
        colorId: staffEventColor(booking.staffMembers),
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: bookingPrivateData(booking, previousPrivate) },
      }),
    },
  );
}

export async function moveCalendarBooking(
  request: Request,
  id: string,
  target: { date: string; queueType: QueueType; slotNo: number; durationMinutes?: number },
  movedBy: string,
) {
  const { booking, event } = await getCalendarBooking(request, id);
  const movedAt = new Date().toISOString();
  const moved: CalendarBooking = {
    ...booking,
    scheduleDate: target.date,
    queueType: target.queueType,
    slotNo: target.slotNo,
    durationMinutes: target.durationMinutes ?? booking.durationMinutes,
    lastMoveFrom: booking.scheduleDate,
    lastMoveTo: target.date,
    lastMoveAt: movedAt,
    lastMoveBy: movedBy,
    moveCount: booking.moveCount + 1,
  };
  await patchBookingEvent(request, id, moved, event.extendedProperties?.private || {});
  return { before: booking, after: moved };
}

export async function updateBookingDuration(request: Request, id: string, durationMinutes: number) {
  const { booking, event } = await getCalendarBooking(request, id);
  const updated: CalendarBooking = { ...booking, durationMinutes };
  await patchBookingEvent(request, id, updated, event.extendedProperties?.private || {});
  return { before: booking, after: updated };
}

export async function restoreCalendarBooking(
  request: Request,
  id: string,
  booking: CalendarBooking,
) {
  const { event } = await getCalendarBooking(request, id);
  const room = booking.queueType === "OR17" ? "OR 17" : "OR Extra";
  const timing = bookingEventTiming(booking.scheduleDate, booking.slotNo);
  await googleFetch(
    request,
    `/calendars/@master/events/${encodeURIComponent(id)}?sendUpdates=none`,
    {
      method: "PATCH",
      body: JSON.stringify({
        summary: `${room} #${booking.slotNo} • ${booking.operation} • HN ${maskedHn(booking.hn)}`,
        description: eventDescription(booking),
        location: room,
        ...timing,
        colorId: staffEventColor(booking.staffMembers),
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: {
          ...(event.extendedProperties?.private || {}),
          staff: booking.staffMembers[0] || "",
          staff_members: JSON.stringify(booking.staffMembers),
          queued_date: booking.queuedDate,
          queue_type: booking.queueType,
          slot_no: String(booking.slotNo),
          neoadjuvant_treatment: booking.neoadjuvantTreatment === null ? "" : String(booking.neoadjuvantTreatment),
          duration_minutes: booking.durationMinutes === null ? "" : String(booking.durationMinutes),
          last_move_from: booking.lastMoveFrom,
          last_move_to: booking.lastMoveTo,
          last_move_at: booking.lastMoveAt,
          last_move_by: booking.lastMoveBy,
          move_count: String(booking.moveCount),
        } },
      }),
    },
  );
}

export async function upsertExtraDayEvent(request: Request, extra: Omit<CalendarExtraDay, "id">) {
  const id = await deterministicId("oe", extra.date);
  const capacity = 4;
  const body = JSON.stringify({
    id,
    summary: `เปิดคิว OR Extra • ${capacity} เคส`,
    description: `กำหนดคิว OR Extra\nจำนวน: ${capacity} เคส\nหมายเหตุ: ${extra.note || "-"}`,
    start: { date: extra.date },
    end: { date: addDays(extra.date, 1) },
    colorId: "3",
    transparency: "transparent",
    extendedProperties: { private: {
      or_queue: "extra_day",
      capacity: String(capacity),
      note: extra.note,
    } },
  });
  try {
    await googleFetch(request, `/calendars/@master/events/${id}`, { method: "PUT", body });
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    await googleFetch(request, `/calendars/@master/events`, { method: "POST", body });
  }
  return id;
}

export async function deleteExtraDayEvent(request: Request, id: string) {
  await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function saveScheduleClosureEvent(
  request: Request,
  closure: { id?: string; date: string; name: string; note: string; updatedBy: string; createdAt?: string; createdBy?: string },
  options: { ifMatch?: string } = {},
): Promise<{ id: string; etag: string; sharedId: boolean }> {
  const id = closure.id || await deterministicId("oc", closure.date);
  const now = new Date().toISOString();
  const fields = {
    summary: `ปิดรับคิว • ${closure.name}`,
    description: [`วันปิดรับคิว`, `ชื่อ: ${closure.name}`, `หมายเหตุ: ${closure.note || "-"}`, `แก้ไขโดย: ${closure.updatedBy}`].join("\n"),
    start: { date: closure.date },
    end: { date: addDays(closure.date, 1) },
    colorId: "11",
    transparency: "transparent",
    extendedProperties: { private: {
      or_queue: "schedule_closure",
      name: closure.name,
      note: closure.note,
      created_by: closure.createdBy || closure.updatedBy,
      created_at: closure.createdAt || now,
      updated_by: closure.updatedBy,
      // An edit after a master switch must show its own time, not the copied original.
      orig_updated: "",
    } },
  };
  const body = JSON.stringify(closure.id ? fields : { id, ...fields });
  if (closure.id) {
    // With ifMatch, Google answers 412 when the event changed since that etag (someone else edited it).
    const response = await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
      ...(options.ifMatch ? { headers: { "if-match": options.ifMatch } } : {}),
    });
    const patched = (await response.json().catch(() => ({}))) as { etag?: string };
    return { id, etag: patched.etag || "", sharedId: false };
  }
  // The per-date id may still belong to a live closure that was later moved to another date by an
  // edit. Writing to that id would drag it back here and overwrite it, so use a Google-assigned id.
  if (await getEventVersion(request, id)) {
    const created = await googleFetch(request, `/calendars/@master/events`, { method: "POST", body: JSON.stringify(fields) });
    const event = (await created.json()) as { id?: string; etag?: string };
    if (!event.id) throw new Error("Google Calendar ไม่ส่งรหัสรายการกลับมา");
    return { id: event.id, etag: event.etag || "", sharedId: false };
  }
  let response: Response;
  try {
    response = await googleFetch(request, `/calendars/@master/events/${id}`, { method: "PUT", body });
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    response = await googleFetch(request, `/calendars/@master/events`, { method: "POST", body });
  }
  const saved = (await response.json().catch(() => ({}))) as { etag?: string };
  // sharedId: every create for this date writes this same event, so a concurrent create may rely on it.
  return { id, etag: saved.etag || "", sharedId: true };
}

/**
 * The If-Match value for restoring an event we just wrote. Normally our write's own etag. If Google
 * returned none, read the event: restore only if it still holds the range we wrote (otherwise someone
 * edited it after us, reported as 412), guarded by its current etag.
 */
export async function ifMatchForRestore(
  request: Request,
  id: string,
  writtenEtag: string,
  written: { startDate: string; endDate: string },
): Promise<string | undefined> {
  if (writtenEtag) return writtenEtag;
  const current = await getEventVersion(request, id);
  if (!current || current.startDate !== written.startDate || current.endDate !== written.endDate) {
    throw withStatus("รายการถูกแก้ไขโดยผู้อื่นระหว่างบันทึก", 412);
  }
  return current.etag || undefined;
}

/**
 * Current etag and all-day range of one event, or null when it is gone. Used to guard a restore
 * when our own write did not return an etag: restore only if the event still holds what we wrote.
 */
export async function getEventVersion(
  request: Request,
  id: string,
): Promise<{ etag: string; startDate: string; endDate: string } | null> {
  try {
    const response = await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`);
    const event = (await response.json()) as { etag?: string; status?: string; start?: { date?: string }; end?: { date?: string } };
    if (event.status === "cancelled" || !event.start?.date || !event.end?.date) return null;
    return { etag: event.etag || "", startDate: event.start.date, endDate: addDays(event.end.date, -1) };
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 410) return null;
    throw error;
  }
}

export async function deleteScheduleClosureEvent(request: Request, id: string) {
  await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function saveStaffUnavailabilityEvent(
  request: Request,
  entry: { id?: string; staff: string; startDate: string; endDate: string; note: string; updatedBy: string; createdAt?: string; createdBy?: string },
  options: { ifMatch?: string } = {},
): Promise<{ id: string; etag: string }> {
  const now = new Date().toISOString();
  const body = JSON.stringify({
    summary: `${entry.staff} ไม่ว่าง${entry.note ? ` • ${entry.note}` : ""}`,
    description: [
      `วันที่ staff ไม่ว่าง`,
      `Staff: ${entry.staff}`,
      `ช่วงวันที่: ${entry.startDate} ถึง ${entry.endDate}`,
      `หมายเหตุ: ${entry.note || "-"}`,
      `แก้ไขโดย: ${entry.updatedBy}`,
    ].join("\n"),
    start: { date: entry.startDate },
    end: { date: addDays(entry.endDate, 1) },
    colorId: "8",
    transparency: "transparent",
    extendedProperties: { private: {
      or_queue: "staff_unavailable",
      staff: entry.staff,
      note: entry.note,
      created_by: entry.createdBy || entry.updatedBy,
      created_at: entry.createdAt || now,
      updated_by: entry.updatedBy,
      // An edit after a master switch must show its own time, not the copied original.
      orig_updated: "",
    } },
  });
  if (entry.id) {
    // With ifMatch, Google answers 412 when the event changed since that etag (someone else edited it).
    const response = await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(entry.id)}`, {
      method: "PATCH",
      body,
      ...(options.ifMatch ? { headers: { "if-match": options.ifMatch } } : {}),
    });
    const patched = (await response.json().catch(() => ({}))) as { etag?: string };
    return { id: entry.id, etag: patched.etag || "" };
  }
  const response = await googleFetch(request, `/calendars/@master/events`, { method: "POST", body });
  const created = (await response.json()) as { id?: string; etag?: string };
  if (!created.id) throw new Error("Google Calendar ไม่ส่งรหัสรายการกลับมา");
  return { id: created.id, etag: created.etag || "" };
}

export async function deleteStaffUnavailabilityEvent(request: Request, id: string): Promise<void> {
  await googleFetch(request, `/calendars/@master/events/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function deleteBookingEvent(request: Request, id: string) {
  await googleFetch(
    request,
    `/calendars/@master/events/${encodeURIComponent(id)}?sendUpdates=none`,
    { method: "DELETE" },
  );
}
