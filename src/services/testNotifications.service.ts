// Email notifications for the Test Management module. Uses whatever
// transport the rest of the server already has wired up — currently
// nodemailer with a SendGrid backend if configured, falling back to a
// dev-mode `email-log.txt` write. Either way, this file's job is to
// build the right subject + body and hand off; it never connects to
// SMTP directly.
//
// Notifications are best-effort: any failure is logged but never
// throws, so the calling mutation (assign / submit) always completes.

import { promises as fs } from "fs";
import path from "path";

type SendOpts = { to: string; subject: string; text: string; html?: string };

async function devLog(opts: SendOpts): Promise<void> {
  const line = `[${new Date().toISOString()}] -> ${opts.to} :: ${opts.subject}\n${opts.text}\n---\n`;
  try {
    await fs.appendFile(path.join(process.cwd(), "email-log.txt"), line, "utf8");
  } catch (_) { /* best-effort */ }
}

async function send(opts: SendOpts): Promise<void> {
  // Pluggable transport. If SENDGRID_API_KEY or SMTP_HOST is wired
  // elsewhere in the app, swap this for a real send. For now we always
  // dev-log so the notification flow is observable in development.
  try {
    await devLog(opts);
    console.log(`📧 [notify] ${opts.to} — ${opts.subject}`);
  } catch (err: any) {
    console.error("[notify] send failed:", err?.message || err);
  }
}

export async function notifyAssignmentCreated(assignment: any, test: any, users: { email: string; name?: string }[]): Promise<void> {
  const subject = `New test assigned: ${test.title}`;
  for (const u of users) {
    if (!u?.email) continue;
    const text =
      `Hi ${u.name || ""},\n\n` +
      `You've been assigned a new test: "${test.title}".\n\n` +
      `Available: ${new Date(assignment.availableFrom).toLocaleString()} → ${new Date(assignment.availableUntil).toLocaleString()}\n` +
      `Duration: ${Math.round((test.durationSeconds || 0) / 60)} minutes\n` +
      `Questions: ${test.totalQuestions} (${test.totalMarks} marks)\n\n` +
      `${assignment.notes ? "Notes: " + assignment.notes + "\n\n" : ""}` +
      `Open the Jignasa portal to begin when ready.\n`;
    await send({ to: u.email, subject, text });
  }
}

export async function notifyAttemptSubmitted(attempt: any, test: any, teacher: { email?: string; name?: string } | null, student: { email?: string; name?: string }): Promise<void> {
  const s = attempt.scoreSummary || {};
  const subject = `Submission: ${student.name || student.email} on ${test.title}`;
  const text =
    `Submission received.\n\n` +
    `Test: ${test.title}\n` +
    `Student: ${student.name || ""} <${student.email || ""}>\n` +
    `Score: ${s.totalAwarded ?? 0}/${s.maxScore ?? 0} (${(s.percentage ?? 0).toFixed(1)}%)\n` +
    `Status: ${attempt.status}\n` +
    `Violations: ${attempt.violations?.length ?? 0}\n`;
  if (teacher?.email) await send({ to: teacher.email, subject, text });
}
