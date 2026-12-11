"use client";

import { FormEvent, type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { signOutAction } from "./actions";
import { diagnosisIsCancer } from "./lib/schedule";
import { DAILY_MINUTES_LIMIT, durationInputError, minutesRefusal, minutesRefusalMessage, parseDurationMinutes, type MinutesRefusal } from "./lib/minutes";
import { caseStaffStatus, staffUnavailableMessage, unavailableStaffOn } from "./lib/staff-unavailability";
import { bookingsForStaff, caseCountsByDate, isStaffUnavailableOn, staffMonthSummary } from "./lib/month-staff-filter";
import BottomNav from "./BottomNav";
import CaseDetailDialog from "./CaseDetailDialog";
import ConfirmDialog from "./ConfirmDialog";
import { CalendarSkeleton, QueueSkeleton } from "./Skeleton";
import UserGuide from "./UserGuide";
import { resolveTab, tabHref, type TabId } from "./lib/nav";
import { VIEWER_BANNER_TEXT, VIEWER_READ_ONLY_MESSAGE } from "./lib/users";
import { REFRESH_INTERVAL_MS, freshnessLabel, shouldRefreshQuietly } from "./lib/refresh";
import { calendarPillLabel } from "./lib/calendar-label";
import { useUnseenMoves } from "./useUnseenMoves";
import type { Activity } from "./lib/activity";

type Day = {
  date: string;
  queueType: "OR17" | "EXTRA";
  capacity: number;
  note: string;
  count: number;
  cancerCount: number;
  closed: boolean;
  closureName: string;
  closureNote: string;
  unavailableStaff: string[];
  bookedMinutes: number;
  minutesEnforced: boolean;
  offSchedule?: boolean;
};

type StaffUnavailability = {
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

type ScheduleClosure = {
  id: string;
  date: string;
  name: string;
  note: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
};

type Booking = {
  id: string;
  scheduleDate: string;
  queueType: "OR17" | "EXTRA";
  slotNo: number;
  diagnosis: string;
  isCancer: boolean;
  neoadjuvantTreatment: boolean | null;
  hn: string;
  patientName: string;
  operation: string;
  note: string;
  staffMembers: string[];
  durationMinutes: number | null;
  calendarSyncStatus: "pending" | "synced" | "failed";
  bookedByEmail: string;
};

type ScheduleResponse = {
  days: Day[];
  bookings: Booking[];
  closures: ScheduleClosure[];
  staffUnavailability: StaffUnavailability[];
  horizonStart: string;
  horizonEnd: string;
  recentMoves: RecentMove[];
  importedCount: number;
  calendarConnected: boolean;
  calendarName: string;
  // the main calendar's Google account (after a master switch it differs from authorizedEmail)
  calendarOwnerEmail?: string;
  error?: string;
};

// Alerts feed item: a swap-day move or a deleted case (see app/lib/activity.ts).
type RecentMove = Activity;

type SearchResult = {
  id: string;
  hn: string;
  patientName: string;
  diagnosis: string;
  isCancer: boolean;
  neoadjuvantTreatment: boolean | null;
  operation: string;
  staffMembers: string[];
  scheduleDate: string;
  queueType: "OR17" | "EXTRA";
  slotNo: number;
  durationMinutes: number | null;
};

type QueueSuggestion = {
  date: string;
  queueType: "OR17" | "EXTRA";
  availableSlots: number;
};

type BookingConflict = {
  heading?: string;
  kind?: "minutes";
  message: string;
  suggestions: QueueSuggestion[];
};

type StaffUpcomingCase = {
  id: string;
  scheduleDate: string;
  queueType: "OR17" | "EXTRA";
  slotNo: number;
  diagnosis: string;
  operation: string;
  staffMembers: string[];
};

type StaffScheduleState = {
  staffKey: string;
  cases: StaffUpcomingCase[];
  error: string;
};

type AffectedBooking = Pick<Booking, "id" | "hn" | "patientName" | "operation" | "staffMembers" | "queueType" | "slotNo">;

const EMPTY_CLOSURE_FORM = { id: "", date: "", name: "", note: "" };
const EMPTY_UNAVAILABILITY_FORM = { id: "", staff: [] as string[], startDate: "", endDate: "", note: "" };

// UI list only: "อ อารีวรรณ" removed 2026-11-14 (owner). Server-side STAFF_OPTIONS keeps her so old bookings still parse.
const STAFF = [
  "อ กีรติ",
  "อ ปัญจพร",
  "อ จักรกริช",
  "อ จุฬารัตน์",
  "อ ณิชกานต์",
] as const;

const EMPTY_FORM = {
  diagnosis: "",
  cancerSchedulingMode: "earliest" as "earliest" | "specific",
  dateEntryMode: "list" as "list" | "manual",
  hn: "",
  firstName: "",
  lastName: "",
  phone: "",
  operation: "",
  durationMinutes: "",
  note: "",
  neoadjuvantTreatment: false,
  staffMembers: [] as string[],
  staffQueuePreference: "any" as "same_staff" | "any",
  requestedDate: "",
  requestedQueueType: "",
};

type MinutesPayload = { reason?: string; minutes?: MinutesRefusal; date?: string; queueType?: string };

// Day-card / option text: only enforced room-days (every case has a duration) show minutes.
function remainingMinutesText(day: { minutesEnforced: boolean; bookedMinutes: number }) {
  return day.minutesEnforced ? ` · เหลือ ${Math.max(0, DAILY_MINUTES_LIMIT - day.bookedMinutes)} นาที` : "";
}

function durationText(minutes: number | null | undefined) {
  return typeof minutes === "number" ? `${minutes} นาที` : "";
}

function staffLabel(staffMembers: readonly string[]) {
  return staffMembers.join(", ") || "ไม่ระบุ";
}

// Live clash check (decision 17): any known staff on the case unavailable on its date. Nothing is stored on the case.
function clashStaffFor(booking: { scheduleDate: string; staffMembers: string[] }, entries: StaffUnavailability[]): string[] {
  if (booking.scheduleDate < bangkokToday()) return [];
  return caseStaffStatus(booking.staffMembers, unavailableStaffOn(entries, booking.scheduleDate, STAFF), STAFF).unavailableStaff;
}

function ClashBadge({ booking, entries }: { booking: { scheduleDate: string; staffMembers: string[] }; entries: StaffUnavailability[] }) {
  const names = clashStaffFor(booking, entries);
  if (!names.length) return null;
  return <span className="clash-badge">{names.join(", ")} ไม่ว่าง ควรย้ายวัน</span>;
}

function partialStaffSuffix(unavailableStaff: readonly string[]) {
  return unavailableStaff.length ? ` (${unavailableStaff.join(", ")} ไม่ว่าง)` : "";
}

function displayDate(value: string, short = false) {
  return new Intl.DateTimeFormat("th-TH", {
    weekday: short ? "short" : "long",
    day: "numeric",
    month: short ? "short" : "long",
    year: short ? undefined : "numeric",
  }).format(new Date(`${value}T12:00:00+07:00`));
}

function displaySlotTime(slotNo: number) {
  const startHour = 7 + slotNo;
  const hour = (value: number) => String(value).padStart(2, "0");
  return `${hour(startHour)}:00–${hour(startHour + 1)}:00`;
}

function bangkokToday() {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Bangkok",
  }).format(new Date());
}

function daysBetween(from: string, to: string) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.max(0, Math.round((end - start) / 86_400_000));
}

function addCalendarDays(value: string, amount: number) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function displayMonth(value: string) {
  return new Intl.DateTimeFormat("th-TH", {
    month: "long",
    year: "numeric",
    timeZone: "Asia/Bangkok",
  }).format(new Date(`${value}-15T12:00:00+07:00`));
}

function addCalendarMonths(value: string, amount: number) {
  const [year, month] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + amount, 1)).toISOString().slice(0, 7);
}

type MonthlyCalendarProps = {
  days: Day[];
  bookings: Booking[];
  closures: ScheduleClosure[];
  staffUnavailability: StaffUnavailability[];
  horizonStart: string;
  horizonEnd: string;
  month: string;
  selectedDate: string;
  onMonthChange: (value: string) => void;
  onSelectDate: (value: string) => void;
  onOpenCase: (booking: Booking, trigger: HTMLElement) => void;
};

// Enter / Space on a tappable case row opens it, like a button.
function caseRowKeyDown(event: ReactKeyboardEvent<HTMLElement>, open: () => void) {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  open();
}

function MonthlyCalendar({ days, bookings, closures, staffUnavailability, horizonStart, horizonEnd, month, selectedDate, onMonthChange, onSelectDate, onOpenCase }: MonthlyCalendarProps) {
  const firstMonth = horizonStart.slice(0, 7);
  const lastMonth = horizonEnd.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const summariesByDate = new Map<string, Day[]>();
  const closuresByDate = new Map(closures.map((closure) => [closure.date, closure]));
  for (const day of days) {
    summariesByDate.set(day.date, [...(summariesByDate.get(day.date) || []), day]);
  }
  const cells = [
    ...Array.from({ length: firstWeekday }, () => ""),
    ...Array.from({ length: daysInMonth }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`),
  ];
  while (cells.length % 7 !== 0) cells.push("");
  const selectedSummaries = summariesByDate.get(selectedDate) || [];
  const selectedClosure = closuresByDate.get(selectedDate);
  const selectedCount = selectedSummaries.reduce((total, day) => total + day.count, 0);
  const [staffFilter, setStaffFilter] = useState("");
  const visibleBookings = bookingsForStaff(bookings, staffFilter);
  const staffCounts = caseCountsByDate(bookings, staffFilter);
  const staffSummary = staffFilter ? staffMonthSummary(bookings, staffUnavailability, month, staffFilter, bangkokToday()) : null;
  const selectedBookings = visibleBookings
    .filter((booking) => booking.scheduleDate === selectedDate)
    .sort((a, b) => a.queueType === b.queueType ? a.slotNo - b.slotNo : a.queueType === "OR17" ? -1 : 1);
  const clashDates = new Set(visibleBookings.filter((booking) => clashStaffFor(booking, staffUnavailability).length > 0).map((booking) => booking.scheduleDate));
  const selectedUnavailableStaff = unavailableStaffOn(staffUnavailability, selectedDate, STAFF);
  const selectedClashBookings = bookings.filter((booking) => booking.scheduleDate === selectedDate).sort((a, b) => a.queueType === b.queueType ? a.slotNo - b.slotNo : a.queueType === "OR17" ? -1 : 1).filter((booking) => clashStaffFor(booking, staffUnavailability).length > 0);
  const today = bangkokToday();

  function changeMonth(direction: -1 | 1) {
    const target = addCalendarMonths(month, direction);
    if (target < firstMonth || target > lastMonth) return;
    onMonthChange(target);
    onSelectDate(`${target}-01`);
  }

  return (
    <div className="monthly-calendar">
      <div className="month-toolbar">
        <button type="button" onClick={() => changeMonth(-1)} disabled={month <= firstMonth} aria-label="เดือนก่อนหน้า">‹</button>
        <strong>{displayMonth(month)}</strong>
        <button type="button" onClick={() => changeMonth(1)} disabled={month >= lastMonth} aria-label="เดือนถัดไป">›</button>
      </div>
      <div className="month-staff-filter" role="group" aria-label="กรองตามอาจารย์">
        {["", ...STAFF].map((name) => (
          <button type="button" key={name || "all"} className={staffFilter === name ? "active" : ""} aria-pressed={staffFilter === name} onClick={() => setStaffFilter(name)}>{name || "ทั้งหมด"}</button>
        ))}
      </div>
      {staffSummary && <p className="month-staff-summary" aria-live="polite"><b>{staffFilter}</b> · เดือนนี้ {staffSummary.cases} เคส · ไม่ว่าง {staffSummary.unavailableDays} วัน</p>}
      <div className="month-grid" role="grid" aria-label={`ปฏิทิน ${displayMonth(month)}`}>
        {['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'].map((label) => <span className="month-weekday" key={label}>{label}</span>)}
        {cells.map((date, index) => {
          if (!date) return <span className="month-blank" key={`blank-${index}`} />;
          const summaries = summariesByDate.get(date) || [];
          const count = staffFilter ? staffCounts.get(date) || 0 : summaries.reduce((total, day) => total + day.count, 0);
          const staffOff = staffFilter ? isStaffUnavailableOn(staffUnavailability, staffFilter, date) : false;
          const hasExtra = summaries.some((day) => day.queueType === "EXTRA");
          const closure = closuresByDate.get(date);
          const outsideHorizon = date < horizonStart || date > horizonEnd;
          return (
            <button
              type="button"
              className={`month-day ${date === selectedDate ? "selected" : ""} ${date === today ? "today" : ""} ${hasExtra ? "has-extra" : ""} ${closure ? "closed" : ""} ${clashDates.has(date) ? "has-clash" : ""} ${staffOff ? "staff-off" : ""}`}
              key={date}
              onClick={() => onSelectDate(date)}
              disabled={Boolean(closure) || outsideHorizon}
              title={closure ? `${closure.name}${closure.note ? ` — ${closure.note}` : ""}` : undefined}
              aria-label={closure ? `${displayDate(date)} ปิดรับคิว ${closure.name}` : `${displayDate(date)} ${staffFilter ? `${staffFilter} ` : ""}${count} เคส${staffOff ? ` ${staffFilter} ไม่ว่าง` : ""}${clashDates.has(date) ? " มีเคสควรย้ายวัน" : ""}`}
              aria-pressed={date === selectedDate}
            >
              <span>{Number(date.slice(-2))}</span>
              {closure ? <em>ปิด</em> : null}
              {staffOff && !closure ? <em className="staff-off-flag">✕</em> : null}
              {count > 0 ? <b>{count}</b> : summaries.length > 0 && !staffFilter ? <i aria-label="เปิดรับคิว" /> : null}
              {clashDates.has(date) ? <em className="clash-flag">ย้าย</em> : null}
            </button>
          );
        })}
      </div>
      <div className="month-day-summary" aria-live="polite">
        <div>
          <span>{displayDate(selectedDate)}</span>
          <strong>{selectedCount} เคส</strong>
        </div>
        {staffFilter && !selectedClosure && (
          <p className="month-staff-day"><b>{staffFilter}</b><span>{isStaffUnavailableOn(staffUnavailability, staffFilter, selectedDate) ? "ไม่ว่างวันนี้" : selectedBookings.length > 0 ? "มีเคสวันนี้" : "ไม่มีเคสวันนี้"} · {selectedBookings.length} เคส</span></p>
        )}
        {selectedClosure ? <div className="month-closure-summary"><b>ปิดรับคิว · {selectedClosure.name}</b><span>{selectedClosure.note || "ไม่มีหมายเหตุ"}</span></div>
          : selectedSummaries.length > 0 ? selectedSummaries.map((day) => (
          <p key={`${day.date}:${day.queueType}`}>
            <b>{day.queueType === "EXTRA" ? "OR Extra" : "OR 17"}</b>
            <span>ลงแล้ว {day.count}/{day.capacity} เคส · ว่าง {Math.max(0, day.capacity - day.count)}{day.minutesEnforced ? ` · ใช้ไป ${day.bookedMinutes}/${DAILY_MINUTES_LIMIT} นาที` : ""}</span>
            {day.offSchedule && <span className="warning-line">เคสถูกย้ายวันใน Google Calendar มาวันที่ไม่มี {day.queueType === "EXTRA" ? "OR Extra" : "OR 17"} · กรุณาสลับวันให้ถูกต้องผ่านเว็บ</span>}
          </p>
        )) : <small>วันนี้ไม่มีห้องผ่าตัดที่เปิดรับคิวในระบบ</small>}
        {selectedUnavailableStaff.length > 0 && (
          <div className="month-unavailable-summary">
            <b>ไม่ว่างวันนี้ · {selectedUnavailableStaff.join(", ")}</b>
            {selectedClashBookings.length > 0
              ? <span>ควรย้ายวัน: {selectedClashBookings.map((booking) => `${booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"} #${booking.slotNo} ${booking.operation}`).join(" · ")}</span>
              : <span>ยังไม่มีเคสที่ชนวันนี้</span>}
          </div>
        )}
      </div>
      <section className="month-bookings" aria-live="polite" aria-label={`เคสผ่าตัดวันที่ ${displayDate(selectedDate)}`}>
        <div className="month-bookings-heading">
          <strong>เคสที่ลงคิวแล้ว</strong>
          <span>{selectedBookings.length} เคส</span>
        </div>
        {selectedBookings.length > 0 ? (
          <div className="month-booking-list">
            {selectedBookings.map((booking) => (
              <div key={booking.id} className="case-tap" role="button" tabIndex={0} aria-label={`ดูรายละเอียด ${booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"} #${booking.slotNo} ${booking.operation}`} onClick={(event) => onOpenCase(booking, event.currentTarget)} onKeyDown={(event) => caseRowKeyDown(event, () => onOpenCase(booking, event.currentTarget))}>
                <div className={`month-booking-slot ${booking.isCancer ? "cancer" : ""}`}>
                  <strong>#{booking.slotNo}</strong>
                  <small className="month-booking-time">{displaySlotTime(booking.slotNo).split("–").map((part, index) => <span key={index}>{index ? `–${part}` : part}</span>)}</small>
                </div>
                <div className="month-booking-detail">
                  <strong>{booking.operation}</strong>
                  <span>{booking.patientName} · HN ••••{booking.hn.slice(-4)}</span>
                  <small>{booking.diagnosis} · {staffLabel(booking.staffMembers)} · {booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"}{booking.durationMinutes !== null ? ` · ${durationText(booking.durationMinutes)}` : ""}</small>
                  <ClashBadge booking={booking} entries={staffUnavailability} />
                </div>
                <StatusDot synced={booking.calendarSyncStatus === "synced"} />
              </div>
            ))}
          </div>
        ) : <p className="month-bookings-empty">{staffFilter ? `${staffFilter} ไม่มีเคสในวันที่เลือก` : "ยังไม่มีเคสลงคิวในวันที่เลือก"}</p>}
      </section>
      <p className="month-legend"><span /> วันที่มี OR Extra <em>ปิด</em> วันปิดรับคิว <b>ตัวเลขในวงกลม = จำนวนเคส</b></p>
    </div>
  );
}

