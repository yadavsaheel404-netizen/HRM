import * as XLSX from "xlsx";
import type { OversightRow } from "@/lib/oversight.server";
import { downloadCsv, toCsv, type CsvColumn, neutralizeFormula } from "@/lib/csv";
import { formatMinutesHuman } from "./attendance-monitoring";

function formatIstTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return "—";
  }
}

export type AttendanceExportProjectContext = {
  id: string;
  name: string;
  code: string | null;
} | null;

export const ATTENDANCE_MONITORING_COLUMNS: CsvColumn<OversightRow>[] = [
  { key: "workDate", header: "Work Date", value: (r) => r.workDate },
  {
    key: "projectName",
    header: "Project Name",
    value: (r) => r.selectedProjectName ?? (r.projectNames.length > 0 ? r.projectNames.join(", ") : "—"),
  },
  {
    key: "projectCode",
    header: "Project Code",
    value: (r) => r.selectedProjectCode ?? (r.projectCodes.length > 0 ? r.projectCodes.join(", ") : "—"),
  },
  { key: "employeeCode", header: "Employee ID", value: (r) => r.employeeCode || "—" },
  { key: "fullName", header: "Full Name", value: (r) => r.fullName },
  { key: "workEmail", header: "Work Email", value: (r) => r.workEmail || "—" },
  { key: "department", header: "Department", value: (r) => r.departmentName || "Operations" },
  { key: "role", header: "Role", value: (r) => r.role },
  { key: "workType", header: "Work Type", value: (r) => r.workType },
  {
    key: "scheduledShift",
    header: "Scheduled Shift",
    value: (r) => `${r.scheduledCheckInIst} – ${r.scheduledShiftEndIst}`,
  },
  { key: "scheduledCheckIn", header: "Required Reporting Time (IST)", value: (r) => r.scheduledCheckInIst },
  { key: "scheduledShiftEnd", header: "Effective Shift End (IST)", value: (r) => r.scheduledShiftEndIst },
  {
    key: "workMode",
    header: "Work Mode",
    value: (r) =>
      r.workMode === "unrecorded"
        ? "Not Recorded"
        : r.workModeSegments.length > 1
          ? r.workModeSegments.map((s) => s.mode.toUpperCase()).join(" → ")
          : r.workMode.toUpperCase(),
  },
  { key: "actualCheckIn", header: "Actual Check-In (IST)", value: (r) => formatIstTime(r.checkInAt) },
  { key: "arrivalStatus", header: "Morning Arrival Status", value: (r) => r.displayArrivalStatus },
  { key: "minutesLate", header: "Minutes Late", value: (r) => r.minutesLate },
  { key: "actualCheckOut", header: "Actual Check-Out (IST)", value: (r) => formatIstTime(r.checkOutAt) },
  {
    key: "attendedHours",
    header: "Total Attended Duration",
    value: (r) => (r.checkInAt ? formatMinutesHuman(r.metrics.workedMinutes) : "0m"),
  },
  {
    key: "projectWorkDuration",
    header: "Project Logged Duration",
    value: (r) => (r.projectWorkMinutes == null ? "—" : formatMinutesHuman(r.projectWorkMinutes)),
  },
  {
    key: "requiredHours",
    header: "Required Hours",
    value: (r) => `${(r.requiredMinutes / 60).toFixed(1)}h`,
  },
  { key: "status", header: "Attendance Classification", value: (r) => r.status.replace(/_/g, " ") },
  { key: "entrySource", header: "Entry Source", value: (r) => r.entrySourceLabel },
  { key: "leaveStatus", header: "Leave Status", value: (r) => r.leaveStatusLabel ?? "None" },
  { key: "wfhStatus", header: "WFH Status", value: (r) => r.wfhStatusLabel ?? "None" },
  { key: "breakCompliance", header: "Break Compliance", value: (r) => r.breakStatusSummary },
  {
    key: "lunchStart",
    header: "Lunch Break Start (IST)",
    value: (r) => formatIstTime(r.lunchBreak?.startedAt ?? null),
  },
  {
    key: "lunchEnd",
    header: "Lunch Break End (IST)",
    value: (r) => formatIstTime(r.lunchBreak?.endedAt ?? null),
  },
  {
    key: "lunchDuration",
    header: "Lunch Duration (Mins)",
    value: (r) => r.lunchBreak?.durationMinutes ?? 0,
  },
  {
    key: "lunchReturnStatus",
    header: "Lunch Return Status",
    value: (r) => r.lunchBreak?.returnStatus ?? "not_taken",
  },
  {
    key: "shortBreakStart",
    header: "Short Break Start (IST)",
    value: (r) => formatIstTime(r.shortBreak?.startedAt ?? null),
  },
  {
    key: "shortBreakEnd",
    header: "Short Break End (IST)",
    value: (r) => formatIstTime(r.shortBreak?.endedAt ?? null),
  },
  {
    key: "shortBreakDuration",
    header: "Short Break Duration (Mins)",
    value: (r) => r.shortBreak?.durationMinutes ?? 0,
  },
  {
    key: "shortBreakReturnStatus",
    header: "Short Break Return Status",
    value: (r) => r.shortBreak?.returnStatus ?? "not_taken",
  },
  {
    key: "scheduledBreaksDetail",
    header: "Scheduled Breaks Taken",
    value: (r) =>
      r.scheduledBreaksTaken.length === 0
        ? "None"
        : r.scheduledBreaksTaken
            .map((b) => {
              const label = b.policyName || b.category.replace(/_/g, " ");
              return `${label} (${formatIstTime(b.startedAt)}–${formatIstTime(b.endedAt)}, ${b.durationMinutes}m, ${b.returnStatus.replace(/_/g, " ")})`;
            })
            .join("; "),
  },
  {
    key: "personalizedBreaksCount",
    header: "Personalized Breaks Count",
    value: (r) => r.personalizedBreaks.length,
  },
  {
    key: "totalBreakMinutes",
    header: "Total Break Minutes",
    value: (r) => r.totalBreakMinutes,
  },
  {
    key: "totalBreakOvertime",
    header: "Total Break Overtime (Mins)",
    value: (r) => r.breakOvertimeMinutes,
  },
  {
    key: "eodStatus",
    header: "EOD Status",
    value: (r) => (r.eodStatus ? r.eodStatus.replace(/_/g, " ") : "Pending"),
  },
];

