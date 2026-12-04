import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  buildPersonalizedAttachmentFilename,
  buildRecipientPlaceholderVariables,
  classifyCustomTemplateDocumentHealth,
  convertStaticDocxToPlaceholderTemplate,
  detectRemainingBlankFieldsInParagraphs,
  detectStaticOfferOrHardcodedFieldsInDocx,
  detectUnmappedBlankFieldsInDocx,
  evaluateCustomTemplateRecipientReadiness,
  extractDocxPlaceholders,
  inspectPdfTemplate,
  isEmployeeSpecificLetterTemplate,
  isRelievingStyleCustomTemplate,
  personalizeDocxBuffer,
  personalizeFillablePdf,
  redactConfidentialVariablesForLog,
  resolveEmailCenterAccessPolicy,
} from "../email-center/custom-templates";
import type {
  CustomEmailTemplateRecord,
  DocxFieldMappingRule,
  EmailCenterRecipientItem,
} from "../email-center/types";
import { DEFAULT_EMAIL_TEMPLATES } from "../recruitment/email-templates";
import { createHostingerSmtpTransport } from "../recruitment/email-transport.server";

/**
 * Realistic A4 WordprocessingML DOCX reproducing `TEMPLATE RELIEVING LETTER.docx`:
 * - Embedded header PNG, footer PNG, and authorized signature/stamp PNG
 * - A4 page geometry (<w:pgSz w:w="11906" w:h="16838"/>) & preserved margins
 * - Plain-text blank Date:, blank Dear salutation, association paragraph with role/dates,
 *   and blank "effective close of business on" relieving date
 * - Includes an extra paragraph containing words "Date" and "Dear" to verify no blind global replacement.
 */
