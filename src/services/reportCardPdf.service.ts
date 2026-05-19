// Server-side PDF rendering for student report cards. Uses
// @react-pdf/renderer without JSX — we call React.createElement
// directly so this file stays plain TS with no build pipeline tweaks.
//
// The output is intentionally minimal — title, score band, section
// breakdown, and a question-by-question table. Brand it later by
// editing the Document tree below.

import React from "react";
import { Document, Page, Text, View, StyleSheet, pdf, Font } from "@react-pdf/renderer";

const styles = StyleSheet.create({
  page: { padding: 36, fontSize: 11, fontFamily: "Helvetica" },
  title: { fontSize: 20, fontWeight: 700, marginBottom: 6 },
  subtitle: { fontSize: 12, color: "#555", marginBottom: 18 },
  scoreBox: {
    padding: 12,
    border: "1pt solid #888",
    borderRadius: 4,
    marginBottom: 18,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  scoreCell: { alignItems: "center", flex: 1 },
  scoreLabel: { fontSize: 9, color: "#666" },
  scoreValue: { fontSize: 16, fontWeight: 700, marginTop: 2 },
  sectionHeading: { fontSize: 13, fontWeight: 700, marginTop: 14, marginBottom: 6 },
  row: { flexDirection: "row", paddingVertical: 4, borderBottom: "0.5pt solid #ddd" },
  cellNum: { width: 30, fontSize: 10 },
  cellType: { width: 80, fontSize: 10 },
  cellStatus: { width: 70, fontSize: 10 },
  cellMarks: { width: 60, fontSize: 10, textAlign: "right" },
  cellContent: { flex: 1, fontSize: 10, paddingRight: 6 },
  footer: { marginTop: 20, fontSize: 9, color: "#888", textAlign: "center" },
});

function stripHtml(s: string): string {
  return (s || "").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim().slice(0, 120);
}

function verdictLabel(r: any): string {
  if (r.isCorrect === true) return "Correct";
  if (r.isPartial === true) return "Partial";
  if (r.evaluatedBy === "pending") return "Pending";
  if (r.answer === null || r.answer === undefined) return "Skipped";
  return "Wrong";
}

export async function renderReportCardPDF(attempt: any, responses: any[]): Promise<Buffer> {
  const summary = attempt.scoreSummary || {};
  const sectionRowMap = new Map<string, any[]>();
  for (const r of responses) {
    const list = sectionRowMap.get(String(r.sectionId)) || [];
    list.push(r);
    sectionRowMap.set(String(r.sectionId), list);
  }

  const sectionBlocks = (summary.sectionScores || []).map((s: any) => {
    const rows = sectionRowMap.get(s.sectionId) || [];
    return React.createElement(
      View,
      { key: s.sectionId },
      React.createElement(Text, { style: styles.sectionHeading }, `${s.title || "Section"} — ${s.marksAwarded}/${s.maxMarks}`),
      ...rows.map((r: any, i: number) =>
        React.createElement(
          View,
          { key: String(r._id), style: styles.row },
          React.createElement(Text, { style: styles.cellNum }, `Q${i + 1}`),
          React.createElement(Text, { style: styles.cellType }, r.questionId?.type || "—"),
          React.createElement(Text, { style: styles.cellStatus }, verdictLabel(r)),
          React.createElement(Text, { style: styles.cellMarks }, String(r.marksAwarded ?? "—")),
          React.createElement(Text, { style: styles.cellContent }, stripHtml(r.questionId?.content || "")),
        )
      )
    );
  });

  // Fill in section titles in the score-board from sectionBreakdown
  // (admin attempt detail uses the same shape).
  for (const s of summary.sectionScores || []) {
    const t = (attempt.testId?.sections || []).find((x: any) => String(x._id) === s.sectionId);
    s.title = t?.title || s.title;
  }

  const doc = React.createElement(
    Document,
    {},
    React.createElement(
      Page,
      { size: "A4", style: styles.page },
      React.createElement(Text, { style: styles.title }, `Report Card — ${attempt.testId?.title || "Test"}`),
      React.createElement(
        Text,
        { style: styles.subtitle },
        `${attempt.userId?.name || ""}  •  ${attempt.userId?.email || ""}  •  ` +
          `Submitted ${attempt.submittedAt ? new Date(attempt.submittedAt).toLocaleString() : "—"}`
      ),
      React.createElement(
        View,
        { style: styles.scoreBox },
        React.createElement(View, { style: styles.scoreCell },
          React.createElement(Text, { style: styles.scoreLabel }, "Score"),
          React.createElement(Text, { style: styles.scoreValue }, `${summary.totalAwarded ?? 0}/${summary.maxScore ?? 0}`)),
        React.createElement(View, { style: styles.scoreCell },
          React.createElement(Text, { style: styles.scoreLabel }, "Percentage"),
          React.createElement(Text, { style: styles.scoreValue }, `${(summary.percentage ?? 0).toFixed(1)}%`)),
        React.createElement(View, { style: styles.scoreCell },
          React.createElement(Text, { style: styles.scoreLabel }, "Correct"),
          React.createElement(Text, { style: styles.scoreValue }, String(summary.correctCount ?? 0))),
        React.createElement(View, { style: styles.scoreCell },
          React.createElement(Text, { style: styles.scoreLabel }, "Wrong"),
          React.createElement(Text, { style: styles.scoreValue }, String(summary.wrongCount ?? 0))),
        React.createElement(View, { style: styles.scoreCell },
          React.createElement(Text, { style: styles.scoreLabel }, "Skipped"),
          React.createElement(Text, { style: styles.scoreValue }, String(summary.skippedCount ?? 0))),
      ),
      ...sectionBlocks,
      React.createElement(Text, { style: styles.footer }, "Generated by Jignasa Test Management"),
    )
  );

  // @react-pdf/renderer's pdf(instance).toBuffer() returns a Node
  // Readable on the server — drain it into a single Buffer.
  // Some versions expose .toBlob() too; we stick to toBuffer for node.
  const stream: any = await pdf(doc as any).toBuffer();
  const chunks: Buffer[] = [];
  return await new Promise<Buffer>((resolve, reject) => {
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}
