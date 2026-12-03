import { describe, expect, it } from "vitest";
import {
  canActorDirectlyWithdraw,
  canActorRequestWithdrawal,
  canActorReviewWithdrawal,
  evaluateDirectAdminWithdrawal,
  evaluateRequestWithdrawalSubmission,
  evaluateWithdrawalReviewDecision,
  planAttendanceReconciliationOnWithdrawal,
} from "../requests/request-withdrawal";
import { matchesRequestQueueTab } from "../request-routing";
import { resolveEffectiveDailySchedule } from "../requests/half-day";
import { validateRequestSubmissionConflict } from "../requests/request-conflicts";
import {
  classifyDeviceCategory,
  evaluateOfficePinShift,
  evaluateWfoGeofence,
  isValidOfficeCoordinateConfig,
  MAX_OFFICE_PIN_ACCURACY_METERS,
  MIN_OFFICE_CHANGE_REASON_LENGTH,
} from "../geo";

describe("Approved-Request Withdrawal & HR Review Workflow (Cases A–F)", () => {
  const empId = "emp-1111";
  const hrId = "hr-2222";
  const adminId = "admin-3333";
  const superAdminId = "sa-4444";
  const founderId = "founder-5555";
  const managerId = "mgr-6666";
  const leadId = "lead-7777";

  it("handles Cases A–E cleanly: employees cannot self-withdraw approved requests directly; requests route to HR Review", () => {
    // Case A: Pending request must use cancelRequest, not approved withdrawal review
    const caseAPending = canActorRequestWithdrawal({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "pending",
      requestType: "leave",
      startDate: "2026-12-05",
      endDate: "2026-12-05",
    });
    expect(caseAPending.allowed).toBe(false);

    // Case B: Approved Future Leave/WFH -> employee submits request -> pending_hr_review
    const caseBFuture = evaluateRequestWithdrawalSubmission({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      withdrawalStatus: "none",
      startDate: "2026-12-06",
      endDate: "2026-12-06",
      reason: "Plans changed; returning to office",
    });
    expect(caseBFuture.ok).toBe(true);

    // Case C: Approved Current-Day WFH -> allowed to request HR review (never self-approved)
    const caseCToday = evaluateRequestWithdrawalSubmission({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "wfh",
      withdrawalStatus: "none",
      startDate: "2026-12-03",
      endDate: "2026-12-03",
      reason: "Came into AV HUB physically instead",
    });
    expect(caseCToday.ok).toBe(true);

    // Case D: Approved Historical Leave (open cycle) -> employee can request HR review, cannot self-approve
    const caseDHistorical = evaluateRequestWithdrawalSubmission({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      withdrawalStatus: "none",
      startDate: "2026-11-28",
      endDate: "2026-11-28",
      reason: "Worked full shift that day; request withdrawal",
    });
    expect(caseDHistorical.ok).toBe(true);

    // Case E: Approved Half-Day Leave/WFH -> allowed independently
    const caseEHalfDay = evaluateRequestWithdrawalSubmission({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "wfh",
      withdrawalStatus: "none",
      startDate: "2026-12-03",
      endDate: "2026-12-03",
      reason: "Working full day from office",
    });
    expect(caseEHalfDay.ok).toBe(true);

    // Duplicate concurrent withdrawal request blocked when already pending_hr_review
    const duplicateBlocked = canActorRequestWithdrawal({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      withdrawalStatus: "pending_hr_review",
      startDate: "2026-12-06",
      endDate: "2026-12-06",
    });
    expect(duplicateBlocked.allowed).toBe(false);
  });

  it("enforces strict HR review authorization, prevents self-approval, and preserves Founder read-only", () => {
    // HR, Admin, Super Admin can review another user's pending withdrawal
    for (const [id, roles] of [
      [hrId, ["hr"]],
      [adminId, ["admin"]],
      [superAdminId, ["super_admin"]],
    ] as const) {
      const okApprove = evaluateWithdrawalReviewDecision({
        actorUserId: id,
        actorRoles: [...roles],
        actorPermissions: ["requests:approve:hr"],
        requestUserId: empId,
        requestStatus: "approved",
        requestType: "leave",
        withdrawalStatus: "pending_hr_review",
        startDate: "2026-12-05",
        endDate: "2026-12-05",
        decision: "approved",
      });
      expect(okApprove.ok).toBe(true);
    }

    // No self-approval: even HR / Admin / Super Admin cannot review or directly withdraw their OWN request!
    for (const [id, roles] of [
      [hrId, ["hr"]],
      [adminId, ["admin"]],
      [superAdminId, ["super_admin"]],
    ] as const) {
      const selfReview = canActorReviewWithdrawal({
        actorUserId: id,
        actorRoles: [...roles],
        actorPermissions: ["requests:approve:hr"],
        requestUserId: id,
        requestStatus: "approved",
        requestType: "leave",
        withdrawalStatus: "pending_hr_review",
        startDate: "2026-12-05",
        endDate: "2026-12-05",
      });
      expect(selfReview.allowed).toBe(false);

      const selfDirect = canActorDirectlyWithdraw({
        actorUserId: id,
        actorRoles: [...roles],
        actorPermissions: ["requests:approve:hr"],
        requestUserId: id,
        requestStatus: "approved",
        requestType: "leave",
        startDate: "2026-12-05",
        endDate: "2026-12-05",
      });
      expect(selfDirect.allowed).toBe(false);
    }

    // Reject requires a review note (>= 6 chars)
    const shortRejectNote = evaluateWithdrawalReviewDecision({
      actorUserId: hrId,
      actorRoles: ["hr"],
      actorPermissions: ["requests:approve:hr"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "wfh",
      withdrawalStatus: "pending_hr_review",
      startDate: "2026-12-03",
      endDate: "2026-12-03",
      decision: "rejected",
      note: "no",
    });
    expect(shortRejectNote.ok).toBe(false);

    // Founder, Manager, Lead, and Employees are blocked from reviewing or directly withdrawing other users
    for (const [id, roles, perms] of [
      [founderId, ["founder"], ["requests:read:all"]],
      [managerId, ["manager"], ["requests:approve:lead", "requests:read:team"]],
      [leadId, ["lead"], ["requests:approve:lead", "requests:read:team"]],
      ["emp-9999", ["employee"], ["requests:submit:self"]],
    ] as const) {
      expect(
        canActorReviewWithdrawal({
          actorUserId: id,
          actorRoles: [...roles],
          actorPermissions: [...perms],
          requestUserId: empId,
          requestStatus: "approved",
          requestType: "leave",
          withdrawalStatus: "pending_hr_review",
          startDate: "2026-12-05",
          endDate: "2026-12-05",
        }).allowed,
      ).toBe(false);

      expect(
        canActorDirectlyWithdraw({
          actorUserId: id,
          actorRoles: [...roles],
          actorPermissions: [...perms],
          requestUserId: empId,
          requestStatus: "approved",
          requestType: "leave",
          startDate: "2026-12-05",
          endDate: "2026-12-05",
        }).allowed,
      ).toBe(false);
    }
  });

  it("Case F & Privacy: protects finalized 27th–26th payroll cycles and Super Admin identities", () => {
    const finalized = new Set(["2026-11"]); // Nov cycle (ended Nov 26)
    const empFinalized = canActorRequestWithdrawal({
      actorUserId: empId,
      actorRoles: ["employee"],
      actorPermissions: ["requests:submit:self"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      startDate: "2026-11-20",
      endDate: "2026-11-20",
      finalizedCycleKeys: finalized,
    });
    expect(empFinalized.allowed).toBe(false);

    const hrFinalized = canActorReviewWithdrawal({
      actorUserId: hrId,
      actorRoles: ["hr"],
      actorPermissions: ["requests:approve:hr"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      withdrawalStatus: "pending_hr_review",
      startDate: "2026-11-20",
      endDate: "2026-11-20",
      finalizedCycleKeys: finalized,
    });
    expect(hrFinalized.allowed).toBe(false);

    const saNeedsConfirm = evaluateDirectAdminWithdrawal({
      actorUserId: superAdminId,
      actorRoles: ["super_admin"],
      actorPermissions: ["requests:approve:hr"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      startDate: "2026-11-20",
      endDate: "2026-11-20",
      reason: "Payroll audit adjustment approved",
      finalizedCycleKeys: finalized,
      finalizedOverrideApproved: false,
    });
    expect(saNeedsConfirm.ok).toBe(false);

    const saConfirmed = evaluateDirectAdminWithdrawal({
      actorUserId: superAdminId,
      actorRoles: ["super_admin"],
      actorPermissions: ["requests:approve:hr"],
      requestUserId: empId,
      requestStatus: "approved",
      requestType: "leave",
      startDate: "2026-11-20",
      endDate: "2026-11-20",
      reason: "Payroll audit adjustment approved",
      finalizedCycleKeys: finalized,
      finalizedOverrideApproved: true,
    });
    expect(saConfirmed.ok).toBe(true);

    // Non-Super-Admin cannot review or withdraw protected Super Admin accounts
    expect(
      canActorReviewWithdrawal({
        actorUserId: hrId,
        actorRoles: ["hr"],
        actorPermissions: ["requests:approve:hr"],
        requestUserId: superAdminId,
        requestStatus: "approved",
        requestType: "leave",
        withdrawalStatus: "pending_hr_review",
        startDate: "2026-12-05",
        endDate: "2026-12-05",
        targetIsProtectedSuperAdmin: true,
      }).allowed,
    ).toBe(false);
  });

  it("routes pending withdrawal reviews to the Withdrawal Reviews tab and reconciles attendance without deleting timestamps", () => {
    const authFalse = { canAct: false, isAssignedDirect: false, isEscalation: false, reason: null };
    expect(
      matchesRequestQueueTab({
        tab: "withdrawal_reviews",
        requestStatus: "approved",
        reportingAuth: authFalse,
        hrAuth: authFalse,
        withdrawalStatus: "pending_hr_review",
        canReviewWithdrawal: true,
      }),
    ).toBe(true);
    expect(
      matchesRequestQueueTab({
        tab: "completed",
        requestStatus: "approved",
        reportingAuth: authFalse,
        hrAuth: authFalse,
        withdrawalStatus: "pending_hr_review",
        canReviewWithdrawal: true,
      }),
    ).toBe(false);

    const leavePlan = planAttendanceReconciliationOnWithdrawal({
      requestType: "leave",
      durationType: "full_day",
      startDate: "2026-12-03",
      endDate: "2026-12-04",
      withdrawalReason: "Resumed onsite work",
      existingDays: [
        {
          id: "day-1",
          work_date: "2026-12-03",
          exception_type: "leave",
          check_in_at: "2026-12-03T04:00:00.000Z",
          check_out_at: null,
          work_mode: "wfo",
        },
      ],
    });
    expect(leavePlan[0]?.action).toBe("clear_leave_exception");
    expect(leavePlan[0]?.preservedCheckInAt).toBe("2026-12-03T04:00:00.000Z");

    const wfhPlan = planAttendanceReconciliationOnWithdrawal({
      requestType: "wfh",
      durationType: "full_day",
      startDate: "2026-12-03",
      endDate: "2026-12-03",
      withdrawalReason: "Switched to AV HUB office",
      existingDays: [
        {
          id: "day-2",
          work_date: "2026-12-03",
          exception_type: "none",
          check_in_at: "2026-12-03T04:05:00.000Z",
          check_out_at: null,
          work_mode: "wfh",
        },
      ],
    });
    expect(wfhPlan[0]?.action).toBe("preserve_existing");

    const scheduleAfter = resolveEffectiveDailySchedule(
      { shiftStart: "09:30", shiftEnd: "18:30" },
      [{ name: "Lunch", category: "lunch", startTime: "13:30", endTime: "14:30" }],
      [
        {
          request_type: "leave",
          status: "withdrawn",
          duration_type: "half_day",
          half_day_session: "first_half",
        },
      ],
    );
    expect(scheduleAfter.effectiveRequiredCheckIn).toBe("09:30");

    const conflictAfter = validateRequestSubmissionConflict({
      candidate: {
        requestType: "wfh",
        durationType: "half_day",
        halfDaySession: "first_half",
        startDate: "2026-12-04",
        endDate: "2026-12-04",
      },
      existingRequests: [
        {
          id: "req-1",
          request_type: "leave",
          status: "withdrawn",
          duration_type: "half_day",
          half_day_session: "first_half",
          start_date: "2026-12-04",
          end_date: "2026-12-04",
        },
      ],
    });
    expect(conflictAfter.ok).toBe(true);
  });
});

describe("Priority 1: Office Locations Hardening & AV HUB Geofence Verification", () => {
  it("flags large pin shifts (>250m), enforces strict pin accuracy (<=50m) & desktop block, and validates AV HUB 70m check-in", () => {
    expect(MAX_OFFICE_PIN_ACCURACY_METERS).toBe(50);
    expect(MIN_OFFICE_CHANGE_REASON_LENGTH).toBe(8);
    expect(classifyDeviceCategory("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32")).toBe(
      "desktop_windows",
    );

    const correctedShift = evaluateOfficePinShift(
      { latitude: 17.440396, longitude: 78.4287 },
      { latitude: 17.440396, longitude: 78.386981 },
    );
    expect(correctedShift.isLargeShift).toBe(true);
    expect(correctedShift.requiresConfirmation).toBe(true);
    expect(correctedShift.shiftMeters).toBeGreaterThan(4300);

    const correctedOffice = {
      id: "03c82365-1084-440a-8959-dc41a357fa04",
      name: "AV HUB",
      address: null,
      latitude: 17.440396,
      longitude: 78.386981,
      radius_meters: 70,
      is_active: true,
    };
    expect(isValidOfficeCoordinateConfig(correctedOffice)).toBe(true);

    const nowMs = Date.now();
    // Inside office (e.g. phone GPS ~5m away, 6m accuracy) -> Verified
    const verified = evaluateWfoGeofence(
      { latitude: 17.44042, longitude: 78.38701, accuracy: 6, timestamp: nowMs },
      [correctedOffice],
      nowMs,
    );
    expect(verified.location_status).toBe("verified");
    expect(verified.location_distance_m).toBeLessThan(70);

    // Genuinely out-of-range (~220m north) -> Rejected as outside_radius
    expect(() =>
      evaluateWfoGeofence(
        { latitude: 17.4424, longitude: 78.386981, accuracy: 8, timestamp: nowMs },
        [correctedOffice],
        nowMs,
      ),
    ).toThrow(/outside the office radius/i);
  });
});
