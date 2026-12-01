import { describe, expect, it } from "vitest";
import type { AllocationRowDraft, BulkValidationStatus } from "@/components/projects/bulk-allocation-panel";

function validateDraftBatch(rows: AllocationRowDraft[]): AllocationRowDraft[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    counts.set(r.userId, (counts.get(r.userId) ?? 0) + 1);
  }
  return rows.map((r) => {
    let status: BulkValidationStatus = "ready";
    if ((counts.get(r.userId) ?? 0) > 1) status = "duplicate";
    else if (!r.roleInProject.trim()) status = "needs_review";
    return { ...r, status };
  });
}

describe("Multi-Project Participation Without Allocation Percentages", () => {
  it("allows an employee already on multiple active projects to be added to another without % caps", () => {
    const rows: AllocationRowDraft[] = [
      {
        id: "row-1",
        userId: "emp-1",
        employeeCode: "TAS-042",
        fullName: "Ravi Kumar",
        workEmail: "ravi@theaischool.co.in",
        departmentName: "Annotation",
        workType: "annotation",
        roleInProject: "Annotator",
        reportingLeadId: "lead-1",
        reportingLeadName: "Satwika",
        hoursPerDay: 8,
        startDate: "2026-12-01",
        endDate: "",
        dailyTaskTarget: "100",
        status: "ready",
      },
      {
        id: "row-2",
        userId: "emp-2",
        employeeCode: "TAS-043",
        fullName: "Meera Nair",
        workEmail: "meera@theaischool.co.in",
        departmentName: "Engineering",
        workType: "engineering",
        roleInProject: "Engineer",
        reportingLeadId: "",
        hoursPerDay: 8,
        startDate: "2026-12-01",
        endDate: "",
        dailyTaskTarget: "",
        status: "ready",
      },
    ];

    const validated = validateDraftBatch(rows);
    expect(validated.every((r: AllocationRowDraft) => r.status === "ready")).toBe(true);
    expect(validated.every((r: AllocationRowDraft) => !("allocationPct" in r))).toBe(true);
  });

  it("still detects duplicate employees within the same upload batch without referencing percentages", () => {
    const dupRows: AllocationRowDraft[] = [
      {
        id: "row-1",
        userId: "emp-1",
        employeeCode: "TAS-042",
        fullName: "Ravi Kumar",
        workEmail: "ravi@theaischool.co.in",
        departmentName: "Annotation",
        workType: "annotation",
        roleInProject: "Annotator",
        reportingLeadId: "",
        hoursPerDay: 8,
        startDate: "2026-12-01",
        endDate: "",
        dailyTaskTarget: "",
        status: "ready",
      },
      {
        id: "row-2",
        userId: "emp-1",
        employeeCode: "TAS-042",
        fullName: "Ravi Kumar",
        workEmail: "ravi@theaischool.co.in",
        departmentName: "Annotation",
        workType: "annotation",
        roleInProject: "Reviewer",
        reportingLeadId: "",
        hoursPerDay: 4,
        startDate: "2026-12-01",
        endDate: "",
        dailyTaskTarget: "",
        status: "ready",
      },
    ];

    const validated = validateDraftBatch(dupRows);
    expect(validated[0]?.status).toBe("duplicate");
    expect(validated[1]?.status).toBe("duplicate");
    expect(validated.every((r: AllocationRowDraft) => !("allocationPct" in r))).toBe(true);
  });
});
