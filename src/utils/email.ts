import dotenv from "dotenv";
dotenv.config(); // ✅ MUST BE CALLED BEFORE ACCESING process.env
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sgMail from "@sendgrid/mail";

// ES module equivalent of __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || "";
const FROM_EMAIL = process.env.FROM_EMAIL || "no-reply@vulcans.academy";
const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";

// ✅ For testing: Log emails to console instead of sending
// Set to false to enable real email sending via SendGrid
const EMAIL_DEBUG_MODE = process.env.EMAIL_DEBUG_MODE === "true" || false;

// ✅ Initialize SendGrid
if (SENDGRID_API_KEY) {
  sgMail.setApiKey(SENDGRID_API_KEY);
  console.log("✅ SendGrid API key configured - real emails will be sent");
} else {
  console.log("⚠️ SendGrid API key not found - using console logging mode");
}

// ✅ Console logging function for testing - More user-friendly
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

  // Also save to a file for easy access
  const emailLog = `\n\n--- EMAIL SENT AT ${new Date().toISOString()} ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n--- END EMAIL ---\n`;
  const logPath = path.join(__dirname, '../../email-log.txt');

  try {
    fs.appendFileSync(logPath, emailLog);
    console.log(`📧 Email log also saved to: ${logPath}`);
  } catch (err) {
    console.log("📧 Note: Could not save email log to file");
  }
};

// ✅ Define the sendEmail function with TypeScript types
export const sendEmail = async (
  to: string,
  subject: string,
  text: string
): Promise<void> => {
  // ✅ For testing: Log to console instead of sending real emails
  if (EMAIL_DEBUG_MODE || !SENDGRID_API_KEY) {
    logEmail(to, subject, text);
    return;
  }

  // ✅ Send real email via SendGrid
  try {
    const msg = {
      to,
      from: FROM_EMAIL,
      subject,
      text,
      html: text.replace(/\n/g, "<br>"), // Simple HTML conversion
      mailSettings: {
        sandboxMode: {
          enable: false // ✅ ENSURE SANDBOX MODE IS DISABLED
        }
      }
    };

    await sgMail.send(msg);
    console.log(`✅ Email sent successfully to ${to}`);
  } catch (error: any) {
    console.error(`❌ Error sending email to ${to}:`, error?.response?.body || error.message);
    throw new Error(`Failed to send email: ${error.message}`);
  }
};

// ✅ Admin Password Setup
export const sendPasswordSetupEmail = async (
  name: string,
  email: string,
  setupToken: string
) => {
  // Use ADMIN_URL if set, otherwise default to localhost:3001 (admin frontend)
  // Don't fall back to FRONTEND_URL as that's for the user frontend (port 3000)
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

// ✅ Payment Confirmation Email
export const sendPaymentConfirmationEmail = async (
  email: string,
  name: string,
  amount: number,
  credits: number,
  transactionId: string
) => {
  const text = `Hello ${name},\n\nWe have successfully received your payment of ₹${amount}.\n\n${credits} Interview Licenses have been added to your Vulcan Prep 360 account.\n\nTransaction ID: ${transactionId}\n\nYou can view your updated balance and transaction history in your dashboard.\n\nThank you for choosing Vulcans Academy.\n\nVulcans Team`;

  await sendEmail(email, "Payment Confirmation - Vulcans Academy", text);
};