function buildTemplateRelievingLetterDocx(options?: {
  withExplicitTokens?: boolean;
}): Uint8Array {
  const docXml = options?.withExplicitTokens
    ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Private &amp; Confidential</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Date: {{issue_date}}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/><w:u w:val="single"/></w:rPr><w:t>Subject: Experience Letter.</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Dear {{employee_name}},</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">This is to certify that you were associated with </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">{{legal_employer}}</w:t></w:r><w:r><w:t xml:space="preserve"> as an </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{designation}}</w:t></w:r><w:r><w:t xml:space="preserve"> from </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">{{joining_date}} to {{last_working_date}}</w:t></w:r><w:r><w:t>.</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">As you have completed your tenure with us and duly handed over all assigned responsibilities, we hereby relieve you from your duties effective close of business on </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{relieving_date}}</w:t></w:r><w:r><w:t>.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Note: Keep your Dear colleagues informed of any Future Date adjustments separately.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Yours truly,</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`
    : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Private &amp; Confidential</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Date: </w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/><w:u w:val="single"/></w:rPr><w:t>Subject: Experience Letter.</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Dear </w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">This is to certify that you were associated with </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Learning Paths Technologies LLP</w:t></w:r><w:r><w:t xml:space="preserve"> as an </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>AI Data Annotation Analyst</w:t></w:r><w:r><w:t xml:space="preserve"> from  to .</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">As you have completed your tenure with us and duly handed over all assigned responsibilities, we hereby relieve you from your duties effective close of business on </w:t></w:r></w:p>
    <w:p><w:r><w:t>Note: Keep your Dear colleagues informed of any Future Date adjustments separately.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Yours truly,</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "word/document.xml": strToU8(docXml),
    "word/header1.xml": strToU8(
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:drawing>HeaderBanner</w:drawing></w:r></w:p></w:hdr>',
    ),
    "word/footer1.xml": strToU8(
      '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:drawing>FooterBanner</w:drawing></w:r></w:p></w:ftr>',
    ),
    "word/media/header_banner.png": new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
    "word/media/footer_banner.png": new Uint8Array([137, 80, 78, 71, 4, 5, 6]),
    "word/media/signature_stamp.png": new Uint8Array([137, 80, 78, 71, 7, 8, 9]),
  };
  return zipSync(entries);
}

function makeEmployee(
  overrides: Partial<EmailCenterRecipientItem> = {},
): EmailCenterRecipientItem {
  return {
    recordId: "rec-saheel",
    profileId: "prof-saheel",
    employeeCode: "TAS-0018",
    historicalRecordId: "TAS-REC-0018",
    fullName: "Saheel Yadav",
    designation: "Gen AI Intern",
    departmentId: "dept-eng",
    departmentName: "Engineering",
    employmentCategory: "intern",
    workType: "engineering",
    employmentStatus: "inactive",
    isFormer: true,
    isHistoricalOnly: false,
    joiningDate: "2026-06-29",
    lastWorkingDate: "2026-10-30",
    relievingEffectiveDate: "2026-10-30",
    legalEmployer: "Learning Paths Technologies LLP",
    workEmail: "saheel@theaischool.co",
    personalEmail: "saheel.yadav@gmail.com",
    workEmailAvailable: true,
    personalEmailAvailable: true,
    relievingCase: {
      id: "rc-saheel",
      status: "approved",
      designation: "Gen AI Intern",
      legalEmployer: "Learning Paths Technologies LLP",
      joiningDate: "2026-06-29",
      lastWorkingDay: "2026-10-30",
      relievingEffectiveDate: "2026-10-30",
      letterIssueDate: "2026-11-27",
      contributedProjects: "LLM Platform Engineering",
      performanceStatement: "commendable",
      signatoryName: "K. Spandana",
      signatoryTitle: "HR - Director",
      signatoryDesignation: "Director",
      companyContact: "+91 92468 18843",
      companyAddress: "T-hub 2.0, Knowledge City, Hyderabad, Telangana",
      projectClearance: true,
      assetClearance: true,
      checklistHandover: true,
      letterPdfPath: null,
      emailStatus: "not_sent",
      emailSentAt: null,
    },
    ...overrides,
  };
}

function makeCustomRelievingTemplate(
  overrides: Partial<CustomEmailTemplateRecord> = {},
): CustomEmailTemplateRecord {
  return {
    id: "tpl-rel-1",
    name: "Relieving & Experience Letter",
    description: "Official relieving custom DOCX template",
    purposeCategory: "hr_notice",
    subjectTemplate: "Relieving & Experience Letter — {{employee_name}}",
    bodyHtmlTemplate:
      "<p>Dear {{employee_name}},</p><p>Please find attached your Experience Letter.</p>",
    bodyTextTemplate: "Dear {{employee_name}}, Please find attached your Experience Letter.",
    attachmentPath: "tpl-rel-1/v1/TEMPLATE_RELIEVING_LETTER.docx",
    attachmentFilename: "TEMPLATE_RELIEVING_LETTER.docx",
    attachmentFormat: "docx",
    attachmentMime:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    attachmentSizeBytes: 4096,
    attachmentSha256: "sha-demo",
    pdfMode: null,
    documentMode: "personalized",
    fieldMappings: [],
    requiresRelievingApproval: true,
    detectedPlaceholders: [
      "employee_name",
      "issue_date",
      "designation",
      "joining_date",
      "last_working_date",
      "relieving_date",
    ],
    recipientType: "former_employees",
    defaultEmailMode: "personal",
    senderDisplay: "The AI School HR <hr@theaischool.co>",
    status: "approved",
    requiresElevatedApproval: false,
    version: 1,
    createdBy: "hr-1",
    updatedBy: "hr-1",
    approvedBy: "hr-1",
    approvedAt: "2026-11-27T08:00:00Z",
    createdAt: "2026-11-27T08:00:00Z",
    updatedAt: "2026-11-27T08:00:00Z",
    ...overrides,
  };
}

describe("Custom DOCX Relieving Personalization, Validation, Filename & SMTP MIME", () => {
  it("detects blank Date:, Dear, from/to dates & relieving date slots without modifying unrelated lines", () => {
    const rawDocx = buildTemplateRelievingLetterDocx();
    const snapshotBefore = Buffer.from(rawDocx);

    const detected = detectUnmappedBlankFieldsInDocx(rawDocx);
    expect(detected.isLikelyRelievingTemplate).toBe(true);
    expect(detected.hasUnmappedBlanks).toBe(true);
    expect(detected.blankLabels).toContain('Blank "Date:" field');
    expect(detected.blankLabels).toContain('Blank "Dear" salutation');
    expect(detected.blankLabels).toContain('Blank "from" Joining Date');
    expect(detected.blankLabels).toContain('Blank "to" Last Working Date');
    expect(detected.blankLabels).toContain(
      'Blank "effective close of business on" Relieving Date',
    );

    const emp = makeEmployee();
    const vars = buildRecipientPlaceholderVariables(emp, { isRelievingTemplate: true });
    expect(vars["issue_date"]).toBe("27 Nov 2026");
    expect(vars["joining_date"]).toBe("29 Jun 2026");
    expect(vars["last_working_date"]).toBe("30 Oct 2026");
    expect(vars["relieving_date"]).toBe("30 Oct 2026");

    const res = personalizeDocxBuffer(rawDocx, vars, {
      fieldMappings: detected.suggestedMappings,
    });
    expect(res.isVerifiedClean).toBe(true);
    expect(res.missingPlaceholders).toEqual([]);
    expect(res.unresolvedPlaceholders).toEqual([]);
    expect(res.remainingBlankFields).toEqual([]);

    const outZip = unzipSync(res.buffer);
    const outDocXml = strFromU8(outZip["word/document.xml"]!);

    // Populated fields verified
    expect(outDocXml).toContain("Date: 27 Nov 2026");
    expect(outDocXml).toContain("Dear Saheel Yadav,");
    expect(outDocXml).toContain("Gen AI Intern");
    expect(outDocXml).toContain("29 Jun 2026 to 30 Oct 2026");
    expect(outDocXml).toContain("effective close of business on 30 Oct 2026.");
    expect(outDocXml).toContain("Learning Paths Technologies LLP");

    // Unrelated occurrences of "Dear" and "Date" remained untouched!
    expect(outDocXml).toContain(
      "Note: Keep your Dear colleagues informed of any Future Date adjustments separately.",
    );

    // Media, header, footer, signature PNGs & A4 geometry preserved cleanly
    expect(outZip["word/media/header_banner.png"]).toBeDefined();
    expect(outZip["word/media/footer_banner.png"]).toBeDefined();
    expect(outZip["word/media/signature_stamp.png"]).toBeDefined();
    expect(outDocXml).toContain('<w:pgSz w:w="11906" w:h="16838"/>');
    expect(strFromU8(outZip["word/header1.xml"]!)).toContain("HeaderBanner");
    expect(strFromU8(outZip["word/footer1.xml"]!)).toContain("FooterBanner");

    // Bold run formatting preserved
    expect(outDocXml).toContain("<w:rPr><w:b/></w:rPr>");

    // Original buffer remained 100% immutable
    expect(Buffer.from(rawDocx).equals(snapshotBefore)).toBe(true);
  });

  it("formats dynamic attachment filenames cleanly and blocks path traversal / bad extensions", () => {
    expect(
      buildPersonalizedAttachmentFilename({
        employeeFullName: "Saheel Yadav",
        templateDisplayName: "Relieving & Experience Letter",
        format: "docx",
        documentMode: "personalized",
        staticOriginalFilename: "TEMPLATE_RELIEVING_LETTER.docx",
      }),
    ).toBe("Saheel Yadav - Relieving & Experience Letter.docx");

    expect(
      buildPersonalizedAttachmentFilename({
        employeeFullName: "Nikitha",
        templateDisplayName: "Experience Letter",
        format: "docx",
        documentMode: "personalized",
      }),
    ).toBe("Nikitha - Experience Letter.docx");

    expect(
      buildPersonalizedAttachmentFilename({
        employeeFullName: "../bad/..\\Saheel:Yadav*?",
        templateDisplayName: "Relieving & Experience Letter",
        format: "pdf",
        documentMode: "personalized",
      }),
    ).toBe("bad SaheelYadav - Relieving & Experience Letter.pdf");

    // Static non-relieving template preserves original filename when requested
    expect(
      buildPersonalizedAttachmentFilename({
        employeeFullName: "Saheel Yadav",
        templateDisplayName: "Holiday Calendar",
        format: "pdf",
        documentMode: "static",
        staticOriginalFilename: "2026_Holiday_Calendar.pdf",
      }),
    ).toBe("2026_Holiday_Calendar.pdf");
  });

  it("enforces separate bulk DOCX buffers per recipient with zero cross-recipient data leakage", () => {
    const rawDocx = buildTemplateRelievingLetterDocx();
    const { suggestedMappings } = detectUnmappedBlankFieldsInDocx(rawDocx);

    const empA = makeEmployee({
      recordId: "rec-a",
      fullName: "Saheel Yadav",
      designation: "AI Platform Engineer",
      relievingCase: {
        ...makeEmployee().relievingCase!,
        designation: "AI Platform Engineer",
        joiningDate: "2026-06-29",
        lastWorkingDay: "2026-10-30",
        relievingEffectiveDate: "2026-10-30",
        letterIssueDate: "2026-11-27",
      },
    });
    const empB = makeEmployee({
      recordId: "rec-b",
      fullName: "Nikitha",
      designation: "Gen AI Intern",
      relievingCase: {
        ...makeEmployee().relievingCase!,
        id: "rc-b",
        designation: "Gen AI Intern",
        joiningDate: "2026-01-15",
        lastWorkingDay: "2026-09-30",
        relievingEffectiveDate: "2026-09-30",
        letterIssueDate: "2026-10-05",
      },
    });

    const outA = personalizeDocxBuffer(
      rawDocx,
      buildRecipientPlaceholderVariables(empA, { isRelievingTemplate: true }),
      { fieldMappings: suggestedMappings },
    );
    const outB = personalizeDocxBuffer(
      rawDocx,
      buildRecipientPlaceholderVariables(empB, { isRelievingTemplate: true }),
      { fieldMappings: suggestedMappings },
    );

    const xmlA = strFromU8(unzipSync(outA.buffer)["word/document.xml"]!);
    const xmlB = strFromU8(unzipSync(outB.buffer)["word/document.xml"]!);

    expect(xmlA).toContain("Dear Saheel Yadav,");
    expect(xmlA).toContain("AI Platform Engineer");
    expect(xmlA).toContain("29 Jun 2026 to 30 Oct 2026");
    expect(xmlA).not.toContain("Nikitha");
    expect(xmlA).not.toContain("15 Jan 2026");

    expect(xmlB).toContain("Dear Nikitha,");
    expect(xmlB).toContain("Gen AI Intern");
    expect(xmlB).toContain("15 Jan 2026 to 30 Sep 2026");
    expect(xmlB).not.toContain("Saheel Yadav");
    expect(xmlB).not.toContain("AI Platform Engineer");
  });

  it("blocks relieving sends when dates are missing, case is unapproved, or static mode is chosen", () => {
    const template = makeCustomRelievingTemplate();

    const missingDatesEmp = makeEmployee({
      joiningDate: null,
      lastWorkingDate: null,
      relievingEffectiveDate: null,
      relievingCase: {
        ...makeEmployee().relievingCase!,
        joiningDate: null,
        lastWorkingDay: null,
        relievingEffectiveDate: null,
      },
    });
    const missingRes = evaluateCustomTemplateRecipientReadiness({
      template,
      recipient: missingDatesEmp,
      defaultEmailMode: "personal",
    });
    expect(missingRes.ready).toBe(false);
    expect(missingRes.validationStatus).toBe("missing_information");
    expect(missingRes.missingPlaceholders).toContain("joining_date");
    expect(missingRes.missingPlaceholders).toContain("last_working_date");

    const pendingEmp = makeEmployee({
      relievingCase: { ...makeEmployee().relievingCase!, status: "pending_approval" },
    });
    const pendingRes = evaluateCustomTemplateRecipientReadiness({
      template,
      recipient: pendingEmp,
      defaultEmailMode: "personal",
    });
    expect(pendingRes.ready).toBe(false);
    expect(pendingRes.validationStatus).toBe("approval_pending");

    const staticRelievingTpl = makeCustomRelievingTemplate({ documentMode: "static" });
    const staticRes = evaluateCustomTemplateRecipientReadiness({
      template: staticRelievingTpl,
      recipient: makeEmployee(),
      defaultEmailMode: "personal",
    });
    expect(staticRes.ready).toBe(false);
    expect(staticRes.validationStatus).toBe("invalid_template");

    // Partial batch: valid ready employee still passes while missing/pending ones are blocked
    const readyRes = evaluateCustomTemplateRecipientReadiness({
      template,
      recipient: makeEmployee(),
      defaultEmailMode: "personal",
    });
    expect(readyRes.ready).toBe(true);
    expect(readyRes.validationStatus).toBe("ready");
    expect(readyRes.resolvedFilename).toBe("Saheel Yadav - Relieving & Experience Letter.docx");
  });

  it("blocks blank/unresolved placeholder detection before SMTP dispatch and verifies SMTP MIME payload", async () => {
    const rawWithTokens = buildTemplateRelievingLetterDocx({ withExplicitTokens: true });
    const incompleteDoc = personalizeDocxBuffer(rawWithTokens, {
      issue_date: "",
      employee_name: "Nikitha",
      legal_employer: "Learning Paths Technologies LLP",
      designation: "Gen AI Intern",
      joining_date: "29 Jun 2026",
      last_working_date: "",
      relieving_date: "",
    });
    expect(incompleteDoc.isVerifiedClean).toBe(false);
    expect(incompleteDoc.missingPlaceholders).toEqual([
      "issue_date",
      "last_working_date",
      "relieving_date",
    ]);
    expect(detectRemainingBlankFieldsInParagraphs(incompleteDoc.previewParagraphs)).toEqual([]);

    // Valid MIME attachment verification using mock transporter (no real email sent)
    const rawDocx = buildTemplateRelievingLetterDocx();
    const { suggestedMappings } = detectUnmappedBlankFieldsInDocx(rawDocx);
    const emp = makeEmployee();
    const personalized = personalizeDocxBuffer(
      rawDocx,
      buildRecipientPlaceholderVariables(emp, { isRelievingTemplate: true }),
      { fieldMappings: suggestedMappings },
    );
    expect(personalized.isVerifiedClean).toBe(true);

    const filename = buildPersonalizedAttachmentFilename({
      employeeFullName: emp.fullName,
      templateDisplayName: "Relieving & Experience Letter",
      format: "docx",
      documentMode: "personalized",
    });

    let capturedMailOptions: any = null;
    const transport = createHostingerSmtpTransport({
      allowInTests: true,
      env: {
        SMTP_HOST: "smtp.hostinger.com",
        SMTP_PORT: "465",
        SMTP_SECURE: "true",
        SMTP_USER: "hr@theaischool.co",
        SMTP_PASS: "mock-test-only",
        EMAIL_FROM: "hr@theaischool.co",
      },
      transporterFactory: () => ({
        async sendMail(mailOptions) {
          capturedMailOptions = mailOptions;
          return {
            messageId: "<test-docx-msg@theaischool.co>",
            response: "250 2.0.0 Ok: queued",
            accepted: [String(mailOptions.to)],
            rejected: [],
          };
        },
      }),
    });

    const smtpRes = await transport.send({
      to: emp.personalEmail!,
      subject: `Relieving & Experience Letter — ${emp.fullName}`,
      html: `<p>Dear ${emp.fullName}, please find attached your relieving letter.</p>`,
      text: `Dear ${emp.fullName}, please find attached your relieving letter.`,
      idempotencyKey: "test-rel-mime-1",
      attachments: [
        {
          filename,
          content: Buffer.from(personalized.buffer),
          contentType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          contentDisposition: "attachment",
        },
      ],
    });

    expect(smtpRes.ok).toBe(true);
    expect(smtpRes.status).toBe("accepted_by_smtp");
    expect(capturedMailOptions.attachments).toHaveLength(1);
    expect(capturedMailOptions.attachments[0].filename).toBe(
      "Saheel Yadav - Relieving & Experience Letter.docx",
    );
    expect(capturedMailOptions.attachments[0].contentDisposition).toBe("attachment");
    expect(capturedMailOptions.attachments[0].contentType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );

    const sentZip = unzipSync(new Uint8Array(capturedMailOptions.attachments[0].content));
    const sentXml = strFromU8(sentZip["word/document.xml"]!);
    expect(sentXml).toContain("Dear Saheel Yadav,");
    expect(sentXml).toContain("Date: 27 Nov 2026");
    expect(sentXml).toContain("effective close of business on 30 Oct 2026.");
    expect(sentXml).not.toMatch(/\{\{[^}]+\}\}/);
  });

  it("preserves existing 16 standard HR templates & relieving template detection helper", () => {
    expect(DEFAULT_EMAIL_TEMPLATES.length).toBe(16);
    expect(
      isRelievingStyleCustomTemplate({
        templateName: "Annual Holiday Calendar",
        attachmentFilename: "holidays.pdf",
        purposeCategory: "general",
      }),
    ).toBe(false);
    expect(
      isRelievingStyleCustomTemplate({
        templateName: "relieving letter",
        attachmentFilename: "TEMPLATE_RELIEVING_LETTER.docx",
      }),
    ).toBe(true);
    const migSql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        "supabase/migrations/20261127170000_custom_templates_document_mode_and_field_mappings.sql",
      ),
      "utf8",
    );
    expect(migSql).toContain("document_mode");
    expect(migSql).toContain("field_mappings");
    expect(migSql).toContain("requires_relieving_approval");

    const guardMigSql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        "supabase/migrations/20261204120000_custom_templates_document_placeholders_and_pii_guards.sql",
      ),
      "utf8",
    );
    expect(guardMigSql).toContain("document_placeholders");
    expect(guardMigSql).toContain("forbidden_source_literals");
  });
});

function buildSyntheticStaticOfferDocx(): Uint8Array {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>OFFER OF INTERNSHIP — DEEPANNOTATE</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Date: 21 May 2026</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Dear A Shreya Reddy,</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">We are pleased to offer you the position of AI Data Annotation Analyst – Intern at Learning Paths Technologies LLP.</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Joining Date</w:t></w:p></w:tc><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>21 May 2026</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:t>Stipend</w:t></w:p></w:tc><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>₹10,000 per month</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:t>Authorized Signatory</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`;

  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "docProps/core.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><dc:title>Offer - A Shreya Reddy</dc:title><dc:creator>A Shreya Reddy</dc:creator></cp:coreProperties>',
    ),
    "word/styles.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Normal"/></w:styles>',
    ),
    "word/document.xml": strToU8(docXml),
    "word/header1.xml": strToU8(
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:drawing>DeepAnnotateLetterhead</w:drawing></w:r></w:p></w:hdr>',
    ),
    "word/footer1.xml": strToU8(
      '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>The AI School • Hyderabad</w:t></w:r></w:p></w:ftr>',
    ),
    "word/media/letterhead.png": new Uint8Array([137, 80, 78, 71, 10, 20, 30]),
    "word/media/signature_stamp.png": new Uint8Array([137, 80, 78, 71, 40, 50, 60]),
  });
}