function buildExportRows(rows: OversightRow[], projectContext?: AttendanceExportProjectContext): OversightRow[] {
  if (!projectContext) return rows;
  return rows.map((r) => ({
    ...r,
    selectedProjectName: projectContext.name,
    selectedProjectCode: projectContext.code ?? r.selectedProjectCode,
  }));
}

function buildFilename(
  ext: "csv" | "xlsx",
  from: string,
  to: string,
  projectContext?: AttendanceExportProjectContext,
): string {
  const slug = projectContext
    ? `-${(projectContext.code || projectContext.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`
    : "";
  return `attendance-breaks-report${slug}-${from}-to-${to}.${ext}`;
}

export function exportAttendanceCsv(
  rows: OversightRow[],
  from: string,
  to: string,
  projectContext?: AttendanceExportProjectContext,
) {
  const filename = buildFilename("csv", from, to, projectContext);
  const csvData = toCsv(buildExportRows(rows, projectContext), ATTENDANCE_MONITORING_COLUMNS);
  downloadCsv(filename, csvData);
}

export function exportAttendanceXlsx(
  rows: OversightRow[],
  from: string,
  to: string,
  projectContext?: AttendanceExportProjectContext,
) {
  const filename = buildFilename("xlsx", from, to, projectContext);
  const prepared = buildExportRows(rows, projectContext);
  const data = prepared.map((r) => {
    const rowObj: Record<string, unknown> = {};
    for (const col of ATTENDANCE_MONITORING_COLUMNS) {
      rowObj[col.header] = neutralizeFormula(col.value(r));
    }
    return rowObj;
  });

  const worksheet = XLSX.utils.json_to_sheet(data);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Attendance & Breaks");
  XLSX.writeFile(workbook, filename);
}
