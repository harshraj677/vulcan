import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sgMail from "@sendgrid/mail";

// ES module equivalent of __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || "";
const FROM_EMAIL = process.env.FROM_EMAIL || "no-reply@vulcans.academy";

// ✅ For testing: Log emails to console instead of sending
// Set EMAIL_DEBUG_MODE=true in .env to enable console logging (useful for local dev)
const EMAIL_DEBUG_MODE = process.env.EMAIL_DEBUG_MODE === "true";

// ✅ Initialize SendGrid
if (SENDGRID_API_KEY) {
  sgMail.setApiKey(SENDGRID_API_KEY);
  console.log("✅ SendGrid configured — real emails will be sent");
} else {
  console.log("⚠️ SendGrid API key not found — emails will be logged to console");
}

// ✅ Console logging function (used when EMAIL_DEBUG_MODE=true or no API key)
const logEmail = (to: string, subject: string, text: string) => {
  console.log("\n\n");
  console.log("=========================================");
  console.log("📧  EMAIL WOULD BE SENT (DEBUG MODE)");
  console.log("=========================================");
  console.log(`To: ${to}`);
  console.log(`Subject: ${subject}`);
  console.log("-----------------------------------------");
  console.log(text);
  console.log("=========================================\n\n");

  // Save to file for easy access during development
  const emailLog = `\n\n--- EMAIL SENT AT ${new Date().toISOString()} ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n--- END EMAIL ---\n`;
  const logPath = path.join(__dirname, "../../email-log.txt");

  try {
    fs.appendFileSync(logPath, emailLog);
    console.log(`📧 Email log saved to: ${logPath}`);
  } catch (err) {
    console.log("📧 Note: Could not save email log to file");
  }
};

// ✅ Core send function
export const sendEmail = async (
  to: string,
  subject: string,
  text: string
): Promise<void> => {
  // Use console logging if debug mode is on OR no API key is configured
  if (EMAIL_DEBUG_MODE || !SENDGRID_API_KEY) {
    logEmail(to, subject, text);
    return;
  }

  // Send via SendGrid (works on all cloud platforms — Render, Railway, VPS, etc.)
  try {
    const msg = {
      to,
      from: FROM_EMAIL,
      subject,
      text,
      html: text.replace(/\n/g, "<br>"),
    };

    await sgMail.send(msg);
    console.log(`✅ Email sent to ${to}`);
  } catch (error: any) {
    console.error(
      `❌ Failed to send email to ${to}:`,
      error?.response?.body || error.message
    );
    throw new Error(`Failed to send email: ${error.message}`);
  }
};

// ✅ Admin Password Setup
export const sendPasswordSetupEmail = async (
  name: string,
  email: string,
  setupToken: string
) => {
  const adminBaseUrl = process.env.ADMIN_URL || "http://localhost:3001";
  const setupUrl = `${adminBaseUrl}/setup-password?token=${setupToken}`;
  const text = `Hello ${name},\n\nYou have been added as an admin. Please set up your password using the link below:\n\n${setupUrl}\n\nThis link expires in 24 hours.\n\nThank you.`;

  await sendEmail(email, "Set Up Your Admin Account", text);
};

// ✅ Pod User Invite (Regular Users - Use FRONTEND_URL)
export const sendPodUserInviteEmail = async (
  email: string,
  inviteToken: string,
  podName: string
) => {
  const inviteUrl = `${process.env.FRONTEND_URL}/setup-password?token=${inviteToken}`;
  const text = `Hello,\n\nYou've been added to the group '${podName}'. Please complete your account setup using the link below:\n\n${inviteUrl}\n\nThis link expires in 7 days.\n\nThank you.`;

  await sendEmail(email, `Complete Your Account for ${podName}`, text);
};

// ✅ Private Pod Registration Instruction Email (Regular Users - Use FRONTEND_URL)
export const sendPrivatePodRegistrationEmail = async (
  email: string,
  token: string,
  podName: string
) => {
  const registrationUrl = `${process.env.FRONTEND_URL}/signup`;
  const text = `Hello,\n\nYou've been invited to join the group "${podName}" on Vulcans Academy.\n\nPlease register an account using this email address (${email}) by visiting:\n\n${registrationUrl}\n\nMake sure to use the SAME EMAIL while registering. Once done, you'll automatically be linked to the group.\n\nThank you.`;

  await sendEmail(email, `Register to Join ${podName}`, text);
};

// ✅ Email Verification OTP
export const sendEmailVerificationOTP = async (
  email: string,
  name: string,
  otp: string
) => {
  const text = `Hello ${name},\n\nYour email verification code is: ${otp}\n\nThis code will expire in 7 days.\n\nPlease enter this code on the verification page to activate your account.\n\nThanks,\nVulcans Team`;

  await sendEmail(email, "Email Verification Code", text);
};