type ManualDateCalendarProps = {
  days: Day[];
  cancer: boolean;
  queueType: "OR17" | "EXTRA";
  staffQueuePreference: "same_staff" | "any";
  staffDayKeys: ReadonlySet<string>;
  staffMembers: readonly string[];
  manualDateStart: string;
  horizonEnd: string;
  month: string;
  selectedDate: string;
  onMonthChange: (value: string) => void;
  onSelectDate: (value: string) => void;
};

type ManualDateAvailability = {
  available: boolean;
  label: string;
  detail: string;
  day?: Day;
};

function ManualDateCalendar({
  days,
  cancer,
  queueType,
  staffQueuePreference,
  staffDayKeys,
  staffMembers,
  manualDateStart,
  horizonEnd,
  month,
  selectedDate,
  onMonthChange,
  onSelectDate,
}: ManualDateCalendarProps) {
  const firstMonth = manualDateStart.slice(0, 7);
  const lastMonth = horizonEnd.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const firstWeekday = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const dayByKey = new Map(days.map((day) => [`${day.date}:${day.queueType}`, day]));
  const cells = [
    ...Array.from({ length: firstWeekday }, () => ""),
    ...Array.from({ length: daysInMonth }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`),
  ];
  while (cells.length % 7 !== 0) cells.push("");

  function availabilityFor(date: string): ManualDateAvailability {
    if (date < manualDateStart) {
      return { available: false, label: "คิวเดิม", detail: "โปรดเลือกจากคิวว่าง" };
    }
    if (date > horizonEnd) {
      return { available: false, label: "นอกช่วง", detail: "เกินช่วงเวลาที่เปิดให้ลงคิว" };
    }
    const day = dayByKey.get(`${date}:${queueType}`);
    if (!day) {
      return { available: false, label: "ไม่เปิด", detail: `ไม่มี ${queueType === "EXTRA" ? "OR Extra" : "OR 17"} เปิดรับคิว` };
    }
    if (day.closed) {
      return { available: false, label: "ปิด", detail: `ปิดรับคิว${day.closureName ? `: ${day.closureName}` : ""}`, day };
    }
    const staffStatus = caseStaffStatus(staffMembers, day.unavailableStaff, STAFF);
    if (staffStatus.blocked) {
      return { available: false, label: "ไม่ว่าง", detail: staffUnavailableMessage(staffStatus.unavailableStaff), day };
    }
    if (day.count >= day.capacity) {
      return { available: false, label: "เต็ม", detail: "คิวเต็มแล้ว", day };
    }
    if (!cancer && day.queueType === "OR17" && day.count === 3 && day.cancerCount === 0) {
      return { available: false, label: "Cancer", detail: "ช่องสุดท้ายรับเฉพาะเคส Cancer", day };
    }
    if (staffQueuePreference === "same_staff" && !staffDayKeys.has(`${day.date}:${day.queueType}`)) {
      return { available: false, label: "Staff", detail: "ไม่พบเคสของ Staff ที่เลือกในวันนี้", day };
    }
    return { available: true, label: "ว่าง", detail: `ว่าง ${day.capacity - day.count} เคส${remainingMinutesText(day)}${staffStatus.unavailableStaff.length ? ` · ${staffStatus.unavailableStaff.join(", ")} ไม่ว่าง` : ""}`, day };
  }

  const selectedAvailability = selectedDate ? availabilityFor(selectedDate) : null;

  function changeMonth(direction: -1 | 1) {
    const target = addCalendarMonths(month, direction);
    if (target < firstMonth || target > lastMonth) return;
    onMonthChange(target);
  }

  return (
    <section className="manual-date-calendar" aria-labelledby="manual-date-calendar-title">
      <div className="manual-date-calendar-heading">
        <div>
          <span id="manual-date-calendar-title">เลือกวันผ่าตัดจากปฏิทิน</span>
          <small>{queueType === "EXTRA" ? "OR Extra" : "OR 17"} · เลือกได้เฉพาะวันที่ยังว่าง</small>
        </div>
        <div className="manual-date-toolbar" aria-label="เปลี่ยนเดือนปฏิทิน">
          <button type="button" onClick={() => changeMonth(-1)} disabled={month <= firstMonth} aria-label="เดือนก่อนหน้า">‹</button>
          <strong>{displayMonth(month)}</strong>
          <button type="button" onClick={() => changeMonth(1)} disabled={month >= lastMonth} aria-label="เดือนถัดไป">›</button>
        </div>
      </div>
      <div className="manual-date-calendar-grid" role="grid" aria-label={`ปฏิทินเลือกวันผ่าตัด ${displayMonth(month)}`}>
        {['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'].map((label) => <span className="manual-date-weekday" key={label}>{label}</span>)}
        {cells.map((date, index) => {
          if (!date) return <span className="manual-date-blank" key={`blank-${index}`} />;
          const availability = availabilityFor(date);
          return (
            <button
              type="button"
              className={`manual-date-day ${availability.available ? "available" : "unavailable"} ${date === selectedDate ? "selected" : ""} ${date === bangkokToday() ? "today" : ""}`}
              key={date}
              onClick={() => availability.available && onSelectDate(date)}
              disabled={!availability.available}
              title={availability.detail}
              aria-label={`${displayDate(date)} · ${availability.detail}`}
              aria-pressed={availability.available && date === selectedDate}
            >
              <span>{Number(date.slice(-2))}</span>
              <small>{availability.label}</small>
            </button>
          );
        })}
      </div>
      <div className="manual-date-summary" aria-live="polite">
        {selectedAvailability?.available ? (
          <><strong>เลือกแล้ว: {displayDate(selectedDate)}</strong><span>{queueType === "EXTRA" ? "OR Extra" : "OR 17"} · {selectedAvailability.detail}</span></>
        ) : <span>เลือกวันที่สีเข้มที่ระบุว่า “ว่าง” เพื่อระบุคิวผ่าตัด</span>}
      </div>
      <p className="manual-date-legend"><b>ว่าง</b> เลือกลงคิวได้ <em>เต็ม / ปิด / ไม่เปิด / Staff / ไม่ว่าง</em> เลือกไม่ได้</p>
    </section>
  );
}

function StatusDot({ synced }: { synced: boolean }) {
  return <span className={`status-dot ${synced ? "synced" : "pending"}`} aria-hidden="true" />;
}

// isAdmin: allowlist role of the signed-in user (from app/page.tsx), for the admin-only menu link.
// canWrite: false for viewer accounts, which can look but not change anything.
export default function SchedulerApp({ authorizedEmail, isAdmin, canWrite }: { authorizedEmail: string; isAdmin: boolean; canWrite: boolean }) {
  const [data, setData] = useState<ScheduleResponse | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const lastLoadedAtRef = useRef<number | null>(null);
  const lastFormEditAtRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const latestLoadRef = useRef(0);
  const refreshGuardRef = useRef({ busy: false, dialogOpen: false });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [showExtra, setShowExtra] = useState(false);
  const [extra, setExtra] = useState({ date: "", note: "" });
  const [scheduleView, setScheduleView] = useState<"list" | "month" | "closures">("list");
  const [calendarMonth, setCalendarMonth] = useState(() => bangkokToday().slice(0, 7));
  const [manualCalendarMonth, setManualCalendarMonth] = useState(() => bangkokToday().slice(0, 7));
  const [selectedCalendarDate, setSelectedCalendarDate] = useState(() => bangkokToday());
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  // When the selection's source arrived; a stale note only trusts schedule data loaded after it.
  const [searchedAt, setSearchedAt] = useState<number | null>(null);
  const [requestedDateChosenAt, setRequestedDateChosenAt] = useState<number | null>(null);
  const [searched, setSearched] = useState(false);
  const [selectedCase, setSelectedCase] = useState<SearchResult | null>(null);
  const [moveTarget, setMoveTarget] = useState("");
  const [moving, setMoving] = useState(false);
  const [deleteDialog, setDeleteDialog] = useState<{ booking: SearchResult; typedHn: string; step: "verify" | "confirm" } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [moveDuration, setMoveDuration] = useState("");
  const [editDialog, setEditDialog] = useState<{ booking: SearchResult; value: string; error: string } | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [bookingConflict, setBookingConflict] = useState<BookingConflict | null>(null);
  const [activeDeviceCount, setActiveDeviceCount] = useState(1);
  const [staffSchedule, setStaffSchedule] = useState<StaffScheduleState>({ staffKey: "", cases: [], error: "" });
  const [closureForm, setClosureForm] = useState(EMPTY_CLOSURE_FORM);
  const [closureSearch, setClosureSearch] = useState("");
  const [closureSaving, setClosureSaving] = useState(false);
  const [pendingClosure, setPendingClosure] = useState<{ bookings: AffectedBooking[]; message: string } | null>(null);
  const [unavailabilityForm, setUnavailabilityForm] = useState(EMPTY_UNAVAILABILITY_FORM);
  const [unavailabilitySaving, setUnavailabilitySaving] = useState(false);
  const [pendingUnavailability, setPendingUnavailability] = useState<{ bookings: AffectedBooking[]; message: string } | null>(null);
  const [detailCase, setDetailCase] = useState<Booking | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{ title: string; message: string; confirmLabel: string; action: () => Promise<void> } | null>(null);
  const [exportRange, setExportRange] = useState(() => {
    const today = bangkokToday();
    return { from: addCalendarDays(today, -1825), to: addCalendarDays(today, 730) };
  });
  const [exporting, setExporting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchParams = useSearchParams();
  const activeTab = resolveTab(searchParams.get("tab"), canWrite);
  const focusScreenRef = useRef(false);
  const { unseen, markOwnMove } = useUnseenMoves(data?.recentMoves, activeTab === "alerts");

  const selectTab = useCallback((tab: TabId, options: { focus?: boolean } = {}) => {
    setMenuOpen(false);
    window.scrollTo({ top: 0, left: 0 });
    if (resolveTab(new URLSearchParams(window.location.search).get("tab"), canWrite) === tab) return;
    focusScreenRef.current = options.focus !== false;
    window.history.replaceState(null, "", tabHref(tab));
  }, [canWrite]);

  useEffect(() => {
    if (!focusScreenRef.current) return;
    focusScreenRef.current = false;
    document.getElementById(`screen-${activeTab}`)?.focus({ preventScroll: true });
  }, [activeTab]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || menuButtonRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen]);
  const conflictCloseRef = useRef<HTMLButtonElement>(null);
  const closureConfirmRef = useRef<HTMLButtonElement>(null);
  const unavailabilityConfirmRef = useRef<HTMLButtonElement>(null);
  const unavailabilityFormRef = useRef<HTMLFormElement>(null);
  const unavailabilityStartRef = useRef<HTMLInputElement>(null);
  const deleteHnRef = useRef<HTMLInputElement>(null);
  const deleteConfirmRef = useRef<HTMLButtonElement>(null);
  const deleteDialogRef = useRef<HTMLElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  const latestSearchRef = useRef(0);
  const detailCloseRef = useRef<HTMLButtonElement>(null);

  const loadSchedule = useCallback(async ({ showSuccess = false, quiet = false }: { showSuccess?: boolean; quiet?: boolean } = {}) => {
    const loadId = ++latestLoadRef.current;
    // A quiet result that a newer load has overtaken is dropped, so it cannot hide a just-saved booking.
    const overtaken = () => quiet && loadId !== latestLoadRef.current;
    let status = 0;
    try {
      const response = await fetch("/api/schedule", { cache: "no-store" });
      status = response.status;
      const payload = (await response.json()) as ScheduleResponse;
      if (!response.ok) throw new Error(payload.error || "โหลดตารางคิวไม่สำเร็จ");
      if (overtaken()) return false;
      setData(payload);
      setCalendarError(null);
      setLastSyncedAt(new Date());
      setRefreshFailed(false);
      lastLoadedAtRef.current = Date.now();
      if (showSuccess) {
        setNotice({ type: "success", text: `Sync Google Calendar แล้ว · นำเข้าข้อมูลเดิม ${payload.importedCount} เคส` });
      }
      return true;
    } catch (error) {
      if (overtaken()) return false;
      const message = error instanceof Error ? error.message : "โหลดข้อมูลไม่สำเร็จ";
      // 401 (signed out, or the server-held Google token is dead) is never quiet.
      if (status === 401) {
        setCalendarError(message);
        setNotice({ type: "error", text: message });
        return false;
      }
      // Network errors and 5xx on a quiet refresh only change the freshness line.
      if (quiet) {
        setRefreshFailed(true);
        return false;
      }
      setCalendarError(message);
      setNotice({ type: "error", text: message });
      return false;
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadSchedule(), 0);
    return () => window.clearTimeout(timer);
  }, [loadSchedule]);

  useEffect(() => {
    lastFormEditAtRef.current = form === EMPTY_FORM ? null : Date.now();
  }, [form]);

  useEffect(() => {
    refreshGuardRef.current = {
      busy: loading || saving || moving || deleting || editSaving || closureSaving || unavailabilitySaving || syncing || exporting,
      dialogOpen: Boolean(bookingConflict || pendingClosure || pendingUnavailability || deleteDialog || editDialog || confirmDialog || detailCase),
    };
  });

  useEffect(() => {
    const tryQuietRefresh = () => {
      setNow(Date.now());
      const { busy, dialogOpen } = refreshGuardRef.current;
      if (!shouldRefreshQuietly({
        now: Date.now(),
        lastLoadedAt: lastLoadedAtRef.current,
        inFlight: inFlightRef.current,
        busy,
        dialogOpen,
        lastFormEditAt: lastFormEditAtRef.current,
      })) return;
      inFlightRef.current = true;
      void loadSchedule({ quiet: true }).finally(() => {
        inFlightRef.current = false;
      });
    };
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") tryQuietRefresh();
    };
    document.addEventListener("visibilitychange", refreshIfVisible);
    window.addEventListener("focus", tryQuietRefresh);
    window.addEventListener("online", tryQuietRefresh);
    const timer = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener("focus", tryQuietRefresh);
      window.removeEventListener("online", tryQuietRefresh);
      window.clearInterval(timer);
    };
  }, [loadSchedule]);

  useEffect(() => {
    if (!bookingConflict && !pendingClosure && !pendingUnavailability && !deleteDialog && !editDialog && !confirmDialog && !detailCase) return;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !deleting && !editSaving && !(confirmDialog && (closureSaving || unavailabilitySaving))) {
        setBookingConflict(null);
        setConfirmDialog(null);
        if (confirmDialog) requestAnimationFrame(() => confirmTriggerRef.current?.focus());
        setEditDialog(null);
        if (editDialog) requestAnimationFrame(() => editTriggerRef.current?.focus());
        setPendingClosure(null);
        setPendingUnavailability(null);
        setDeleteDialog(null);
        if (deleteDialog) requestAnimationFrame(() => deleteTriggerRef.current?.focus());
        setDetailCase(null);
        if (detailCase) requestAnimationFrame(() => detailTriggerRef.current?.focus());
      }
      if (event.key === "Tab") {
        // Every dialog here is modal and only one is open at a time: keep Tab inside it.
        const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
        if (!dialog) return;
        const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        )).filter((control) => control.getClientRects().length > 0);
        const first = controls[0];
        const last = controls.at(-1);
        if (!first || !last) {
          event.preventDefault();
          return;
        }
        if (!dialog.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.body.style.overflow = "hidden";
    (detailCase ? detailCloseRef.current : confirmDialog ? confirmCancelRef.current : deleteDialog
      ? deleteDialog.step === "verify" ? deleteHnRef.current : deleteConfirmRef.current
      : editDialog ? editInputRef.current : bookingConflict ? conflictCloseRef.current : pendingClosure ? closureConfirmRef.current : pendingUnavailability ? unavailabilityConfirmRef.current : null)?.focus();
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [bookingConflict, closureSaving, confirmDialog, deleteDialog, deleting, detailCase, editDialog, editSaving, pendingClosure, pendingUnavailability, unavailabilitySaving]);

  useEffect(() => {
    const storageKey = "or-queue-device-id";
    const deviceId = window.localStorage.getItem(storageKey) || crypto.randomUUID();
    window.localStorage.setItem(storageKey, deviceId);
    let stopped = false;

    async function heartbeat() {
      try {
        const response = await fetch("/api/presence", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceId, active: true }),
        });
        const payload = (await response.json()) as { activeDevices?: number };
        if (!stopped && response.ok && payload.activeDevices) setActiveDeviceCount(payload.activeDevices);
      } catch {
        // Keep the last known count when the presence heartbeat is unavailable.
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void heartbeat();
    };
    void heartbeat();
    const timer = window.setInterval(() => void heartbeat(), 30_000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      navigator.sendBeacon("/api/presence", new Blob([JSON.stringify({ deviceId, active: false })], { type: "application/json" }));
    };
  }, []);

  const selectedStaffKey = form.staffMembers.join("|");

  useEffect(() => {
    if (!form.staffMembers.length) return;

    const selectedStaffMembers = form.staffMembers;
    const controller = new AbortController();
    const params = new URLSearchParams();
    selectedStaffMembers.forEach((staff) => params.append("staff", staff));
    fetch(`/api/staff-schedule?${params.toString()}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as { cases?: StaffUpcomingCase[]; error?: string };
        if (!response.ok) throw new Error(payload.error || "โหลดคิวของ Staff ไม่สำเร็จ");
        setStaffSchedule({ staffKey: selectedStaffMembers.join("|"), cases: payload.cases || [], error: "" });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setStaffSchedule({
          staffKey: selectedStaffMembers.join("|"),
          cases: [],
          error: error instanceof Error ? error.message : "โหลดคิวของ Staff ไม่สำเร็จ",
        });
      });

    return () => controller.abort();
  }, [selectedStaffKey, form.staffMembers, lastSyncedAt]);

  const staffScheduleLoading = Boolean(form.staffMembers.length) && staffSchedule.staffKey !== selectedStaffKey;
  const staffUpcomingCases = staffSchedule.staffKey === selectedStaffKey ? staffSchedule.cases : [];
  const staffScheduleError = staffSchedule.staffKey === selectedStaffKey ? staffSchedule.error : "";

  const cancer = diagnosisIsCancer(form.diagnosis);
  const staffDayKeys = useMemo(() => new Set(
    (data?.bookings || [])
      .filter((booking) => booking.staffMembers.some((member) => form.staffMembers.includes(member)))
      .map((booking) => `${booking.scheduleDate}:${booking.queueType}`),
  ), [data, form.staffMembers]);
  // Days that pass every rule except staff unavailability. They keep manualDateStart stable and
  // are the rows the dropdown shows (staff-blocked ones as disabled options).
  const openDays = useMemo(
    () => (data?.days || []).filter((day) =>
      !day.closed
      && day.count < day.capacity
      && (cancer || day.queueType !== "OR17" || day.count < 3 || day.cancerCount > 0)
      && (form.staffQueuePreference === "any" || staffDayKeys.has(`${day.date}:${day.queueType}`)),
    ),
    [cancer, data, form.staffQueuePreference, staffDayKeys],
  );
  const staffBlocked = useCallback(
    (day: Day) => caseStaffStatus(form.staffMembers, day.unavailableStaff, STAFF),
    [form.staffMembers],
  );
  const availableDays = useMemo(
    () => openDays.filter((day) => !staffBlocked(day).blocked),
    [openDays, staffBlocked],
  );
  const dropdownCutoff = addCalendarDays(data?.horizonStart || bangkokToday(), 120);
  const dropdownOpenDays = useMemo(
    () => openDays.filter((day) => day.date <= dropdownCutoff),
    [openDays, dropdownCutoff],
  );
  const normalOptionDays = useMemo(
    () => dropdownOpenDays.filter((day) => day.queueType === "OR17"),
    [dropdownOpenDays],
  );
  const normalDates = useMemo(
    () => normalOptionDays.filter((day) => !staffBlocked(day).blocked),
    [normalOptionDays, staffBlocked],
  );
  const cancerDates = useMemo(
    () => dropdownOpenDays.filter((day) => !staffBlocked(day).blocked),
    [dropdownOpenDays, staffBlocked],
  );
  const upcomingDays = data?.days.slice(0, 8) || [];
  const typedDuration = useMemo(() => parseDurationMinutes(form.durationMinutes), [form.durationMinutes]);
  // Durations of every case on a room-day (client view; the server is the authority).
  const minutesRefused = useCallback((day: Day, duration: number, previous?: number | null) => {
    const others = (data?.bookings || [])
      .filter((booking) => booking.scheduleDate === day.date && booking.queueType === day.queueType)
      .map((booking) => booking.durationMinutes);
    return minutesRefusal(others, previous, duration) !== null;
  }, [data]);
  const nextCancerDay = useMemo(
    () => typedDuration === null ? availableDays[0] : availableDays.find((day) => !minutesRefused(day, typedDuration)),
    [availableDays, minutesRefused, typedDuration],
  );
  const manualDateStart = useMemo(() => {
    const dropdownDays = cancer ? dropdownOpenDays : normalOptionDays;
    const lastDropdownDate = dropdownDays.at(-1)?.date || data?.days.at(-1)?.date || bangkokToday();
    return addCalendarDays(lastDropdownDate, 1);
  }, [cancer, data, dropdownOpenDays, normalOptionDays]);
  const manualQueueType: "OR17" | "EXTRA" = cancer && form.requestedQueueType === "EXTRA" ? "EXTRA" : "OR17";
  const manualCalendarFirstMonth = manualDateStart.slice(0, 7);
  const manualCalendarLastMonth = data?.horizonEnd?.slice(0, 7) || manualCalendarFirstMonth;
  const displayedManualCalendarMonth = manualCalendarMonth < manualCalendarFirstMonth || manualCalendarMonth > manualCalendarLastMonth
    ? manualCalendarFirstMonth
    : manualCalendarMonth;
  const selectedSurgeryDate = cancer && form.cancerSchedulingMode === "earliest"
    ? nextCancerDay?.date || ""
    : form.requestedDate;
  const selectedQueueType = cancer && form.cancerSchedulingMode === "earliest"
    ? nextCancerDay?.queueType || ""
    : form.requestedQueueType || (!cancer ? "OR17" : "");
  const selectedDay = selectedSurgeryDate
    ? data?.days.find((day) => day.date === selectedSurgeryDate && day.queueType === (selectedQueueType || "OR17"))
    : undefined;
  const selectedStaffNotice = selectedDay ? staffBlocked(selectedDay) : null;
  const queuedDate = bangkokToday();
  const waitingDays = selectedSurgeryDate ? daysBetween(queuedDate, selectedSurgeryDate) : null;
  const bookingsByDay = useMemo(() => {
    const map = new Map<string, Booking[]>();
    for (const booking of data?.bookings || []) {
      const key = `${booking.scheduleDate}:${booking.queueType}`;
      map.set(key, [...(map.get(key) || []), booking]);
    }
    return map;
  }, [data]);
  // Spec decisions 2 and 18: staff-blocked days stay in the list as disabled options; closed/full days stay hidden.
  const moveOptionDays = useMemo(() => {
    if (!selectedCase) return [];
    return (data?.days || []).filter((day) => {
      if (day.closed) return false;
      if (day.count >= day.capacity) return false;
      if (day.date === selectedCase.scheduleDate && day.queueType === selectedCase.queueType) return false;
      if (!selectedCase.isCancer && day.queueType !== "OR17") return false;
      if (!selectedCase.isCancer && day.queueType === "OR17" && day.count === 3 && day.cancerCount === 0) return false;
      return true;
    });
  }, [data, selectedCase]);
  const moveDates = useMemo(
    () => (selectedCase ? moveOptionDays.filter((day) => !caseStaffStatus(selectedCase.staffMembers, day.unavailableStaff, STAFF).blocked) : []),
    [moveOptionDays, selectedCase],
  );
  const moveTargetDay = selectedCase && moveTarget
    ? moveDates.find((day) => `${day.date}|${day.queueType}` === moveTarget)
    : undefined;
  // After a Sync the chosen destination may have filled up, closed or become staff-blocked.
  const moveTargetStale = Boolean(selectedCase && moveTarget && !moveTargetDay);
  const requestedDateStale = Boolean(
    data && form.requestedDate
    && requestedDateChosenAt !== null && lastSyncedAt && lastSyncedAt.getTime() > requestedDateChosenAt
    && !(cancer && form.cancerSchedulingMode === "earliest")
    && !openDays.some((d) => d.date === form.requestedDate && d.queueType === (form.requestedQueueType || "OR17")),
  );
  // Past cases fall outside the schedule window, and far-future ones outside horizonEnd; neither can be judged from data.bookings.
  const selectedCaseStale = Boolean(
    data && selectedCase
    && searchedAt !== null && lastSyncedAt && lastSyncedAt.getTime() > searchedAt
    && selectedCase.scheduleDate >= data.horizonStart
    && selectedCase.scheduleDate <= data.horizonEnd
    && !data.bookings.some((b) => b.id === selectedCase.id && b.scheduleDate === selectedCase.scheduleDate && b.queueType === selectedCase.queueType),
  );
  const moveTargetMissing = Boolean(moveTarget && !moveOptionDays.some((day) => `${day.date}|${day.queueType}` === moveTarget));
  const moveStaffNotice = selectedCase && moveTargetDay
    ? caseStaffStatus(selectedCase.staffMembers, moveTargetDay.unavailableStaff, STAFF)
    : null;
  const filteredClosures = useMemo(() => {
    const query = closureSearch.trim().toLocaleLowerCase("th-TH");
    return (data?.closures || []).filter((closure) => !query
      || `${closure.date} ${closure.name} ${closure.note}`.toLocaleLowerCase("th-TH").includes(query));
  }, [closureSearch, data]);

  function updateField(name: keyof typeof EMPTY_FORM, value: string) {
    setForm((current) => ({ ...current, [name]: value } as typeof EMPTY_FORM));
    setNotice(null);
  }

  function toggleStaffMember(staff: string) {
    setForm((current) => ({
      ...current,
      staffMembers: current.staffMembers.includes(staff)
        ? current.staffMembers.filter((member) => member !== staff)
        : STAFF.filter((member) => [...current.staffMembers, staff].includes(member)),
      staffQueuePreference: current.staffMembers.length === 1 && current.staffMembers.includes(staff)
        ? "any"
        : current.staffQueuePreference,
      requestedDate: "",
      requestedQueueType: "OR17",
    }));
    setNotice(null);
  }

  function chooseStaffQueuePreference(value: "same_staff" | "any") {
    setForm((current) => ({
      ...current,
      staffQueuePreference: value,
      requestedDate: "",
      requestedQueueType: "OR17",
    }));
    setNotice(null);
  }

  function noteRequestedDateChosen(date: string) {
    setRequestedDateChosenAt(date ? Date.now() : null);
  }

  function chooseCancerDate(value: string) {
    const [requestedDate = "", requestedQueueType = ""] = value.split("|");
    setForm((current) => ({ ...current, requestedDate, requestedQueueType }));
    noteRequestedDateChosen(requestedDate);
    setNotice(null);
  }

  function chooseListDate(value: string) {
    setForm((current) => ({ ...current, requestedDate: value, requestedQueueType: "OR17" }));
    noteRequestedDateChosen(value);
  }

  function setDateEntryMode(mode: "list" | "manual") {
    setForm((current) => ({
      ...current,
      dateEntryMode: mode,
      requestedDate: "",
      requestedQueueType: "OR17",
    }));
    if (mode === "manual") setManualCalendarMonth(manualDateStart.slice(0, 7));
    setNotice(null);
  }

  function chooseManualDate(value: string) {
    setForm((current) => ({
      ...current,
      requestedDate: value,
      requestedQueueType: current.requestedQueueType || "OR17",
    }));
    noteRequestedDateChosen(value);
    setNotice(null);
  }

  function chooseManualQueueType(value: "OR17" | "EXTRA") {
    setForm((current) => ({ ...current, requestedDate: "", requestedQueueType: value }));
    setNotice(null);
  }

  function chooseSuggestedQueue(suggestion: QueueSuggestion) {
    setForm((current) => ({
      ...current,
      cancerSchedulingMode: diagnosisIsCancer(current.diagnosis) ? "specific" : current.cancerSchedulingMode,
      dateEntryMode: "manual",
      requestedDate: suggestion.date,
      requestedQueueType: suggestion.queueType,
    }));
    noteRequestedDateChosen(suggestion.date);
    setManualCalendarMonth(suggestion.date.slice(0, 7));
    setBookingConflict(null);
    setNotice({ type: "success", text: "เลือกคิวใหม่แล้ว กรุณาตรวจสอบและกดบันทึกอีกครั้ง" });
  }

  async function syncCalendar() {
    setSyncing(true);
    setNotice(null);
    try {
      return await loadSchedule({ showSuccess: true });
    } finally {
      setSyncing(false);
    }
  }

  async function exportWaitingTime() {
    if (!exportRange.from || !exportRange.to || exportRange.from > exportRange.to) {
      setNotice({ type: "error", text: "กรุณาระบุช่วงวันผ่าตัดสำหรับ Export ให้ถูกต้อง" });
      return;
    }
    setExporting(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/wait-time-export?from=${encodeURIComponent(exportRange.from)}&to=${encodeURIComponent(exportRange.to)}`, {
        cache: "no-store",
      });
      if (!response.ok) {
        const payload = (await response.json()) as { error?: string };
        throw new Error(payload.error || "Export ข้อมูลเวลารอผ่าตัดไม่สำเร็จ");
      }
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = `operative-waiting-time_${exportRange.from}_to_${exportRange.to}.xlsx`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
      setNotice({ type: "success", text: "ดาวน์โหลดไฟล์ Excel ข้อมูลระยะเวลารอผ่าตัดแล้ว" });
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "Export ข้อมูลเวลารอผ่าตัดไม่สำเร็จ" });
    } finally {
      setExporting(false);
    }
  }

  async function submitBooking(event: FormEvent) {
    event.preventDefault();
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    const labels: Record<string, string> = {
      diagnosis: "Diagnosis",
      hn: "HN",
      firstName: "ชื่อ",
      lastName: "สกุล",
      phone: "Tel",
      operation: "Operation",
      staffMembers: "Staff",
    };
    const missing = Object.entries(labels)
      .filter(([key]) => key === "staffMembers"
        ? form.staffMembers.length === 0
        : !String(form[key as keyof typeof form]).trim())
      .map(([, label]) => label);
    if ((!cancer || form.cancerSchedulingMode === "specific") && !form.requestedDate) {
      missing.push("วันที่ผ่าตัด");
    }
    if (missing.length) {
      setNotice({ type: "error", text: `ยังบันทึกไม่ได้ กรุณากรอก: ${missing.join(", ")}` });
      return;
    }
    const durationError = durationInputError(form.durationMinutes);
    if (durationError) {
      setNotice({ type: "error", text: durationError });
      return;
    }
    if (form.dateEntryMode === "manual" && form.requestedDate && form.requestedDate < manualDateStart) {
      setNotice({ type: "error", text: `ระบุวันเองได้ตั้งแต่ ${displayDate(manualDateStart)} เป็นต้นไป` });
      return;
    }
    if (form.requestedDate && data?.horizonEnd && form.requestedDate > data.horizonEnd) {
      setNotice({ type: "error", text: `เลือกวันได้ไม่เกิน ${displayDate(data.horizonEnd)}` });
      return;
    }
    if (!data?.calendarConnected) {
      setNotice({ type: "error", text: "ยังบันทึกไม่ได้ กรุณาเชื่อม Google Calendar ก่อน" });
      return;
    }

    setSaving(true);
    setNotice(null);
    try {
      const response = await fetch("/api/schedule", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      const payload = (await response.json()) as {
        error?: string;
        message?: string;
        booking?: { date: string; queueType: string };
        suggestions?: QueueSuggestion[];
      } & MinutesPayload;
      if (!response.ok) {
        const message = payload.error || "บันทึกไม่สำเร็จ";
        if (response.status === 409 && payload.reason === "minutes_exceeded" && payload.minutes) {
          const roomLabel = (payload.queueType || selectedQueueType || "OR17") === "EXTRA" ? "OR Extra" : "OR 17";
          const dayText = payload.date ? displayDate(payload.date, true) : selectedSurgeryDate ? displayDate(selectedSurgeryDate, true) : "";
          setBookingConflict({
            heading: "ลงคิวไม่ได้: เวลาผ่าตัดรวมเกิน 360 นาที",
            kind: "minutes",
            message: minutesRefusalMessage(payload.minutes, roomLabel, dayText),
            suggestions: payload.suggestions || [],
          });
          return;
        }
        if (response.status === 409) {
          setBookingConflict({ message, suggestions: payload.suggestions || [] });
        }
        setNotice({ type: "error", text: message });
        return;
      }
      const room = payload.booking?.queueType === "EXTRA" ? "OR Extra" : "OR 17";
      const dateText = displayDate(payload.booking!.date, true);
      setBookingConflict(null);
      setForm(EMPTY_FORM);
      const confirmed = await loadSchedule({ quiet: true });
      setNotice(confirmed
        ? { type: "success", text: `บันทึกคิวแล้ว · ยืนยันกับ Google Calendar แล้ว • ${dateText} • ${room}` }
        : { type: "error", text: `บันทึกคิวแล้ว แต่ยังยืนยันกับ Google Calendar ไม่ได้ • ${dateText} • ${room} — กด "ลองใหม่"` });
      if (window.matchMedia("(max-width: 1000px)").matches) selectTab("schedule", { focus: false });
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "บันทึกไม่สำเร็จ" });
    } finally {
      setSaving(false);
    }
  }

  async function submitExtra(event: FormEvent) {
    event.preventDefault();
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    if (!extra.date) {
      setNotice({ type: "error", text: "กรุณาเลือกวันที่ OR Extra" });
      return;
    }
    try {
      const response = await fetch("/api/extra-days", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(extra),
      });
      const payload = (await response.json()) as { error?: string; message?: string };
      if (!response.ok) throw new Error(payload.error || "กำหนดวันไม่สำเร็จ");
      setNotice({ type: "success", text: payload.message || "กำหนด OR Extra แล้ว" });
      setExtra({ date: "", note: "" });
      setShowExtra(false);
      await loadSchedule();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "กำหนดวันไม่สำเร็จ" });
    }
  }

  async function saveClosure(confirmExistingBookings = false) {
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    if (!closureForm.date || !closureForm.name.trim()) {
      setNotice({ type: "error", text: "กรุณาระบุวันที่และชื่อวันปิดรับคิว" });
      return;
    }
    setClosureSaving(true);
    setNotice(null);
    try {
      const response = await fetch("/api/schedule-closures", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...closureForm, confirmExistingBookings }),
      });
      const payload = (await response.json()) as {
        error?: string;
        message?: string;
        requiresConfirmation?: boolean;
        affectedBookings?: AffectedBooking[];
      };
      if (response.status === 409 && payload.requiresConfirmation) {
        setPendingClosure({ bookings: payload.affectedBookings || [], message: payload.message || "วันที่เลือกมีคิวเดิม" });
        return;
      }
      if (!response.ok) throw new Error(payload.error || "บันทึกวันปิดรับคิวไม่สำเร็จ");
      setPendingClosure(null);
      setClosureForm(EMPTY_CLOSURE_FORM);
      setNotice({ type: "success", text: payload.message || "บันทึกวันปิดรับคิวแล้ว" });
      await loadSchedule();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "บันทึกวันปิดรับคิวไม่สำเร็จ" });
    } finally {
      setClosureSaving(false);
    }
  }

  function submitClosure(event: FormEvent) {
    event.preventDefault();
    void saveClosure(false);
  }

  function editClosure(closure: ScheduleClosure) {
    setClosureForm({ id: closure.id, date: closure.date, name: closure.name, note: closure.note });
    setNotice(null);
  }

  function deleteClosure(closure: ScheduleClosure, trigger: HTMLButtonElement) {
    confirmTriggerRef.current = trigger;
    setConfirmDialog({
      title: "ลบวันปิดรับคิว",
      message: `ลบวันปิดรับคิว ${displayDate(closure.date)} — ${closure.name} ใช่หรือไม่`,
      confirmLabel: "ลบ",
      action: () => performDeleteClosure(closure),
    });
  }

  async function performDeleteClosure(closure: ScheduleClosure) {
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    setClosureSaving(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/schedule-closures?id=${encodeURIComponent(closure.id)}`, { method: "DELETE" });
      const payload = (await response.json()) as { error?: string; message?: string };
      if (!response.ok) throw new Error(payload.error || "ลบวันปิดรับคิวไม่สำเร็จ");
      if (closureForm.id === closure.id) setClosureForm(EMPTY_CLOSURE_FORM);
      setNotice({ type: "success", text: payload.message || "ลบวันปิดรับคิวแล้ว" });
      await loadSchedule();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "ลบวันปิดรับคิวไม่สำเร็จ" });
    } finally {
      setClosureSaving(false);
    }
  }

  const sortedUnavailability = useMemo(
    () => [...(data?.staffUnavailability || [])].sort((a, b) => a.startDate.localeCompare(b.startDate) || a.staff.localeCompare(b.staff, "th-TH")),
    [data],
  );

  const editingOriginalStart = unavailabilityForm.id
    ? (data?.staffUnavailability || []).find((entry) => entry.id === unavailabilityForm.id)?.startDate || ""
    : "";

  function toggleUnavailabilityStaff(staff: string) {
    setUnavailabilityForm((current) => ({
      ...current,
      staff: current.staff.includes(staff) ? current.staff.filter((name) => name !== staff) : [...current.staff, staff],
    }));
  }

  async function saveUnavailability(confirmExistingBookings = false) {
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    const editing = Boolean(unavailabilityForm.id);
    if ((!editing && unavailabilityForm.staff.length === 0) || !unavailabilityForm.startDate || !unavailabilityForm.endDate) {
      setNotice({ type: "error", text: "กรุณาเลือก Staff และระบุวันเริ่มต้น-วันสิ้นสุด" });
      return;
    }
    if (unavailabilityForm.startDate > unavailabilityForm.endDate) {
      setNotice({ type: "error", text: "วันเริ่มต้องไม่เกินวันสิ้นสุด" });
      return;
    }
    setUnavailabilitySaving(true);
    setNotice(null);
    try {
      const response = await fetch("/api/staff-unavailability", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: unavailabilityForm.id || undefined,
          staff: editing ? undefined : unavailabilityForm.staff,
          startDate: unavailabilityForm.startDate,
          endDate: unavailabilityForm.endDate,
          note: unavailabilityForm.note,
          confirmExistingBookings,
        }),
      });
      const payload = (await response.json()) as {
        error?: string;
        message?: string;
        requiresConfirmation?: boolean;
        affectedBookings?: AffectedBooking[];
        overlappingStaff?: string[];
      };
      if (response.status === 409 && payload.requiresConfirmation) {
        setPendingUnavailability({ bookings: payload.affectedBookings || [], message: payload.message || "ช่วงวันที่เลือกมีคิวเดิม" });
        return;
      }
      if (!response.ok) {
        setPendingUnavailability(null);
        throw new Error(payload.error || "บันทึกวันที่ staff ไม่ว่างไม่สำเร็จ");
      }
      setPendingUnavailability(null);
      setUnavailabilityForm(EMPTY_UNAVAILABILITY_FORM);
      setNotice({ type: "success", text: payload.message || "บันทึกวันที่ staff ไม่ว่างแล้ว" });
      await loadSchedule();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "บันทึกวันที่ staff ไม่ว่างไม่สำเร็จ" });
    } finally {
      setUnavailabilitySaving(false);
    }
  }

  function submitUnavailability(event: FormEvent) {
    event.preventDefault();
    void saveUnavailability(false);
  }

  function editUnavailability(entry: StaffUnavailability) {
    setUnavailabilityForm({ id: entry.id, staff: [entry.staff], startDate: entry.startDate, endDate: entry.endDate, note: entry.note });
    setNotice(null);
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    unavailabilityFormRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "center" });
    unavailabilityStartRef.current?.focus({ preventScroll: true });
  }

  function deleteUnavailability(entry: StaffUnavailability, trigger: HTMLButtonElement) {
    confirmTriggerRef.current = trigger;
    setConfirmDialog({
      title: "ลบวันที่ staff ไม่ว่าง",
      message: `ลบวันที่ staff ไม่ว่าง ${entry.staff} ${displayDate(entry.startDate, true)} – ${displayDate(entry.endDate, true)} ใช่หรือไม่`,
      confirmLabel: "ลบ",
      action: () => performDeleteUnavailability(entry),
    });
  }

  async function performDeleteUnavailability(entry: StaffUnavailability) {
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    setUnavailabilitySaving(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/staff-unavailability?id=${encodeURIComponent(entry.id)}`, { method: "DELETE" });
      const payload = (await response.json()) as { error?: string; message?: string };
      if (!response.ok) throw new Error(payload.error || "ลบวันที่ staff ไม่ว่างไม่สำเร็จ");
      if (unavailabilityForm.id === entry.id) setUnavailabilityForm(EMPTY_UNAVAILABILITY_FORM);
      setNotice({ type: "success", text: payload.message || "ลบวันที่ staff ไม่ว่างแล้ว" });
      await loadSchedule();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "ลบวันที่ staff ไม่ว่างไม่สำเร็จ" });
    } finally {
      setUnavailabilitySaving(false);
    }
  }

  function openCaseDetail(booking: Booking, trigger: HTMLElement) {
    detailTriggerRef.current = trigger;
    setDetailCase(booking);
  }

  function closeCaseDetail() {
    setDetailCase(null);
    requestAnimationFrame(() => detailTriggerRef.current?.focus());
  }

  // Hand the tapped case to the search screen's existing move / edit / delete flow. A live search by HN
  // (not the loaded schedule) feeds it, so a case changed on another device is shown as it is now.
  function manageFromDetail(booking: Booking) {
    setDetailCase(null);
    selectTab("search");
    setSearchQuery(booking.hn);
    void searchCases(undefined, { query: booking.hn, selectId: booking.id });
  }

  async function searchCases(event?: FormEvent, handoff?: { query: string; selectId: string }) {
    event?.preventDefault();
    const query = (handoff?.query ?? searchQuery).trim();
    if (query.length < 2) {
      setNotice({ type: "error", text: "กรุณาพิมพ์ HN ชื่อ หรือสกุล อย่างน้อย 2 ตัวอักษร" });
      return;
    }
    // Only the newest search may fill the results, so an older one still in flight cannot replace them.
    const searchId = ++latestSearchRef.current;
    setSearching(true);
    setSearched(true);
    setSelectedCase(null);
    setMoveTarget("");
    setMoveDuration("");
    setDeleteDialog(null);
    try {
      const response = await fetch(`/api/cases/search?q=${encodeURIComponent(query)}`, { cache: "no-store" });
      const payload = (await response.json()) as { results?: SearchResult[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "ค้นหาไม่สำเร็จ");
      if (searchId !== latestSearchRef.current) return;
      const results = payload.results || [];
      setSearchResults(results);
      setSearchedAt(Date.now());
      if (handoff) {
        const match = results.find((result) => result.id === handoff.selectId);
        if (match) setSelectedCase(match);
        else setNotice({ type: "error", text: "ไม่พบเคสนี้แล้ว อาจถูกลบหรือแก้จากอีกเครื่อง" });
      }
    } catch (error) {
      if (searchId !== latestSearchRef.current) return;
      setSearchResults([]);
      setNotice({ type: "error", text: error instanceof Error ? error.message : "ค้นหาไม่สำเร็จ" });
    } finally {
      if (searchId === latestSearchRef.current) setSearching(false);
    }
  }

  async function moveCase(event: FormEvent) {
    event.preventDefault();
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    if (!selectedCase || !moveTarget || !moveTargetDay) {
      setNotice({ type: "error", text: moveTargetStale ? "วันที่เลือกใช้ย้ายไม่ได้แล้ว กรุณาเลือกวันผ่าตัดใหม่" : "กรุณาเลือกเคสและวันผ่าตัดปลายทาง" });
      return;
    }
    const [date, queueType] = moveTarget.split("|");
    const needsDuration = selectedCase.durationMinutes === null;
    if (needsDuration) {
      const durationError = durationInputError(moveDuration);
      if (durationError) {
        setNotice({ type: "error", text: durationError });
        return;
      }
    }
    setMoving(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/cases/${encodeURIComponent(selectedCase.id)}/move`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(needsDuration ? { date, queueType, durationMinutes: moveDuration.trim() } : { date, queueType }),
      });
      const payload = (await response.json()) as { error?: string; message?: string; move?: { id: string; fromDate: string; toDate: string; movedAt: string } } & MinutesPayload;
      if (response.status === 409 && payload.reason === "minutes_exceeded" && payload.minutes) {
        setBookingConflict({
          heading: "สลับวันไม่ได้: เวลาผ่าตัดรวมเกิน 360 นาที",
          kind: "minutes",
          message: minutesRefusalMessage(payload.minutes, queueType === "EXTRA" ? "OR Extra" : "OR 17", displayDate(date, true)),
          suggestions: [],
        });
        return;
      }
      if (!response.ok) throw new Error(payload.error || "สลับวันผ่าตัดไม่สำเร็จ");
      setNotice({
        type: "success",
        text: `${payload.message} • ${displayDate(payload.move!.fromDate, true)} → ${displayDate(payload.move!.toDate, true)}`,
      });
      setSelectedCase(null);
      setMoveTarget("");
      setMoveDuration("");
      markOwnMove(payload.move!.id, payload.move!.movedAt);
      await loadSchedule();
      await searchCases();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "สลับวันผ่าตัดไม่สำเร็จ" });
    } finally {
      setMoving(false);
    }
  }

  function openEditDialog(booking: SearchResult, trigger: HTMLButtonElement) {
    setNotice(null);
    editTriggerRef.current = trigger;
    setEditDialog({ booking, value: booking.durationMinutes === null ? "" : String(booking.durationMinutes), error: "" });
  }

  function closeEditDialog() {
    if (!editSaving) {
      setEditDialog(null);
      requestAnimationFrame(() => editTriggerRef.current?.focus());
    }
  }

  async function saveDuration(event: FormEvent) {
    event.preventDefault();
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    if (!editDialog) return;
    const inputError = durationInputError(editDialog.value);
    if (inputError) {
      setEditDialog((current) => current ? { ...current, error: inputError } : null);
      return;
    }
    const { booking } = editDialog;
    setEditSaving(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/cases/${encodeURIComponent(booking.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ durationMinutes: editDialog.value.trim() }),
      });
      const payload = (await response.json()) as { error?: string; message?: string } & MinutesPayload;
      if (response.status === 409 && payload.reason === "minutes_exceeded" && payload.minutes) {
        setEditDialog(null);
        setBookingConflict({
          heading: "แก้ระยะเวลาไม่ได้: เวลาผ่าตัดรวมเกิน 360 นาที",
          kind: "minutes",
          message: minutesRefusalMessage(payload.minutes, booking.queueType === "EXTRA" ? "OR Extra" : "OR 17", displayDate(booking.scheduleDate, true)),
          suggestions: [],
        });
        return;
      }
      if (!response.ok) {
        setEditDialog((current) => current ? { ...current, error: payload.error || "แก้ระยะเวลาไม่สำเร็จ" } : null);
        return;
      }
      setEditDialog(null);
      setNotice({ type: "success", text: payload.message || "แก้ระยะเวลาผ่าตัดแล้ว" });
      await loadSchedule();
      await searchCases();
    } catch (error) {
      setEditDialog((current) => current ? { ...current, error: error instanceof Error ? error.message : "แก้ระยะเวลาไม่สำเร็จ" } : null);
    } finally {
      setEditSaving(false);
    }
  }

  const deleteHnMatches = Boolean(deleteDialog && deleteDialog.typedHn.trim() === deleteDialog.booking.hn.trim());

  function openDeleteDialog(booking: SearchResult, trigger: HTMLButtonElement) {
    if (!booking.hn.trim()) {
      setNotice({ type: "error", text: "ลบเคสนี้ไม่ได้ เพราะไม่พบ HN สำหรับยืนยันตัวตน" });
      return;
    }
    setNotice(null);
    deleteTriggerRef.current = trigger;
    setDeleteDialog({ booking, typedHn: "", step: "verify" });
  }

  function closeDeleteDialog() {
    if (!deleting) {
      setDeleteDialog(null);
      requestAnimationFrame(() => deleteTriggerRef.current?.focus());
    }
  }

  function continueDeleteConfirmation(event: FormEvent) {
    event.preventDefault();
    if (!deleteDialog || !deleteHnMatches) return;
    setDeleteDialog((current) => current ? { ...current, step: "confirm" } : null);
  }

  async function deleteCase() {
    if (!canWrite) {
      setNotice({ type: "error", text: VIEWER_READ_ONLY_MESSAGE });
      return;
    }
    if (!deleteDialog || deleteDialog.step !== "confirm" || !deleteHnMatches) return;
    setDeleting(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/cases/${encodeURIComponent(deleteDialog.booking.id)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hn: deleteDialog.typedHn.trim() }),
      });
      const payload = (await response.json()) as { error?: string; message?: string; deleted?: { id: string; deletedAt: string } };
      if (!response.ok) throw new Error(payload.error || "ลบเคสไม่สำเร็จ");
      setDeleteDialog(null);
      setSelectedCase(null);
      setMoveTarget("");
      setNotice({ type: "success", text: payload.message || "ลบเคสออกจาก Google Calendar แล้ว" });
      requestAnimationFrame(() => document.getElementById("case-search")?.focus());
      // Own deletion must not count as an unseen alert (same key shape as a move: id + time).
      if (payload.deleted) markOwnMove(payload.deleted.id, payload.deleted.deletedAt);
      await loadSchedule();
      await searchCases();
    } catch (error) {
      setNotice({ type: "error", text: error instanceof Error ? error.message : "ลบเคสไม่สำเร็จ" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="app-shell" data-screen={activeTab}>
      <header className="topbar">
        <div className="brand">
          <Image src="/unit-logo.jpg" alt="Breast & Endocrine Surgery CMU" className="brand-logo" width={58} height={58} priority />
          <div>
            <p className="eyebrow">BREAST &amp; ENDOCRINE SURGERY CMU</p>
            <h1>OR Queue</h1>
          </div>
        </div>
        <button ref={menuButtonRef} className="menu-button" type="button" aria-expanded={menuOpen} aria-controls="topbar-menu" onClick={() => setMenuOpen((open) => !open)}>เมนู</button>
        <div ref={menuRef} id="topbar-menu" className="topbar-actions" data-open={menuOpen}>
          <div className={`calendar-pill ${data?.calendarConnected ? "connected" : "disconnected"}`} title={calendarError || undefined}>
            <StatusDot synced={Boolean(data?.calendarConnected)} />
            <span>{calendarPillLabel(data, calendarError, authorizedEmail)}</span>
          </div>
          <button className="sync-button" type="button" onClick={() => { setMenuOpen(false); void syncCalendar(); }} aria-busy={syncing} disabled={syncing || loading}>{syncing ? "กำลัง Sync…" : "↻ Sync ทันที"}</button>
          <button className="guide-button" type="button" onClick={() => { selectTab("guide"); if (window.matchMedia("(min-width: 1001px)").matches) document.getElementById("screen-guide")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>คู่มือ</button>
          <button className="export-button" type="button" onClick={() => { setMenuOpen(false); void exportWaitingTime(); }} disabled={exporting || loading}>{exporting ? "กำลัง Export…" : "Export Excel"}</button>
          {isAdmin && <Link className="admin-link" href="/admin" onClick={() => setMenuOpen(false)}>จัดการผู้ใช้</Link>}
          <form action={signOutAction}><button className="signout-button" type="submit">ออกจากระบบ</button></form>
        </div>
      </header>

      <section className="hero" data-screens="schedule">
        <div>
          <p className="eyebrow pink">SURGICAL SCHEDULING</p>
          <h2>ลงคิวผ่าตัด<br /><span>ชัดเจน ปลอดภัย ไม่ชนกัน</span></h2>
          <p className="hero-copy">ระบบจัดคิว OR 17 และ OR Extra ตามเกณฑ์ของหน่วย พร้อมส่งรายการเข้าปฏิทินกลางทันทีหลังบันทึก</p>
          <div className="presence-status" role="status" aria-live="polite" title="จำนวนอุปกรณ์ที่ส่งสัญญาณใช้งานภายใน 90 วินาทีล่าสุด">
            <span className="presence-status-dot" aria-hidden="true" />
            <span>ขณะนี้มีเครื่องที่ log in เข้าระบบอยู่ <strong>{activeDeviceCount}</strong> เครื่อง</span>
          </div>
        </div>
        <div className="rule-card">
          <div className="rule-number">4</div>
          <div>
            <strong>เคสสูงสุด / วัน</strong>
            <p>OR 17 ทุกวันอังคารและพฤหัสบดี ต้องมี Cancer อย่างน้อย 1 เคส</p>
          </div>
        </div>
      </section>

      {!canWrite && (
        <div className="setup-banner viewer-banner" role="status">
          <span className="banner-icon">i</span>
          <div><strong>{VIEWER_BANNER_TEXT}</strong><p>ดูตารางผ่าตัด ค้นหาเคส และ Export ได้ตามปกติ แต่ลงคิว สลับวัน แก้ไข ลบ หรือกำหนด OR Extra ไม่ได้</p></div>
        </div>
      )}

      {!loading && (!data?.calendarConnected || calendarError) && (
        <div className="setup-banner" role="status">
          <span className="banner-icon">!</span>
          <div><strong>ยังอ่านข้อมูลจาก Google Calendar ไม่สำเร็จ</strong><p>{calendarError || `กรุณาเชื่อมบัญชี ${data?.calendarName || authorizedEmail}`} แล้วกด “Sync ทันที” อีกครั้ง</p></div>
          <button type="button" onClick={syncCalendar} aria-busy={syncing} disabled={syncing}>{syncing ? "กำลัง Sync…" : "Sync ทันที"}</button>
        </div>
      )}

      {lastSyncedAt && data?.calendarConnected && (() => {
        const { tone, text } = freshnessLabel(now, lastSyncedAt.getTime(), data.importedCount, refreshFailed);
        return (
          <p className={`last-sync ${tone}`} role="status">
            {text}
            {tone === "failed" && <button type="button" className="text-button" aria-busy={syncing} onClick={() => void syncCalendar()} disabled={syncing}>ลองใหม่</button>}
          </p>
        );
      })()}

      {notice && <div className={`notice ${notice.type}`} role="alert">{notice.text}</div>}

      {bookingConflict && (
        <div className="queue-conflict-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setBookingConflict(null)}>
          <section className="queue-conflict-dialog" role="dialog" aria-modal="true" aria-labelledby="queue-conflict-title" aria-describedby="queue-conflict-message">
            <button ref={conflictCloseRef} className="queue-conflict-close" type="button" aria-label="ปิดคำเตือน" onClick={() => setBookingConflict(null)}>×</button>
            <span className="queue-conflict-icon" aria-hidden="true">!</span>
            <div className="queue-conflict-heading">
              <span id={bookingConflict.kind === "minutes" ? "queue-conflict-title" : undefined}>{bookingConflict.heading || "ไม่สามารถลงคิวที่เลือกได้"}</span>
              {bookingConflict.kind !== "minutes" && <h3 id="queue-conflict-title">กรุณาเลือกคิวใหม่</h3>}
              <p id="queue-conflict-message">{bookingConflict.message}</p>
            </div>
            {bookingConflict.suggestions.length > 0 ? (
              <div className="queue-suggestion-list" aria-label="วันที่และห้องผ่าตัดที่แนะนำ">
                <strong>คิวที่ว่างและตรงเกณฑ์</strong>
                {bookingConflict.suggestions.map((suggestion) => (
                  <button type="button" key={`${suggestion.date}:${suggestion.queueType}`} onClick={() => chooseSuggestedQueue(suggestion)}>
                    <span><b>{displayDate(suggestion.date, true)}</b><small>{suggestion.queueType === "EXTRA" ? "OR Extra" : "OR 17"}</small></span>
                    <span>ว่าง {suggestion.availableSlots} เคส <b>เลือกคิวนี้ →</b></span>
                  </button>
                ))}
              </div>
            ) : bookingConflict.kind === "minutes" ? null : (
              <p className="queue-suggestion-empty">ยังไม่พบคิวอื่นที่ตรงทุกเงื่อนไขในช่วง 12 เดือน กรุณาปิดหน้าต่างแล้วเปลี่ยนเงื่อนไข Staff หรือเลือก “ห้องไหนก็ได้ที่ยังว่าง”</p>
            )}
            {bookingConflict.kind === "minutes" ? (
              <button type="button" onClick={() => setBookingConflict(null)}>ตกลง</button>
            ) : (
              <small className="queue-conflict-footnote">การเลือกจากรายการนี้ยังไม่บันทึกคิว กรุณาตรวจสอบข้อมูลแล้วกด “ตรวจสอบและบันทึกคิว” อีกครั้ง</small>
            )}
          </section>
        </div>
      )}

      {detailCase && (
        <CaseDetailDialog
          detail={{
            roomLabel: detailCase.queueType === "EXTRA" ? "OR Extra" : "OR 17",
            slotNo: detailCase.slotNo,
            when: `${displayDate(detailCase.scheduleDate)} · ${displaySlotTime(detailCase.slotNo)}`,
            operation: detailCase.operation,
            patientName: detailCase.patientName,
            hn: detailCase.hn,
            diagnosis: detailCase.diagnosis,
            isCancer: detailCase.isCancer,
            neoadjuvantTreatment: detailCase.neoadjuvantTreatment,
            staff: staffLabel(detailCase.staffMembers),
            duration: durationText(detailCase.durationMinutes),
            note: detailCase.note,
            bookedBy: detailCase.bookedByEmail,
            clash: (() => {
              const names = clashStaffFor(detailCase, data?.staffUnavailability || []);
              return names.length ? `${names.join(", ")} ไม่ว่างวันนี้ · ควรย้ายวัน` : "";
            })(),
            synced: detailCase.calendarSyncStatus === "synced",
          }}
          closeRef={detailCloseRef}
          onClose={closeCaseDetail}
          onManage={canWrite ? () => manageFromDetail(detailCase) : undefined}
        />
      )}

      {confirmDialog && (
        <ConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          confirmLabel={confirmDialog.confirmLabel}
          busy={closureSaving || unavailabilitySaving}
          cancelRef={confirmCancelRef}
          onCancel={() => {
            setConfirmDialog(null);
            requestAnimationFrame(() => confirmTriggerRef.current?.focus());
          }}
          onConfirm={() => {
            const { action } = confirmDialog;
            void action().finally(() => {
              setConfirmDialog(null);
              requestAnimationFrame(() => confirmTriggerRef.current?.focus());
            });
          }}
        />
      )}

      {pendingClosure && (
        <div className="queue-conflict-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setPendingClosure(null)}>
          <section className="queue-conflict-dialog closure-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="closure-confirm-title" aria-describedby="closure-confirm-message">
            <span className="queue-conflict-icon" aria-hidden="true">!</span>
            <div className="queue-conflict-heading">
              <span>พบคิวเดิมในวันที่ต้องการปิด</span>
              <h3 id="closure-confirm-title">ยืนยันปิดรับเฉพาะคิวใหม่</h3>
              <p id="closure-confirm-message">{pendingClosure.message}</p>
            </div>
            <div className="closure-affected-list" aria-label="คิวเดิมที่จะคงไว้">
              {pendingClosure.bookings.map((booking) => (
                <article key={booking.id}>
                  <b>{booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"} #{booking.slotNo}</b>
                  <span>{booking.operation}</span>
                  <small>{booking.patientName} · HN ••••{booking.hn.slice(-4)} · {staffLabel(booking.staffMembers)}</small>
                </article>
              ))}
            </div>
            <div className="closure-confirm-actions">
              <button type="button" onClick={() => setPendingClosure(null)}>กลับไปตรวจสอบ</button>
              <button ref={closureConfirmRef} type="button" onClick={() => void saveClosure(true)} aria-busy={closureSaving} disabled={closureSaving}>{closureSaving ? "กำลังบันทึก…" : `ยืนยันและคงคิวเดิม ${pendingClosure.bookings.length} เคส`}</button>
            </div>
          </section>
        </div>
      )}

      {pendingUnavailability && (
        <div className="queue-conflict-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setPendingUnavailability(null)}>
          <section className="queue-conflict-dialog closure-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="unavailability-confirm-title" aria-describedby="unavailability-confirm-message">
            <span className="queue-conflict-icon" aria-hidden="true">!</span>
            <div className="queue-conflict-heading">
              <span>พบคิวเดิมในช่วงที่ staff ไม่ว่าง</span>
              <h3 id="unavailability-confirm-title">ยืนยันบันทึกและคงคิวเดิม</h3>
              <p id="unavailability-confirm-message">{pendingUnavailability.message}</p>
            </div>
            <div className="closure-affected-list" aria-label="คิวเดิมที่จะคงไว้">
              {pendingUnavailability.bookings.map((booking) => (
                <article key={booking.id}>
                  <b>{booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"} #{booking.slotNo}</b>
                  <span>{booking.operation}</span>
                  <small>{booking.patientName} · HN ••••{booking.hn.slice(-4)} · {staffLabel(booking.staffMembers)}</small>
                </article>
              ))}
            </div>
            <div className="closure-confirm-actions">
              <button type="button" onClick={() => setPendingUnavailability(null)}>กลับไปตรวจสอบ</button>
              <button ref={unavailabilityConfirmRef} type="button" onClick={() => void saveUnavailability(true)} aria-busy={unavailabilitySaving} disabled={unavailabilitySaving}>{unavailabilitySaving ? "กำลังบันทึก…" : `ยืนยันและคงคิวเดิม ${pendingUnavailability.bookings.length} เคส`}</button>
            </div>
          </section>
        </div>
      )}

      {editDialog && (
        <div className="queue-conflict-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeEditDialog()}>
          <section className="queue-conflict-dialog" role="dialog" aria-modal="true" aria-labelledby="edit-duration-title">
            <button className="queue-conflict-close" type="button" aria-label="ปิดหน้าต่าง" onClick={closeEditDialog}>×</button>
            <div className="queue-conflict-heading">
              <span>{editDialog.booking.patientName} · {displayDate(editDialog.booking.scheduleDate, true)} · {editDialog.booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"}</span>
              <h3 id="edit-duration-title">แก้ระยะเวลาผ่าตัด</h3>
            </div>
            <form onSubmit={saveDuration} noValidate>
              <label className="field full"><span>ระยะเวลาผ่าตัด (นาที) <b>*</b></span>
                <input ref={editInputRef} value={editDialog.value} onChange={(event) => setEditDialog((current) => current ? { ...current, value: event.target.value, error: "" } : null)} inputMode="numeric" autoComplete="off" placeholder={`1–${DAILY_MINUTES_LIMIT}`} aria-describedby="edit-duration-error" />
              </label>
              {editDialog.error && <p id="edit-duration-error" role="alert">{editDialog.error}</p>}
              <div className="delete-confirm-actions edit-duration-actions">
                <button type="button" onClick={closeEditDialog} disabled={editSaving}>ยกเลิก</button>
                <button type="submit" aria-busy={editSaving} disabled={editSaving}>{editSaving ? "กำลังอัปเดต Calendar…" : "บันทึก"}</button>
              </div>
            </form>
          </section>
        </div>
      )}

      {deleteDialog && (
        <div className="queue-conflict-backdrop delete-case-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closeDeleteDialog()}>
          {deleteDialog.step === "verify" ? (
            <section ref={deleteDialogRef} className="queue-conflict-dialog delete-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-verify-title" aria-describedby="delete-verify-message">
              <button className="queue-conflict-close" type="button" aria-label="ปิดหน้าต่างยืนยันการลบ" onClick={closeDeleteDialog} disabled={deleting}>×</button>
              <span className="queue-conflict-icon delete-icon" aria-hidden="true">×</span>
              <div className="queue-conflict-heading">
                <span>ตรวจสอบก่อนลบ</span>
                <h3 id="delete-verify-title">กรอก HN เพื่อยืนยันการลบ</h3>
                <p id="delete-verify-message">คิวที่ลบจะหายจาก Google Calendar และไม่สามารถเรียกคืนจากหน้า OR Queue ได้</p>
              </div>
              <div className="delete-case-summary" aria-label="รายละเอียดเคสที่ต้องการลบ">
                <strong>{deleteDialog.booking.patientName}</strong>
                <span>{deleteDialog.booking.operation}</span>
                <small>{displayDate(deleteDialog.booking.scheduleDate, true)} · {deleteDialog.booking.queueType === "EXTRA" ? "OR Extra" : `OR 17 · ช่อง ${deleteDialog.booking.slotNo}`} · HN ••••{deleteDialog.booking.hn.slice(-4)}</small>
              </div>
              <form className="delete-hn-form" onSubmit={continueDeleteConfirmation}>
                <label htmlFor="delete-case-hn">HN ของเคสที่เลือก</label>
                <input ref={deleteHnRef} id="delete-case-hn" value={deleteDialog.typedHn} onChange={(event) => setDeleteDialog((current) => current ? { ...current, typedHn: event.target.value } : null)} inputMode="numeric" autoComplete="off" aria-describedby="delete-hn-status" />
                <p id="delete-hn-status" className={deleteHnMatches ? "hn-match" : "hn-mismatch"} role="status">{deleteHnMatches ? "HN ตรงกันแล้ว — ดำเนินการต่อเพื่อยืนยันลบอีกครั้ง" : "กรอก HN ให้ตรงกับเคสที่เลือกเพื่อดำเนินการต่อ"}</p>
                <div className="delete-confirm-actions">
                  <button type="button" onClick={closeDeleteDialog}>ยกเลิก</button>
                  <button type="submit" disabled={!deleteHnMatches}>ตรวจสอบ HN และดำเนินการต่อ</button>
                </div>
              </form>
            </section>
          ) : (
            <section ref={deleteDialogRef} className="queue-conflict-dialog delete-confirm-dialog delete-final-dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-final-title" aria-describedby="delete-final-message">
              <span className="queue-conflict-icon delete-icon" aria-hidden="true">×</span>
              <div className="queue-conflict-heading">
                <span>ยืนยันครั้งสุดท้าย</span>
                <h3 id="delete-final-title">ต้องการลบคิวนี้ใช่หรือไม่</h3>
                <p id="delete-final-message">HN ได้รับการตรวจสอบแล้ว การยืนยันนี้จะลบคิวออกจาก Google Calendar ทันที</p>
              </div>
              <div className="delete-case-summary" aria-label="คิวที่จะถูกลบ">
                <strong>{deleteDialog.booking.operation}</strong>
                <span>{displayDate(deleteDialog.booking.scheduleDate, true)} · {deleteDialog.booking.queueType === "EXTRA" ? "OR Extra" : `OR 17 · ช่อง ${deleteDialog.booking.slotNo}`}</span>
                <small>HN ••••{deleteDialog.booking.hn.slice(-4)}</small>
              </div>
              <div className="delete-confirm-actions">
                <button type="button" onClick={() => setDeleteDialog((current) => current ? { ...current, step: "verify" } : null)} disabled={deleting}>กลับไปตรวจสอบ</button>
                <button ref={deleteConfirmRef} className="delete-final-button" type="button" onClick={() => void deleteCase()} aria-busy={deleting} disabled={deleting}>{deleting ? "กำลังลบจาก Calendar…" : "ยืนยันลบเคส"}</button>
              </div>
            </section>
          )}
        </div>
      )}

      <div className={canWrite ? "workspace-grid" : "workspace-grid viewer-grid"} data-screens="book schedule">
        {canWrite && <section className="panel booking-panel" id="screen-book" tabIndex={-1} data-screens="book">
          <div className="panel-heading">
            <div><span className="step">01</span><h3>ข้อมูลผู้ป่วยและการผ่าตัด</h3></div>
            <span className={`diagnosis-badge ${cancer ? "cancer" : "general"}`}>{cancer ? `Cancer · ${form.cancerSchedulingMode === "specific" ? "ระบุวันเอง" : "คิวเร็วที่สุด"}` : "OR 17 · เลือกวัน"}</span>
          </div>

          {canWrite && (
          <form onSubmit={submitBooking} noValidate>
            <label className="field full"><span>Diagnosis <b>*</b></span><input value={form.diagnosis} onChange={(e) => updateField("diagnosis", e.target.value)} placeholder="เช่น DCIS, Breast Cancer, CA breast, CA thyroid" autoComplete="off" /><small className="field-help">คำที่ระบบจัดเป็น Cancer: DCIS, Cancer, CA breast, CA thyroid และ Thyroid cancer</small></label>
            {cancer && <fieldset className="cancer-mode"><legend>การเลือกคิวสำหรับ Cancer</legend><div className="mode-options"><label aria-label="คิวเร็วที่สุด" htmlFor="cancer-mode-earliest" className={form.cancerSchedulingMode === "earliest" ? "selected" : ""}><input id="cancer-mode-earliest" type="radio" name="cancerSchedulingMode" value="earliest" checked={form.cancerSchedulingMode === "earliest"} onChange={() => setForm((current) => ({ ...current, cancerSchedulingMode: "earliest", dateEntryMode: "list", requestedDate: "", requestedQueueType: "" }))} /><span><strong>คิวเร็วที่สุด</strong><small>ให้ระบบเลือกคิวว่างแรกอัตโนมัติ</small></span></label><label aria-label="ระบุวันเอง" htmlFor="cancer-mode-specific" className={form.cancerSchedulingMode === "specific" ? "selected" : ""}><input id="cancer-mode-specific" type="radio" name="cancerSchedulingMode" value="specific" checked={form.cancerSchedulingMode === "specific"} onChange={() => setForm((current) => ({ ...current, cancerSchedulingMode: "specific", dateEntryMode: "list", requestedDate: "", requestedQueueType: "OR17" }))} /><span><strong>ระบุวันเอง</strong><small>เลือก OR 17 หรือ OR Extra ที่ยังว่าง</small></span></label></div></fieldset>}
            {cancer && form.cancerSchedulingMode === "earliest" && nextCancerDay && <div className="cancer-suggestion"><span>คิวว่างเร็วที่สุด</span><strong>{displayDate(nextCancerDay.date)} · {nextCancerDay.queueType === "EXTRA" ? "OR Extra" : "OR 17"}</strong><small>ระบบจะตรวจคิวล่าสุดอีกครั้งเมื่อกดบันทึก</small></div>}
            {cancer && form.cancerSchedulingMode === "earliest" && form.staffMembers.length > 0 && form.staffQueuePreference === "same_staff" && !nextCancerDay && <div className="staff-queue-empty" role="status">ไม่พบคิวว่างในช่วง 12 เดือนที่ Staff ที่เลือกมีเคสอยู่แล้ว กรุณาเลือก “ห้องไหนก็ได้ที่ยังว่าง” หรือระบุวันเอง</div>}
            <div className="form-grid">
              <label className="field"><span>HN <b>*</b></span><input value={form.hn} onChange={(e) => updateField("hn", e.target.value)} inputMode="numeric" placeholder="Hospital number" /></label>
              <label className="field"><span>Tel <b>*</b></span><input value={form.phone} onChange={(e) => updateField("phone", e.target.value)} inputMode="tel" placeholder="เบอร์โทรศัพท์" /></label>
              <label className="field"><span>ชื่อ <b>*</b></span><input value={form.firstName} onChange={(e) => updateField("firstName", e.target.value)} placeholder="ชื่อผู้ป่วย" /></label>
              <label className="field"><span>สกุล <b>*</b></span><input value={form.lastName} onChange={(e) => updateField("lastName", e.target.value)} placeholder="นามสกุล" /></label>
              <label className="field full"><span>Operation <b>*</b></span><input value={form.operation} onChange={(e) => updateField("operation", e.target.value)} placeholder="ชื่อหัตถการ / การผ่าตัด" /></label>
              <label className="field full"><span>ระยะเวลาผ่าตัด (นาที) <b>*</b></span><input value={form.durationMinutes} onChange={(e) => updateField("durationMinutes", e.target.value)} inputMode="numeric" autoComplete="off" placeholder={`1–${DAILY_MINUTES_LIMIT}`} /><small className="field-help">เวลาผ่าตัดรวมต่อห้องต่อวันไม่เกิน {DAILY_MINUTES_LIMIT} นาที</small></label>
              <label className="field full neoadjuvant-field"><span>Neoadjuvant treatment</span><span className="neoadjuvant-choice"><input type="checkbox" checked={form.neoadjuvantTreatment} onChange={(event) => setForm((current) => ({ ...current, neoadjuvantTreatment: event.target.checked }))} />เคยได้รับการรักษาแบบ neoadjuvant มาก่อน</span><small className="field-help">หากไม่เลือก ระบบจะบันทึกว่า “ไม่ได้รับ”</small></label>
              <label className="field full note-field"><span>หมายเหตุ</span><textarea value={form.note} onChange={(e) => updateField("note", e.target.value)} placeholder="ระบุรายละเอียดเพิ่มเติม (ถ้ามี)" maxLength={1000} rows={3} /></label>
              <div className="field staff-field">
                <fieldset className="staff-selector" aria-describedby="staff-help">
                  <legend>Staff <b>*</b></legend>
                  <div>
                    {STAFF.map((staff) => <label key={staff}><input type="checkbox" checked={form.staffMembers.includes(staff)} onChange={() => toggleStaffMember(staff)} /><span>{staff}</span></label>)}
                  </div>
                  <small id="staff-help">เลือกได้มากกว่า 1 คน โดย Staff คนแรกตามลำดับรายชื่อจะเป็นผู้กำหนดสีใน Google Calendar</small>
                </fieldset>
              </div>
              <div className={`field date-choice-field ${cancer && form.cancerSchedulingMode === "earliest" ? "muted-field" : ""} ${form.dateEntryMode === "manual" ? "full manual-date-choice-field" : ""}`}>
                <span>วันที่ผ่าตัด {(!cancer || form.cancerSchedulingMode === "specific") && <b>*</b>}</span>
                {cancer && form.cancerSchedulingMode === "earliest" ? (
                  <select value="" disabled aria-label="ระบบเลือกคิวเร็วที่สุด"><option>ระบบเลือกคิวเร็วที่สุด</option></select>
                ) : (
                  <>
                    <div className="date-entry-toggle" role="group" aria-label="วิธีเลือกวันที่ผ่าตัด">
                      <button type="button" className={form.dateEntryMode === "list" ? "active" : ""} onClick={() => setDateEntryMode("list")}>เลือกจากคิวว่าง</button>
                      <button type="button" className={form.dateEntryMode === "manual" ? "active" : ""} onClick={() => setDateEntryMode("manual")}>ระบุวันเอง</button>
                    </div>
                    {form.dateEntryMode === "list" ? (
                      cancer ? (
                        <select value={form.requestedDate && form.requestedQueueType ? `${form.requestedDate}|${form.requestedQueueType}` : ""} onChange={(e) => chooseCancerDate(e.target.value)} aria-label="เลือกวันและประเภทคิว">
                          <option value="">{cancerDates.length ? "เลือกวันและประเภทคิว" : "ไม่พบคิวว่างตามเงื่อนไข Staff"}</option>
                          {dropdownOpenDays.map((day) => {
                            const status = staffBlocked(day);
                            const label = `${displayDate(day.date, true)} · ${day.queueType === "EXTRA" ? "OR Extra" : "OR 17"}`;
                            return status.blocked
                              ? <option key={`${day.date}:${day.queueType}`} value={`${day.date}|${day.queueType}`} disabled>{label} · ไม่ว่าง: {status.unavailableStaff.join(", ")}</option>
                              : <option key={`${day.date}:${day.queueType}`} value={`${day.date}|${day.queueType}`}>{label} · ว่าง {day.capacity - day.count}{remainingMinutesText(day)}{partialStaffSuffix(status.unavailableStaff)}</option>;
                          })}
                        </select>
                      ) : (
                        <select value={form.requestedDate} onChange={(e) => chooseListDate(e.target.value)} aria-label="เลือกวัน OR 17">
                          <option value="">{normalDates.length ? "เลือกวัน OR 17" : "ไม่พบคิวว่างตามเงื่อนไข Staff"}</option>
                          {normalOptionDays.map((day) => {
                            const status = staffBlocked(day);
                            return status.blocked
                              ? <option key={day.date} value={day.date} disabled>{displayDate(day.date, true)} · ไม่ว่าง: {status.unavailableStaff.join(", ")}</option>
                              : <option key={day.date} value={day.date}>{displayDate(day.date, true)} · ว่าง {day.capacity - day.count}{remainingMinutesText(day)}{partialStaffSuffix(status.unavailableStaff)}</option>;
                          })}
                        </select>
                      )
                    ) : (
                      <>
                        <div className="manual-room-choice">
                          {cancer ? (
                            <select value={manualQueueType} onChange={(e) => chooseManualQueueType(e.target.value as "OR17" | "EXTRA")} aria-label="เลือกห้องผ่าตัดก่อนเลือกวัน">
                              <option value="OR17">OR 17</option>
                              <option value="EXTRA">OR Extra</option>
                            </select>
                          ) : <span className="fixed-room">OR 17</span>}
                        </div>
                        {data && <ManualDateCalendar
                          days={data.days}
                          cancer={cancer}
                          queueType={manualQueueType}
                          staffQueuePreference={form.staffQueuePreference}
                          staffDayKeys={staffDayKeys}
                          staffMembers={form.staffMembers}
                          manualDateStart={manualDateStart}
                          horizonEnd={data.horizonEnd}
                          month={displayedManualCalendarMonth}
                          selectedDate={form.requestedDate}
                          onMonthChange={setManualCalendarMonth}
                          onSelectDate={chooseManualDate}
                        />}
                        {loading && !data && <CalendarSkeleton />}
                      </>
                    )}
                    {requestedDateStale && <small className="field-help field-warning" role="status">วันที่เลือกเต็มหรือปิดแล้ว กรุณาเลือกวันใหม่</small>}
                    {form.dateEntryMode === "manual" && <small className="field-help">เริ่มเลือกได้ตั้งแต่ {displayDate(manualDateStart)} ซึ่งเป็นวันถัดจากคิวว่างสุดท้ายใน Drop-down ถึง {data?.horizonEnd ? displayDate(data.horizonEnd) : "สิ้นสุดช่วง 12 เดือน"}</small>}
                  </>
                )}
              </div>
              {form.staffMembers.length > 0 && (
                <div className="field full staff-queue-tools">
                  <fieldset className="staff-queue-preference">
                    <legend>เลือกห้องตามคิวของ Staff</legend>
                    <div role="group" aria-label="เงื่อนไขเลือกห้องผ่าตัดตาม Staff">
                      <button type="button" aria-pressed={form.staffQueuePreference === "same_staff"} className={form.staffQueuePreference === "same_staff" ? "active" : ""} onClick={() => chooseStaffQueuePreference("same_staff")}>ห้องที่ Staff มีเคสแล้ว</button>
                      <button type="button" aria-pressed={form.staffQueuePreference === "any"} className={form.staffQueuePreference === "any" ? "active" : ""} onClick={() => chooseStaffQueuePreference("any")}>ห้องไหนก็ได้ที่ยังว่าง</button>
                    </div>
                    <small>{form.staffQueuePreference === "same_staff" ? `พบคิวว่างที่ Staff ที่เลือกอย่างน้อย 1 คนมีเคสแล้ว ${availableDays.length} คิว` : "แสดงทุกห้องผ่าตัดที่ยังว่างตามกติกา"}</small>
                  </fieldset>
                  <section className="staff-smart-search" aria-label={`Smart search คิวผ่าตัดของ ${staffLabel(form.staffMembers)}`} aria-live="polite">
                    <div className="staff-smart-heading">
                      <div><span>SMART SEARCH</span><strong>คิวผ่าตัดของ {staffLabel(form.staffMembers)}</strong></div>
                      {!staffScheduleLoading && !staffScheduleError && <b>{staffUpcomingCases.length} เคส</b>}
                    </div>
                    {staffScheduleLoading ? <p className="staff-smart-state">กำลังค้นหาคิวผ่าตัด…</p>
                      : staffScheduleError ? <p className="staff-smart-state error">{staffScheduleError}</p>
                        : staffUpcomingCases.length === 0 ? <p className="staff-smart-state">ยังไม่มีคิวผ่าตัดที่กำลังจะมาถึง</p>
                          : <div className="staff-smart-list">
                            {staffUpcomingCases.map((booking) => (
                              <article key={booking.id}>
                                <div className="staff-smart-date">
                                  <strong>{displayDate(booking.scheduleDate, true)}</strong>
                                  <small>{booking.queueType === "EXTRA" ? "OR Extra" : "OR 17"} · {displaySlotTime(booking.slotNo)}</small>
                                </div>
                                <dl>
                                  <div><dt>Diagnosis</dt><dd>{booking.diagnosis || "ไม่ระบุ"}</dd></div>
                                  <div><dt>Operation</dt><dd>{booking.operation || "ไม่ระบุ"}</dd></div>
                                  <div><dt>Staff</dt><dd>{staffLabel(booking.staffMembers)}</dd></div>
                                </dl>
                              </article>
                            ))}
                          </div>}
                    <small className="staff-smart-privacy">แสดงเฉพาะ Diagnosis และ Operation · ไม่แสดงชื่อ สกุล หรือ HN</small>
                  </section>
                </div>
              )}
            </div>
            {selectedSurgeryDate && waitingDays !== null && (
              <div className="wait-time-card" role="status">
                <div><span>ระยะเวลารอคิว</span><strong>{waitingDays} วัน</strong></div>
                <p>นับจากวันที่ลงคิว {displayDate(queuedDate, true)}<br />{displayDate(selectedSurgeryDate)} · {selectedQueueType === "EXTRA" ? "OR Extra" : "OR 17"}</p>
              </div>
            )}
            {selectedStaffNotice?.blocked && (
              <div className="staff-unavailable-notice" role="status">
                <strong>วันที่เลือกไม่ว่าง</strong>
                <span>{staffUnavailableMessage(selectedStaffNotice.unavailableStaff)} · เลือกวันอื่น</span>
              </div>
            )}
            {selectedStaffNotice && selectedStaffNotice.unavailableStaff.length > 0 && !selectedStaffNotice.blocked && (
              <div className="staff-unavailable-notice" role="status">
                <strong>มี Staff ไม่ว่างในวันที่เลือก</strong>
                <span>{staffUnavailableMessage(selectedStaffNotice.unavailableStaff)} · ยังลงคิวได้ เพราะยังมี Staff คนอื่นในเคส</span>
              </div>
            )}
            <div className="privacy-note"><span>●</span> ข้อมูล HN ชื่อ และ Tel จะแสดงเฉพาะในรายละเอียดกิจกรรมของปฏิทิน ไม่แสดงในชื่อกิจกรรม</div>
            <button className="save-button" type="submit" aria-busy={saving} disabled={saving || Boolean(selectedStaffNotice?.blocked)}>{saving ? "กำลังตรวจคิวและบันทึก…" : "ตรวจสอบและบันทึกคิว"}<span>→</span></button>
          </form>
          )}
        </section>}

        <aside className="panel schedule-panel" id="screen-schedule" tabIndex={-1} data-screens="schedule">
          <div className="panel-heading compact"><div><span className="step">02</span><h3>{scheduleView === "closures" ? "ตั้งค่าวันปิดรับคิว" : "คิวที่กำลังจะมาถึง"}</h3></div>{canWrite && scheduleView !== "closures" && <button className="text-button" type="button" onClick={() => setShowExtra(!showExtra)}>+ กำหนด OR Extra</button>}</div>
          <div className="schedule-tabs" role="tablist" aria-label="รูปแบบแสดงตารางผ่าตัด">
            <button type="button" role="tab" aria-selected={scheduleView === "list"} className={scheduleView === "list" ? "active" : ""} onClick={() => setScheduleView("list")}>รายการคิว</button>
            <button type="button" role="tab" aria-selected={scheduleView === "month"} className={scheduleView === "month" ? "active" : ""} onClick={() => setScheduleView("month")}>ปฏิทินรายเดือน</button>
            <button type="button" role="tab" aria-selected={scheduleView === "closures"} className={scheduleView === "closures" ? "active" : ""} onClick={() => { setScheduleView("closures"); setShowExtra(false); }}>วันปิดรับคิว</button>
          </div>
          <section className="wait-time-export" aria-label="Export ข้อมูลระยะเวลารอผ่าตัด">
            <div><strong>Export Excel เวลารอผ่าตัด</strong><small>ไม่รวม HN ชื่อ และเบอร์โทร</small></div>
            <label><span>วันผ่าตัดตั้งแต่</span><input type="date" value={exportRange.from} onChange={(event) => setExportRange((current) => ({ ...current, from: event.target.value }))} /></label>
            <label><span>ถึง</span><input type="date" value={exportRange.to} onChange={(event) => setExportRange((current) => ({ ...current, to: event.target.value }))} /></label>
            <button type="button" onClick={() => void exportWaitingTime()} disabled={exporting}>{exporting ? "กำลัง Export…" : "↓ Download Excel"}</button>
          </section>
          {showExtra && canWrite && <form className="extra-form" onSubmit={submitExtra}><label><span>วันที่ (จันทร์/พฤหัสบดี)</span><input type="date" min={data?.horizonStart} max={data?.horizonEnd} value={extra.date} onChange={(e) => setExtra({ ...extra, date: e.target.value })} /></label><div className="extra-fixed-capacity"><span>จำนวนเคส</span><strong>4 เคส</strong><small>เท่ากับ OR 17 และไม่สามารถเปลี่ยนได้</small></div><label className="wide"><span>หมายเหตุ</span><input value={extra.note} onChange={(e) => setExtra({ ...extra, note: e.target.value })} placeholder="เช่น Extra Breast OR" /></label><button type="submit">บันทึกวัน Extra</button></form>}
          {scheduleView === "list" ? (
            <div className="schedule-list" role="tabpanel" aria-label="รายการคิวที่กำลังจะมาถึง">
              {loading && !data ? <QueueSkeleton /> : null}
              {!loading && data && upcomingDays.length === 0 && <div className="empty-state">ยังไม่มีวันผ่าตัดที่เปิดรับคิว</div>}
              {upcomingDays.map((day) => {
                const rows = bookingsByDay.get(`${day.date}:${day.queueType}`) || [];
                const remaining = day.capacity - day.count;
                const needsCancer = day.queueType === "OR17" && day.count === 3 && day.cancerCount === 0;
                return <article className={`day-card ${day.queueType === "EXTRA" ? "extra" : ""} ${day.closed ? "closed" : ""}`} key={`${day.date}:${day.queueType}`}>
                  <div className="date-block"><strong>{new Date(`${day.date}T12:00:00+07:00`).getDate()}</strong><span>{new Intl.DateTimeFormat("th-TH", { month: "short" }).format(new Date(`${day.date}T12:00:00+07:00`))}</span></div>
                  <div className="day-main"><div className="day-title"><div><strong>{day.queueType === "EXTRA" ? "OR Extra" : "OR 17"}</strong><span>{displayDate(day.date, true)} · {day.note}</span></div><em>{day.count}/{day.capacity}</em></div>
                    {day.minutesEnforced && <p className="minutes-line">ใช้ไป {day.bookedMinutes}/{DAILY_MINUTES_LIMIT} นาที</p>}
                    <div className="capacity-bar"><i style={{ width: `${Math.min(100, (day.count / day.capacity) * 100)}%` }} /></div>
                    {day.closed && <p className="closure-line">ปิดรับคิว · {day.closureName}{day.closureNote ? ` — ${day.closureNote}` : ""}</p>}
                    {day.offSchedule && <p className="warning-line">เคสถูกย้ายวันใน Google Calendar มาวันที่ไม่มี {day.queueType === "EXTRA" ? "OR Extra" : "OR 17"} · กรุณาสลับวันให้ถูกต้องผ่านเว็บ</p>}
                    {needsCancer && <p className="warning-line">ช่องสุดท้ายรับ Cancer เท่านั้น</p>}
                    {day.queueType === "EXTRA" && <p className="extra-line">รับเฉพาะ Diagnosis ที่ระบุ Cancer · สูงสุด 4 เคส</p>}
                    {rows.length > 0 && <div className="mini-bookings">{rows.map((row) => <div key={row.id} className="case-tap" role="button" tabIndex={0} aria-label={`ดูรายละเอียด #${row.slotNo} ${row.operation}`} onClick={(event) => openCaseDetail(row, event.currentTarget)} onKeyDown={(event) => caseRowKeyDown(event, () => openCaseDetail(row, event.currentTarget))}><span className={row.isCancer ? "cancer-mark" : ""}>#{row.slotNo}</span><p><strong>{row.operation}</strong><small>{displaySlotTime(row.slotNo)} · HN ••••{row.hn.slice(-4)} · {staffLabel(row.staffMembers)}{row.durationMinutes !== null ? ` · ${durationText(row.durationMinutes)}` : ""}</small><ClashBadge booking={row} entries={data?.staffUnavailability || []} /></p><StatusDot synced={row.calendarSyncStatus === "synced"} /></div>)}</div>}
                    {remaining <= 0 && <span className="full-label">คิวเต็ม</span>}
                  </div>
                </article>;
              })}
            </div>
          ) : scheduleView === "month" ? (
            <div role="tabpanel" aria-label="ปฏิทินผ่าตัดรายเดือน">
              <MonthlyCalendar days={data?.days || []} bookings={data?.bookings || []} closures={data?.closures || []} staffUnavailability={data?.staffUnavailability || []} horizonStart={data?.horizonStart || bangkokToday()} horizonEnd={data?.horizonEnd || bangkokToday()} month={calendarMonth} selectedDate={selectedCalendarDate} onMonthChange={setCalendarMonth} onSelectDate={setSelectedCalendarDate} onOpenCase={openCaseDetail} />
            </div>
          ) : (
            <div className="closure-manager" role="tabpanel" aria-label="ตั้งค่าวันปิดรับคิว">
              {canWrite && <form className="closure-form" onSubmit={submitClosure}>
                <div className="closure-form-heading"><strong>{closureForm.id ? "แก้ไขวันปิดรับคิว" : "เพิ่มวันปิดรับคิว"}</strong><small>ปิดทั้ง OR 17 และ OR Extra</small></div>
                <label><span>วันที่ <b>*</b></span><input type="date" min={data?.horizonStart} max={data?.horizonEnd} value={closureForm.date} onChange={(event) => setClosureForm((current) => ({ ...current, date: event.target.value }))} required /></label>
                <label><span>ชื่อวันปิด <b>*</b></span><input value={closureForm.name} maxLength={120} onChange={(event) => setClosureForm((current) => ({ ...current, name: event.target.value }))} placeholder="เช่น วันรัฐธรรมนูญ" required /></label>
                <label className="wide"><span>หมายเหตุ</span><textarea value={closureForm.note} maxLength={500} onChange={(event) => setClosureForm((current) => ({ ...current, note: event.target.value }))} placeholder="รายละเอียดเพิ่มเติมหรือเหตุผลที่ปิดรับคิว" /></label>
                <div className="closure-form-actions">
                  {closureForm.id && <button type="button" onClick={() => setClosureForm(EMPTY_CLOSURE_FORM)}>ยกเลิกแก้ไข</button>}
                  <button type="submit" aria-busy={closureSaving} disabled={closureSaving}>{closureSaving ? "กำลังบันทึก…" : closureForm.id ? "บันทึกการแก้ไข" : "เพิ่มวันปิดรับคิว"}</button>
                </div>
              </form>}
              <div className="closure-list-toolbar">
                <strong>รายการวันปิดรับคิว <span>{data?.closures.length || 0}</span></strong>
                <input type="search" value={closureSearch} onChange={(event) => setClosureSearch(event.target.value)} placeholder="ค้นหาวัน ชื่อ หรือหมายเหตุ" aria-label="ค้นหาวันปิดรับคิว" />
              </div>
              <div className="closure-list" aria-live="polite">
                {filteredClosures.length === 0 ? <p>ไม่พบวันปิดรับคิว</p> : filteredClosures.map((closure) => {
                  const affectedCount = (data?.bookings || []).filter((booking) => booking.scheduleDate === closure.date).length;
                  return <article key={closure.id}>
                    <div className="closure-date"><strong>{Number(closure.date.slice(-2))}</strong><span>{new Intl.DateTimeFormat("th-TH", { month: "short", year: "numeric" }).format(new Date(`${closure.date}T12:00:00+07:00`))}</span></div>
                    <div className="closure-detail"><strong>{closure.name}</strong><span>{closure.note || "ไม่มีหมายเหตุ"}</span><small>แก้ไขล่าสุด {closure.updatedAt ? new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" }).format(new Date(closure.updatedAt)) : "ไม่ระบุเวลา"}{affectedCount ? ` · มีคิวเดิม ${affectedCount} เคส` : ""}</small></div>
                    {canWrite && <div className="closure-row-actions"><button type="button" onClick={() => editClosure(closure)}>แก้ไข</button><button type="button" onClick={(event) => deleteClosure(closure, event.currentTarget)} disabled={closureSaving}>ลบ</button></div>}
                  </article>;
                })}
              </div>
              <section className="unavailability-manager" aria-labelledby="unavailability-title">
                {canWrite && <form className="unavailability-form" ref={unavailabilityFormRef} onSubmit={submitUnavailability}>
                  <div className="unavailability-heading"><strong id="unavailability-title">วันที่ staff ไม่ว่าง</strong><small>{unavailabilityForm.id ? "แก้ไขรายการ (เปลี่ยน Staff ไม่ได้)" : "เลือกได้หลายคน ระบบจะสร้างรายการแยกต่อคน"}</small></div>
                  <fieldset className="unavailability-staff" disabled={Boolean(unavailabilityForm.id)}>
                    <legend>Staff <b>*</b></legend>
                    {STAFF.map((staff) => <label key={staff}><input type="checkbox" checked={unavailabilityForm.staff.includes(staff)} onChange={() => toggleUnavailabilityStaff(staff)} /><span>{staff}</span></label>)}
                    {unavailabilityForm.id && unavailabilityForm.staff.some((name) => !(STAFF as readonly string[]).includes(name)) && <p className="unavailability-orphan">{unavailabilityForm.staff.join(", ")} · ไม่พบ Staff ในรายชื่อ</p>}
                  </fieldset>
                  <label><span>วันเริ่มต้น <b>*</b></span><input ref={unavailabilityStartRef} type="date" min={editingOriginalStart && editingOriginalStart < (data?.horizonStart || "") ? editingOriginalStart : data?.horizonStart} max={data?.horizonEnd} value={unavailabilityForm.startDate} onChange={(event) => setUnavailabilityForm((current) => ({ ...current, startDate: event.target.value, endDate: current.endDate && current.endDate < event.target.value ? event.target.value : current.endDate }))} required /></label>
                  <label><span>วันสิ้นสุด <b>*</b></span><input type="date" min={unavailabilityForm.startDate > (data?.horizonStart || "") ? unavailabilityForm.startDate : data?.horizonStart} max={data?.horizonEnd} value={unavailabilityForm.endDate} onChange={(event) => setUnavailabilityForm((current) => ({ ...current, endDate: event.target.value }))} required /></label>
                  <label className="wide"><span>หมายเหตุ</span><textarea value={unavailabilityForm.note} maxLength={500} onChange={(event) => setUnavailabilityForm((current) => ({ ...current, note: event.target.value }))} placeholder="เช่น ประชุมวิชาการ ลาพักร้อน" /></label>
                  <div className="unavailability-actions">
                    {unavailabilityForm.id && <button type="button" onClick={() => setUnavailabilityForm(EMPTY_UNAVAILABILITY_FORM)}>ยกเลิกแก้ไข</button>}
                    <button type="submit" aria-busy={unavailabilitySaving} disabled={unavailabilitySaving}>{unavailabilitySaving ? "กำลังบันทึก…" : unavailabilityForm.id ? "บันทึกการแก้ไข" : "เพิ่มวันที่ staff ไม่ว่าง"}</button>
                  </div>
                </form>}
                <div className="unavailability-list" aria-live="polite" aria-label="รายการวันที่ staff ไม่ว่าง">
                  <strong>รายการวันที่ staff ไม่ว่าง <span>{sortedUnavailability.length}</span></strong>
                  {sortedUnavailability.length === 0 ? <p>ยังไม่มีวันที่ staff ไม่ว่าง</p> : sortedUnavailability.map((entry) => {
                    const known = (STAFF as readonly string[]).includes(entry.staff);
                    return <article key={entry.id}>
                      <div className="unavailability-detail">
                        <strong>{entry.staff}{!known && <em className="unavailability-orphan-tag"> · ไม่พบ Staff ในรายชื่อ</em>}</strong>
                        <span>{entry.startDate === entry.endDate ? displayDate(entry.startDate, true) : `${displayDate(entry.startDate, true)} – ${displayDate(entry.endDate, true)}`}</span>
                        <small>{entry.note || "ไม่มีหมายเหตุ"}</small>
                      </div>
                      {canWrite && <div className="unavailability-row-actions"><button type="button" onClick={() => editUnavailability(entry)} aria-label={`แก้ไขวันที่ ${entry.staff} ไม่ว่าง`}>แก้ไข</button><button type="button" onClick={(event) => deleteUnavailability(entry, event.currentTarget)} disabled={unavailabilitySaving} aria-label={`ลบวันที่ ${entry.staff} ไม่ว่าง`}>ลบ</button></div>}
                    </article>;
                  })}
                </div>
              </section>
            </div>
          )}
        </aside>
      </div>

      <section className="case-tools-grid" data-screens="search alerts" aria-label="ค้นหาและประวัติการสลับวันผ่าตัด">
        <div className="panel case-search-panel" id="screen-search" tabIndex={-1} data-screens="search">
          <div className="panel-heading compact">
            <div><span className="step">03</span><h3>ค้นหาเคสและสลับวันผ่าตัด</h3></div>
            <span className="search-scope">HN · ชื่อ · สกุล</span>
          </div>
          <form className="case-search-form" onSubmit={searchCases}>
            <label htmlFor="case-search">ค้นหาจากเคสใน Google Calendar</label>
            <div>
              <input id="case-search" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="พิมพ์ HN ชื่อ หรือสกุล" autoComplete="off" />
              <button type="submit" aria-busy={searching} disabled={searching}>{searching ? "กำลังค้นหา…" : "ค้นหา"}</button>
            </div>
          </form>

          <div className="case-results" aria-live="polite">
            {searched && !searching && searchResults.length === 0 && <div className="case-empty">ไม่พบเคสที่ตรงกับคำค้น</div>}
            {searchResults.map((result) => (
              <article className={`case-result ${selectedCase?.id === result.id ? "selected" : ""}`} key={result.id}>
                <button type="button" onClick={() => { setSelectedCase(result); setMoveTarget(""); setMoveDuration(""); setDeleteDialog(null); }}>
                  <span className="case-identity"><strong>{result.patientName}</strong><small>HN {result.hn} · {result.diagnosis}</small></span>
                  <span className="case-current"><strong>{displayDate(result.scheduleDate, true)}</strong><small>{result.queueType === "EXTRA" ? "OR Extra" : `OR 17 · ช่อง ${result.slotNo}`}</small></span>
                  <span className="case-operation">{result.operation}<small>{staffLabel(result.staffMembers)}{result.durationMinutes !== null ? ` · ${durationText(result.durationMinutes)}` : ""}</small><ClashBadge booking={result} entries={data?.staffUnavailability || []} /></span>
                  {canWrite && <span className="select-case">{selectedCase?.id === result.id ? "เลือกแล้ว" : "เลือกสลับวัน"}</span>}
                </button>
                {selectedCase?.id === result.id && canWrite && (
                  <form className="move-form" onSubmit={moveCase}>
                    <label htmlFor={`move-${result.id}`}>วันผ่าตัดใหม่</label>
                    <select id={`move-${result.id}`} value={moveTarget} onChange={(event) => setMoveTarget(event.target.value)}>
                      <option value="">เลือกคิวปลายทางที่ยังว่าง</option>
                      {moveTargetMissing && <option value={moveTarget} disabled>{displayDate(moveTarget.split("|")[0], true)} · ใช้ไม่ได้แล้ว</option>}
                      {moveOptionDays.map((day) => {
                        const status = caseStaffStatus(result.staffMembers, day.unavailableStaff, STAFF);
                        return status.blocked
                          ? <option key={`${day.date}:${day.queueType}`} value={`${day.date}|${day.queueType}`} disabled>{displayDate(day.date, true)} · {day.queueType === "EXTRA" ? "OR Extra" : "OR 17"} · ไม่ว่าง: {status.unavailableStaff.join(", ")}</option>
                          : <option key={`${day.date}:${day.queueType}`} value={`${day.date}|${day.queueType}`}>{displayDate(day.date, true)} · {day.queueType === "EXTRA" ? "OR Extra" : "OR 17"} · ว่าง {day.capacity - day.count}{remainingMinutesText(day)}{partialStaffSuffix(status.unavailableStaff)}</option>;
                      })}
                    </select>
                    {result.durationMinutes === null && (
                      <>
                        <label htmlFor={`move-duration-${result.id}`}>ระยะเวลาผ่าตัด (นาที) <b>*</b></label>
                        <input id={`move-duration-${result.id}`} value={moveDuration} onChange={(event) => setMoveDuration(event.target.value)} inputMode="numeric" autoComplete="off" placeholder={`1–${DAILY_MINUTES_LIMIT}`} />
                      </>
                    )}
                    <button type="submit" aria-busy={moving} disabled={moving || !moveTargetDay || selectedCaseStale}>{moving ? "กำลังอัปเดต Calendar…" : "ยืนยันสลับวัน"}</button>
                    {result.scheduleDate >= bangkokToday() && <button type="button" onClick={(event) => openEditDialog(result, event.currentTarget)} disabled={selectedCaseStale}>แก้ระยะเวลา</button>}
                    <button className="delete-case-button" type="button" onClick={(event) => openDeleteDialog(result, event.currentTarget)} disabled={!result.hn.trim() || selectedCaseStale} title={result.hn.trim() ? undefined : "ไม่พบ HN สำหรับยืนยันตัวตน"}>ลบเคส</button>
                    <small>ระบบจะตรวจจำนวนคิวและกติกา Cancer อีกครั้งก่อนย้าย</small>
                    {selectedCaseStale && <small className="field-help field-warning" role="status">เคสนี้ถูกแก้จากอีกเครื่อง กรุณาค้นหาใหม่</small>}
                    {moveTargetStale && (
                      <div className="staff-unavailable-notice" role="status">
                        <strong>วันที่เลือกใช้ย้ายไม่ได้แล้ว</strong>
                        <span>ข้อมูลล่าสุดแสดงว่าคิวนี้เต็ม ปิดรับคิว หรือ Staff ทุกคนในเคสไม่ว่าง · เลือกวันอื่น</span>
                      </div>
                    )}
                    {moveStaffNotice && moveStaffNotice.unavailableStaff.length > 0 && (
                      <div className="staff-unavailable-notice" role="status">
                        <strong>มี Staff ไม่ว่างในวันที่เลือก</strong>
                        <span>{staffUnavailableMessage(moveStaffNotice.unavailableStaff)} · ยังย้ายได้ เพราะยังมี Staff คนอื่นในเคส</span>
                      </div>
                    )}
                  </form>
                )}
              </article>
            ))}
          </div>
        </div>

        <aside className="panel move-history-panel" id="screen-alerts" tabIndex={-1} data-screens="alerts">
          <div className="panel-heading compact"><div><span className="step">04</span><h3>แจ้งเตือนการสลับวัน/ลบเคสล่าสุด</h3></div><span className="history-count">{data?.recentMoves.length || 0}/10</span></div>
          <div className="move-history-list">
            {(data?.recentMoves || []).length === 0 && <div className="case-empty">ยังไม่มีการสลับวันหรือลบเคส</div>}
            {(data?.recentMoves || []).map((move) => (
              <article key={`${move.kind}:${move.id}:${move.movedAt}`} className={move.kind === "delete" ? "move-history-delete" : undefined}>
                {move.kind === "delete" ? (
                  <>
                    <span className="move-history-badge">ลบออกจากคิว</span>
                    <div><strong>{move.patientName}</strong><small>HN ••••{move.hn4} · {move.operation}</small></div>
                    <p className="move-history-origin">วันเดิม: {displayDate(move.fromDate, true)}</p>
                  </>
                ) : (
                  <>
                    <div><strong>{move.patientName}</strong><small>HN ••••{move.hn.slice(-4)} · {move.operation}</small></div>
                    <p><span>{displayDate(move.fromDate, true)}</span><b>→</b><span>{displayDate(move.toDate, true)}</span></p>
                  </>
                )}
                <div className="move-history-meta">
                  <time dateTime={move.movedAt}>{new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" }).format(new Date(move.movedAt))}</time>
                  <small className="move-history-actor">โดย {move.movedBy || "ไม่ทราบ"}</small>
                </div>
              </article>
            ))}
          </div>
        </aside>
      </section>

      <UserGuide />

      <footer><span>Breast &amp; Endocrine Surgery CMU</span><p>ข้อมูลผู้ป่วยเป็นความลับ · กรุณาใช้งานผ่านบัญชีที่ได้รับอนุญาตเท่านั้น</p></footer>
      <BottomNav active={activeTab} unseenAlerts={unseen} canWrite={canWrite} onSelect={selectTab} />
    </main>
  );
}
