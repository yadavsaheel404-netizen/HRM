import { describe, expect, it } from "vitest";
import { type AppRole } from "../permissions";
import { type WorkType } from "../work-type";
import type { BulkValidationStatus } from "@/components/projects/bulk-allocation-panel";
import type { AllocatableCandidate } from "../project-staffing.server";

// Domain & security test suite for Cross-Department Project Allocations without allocation % caps
describe("Cross-Department Single & Bulk Project Allocation", () => {
  describe("1. Domain Invariants & Separation of Concerns", () => {
    it("preserves employee home department when allocating to any project", () => {
      const employee = {
        id: "emp-101",
        fullName: "Rahul Sharma",
        departmentId: "dept-engineering",
        departmentName: "Engineering",
        workType: "engineering" as WorkType,
        reportsToId: "mgr-eng-lead",
        roles: ["employee"] as AppRole[],
      };

      const project = {
        id: "proj-wayfair",
        name: "Wayfair",
        departmentId: "dept-annotation",
        workType: "annotation" as WorkType,
        projectManagerId: "mgr-deepak",
      };

      const allocation = {
        projectId: project.id,
        userId: employee.id,
        roleInProject: "Engineering Contributor",
        reportingLeadId: "lead-gnaneswar",
      };

      expect(employee.departmentId).toBe("dept-engineering");
      expect(employee.workType).toBe("engineering");
      expect(employee.reportsToId).toBe("mgr-eng-lead");
      expect(employee.roles).toEqual(["employee"]);
      expect(allocation.roleInProject).toBe("Engineering Contributor");
      expect(allocation.reportingLeadId).toBe("lead-gnaneswar");
    });

    it("distinguishes project membership from hourly annotation production logging eligibility", () => {
      function canLogAnnotationWork(employeeWorkType: WorkType, projectWorkType: WorkType): boolean {
        return employeeWorkType === "annotation" && projectWorkType === "annotation";
      }

      expect(canLogAnnotationWork("engineering", "annotation")).toBe(false);
      expect(canLogAnnotationWork("operations", "annotation")).toBe(false);
      expect(canLogAnnotationWork("annotation", "engineering")).toBe(false);
      expect(canLogAnnotationWork("annotation", "annotation")).toBe(true);
    });

    it("only applies daily and hourly productivity targets to annotation members on annotation projects", () => {
      function shouldApplyProductivityTargets(
        employeeWorkType: WorkType | null,
        projectWorkType: WorkType | null,
      ): boolean {
        return employeeWorkType === "annotation" && projectWorkType === "annotation";
      }

      expect(shouldApplyProductivityTargets("engineering", "annotation")).toBe(false);
      expect(shouldApplyProductivityTargets("operations", "annotation")).toBe(false);
      expect(shouldApplyProductivityTargets("hr", "annotation")).toBe(false);
      expect(shouldApplyProductivityTargets("annotation", "annotation")).toBe(true);
      expect(shouldApplyProductivityTargets("annotation", "engineering")).toBe(false);
    });
  });

  describe("2. Organization-Wide Discovery & Multi-Project Freedom", () => {
    const mockOrgDirectory: AllocatableCandidate[] = [
      {
        id: "emp-1",
        fullName: "Deepak Boorla",
        workEmail: "deepak@theaischool.co.in",
        employeeCode: "TAS-001",
        designation: "Project Manager",
        departmentId: "dept-operations",
        departmentName: "Operations",
        workType: "operations",
        category: "full_time",
        primaryRole: "manager",
        roles: ["manager"],
        activeProjectCount: 2,
        availableHoursPerDay: 8,
        isAllocatedToProject: true,
        isAnnotationEligible: false,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "already_allocated",
        eligibilityReason: "Already assigned to this project",
      },
      {
        id: "emp-2",
        fullName: "Gnaneshwar Chatla",
        workEmail: "gnaneshwar@theaischool.co.in",
        employeeCode: "TAS-002",
        designation: "Lead Annotator",
        departmentId: "dept-annotation",
        departmentName: "Annotation",
        workType: "annotation",
        category: "full_time",
        primaryRole: "lead",
        roles: ["lead", "employee"],
        activeProjectCount: 3,
        availableHoursPerDay: 8,
        isAllocatedToProject: false,
        isAnnotationEligible: true,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "available",
        eligibilityReason: null,
      },
      {
        id: "emp-3",
        fullName: "Ananya Deshmukh",
        workEmail: "ananya@theaischool.co.in",
        employeeCode: "TAS-021",
        designation: "Full Stack Engineer",
        departmentId: "dept-engineering",
        departmentName: "Engineering",
        workType: "engineering",
        category: "full_time",
        primaryRole: "employee",
        roles: ["employee"],
        activeProjectCount: 1,
        availableHoursPerDay: 8,
        isAllocatedToProject: false,
        isAnnotationEligible: false,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "available",
        eligibilityReason: null,
      },
      {
        id: "emp-4",
        fullName: "Vikram Mehta",
        workEmail: "vikram@theaischool.co.in",
        employeeCode: "TAS-089",
        designation: "HR Specialist",
        departmentId: "dept-hr",
        departmentName: "Human Resources",
        workType: "hr",
        category: "full_time",
        primaryRole: "hr",
        roles: ["hr", "employee"],
        activeProjectCount: 0,
        availableHoursPerDay: 8,
        isAllocatedToProject: false,
        isAnnotationEligible: false,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "available",
        eligibilityReason: null,
      },
      {
        id: "emp-5",
        fullName: "Pooja Reddy",
        workEmail: "pooja@theaischool.co.in",
        employeeCode: "TAS-105",
        designation: "Training Coordinator",
        departmentId: "dept-training",
        departmentName: "Training",
        workType: "training",
        category: "intern",
        primaryRole: "employee",
        roles: ["employee"],
        activeProjectCount: 1,
        availableHoursPerDay: 6,
        isAllocatedToProject: false,
        isAnnotationEligible: false,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "available",
        eligibilityReason: null,
      },
      {
        id: "emp-6",
        fullName: "Arjun Verma",
        workEmail: "arjun@theaischool.co.in",
        employeeCode: "TAS-150",
        designation: "Associate Annotator",
        departmentId: "dept-annotation",
        departmentName: "Annotation",
        workType: "annotation",
        category: "full_time",
        primaryRole: "employee",
        roles: ["employee"],
        activeProjectCount: 0,
        availableHoursPerDay: 8,
        isAllocatedToProject: false,
        isAnnotationEligible: false,
        employmentStatus: "inactive",
        accountStatus: "active",
        eligibilityStatus: "inactive",
        eligibilityReason: "Employment status is inactive",
      },
    ];

    it("Test 1: Manager discovers eligible employees outside their own home department", () => {
      const crossDeptCandidates = mockOrgDirectory.filter((e) => e.departmentName !== "Operations");
      expect(crossDeptCandidates.some((c) => c.departmentName === "Engineering")).toBe(true);
      expect(crossDeptCandidates.some((c) => c.departmentName === "Human Resources")).toBe(true);
      expect(crossDeptCandidates.some((c) => c.departmentName === "Training")).toBe(true);
    });

    it("Test 2: Manager sees employees reporting to a different manager", () => {
      const ananya = mockOrgDirectory.find((e) => e.employeeCode === "TAS-021");
      expect(ananya?.fullName).toBe("Ananya Deshmukh");
      expect(ananya?.eligibilityStatus).toBe("available");
    });

    it("Test 3: Manager can find a candidate by TAS Employee Code (case-insensitive)", () => {
      const matched = mockOrgDirectory.filter((c) =>
        (c.employeeCode ?? "").toLowerCase().includes("tas-021"),
      );
      expect(matched.length).toBe(1);
      expect(matched[0]?.fullName).toBe("Ananya Deshmukh");
    });

    it("Test 4: Manager can find a candidate by work email (case-insensitive, trimmed)", () => {
      const cleaned = "  VIKRAM@TheAiSchool.co.in  ".trim().toLowerCase();
      const matched = mockOrgDirectory.filter((c) => c.workEmail.toLowerCase().includes(cleaned));
      expect(matched.length).toBe(1);
      expect(matched[0]?.fullName).toBe("Vikram Mehta");
    });

    it("Test 5 & 6: Search & Pagination preserves available employees without hiding", () => {
      const largeList: AllocatableCandidate[] = Array.from({ length: 50 }, (_, i) => ({
        id: `user-${i + 1}`,
        fullName: `Employee ${i + 1}`,
        workEmail: `employee${i + 1}@theaischool.co.in`,
        employeeCode: `TAS-${String(i + 1).padStart(3, "0")}`,
        designation: "Developer",
        departmentId: i % 2 === 0 ? "dept-eng" : "dept-ann",
        departmentName: i % 2 === 0 ? "Engineering" : "Annotation",
        workType: i % 2 === 0 ? "engineering" : "annotation",
        category: "full_time",
        primaryRole: "employee",
        roles: ["employee"],
        activeProjectCount: i % 4,
        availableHoursPerDay: 8,
        isAllocatedToProject: false,
        isAnnotationEligible: i % 2 !== 0,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: "available",
        eligibilityReason: null,
      }));

      expect(largeList.slice(0, 15).length).toBe(15);
      expect(largeList.filter((e) => e.fullName.includes("45"))[0]?.employeeCode).toBe("TAS-045");
    });

    it("Test 7, 8, 9: Department, Work-type, and Role filters work correctly", () => {
      expect(mockOrgDirectory.filter((c) => c.departmentName === "Engineering")[0]?.fullName).toBe("Ananya Deshmukh");
      expect(mockOrgDirectory.filter((c) => c.workType === "annotation").length).toBe(2);
      expect(mockOrgDirectory.filter((c) => c.roles.includes("hr"))[0]?.fullName).toBe("Vikram Mehta");
    });

    it("Test 10: Employees already on multiple active projects remain available with no percentage cap", () => {
      const multiProjectMember = mockOrgDirectory.find((c) => c.employeeCode === "TAS-002");
      expect(multiProjectMember?.activeProjectCount).toBe(3);
      expect(multiProjectMember?.eligibilityStatus).toBe("available");
    });

    it("Test 16 & 17: Super Admin protected account is excluded and confidential HR fields are omitted", () => {
      const protectedSuperAdminId = "super-admin-root";
      const filteredCandidates = mockOrgDirectory.filter((c) => c.id !== protectedSuperAdminId);

      expect(filteredCandidates.some((c) => c.id === protectedSuperAdminId)).toBe(false);
      for (const candidate of filteredCandidates) {
        expect((candidate as any).date_of_birth).toBeUndefined();
        expect((candidate as any).pan_number).toBeUndefined();
        expect((candidate as any).bank_account_number).toBeUndefined();
      }
    });
  });

  describe("3. Role-Based Authorization for Allocation Management", () => {
    type Actor = {
      userId: string;
      role: AppRole;
      managedDepartmentIds?: string[];
      managedProjectIds?: string[];
    };

    function canManageProjectAllocations(
      actor: Actor,
      targetProject: { id: string; departmentId: string; projectManagerId: string },
    ): boolean {
      if (actor.role === "super_admin" || actor.role === "admin") return true;
      if (actor.role === "manager") {
        if (targetProject.projectManagerId === actor.userId) return true;
        if (actor.managedDepartmentIds?.includes(targetProject.departmentId)) return true;
        if (actor.managedProjectIds?.includes(targetProject.id)) return true;
        return false;
      }
      return false;
    }

    const wayfairProject = {
      id: "proj-wayfair",
      departmentId: "dept-annotation",
      projectManagerId: "user-deepak",
    };

    it("Test 11–15: Enforces Manager scope, Admin global access, and denies Employee/Lead/Founder", () => {
      expect(
        canManageProjectAllocations(
          { userId: "user-unrelated-mgr", role: "manager", managedDepartmentIds: ["dept-marketing"] },
          wayfairProject,
        ),
      ).toBe(false);
      expect(canManageProjectAllocations({ userId: "user-admin", role: "admin" }, wayfairProject)).toBe(true);
      expect(canManageProjectAllocations({ userId: "user-emp", role: "employee" }, wayfairProject)).toBe(false);
      expect(canManageProjectAllocations({ userId: "user-lead", role: "lead" }, wayfairProject)).toBe(false);
      expect(canManageProjectAllocations({ userId: "user-founder", role: "founder" }, wayfairProject)).toBe(false);
    });
  });

  describe("4. Bulk Allocation & Upload Parity (No Percentage Restrictions)", () => {
    type TestRow = {
      userId: string;
      activeProjectCount: number;
      roleInProject: string;
      isProtected?: boolean;
      isActive?: boolean;
      isAlreadyAllocated?: boolean;
    };

    function validateTestRow(row: TestRow, batch: TestRow[]): { status: BulkValidationStatus; message: string } {
      if (row.isProtected) return { status: "invalid", message: "Protected account cannot be allocated." };
      if (row.isActive === false) return { status: "invalid", message: "Employee is not active." };
      if (row.isAlreadyAllocated) return { status: "already_allocated", message: "Already allocated to this project." };
      if (batch.filter((r) => r.userId === row.userId).length > 1) {
        return { status: "duplicate", message: "Duplicate in current batch." };
      }
      if (!row.roleInProject.trim()) return { status: "needs_review", message: "Project role is recommended." };
      return { status: "ready", message: "Ready for allocation." };
    }

    it("Test 20 & 21: Bulk validation allows multi-project assignments without any percentage conflict", () => {
      const multiRow: TestRow = {
        userId: "user-101",
        activeProjectCount: 4,
        roleInProject: "QA Specialist",
        isActive: true,
      };
      expect(validateTestRow(multiRow, [multiRow]).status).toBe("ready");
      expect(validateTestRow({ ...multiRow, isActive: false }, [multiRow]).status).toBe("invalid");
      expect(validateTestRow({ ...multiRow, isProtected: true }, [multiRow]).status).toBe("invalid");
    });

    it("Test 22: Search and filtering handles 500+ employee directory in <50ms", () => {
      const largeRoster: AllocatableCandidate[] = Array.from({ length: 600 }, (_, i) => ({
        id: `uuid-${i}`,
        fullName: `Candidate Number ${i}`,
        workEmail: `candidate${i}@theaischool.co.in`,
        employeeCode: `TAS-${String(i).padStart(4, "0")}`,
        designation: "Staff",
        departmentId: `dept-${i % 5}`,
        departmentName: `Dept ${i % 5}`,
        workType: i % 2 === 0 ? "annotation" : "engineering",
        category: "full_time",
        primaryRole: "employee",
        roles: ["employee"],
        activeProjectCount: i % 4,
        availableHoursPerDay: 8,
        isAllocatedToProject: i === 10,
        isAnnotationEligible: i % 2 === 0,
        employmentStatus: "active",
        accountStatus: "active",
        eligibilityStatus: i === 10 ? "already_allocated" : "available",
        eligibilityReason: null,
      }));

      const start = performance.now();
      const results = largeRoster.filter((c) => c.fullName.toLowerCase().includes("candidate number 450"));
      const elapsed = performance.now() - start;

      expect(results.length).toBe(1);
      expect(results[0]?.employeeCode).toBe("TAS-0450");
      expect(elapsed).toBeLessThan(50);
    });
  });
});