describe("Offer Letter & Custom DOCX Anti-Leakage, Static Conversion & Dispatch Safety (18 Cases)", () => {
  it("Cases 1–2: blocks zero-placeholder static DOCX even when email body has {{employee_name}}", () => {
    const staticDocx = buildSyntheticStaticOfferDocx();
    const inspected = extractDocxPlaceholders(staticDocx);
    expect(inspected.detectedPlaceholders).toEqual([]);
    expect(inspected.hardcodedDetection.hasLikelyHardcodedPii).toBe(true);

    const detectedTexts = inspected.hardcodedDetection.candidates.map((c) => c.detectedText);
    expect(detectedTexts).toContain("A Shreya Reddy");
    expect(detectedTexts).toContain("21 May 2026");
    expect(detectedTexts.some((t) => t.includes("10,000"))).toBe(true);
    expect(detectedTexts.some((t) => t.includes("AI Data Annotation Analyst"))).toBe(true);

    // Email body has {{employee_name}}, but documentPlaceholders is [] -> MUST block!
    const unsafeOfferTpl = makeCustomRelievingTemplate({
      id: "offer-v1",
      name: "DeepAnnotate Offer Letter Template",
      attachmentFilename: "DeepAnnotate_Offer_Letter_Template.docx",
      requiresRelievingApproval: false,
      documentMode: "personalized",
      detectedPlaceholders: ["employee_name", "employee_id", "designation"],
      documentPlaceholders: [],
      fieldMappings: [],
    });

    const health = classifyCustomTemplateDocumentHealth(unsafeOfferTpl);
    expect(health.status).toBe("requires_field_mapping");
    expect(health.isUnsafeLegacyStatic).toBe(true);
    expect(isEmployeeSpecificLetterTemplate({ templateName: unsafeOfferTpl.name })).toBe(true);

    const gnaneswar = makeEmployee({
      recordId: "rec-gnan",
      fullName: "Gnaneswar Chatla",
      employeeCode: "TAS-023",
      designation: "AI Data Annotation Analyst",
      joiningDate: "2026-12-05",
      relievingCase: null,
    });
    const evalRes = evaluateCustomTemplateRecipientReadiness({
      template: unsafeOfferTpl,
      recipient: gnaneswar,
      defaultEmailMode: "personal",
    });
    expect(evalRes.ready).toBe(false);
    expect(evalRes.validationStatus).toBe("invalid_template");

    // Static mode is also strictly blocked for employee-specific offer letters
    const staticAttempt = evaluateCustomTemplateRecipientReadiness({
      template: { ...unsafeOfferTpl, documentMode: "static" },
      recipient: gnaneswar,
      defaultEmailMode: "personal",
    });
    expect(staticAttempt.ready).toBe(false);
    expect(staticAttempt.validationStatus).toBe("invalid_template");
  });

  it("Cases 3–5 & 16: explicitly converts static DOCX to v2 preserving design, personalizes per recipient with unique SHA-256", async () => {
    const rawStatic = buildSyntheticStaticOfferDocx();
    const rawZipBefore = unzipSync(rawStatic);
    const { candidates } = detectStaticOfferOrHardcodedFieldsInDocx(rawStatic);

    const mappings: DocxFieldMappingRule[] = candidates.map((c) => ({
      id: `m-${c.id}`,
      placeholder: c.suggestedPlaceholder,
      label: c.detectedText,
      paragraphIndex: c.paragraphIndex,
      anchorSnippet: c.detectedText,
      sourceLiteral: c.detectedText,
      strategy: "exact_text_in_paragraph",
      enabled: true,
    }));

    const convertedV2 = convertStaticDocxToPlaceholderTemplate(rawStatic, mappings);
    expect(convertedV2.insertedPlaceholders).toContain("employee_name");
    expect(convertedV2.insertedPlaceholders).toContain("letter_date");
    expect(convertedV2.insertedPlaceholders).toContain("joining_date");
    expect(convertedV2.insertedPlaceholders).toContain("designation");
    expect(convertedV2.insertedPlaceholders).toContain("stipend");
    expect(convertedV2.forbiddenSourceLiterals).toEqual(["A Shreya Reddy"]);

    // Branding media, styles, header, footer preserved identically; docProps scrubbed of Shreya
    const v2Zip = unzipSync(convertedV2.buffer);
    expect(Buffer.from(v2Zip["word/media/letterhead.png"]!).equals(Buffer.from(rawZipBefore["word/media/letterhead.png"]!))).toBe(true);
    expect(Buffer.from(v2Zip["word/media/signature_stamp.png"]!).equals(Buffer.from(rawZipBefore["word/media/signature_stamp.png"]!))).toBe(true);
    expect(Buffer.from(v2Zip["word/styles.xml"]!).equals(Buffer.from(rawZipBefore["word/styles.xml"]!))).toBe(true);
    expect(strFromU8(v2Zip["docProps/core.xml"]!)).not.toContain("A Shreya Reddy");

    const gnaneswar = makeEmployee({
      recordId: "rec-gnan",
      fullName: "Gnaneswar Chatla",
      employeeCode: "TAS-023",
      designation: "AI Data Annotation Analyst",
      joiningDate: null,
      relievingCase: null,
    });
    const priya = makeEmployee({
      recordId: "rec-priya",
      fullName: "Priya Sharma",
      employeeCode: "TAS-045",
      designation: "Junior AI Engineer",
      joiningDate: "2026-12-10",
      personalEmail: "priya.sharma@gmail.com",
      relievingCase: null,
    });

    const gnanVars = buildRecipientPlaceholderVariables(gnaneswar, {
      fieldOverrides: {
        letter_date: "2026-12-04",
        joining_date: "2026-12-08",
        stipend: "₹12,000 per month",
      },
    });
    const priyaVars = buildRecipientPlaceholderVariables(priya, {
      fieldOverrides: {
        letter_date: "2026-12-04",
        stipend: "₹18,000 per month",
      },
    });

    const gnanOut = personalizeDocxBuffer(convertedV2.buffer, gnanVars, {
      forbiddenSourceLiterals: convertedV2.forbiddenSourceLiterals,
      expectedEmployeeName: gnaneswar.fullName,
      otherRecipientNames: [priya.fullName],
    });
    const priyaOut = personalizeDocxBuffer(convertedV2.buffer, priyaVars, {
      forbiddenSourceLiterals: convertedV2.forbiddenSourceLiterals,
      expectedEmployeeName: priya.fullName,
      otherRecipientNames: [gnaneswar.fullName],
    });

    expect(gnanOut.isVerifiedClean).toBe(true);
    expect(priyaOut.isVerifiedClean).toBe(true);
    expect(gnanOut.noReplacementsApplied).toBe(false);
    expect(gnanOut.leakedLiterals).toEqual([]);

    const gnanSha = crypto.createHash("sha256").update(gnanOut.buffer).digest("hex");
    const priyaSha = crypto.createHash("sha256").update(priyaOut.buffer).digest("hex");
    expect(gnanSha).not.toBe(priyaSha);

    const gnanXml = strFromU8(unzipSync(gnanOut.buffer)["word/document.xml"]!);
    const priyaXml = strFromU8(unzipSync(priyaOut.buffer)["word/document.xml"]!);

    expect(gnanXml).toContain("Dear Gnaneswar Chatla,");
    expect(gnanXml).toContain("8 Dec 2026");
    expect(gnanXml).toContain("₹12,000 per month");
    expect(gnanXml).not.toContain("A Shreya Reddy");
    expect(gnanXml).not.toContain("Priya Sharma");

    expect(priyaXml).toContain("Dear Priya Sharma,");
    expect(priyaXml).toContain("10 Dec 2026");
    expect(priyaXml).toContain("₹18,000 per month");
    expect(priyaXml).not.toContain("A Shreya Reddy");
    expect(priyaXml).not.toContain("Gnaneswar Chatla");

    // Verify outgoing SMTP MIME attachment matches preview bytes identically
    let sentAttachmentBytes: Buffer | null = null;
    let sentFilename = "";
    const transport = createHostingerSmtpTransport({
      allowInTests: true,
      env: {
        SMTP_HOST: "smtp.hostinger.com",
        SMTP_PORT: "465",
        SMTP_SECURE: "true",
        SMTP_USER: "hr@theaischool.co",
        SMTP_PASS: "mock-test",
        EMAIL_FROM: "hr@theaischool.co",
      },
      transporterFactory: () => ({
        async sendMail(mailOptions) {
          sentAttachmentBytes = mailOptions.attachments?.[0]?.content as Buffer;
          sentFilename = String(mailOptions.attachments?.[0]?.filename ?? "");
          return {
            messageId: "<offer-test@theaischool.co>",
            response: "250 Ok",
            accepted: [String(mailOptions.to)],
            rejected: [],
          };
        },
      }),
    });

    const expectedFilename = buildPersonalizedAttachmentFilename({
      employeeFullName: gnaneswar.fullName,
      templateDisplayName: "DeepAnnotate Offer Letter Template",
      format: "docx",
      documentMode: "personalized",
    });
    await transport.send({
      to: gnaneswar.personalEmail!,
      subject: `Offer Letter — ${gnaneswar.fullName}`,
      html: `<p>Dear ${gnaneswar.fullName}</p>`,
      text: `Dear ${gnaneswar.fullName}`,
      idempotencyKey: "offer-preview-match-1",
      attachments: [
        {
          filename: expectedFilename,
          content: Buffer.from(gnanOut.buffer),
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          contentDisposition: "attachment",
        },
      ],
    });
    expect(sentFilename).toBe("Gnaneswar Chatla - DeepAnnotate Offer Letter Template.docx");
    expect(sentAttachmentBytes).not.toBeNull();
    expect(
      crypto.createHash("sha256").update(sentAttachmentBytes!).digest("hex"),
    ).toBe(gnanSha);
  });

  it("Cases 6–8: supports split XML runs, headers/footers/tables, and Word MERGEFIELD tokens", () => {
    const richDocx = zipSync({
      "[Content_Types].xml": strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      ),
      "word/document.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/><w:color w:val="B91C1C"/></w:rPr><w:t>Dear {{emp</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>loyee_name}},</w:t></w:r></w:p>
    <w:p><w:fldSimple w:instr=" MERGEFIELD designation \* MERGEFORMAT "><w:r><w:t>Role</w:t></w:r></w:fldSimple></w:p>
    <w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> MERGEFIELD stipend </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>Placeholder</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:t>Location: {{work_location}}</w:t></w:p></w:tc></w:tr></w:tbl>
  </w:body>
</w:document>`),
      "word/header1.xml": strToU8(
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:t>Ref: {{employee_id}}</w:t></w:p></w:hdr>',
      ),
      "word/footer1.xml": strToU8(
        '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:t>Dept: {{department}}</w:t></w:p></w:ftr>',
      ),
    });

    const inspected = extractDocxPlaceholders(richDocx);
    expect(inspected.detectedPlaceholders).toEqual(
      expect.arrayContaining([
        "employee_name",
        "designation",
        "stipend",
        "work_location",
        "employee_id",
        "department",
      ]),
    );

    const out = personalizeDocxBuffer(richDocx, {
      employee_name: "Gnaneswar Chatla",
      designation: "AI Data Annotation Analyst",
      stipend: "₹12,000 per month",
      work_location: "AV HUB, Hyderabad",
      employee_id: "TAS-023",
      department: "Annotation",
    });
    expect(out.isVerifiedClean).toBe(true);
    const outZip = unzipSync(out.buffer);
    const outDoc = strFromU8(outZip["word/document.xml"]!);
    expect(out.previewParagraphs).toContain("Dear Gnaneswar Chatla,");
    expect(outDoc).toContain("<w:t>Dear Gnaneswar Chatla</w:t>");
    expect(outDoc).toContain('<w:color w:val="B91C1C"/>');
    expect(outDoc).toContain("AI Data Annotation Analyst");
    expect(outDoc).toContain("₹12,000 per month");
    expect(outDoc).toContain("Location: AV HUB, Hyderabad");
    expect(strFromU8(outZip["word/header1.xml"]!)).toContain("Ref: TAS-023");
    expect(strFromU8(outZip["word/footer1.xml"]!)).toContain("Dept: Annotation");
  });

  it("Cases 9–15: enforces missing compensation/joining date blocks, zero-replacement guard, PII leak guard & confidential redaction", () => {
    const v2OfferTpl = makeCustomRelievingTemplate({
      id: "offer-v2",
      name: "DeepAnnotate Offer Letter Template",
      attachmentFilename: "DeepAnnotate_Offer_Letter_Template.docx",
      requiresRelievingApproval: false,
      documentMode: "personalized",
      detectedPlaceholders: ["employee_name", "letter_date", "joining_date", "designation", "stipend"],
      documentPlaceholders: ["employee_name", "letter_date", "joining_date", "designation", "stipend"],
      forbiddenSourceLiterals: ["A Shreya Reddy"],
      fieldMappings: [],
    });

    const missingJoiningAndStipendEmp = makeEmployee({
      recordId: "rec-gnan",
      fullName: "Gnaneswar Chatla",
      joiningDate: null,
      relievingCase: null,
    });

    // Never guesses compensation or missing joining_date
    const noVars = buildRecipientPlaceholderVariables(missingJoiningAndStipendEmp);
    expect(noVars["stipend"]).toBe("");
    expect(noVars["salary_ctc"]).toBe("");
    expect(noVars["joining_date"]).toBe("");

    const missingEval = evaluateCustomTemplateRecipientReadiness({
      template: v2OfferTpl,
      recipient: missingJoiningAndStipendEmp,
      defaultEmailMode: "personal",
    });
    expect(missingEval.ready).toBe(false);
    expect(missingEval.validationStatus).toBe("missing_information");
    expect(missingEval.missingPlaceholders).toContain("joining_date");
    expect(missingEval.missingPlaceholders).toContain("stipend");

    // Partial batch isolation: verified recipient passes while incomplete recipient stays blocked
    const completeEmp = makeEmployee({
      recordId: "rec-ready",
      fullName: "Priya Sharma",
      joiningDate: "2026-12-10",
      relievingCase: null,
    });
    const readyEval = evaluateCustomTemplateRecipientReadiness({
      template: v2OfferTpl,
      recipient: completeEmp,
      defaultEmailMode: "personal",
      fieldOverrides: { stipend: "₹15,000 per month" },
    });
    expect(readyEval.ready).toBe(true);

    // Zero-replacement guard in personalized mode
    const staticDoc = buildSyntheticStaticOfferDocx();
    const zeroRep = personalizeDocxBuffer(staticDoc, { employee_name: "Gnaneswar Chatla" }, {
      requirePersonalization: true,
    });
    expect(zeroRep.noReplacementsApplied).toBe(true);
    expect(zeroRep.isVerifiedClean).toBe(false);

    // Unresolved unknown token guard
    const unknownTokDoc = zipSync({
      "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types/>'),
      "word/document.xml": strToU8(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:t>{{employee_name}} - {{unknown_token}}</w:t></w:p></w:body></w:document>',
      ),
    });
    const unresolvedOut = personalizeDocxBuffer(unknownTokDoc, { employee_name: "Gnaneswar Chatla" });
    expect(unresolvedOut.unresolvedPlaceholders).toContain("unknown_token");
    expect(unresolvedOut.isVerifiedClean).toBe(false);

    // Cross-recipient & forbidden source PII leakage block
    const leakedDoc = zipSync({
      "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types/>'),
      "word/document.xml": strToU8(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:t>Dear {{employee_name}}, previous holder A Shreya Reddy details leaked.</w:t></w:p></w:body></w:document>',
      ),
    });
    const leakOut = personalizeDocxBuffer(
      leakedDoc,
      { employee_name: "Gnaneswar Chatla" },
      {
        forbiddenSourceLiterals: ["A Shreya Reddy"],
        expectedEmployeeName: "Gnaneswar Chatla",
      },
    );
    expect(leakOut.leakedLiterals).toContain("A Shreya Reddy");
    expect(leakOut.isVerifiedClean).toBe(false);

    // Confidential log redaction masks stipend and salary_ctc
    const redacted = redactConfidentialVariablesForLog({
      employee_name: "Gnaneswar Chatla",
      stipend: "₹12,000 per month",
      salary_ctc: "₹6,00,000",
    });
    expect(redacted["employee_name"]).toBe("Gnaneswar Chatla");
    expect(redacted["stipend"]).toBe("[REDACTED]");
    expect(redacted["salary_ctc"]).toBe("[REDACTED]");

    // Identical-hash & two-phase pre-send validation guard present in processBulkDispatchChunk
    const bulkSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/email-center-bulk.functions.ts"),
      "utf8",
    );
    expect(bulkSrc).toContain("chunkPersonalizedHashes");
    expect(bulkSrc).toContain("distinctRecipients.size > 1");
    expect(bulkSrc).toContain("existingBatchHashes");
    expect(bulkSrc).toContain("redactConfidentialVariablesForLog");
  });

  it("Cases 17–18: blocks static non-fillable PDFs for offer letters, supports fillable PDFs & enforces RBAC", async () => {
    const staticPdfDoc = await PDFDocument.create();
    staticPdfDoc.addPage([400, 400]).drawText("Offer Letter A Shreya Reddy", { x: 20, y: 350, size: 12 });
    const staticPdfBytes = await staticPdfDoc.save();
    const staticInspect = await inspectPdfTemplate(staticPdfBytes);
    expect(staticInspect.mode).toBe("static");

    const offerStaticPdfHealth = classifyCustomTemplateDocumentHealth({
      name: "Offer Letter PDF",
      description: "Offer letter",
      purposeCategory: "hr_notice",
      attachmentFormat: "pdf",
      attachmentFilename: "offer.pdf",
      documentMode: "static",
      pdfMode: "static",
      fieldMappings: [],
      requiresRelievingApproval: false,
      detectedPlaceholders: [],
      documentPlaceholders: [],
    });
    expect(offerStaticPdfHealth.status).toBe("blocked");

    const fillPdfDoc = await PDFDocument.create();
    const page = fillPdfDoc.addPage([400, 400]);
    const form = fillPdfDoc.getForm();
    form.createTextField("employee_name").addToPage(page, { x: 20, y: 320, width: 200, height: 24 });
    form.createTextField("stipend").addToPage(page, { x: 20, y: 280, width: 200, height: 24 });
    const fillBytes = await fillPdfDoc.save();
    const fillInspect = await inspectPdfTemplate(fillBytes);
    expect(fillInspect.mode).toBe("fillable");
    expect(fillInspect.detectedPlaceholders).toEqual(["employee_name", "stipend"]);

    const filledMissing = await personalizeFillablePdf(fillBytes, { employee_name: "Gnaneswar Chatla", stipend: "" });
    expect(filledMissing.missingPlaceholders).toEqual(["stipend"]);

    const hr = resolveEmailCenterAccessPolicy("hr", ["emails:read:all", "emails:manage:all", "emails:send:all"]);
    const employee = resolveEmailCenterAccessPolicy("employee", []);
    const founder = resolveEmailCenterAccessPolicy("founder", ["emails:read:all"]);
    expect(hr.canManageCustomTemplates).toBe(true);
    expect(employee.canReadEmailCenter).toBe(false);
    expect(founder.canManageCustomTemplates).toBe(false);
    expect(founder.isReadOnly).toBe(true);
  });
});
