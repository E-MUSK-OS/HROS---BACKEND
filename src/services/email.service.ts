import nodemailer from 'nodemailer';
import { config } from '../config';
import { prisma } from '../database/prisma';
import { EmailStatus } from '@prisma/client';

export interface SendEmailOptions {
  to: string;
  subject: string;
  templateType: 'INVITATION' | 'PASSWORD_RESET' | 'TASK_NOTIFICATION' | 'REPORT_NOTIFICATION' | 'ADMIN_APPROVAL_REQUEST' | 'ADMIN_APPROVAL_GRANTED';
  html: string;
  text: string;
}

export class EmailService {
  private static transporter: nodemailer.Transporter | null = null;

  private static getTransporter(): nodemailer.Transporter | null {
    if (this.transporter) return this.transporter;

    if (config.emailProvider === 'smtp' && config.smtp.user) {
      this.transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: {
          user: config.smtp.user,
          pass: config.smtp.password,
        },
        pool: true,
        maxConnections: 3,
        maxMessages: 100,
        connectionTimeout: 10000,
        greetingTimeout: 5000,
        socketTimeout: 15000,
      });
      return this.transporter;
    }
    return null;
  }

  static async verifyConnection(): Promise<boolean> {
    if (config.resendApiKey || process.env.RESEND_API_KEY) {
      console.log('✔ Live Email Service (Resend HTTPS API / Port 443): ACTIVE & READY');
      return true;
    }

    if (config.emailProvider !== 'smtp') {
      console.log(`ℹ Email Service: Running in "${config.emailProvider}" simulation mode`);
      return true;
    }

    const transporter = this.getTransporter();
    if (!transporter) {
      console.warn('⚠ Email Service: SMTP credentials not fully configured in .env');
      return false;
    }

    try {
      await transporter.verify();
      console.log(`✔ Live Email Service (Gmail SMTP): CONNECTED (${config.smtp.user})`);
      return true;
    } catch (err: any) {
      console.warn(`⚠ Email Service (SMTP): Connection test failed -> ${err.message}`);
      return false;
    }
  }

  static async sendEmail(options: SendEmailOptions): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const { to, subject, templateType, html, text } = options;

    // Create tracking record
    const delivery = await prisma.emailDelivery.create({
      data: {
        recipientEmail: to,
        subject,
        templateType,
        status: EmailStatus.QUEUED,
        attempts: 1,
        lastAttemptAt: new Date(),
      },
    });

    // 1. Resend HTTPS API (Port 443 - Never blocked on Render Free Tier or cloud hosts)
    const resendKey = config.resendApiKey || process.env.RESEND_API_KEY;
    if (resendKey) {
      try {
        const fromEmail = config.resendFrom || process.env.RESEND_FROM || 'HROS Workspace <onboarding@resend.dev>';
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendKey.trim()}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [to],
            subject,
            html,
            text,
          }),
        });

        const data: any = await response.json();

        if (response.ok && data?.id) {
          await prisma.emailDelivery.update({
            where: { id: delivery.id },
            data: {
              status: EmailStatus.ACCEPTED,
              providerMessageId: data.id,
            },
          });

          console.log(`[Live Email Dispatched via Resend HTTPS]: Sent to ${to} (MessageId: ${data.id})`);
          return { accepted: true, messageId: data.id };
        } else {
          throw new Error(data?.message || `Resend error status ${response.status}`);
        }
      } catch (resendErr: any) {
        console.error('[Resend Dispatch Error]:', resendErr.message);

        const transporter = this.getTransporter();
        if (!transporter) {
          await prisma.emailDelivery.update({
            where: { id: delivery.id },
            data: {
              status: EmailStatus.FAILED,
              errorMessage: `Resend API Error: ${resendErr.message}`,
            },
          });
          return { accepted: false, error: resendErr.message };
        }
        // Fall back to SMTP below
      }
    }

    const transporter = this.getTransporter();

    if (!transporter) {
      // In log mode or when SMTP credentials not provided
      const pseudoId = `msg-log-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
      console.log(`\n======================================================`);
      console.log(`[HROS EMAIL DISPATCHER] (Mode: ${config.emailProvider})`);
      console.log(`To: ${to}`);
      console.log(`Subject: ${subject}`);
      console.log(`Template: ${templateType}`);
      console.log(`------------------------------------------------------`);
      console.log(text);
      console.log(`======================================================\n`);

      await prisma.emailDelivery.update({
        where: { id: delivery.id },
        data: {
          status: EmailStatus.ACCEPTED,
          providerMessageId: pseudoId,
        },
      });

      return { accepted: true, messageId: pseudoId };
    }

    try {
      const info = await transporter.sendMail({
        from: config.emailFrom,
        to,
        subject,
        text,
        html,
      });

      await prisma.emailDelivery.update({
        where: { id: delivery.id },
        data: {
          status: EmailStatus.ACCEPTED,
          providerMessageId: info.messageId,
        },
      });

      console.log(`[Live Email Dispatched]: Sent to ${to} (MessageId: ${info.messageId})`);
      return { accepted: true, messageId: info.messageId };
    } catch (err: any) {
      const errorMessage = err?.message || 'SMTP delivery failed';
      console.error('[EmailService Error]:', errorMessage);

      await prisma.emailDelivery.update({
        where: { id: delivery.id },
        data: {
          status: EmailStatus.FAILED,
          errorMessage,
        },
      });

      return { accepted: false, error: errorMessage };
    }
  }

  // --- Templates ---

  static async sendWorkspaceInvitation(params: {
    to: string;
    inviterName: string;
    token: string;
    department?: string | null;
    jobTitle?: string | null;
    userCode?: string | null;
    expiresAt: Date;
  }): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const inviteUrl = `${config.frontendUrl}/join-workspace?token=${params.token}`;
    const formattedExpiry = params.expiresAt.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });

    const subject = "You're invited to join HROS Workspace";

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #082D34; margin: 0; padding: 32px 16px; color: #F1F8DD; }
    .card { max-width: 560px; margin: 0 auto; background-color: #0c3840; border-radius: 14px; border: 1px solid #144e59; padding: 40px 32px; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4); }
    .logo-badge { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; background: #F1F8DD; color: #082D34; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; }
    h1 { font-size: 24px; font-weight: 800; color: #F1F8DD; margin: 0 0 16px 0; }
    p { font-size: 15px; line-height: 1.6; color: #cadab1; margin: 0 0 16px 0; }
    .btn { display: inline-block; background-color: #F1F8DD; color: #082D34 !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 10px; margin: 24px 0; text-align: center; }
    .meta-box { background-color: #082D34; border-radius: 10px; border: 1px solid #144e59; padding: 16px; margin: 20px 0; }
    .meta-item { font-size: 13px; color: #cadab1; margin-bottom: 6px; }
    .meta-item:last-child { margin-bottom: 0; }
    .meta-item strong { color: #F1F8DD; }
    .footer { text-align: center; font-size: 12px; color: #82a88e; margin-top: 32px; }
    .footer a { color: #F1F8DD; text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo-badge">H</div>
    <h1>Join HROS Workspace</h1>
    <p>Hello,</p>
    <p><strong>${params.inviterName}</strong> has invited you to collaborate on the <strong>HROS</strong> team workspace as an active member.</p>
    
    <div class="meta-box">
      ${params.userCode ? `<div class="meta-item">Assigned User Code: <strong style="font-family: monospace; letter-spacing: 1px; color: #38bdf8;">${params.userCode}</strong></div>` : ''}
      ${params.department ? `<div class="meta-item">Department: <strong>${params.department}</strong></div>` : ''}
      ${params.jobTitle ? `<div class="meta-item">Role / Title: <strong>${params.jobTitle}</strong></div>` : ''}
      <div class="meta-item">Invitation expires on: <strong>${formattedExpiry}</strong></div>
    </div>

    <div style="text-align: center;">
      <a href="${inviteUrl}" class="btn" target="_blank">Accept Invitation & Join Workspace</a>
    </div>

    <p style="font-size: 13px; color: #cadab1;">
      Or open this link directly in your browser:<br>
      <a href="${inviteUrl}" style="color: #F1F8DD; word-break: break-all;">${inviteUrl}</a>
    </p>

    <p style="font-size: 12px; color: #82a88e; margin-top: 24px;">
      If you did not expect an invitation to HROS, you can safely disregard this email.
    </p>
  </div>
  <div class="footer">
    Sent by HROS | Team Workspace & Task Management
  </div>
</body>
</html>
    `;

    const text = `
Join HROS Workspace

Hello,
${params.inviterName} has invited you to join the HROS team workspace.

${params.userCode ? `Assigned User Code: ${params.userCode}\n` : ''}${params.department ? `Department: ${params.department}\n` : ''}${params.jobTitle ? `Title: ${params.jobTitle}\n` : ''}Link expires on: ${formattedExpiry}

To accept your invitation and complete your account setup, open the following link:
${inviteUrl}

If you did not expect this invitation, you can safely ignore this email.

Sent by HROS | Team Workspace & Task Management
    `.trim();

    return this.sendEmail({
      to: params.to,
      subject,
      templateType: 'INVITATION',
      html,
      text,
    });
  }

  static async sendPasswordReset(params: {
    to: string;
    userName: string;
    token: string;
    expiresAt: Date;
  }): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const resetUrl = `${config.frontendUrl}/reset-password?token=${params.token}`;
    const subject = 'Reset your HROS password';

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${subject}</title>
  <style>
    body { font-family: sans-serif; background-color: #082D34; margin: 0; padding: 32px 16px; color: #F1F8DD; }
    .card { max-width: 560px; margin: 0 auto; background-color: #0c3840; border-radius: 12px; border: 1px solid #144e59; padding: 40px 32px; }
    .btn { display: inline-block; background-color: #F1F8DD; color: #082D34 !important; text-decoration: none; font-weight: 700; padding: 14px 28px; border-radius: 8px; margin: 24px 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1 style="color:#F1F8DD; font-size:22px;">Reset Your HROS Password</h1>
    <p style="color:#cadab1;">Hi ${params.userName},</p>
    <p style="color:#cadab1;">We received a request to reset your password for your HROS account. Click the button below to set a new password:</p>
    <div style="text-align: center;">
      <a href="${resetUrl}" class="btn">Reset Password</a>
    </div>
    <p style="font-size:12px; color:#82a88e;">This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this message.</p>
  </div>
  <p style="text-align:center; font-size:12px; color:#82a88e; margin-top:24px;">Sent by HROS</p>
</body>
</html>
    `;

    const text = `
Hi ${params.userName},

We received a request to reset your password for HROS.
Click the link below or copy and paste it into your browser to reset your password:
${resetUrl}

This link is valid for 1 hour. If you did not make this request, please ignore this email.

Sent by HROS
    `.trim();

    return this.sendEmail({
      to: params.to,
      subject,
      templateType: 'PASSWORD_RESET',
      html,
      text,
    });
  }

  static async sendPasswordResetOtp(params: {
    to: string;
    userName: string;
    otp: string;
    expiresMinutes?: number;
    role?: string;
  }): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const expiresMinutes = params.expiresMinutes || 10;
    const roleText = params.role === 'ADMIN' ? 'Administrator' : 'User';
    const subject = `[HROS Security] Your Password Reset OTP: ${params.otp}`;

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #082D34; margin: 0; padding: 32px 16px; color: #F1F8DD; }
    .card { max-width: 560px; margin: 0 auto; background-color: #0c3840; border-radius: 16px; border: 1px solid #144e59; padding: 40px 32px; box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45); }
    .logo-badge { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; background: #F1F8DD; color: #082D34; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; }
    h1 { font-size: 24px; font-weight: 800; color: #F1F8DD; margin: 0 0 14px 0; }
    p { font-size: 15px; line-height: 1.6; color: #cadab1; margin: 0 0 16px 0; }
    .otp-container { text-align: center; margin: 32px 0; padding: 24px; background-color: #082D34; border: 1px solid #144e59; border-radius: 14px; }
    .otp-code { display: inline-block; background-color: #F1F8DD; color: #082D34; font-size: 38px; font-weight: 900; letter-spacing: 12px; padding: 14px 28px 14px 40px; border-radius: 12px; font-family: 'Courier New', Courier, monospace; box-shadow: 0 6px 18px rgba(0,0,0,0.35); }
    .otp-label { font-size: 11px; text-transform: uppercase; font-weight: 700; color: #82a88e; letter-spacing: 2px; margin-bottom: 12px; }
    .expiry { font-size: 13px; color: #cadab1; margin-top: 14px; font-weight: 600; }
    .notice { background: rgba(241, 248, 221, 0.05); border: 1px solid rgba(241, 248, 221, 0.15); border-radius: 10px; padding: 14px; font-size: 13px; color: #cadab1; margin-top: 24px; line-height: 1.5; }
    .footer { text-align: center; font-size: 12px; color: #82a88e; margin-top: 32px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo-badge">H</div>
    <h1>Password Reset Verification</h1>
    <p>Hello <strong>${params.userName}</strong>,</p>
    <p>We received a request to reset the password for your HROS <strong>${roleText}</strong> account (<span style="color:#F1F8DD;">${params.to}</span>).</p>
    
    <div class="otp-container">
      <div class="otp-label">Your One-Time Password (OTP)</div>
      <div class="otp-code">${params.otp}</div>
      <div class="expiry">⏱ Valid for <strong>${expiresMinutes} minutes</strong></div>
    </div>

    <p style="font-size: 14px; color: #cadab1;">
      Enter this 6-digit code on the HROS password reset page to verify your identity and set a new password.
    </p>

    <div class="notice">
      <strong>Security Notice:</strong> If you did not initiate this password reset request, you can safely ignore this email. Your current password remains unchanged and secure.
    </div>

    <div class="footer">
      Sent by HROS Security & Workspace Governance
    </div>
  </div>
</body>
</html>
    `;

    const text = `
HROS Password Reset Verification

Hello ${params.userName},

We received a request to reset the password for your HROS ${roleText} account (${params.to}).

Your 6-Digit One-Time Password (OTP):
${params.otp}

This code is valid for ${expiresMinutes} minutes.

Enter this code on the HROS password reset page to verify your identity and set your new password.

If you did not request this password reset, please ignore this email. Your account remains secure.

Sent by HROS Security & Workspace Governance
    `.trim();

    return this.sendEmail({
      to: params.to,
      subject,
      templateType: 'PASSWORD_RESET',
      html,
      text,
    });
  }

  static async sendAdminApprovalRequest(params: {
    applicantName: string;
    applicantEmail: string;
    token: string;
    phone?: string | null;
    department?: string | null;
    jobTitle?: string | null;
  }): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const approveUrl = `${config.backendUrl}/api/auth/approve-admin?token=${params.token}&action=approve`;
    const rejectUrl = `${config.backendUrl}/api/auth/approve-admin?token=${params.token}&action=reject`;
    const subject = `[HROS Security Alert] New Admin Registration Pending Approval: ${params.applicantName}`;

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #082D34; margin: 0; padding: 32px 16px; color: #F1F8DD; }
    .card { max-width: 600px; margin: 0 auto; background-color: #0c3840; border-radius: 16px; border: 1px solid #144e59; padding: 40px 32px; box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45); }
    .logo-badge { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; background: #F1F8DD; color: #082D34; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; }
    h1 { font-size: 24px; font-weight: 800; color: #F1F8DD; margin: 0 0 12px 0; }
    p { font-size: 15px; line-height: 1.6; color: #cadab1; margin: 0 0 16px 0; }
    .meta-box { background-color: #082D34; border-radius: 12px; border: 1px solid #144e59; padding: 20px; margin: 24px 0; }
    .meta-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #0e3740; font-size: 14px; }
    .meta-row:last-child { border-bottom: none; }
    .meta-label { color: #82a88e; font-weight: 600; }
    .meta-val { color: #F1F8DD; font-weight: 700; }
    .btn-approve { display: inline-block; background-color: #10B981; color: #ffffff !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 28px; border-radius: 10px; margin: 8px; text-align: center; }
    .btn-reject { display: inline-block; background-color: #EF4444; color: #ffffff !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 28px; border-radius: 10px; margin: 8px; text-align: center; }
    .footer { text-align: center; font-size: 12px; color: #82a88e; margin-top: 32px; }
    .notice { background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 8px; padding: 12px; font-size: 13px; color: #fca5a5; margin-top: 20px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo-badge">H</div>
    <h1>Administrator Access Request</h1>
    <p>A new user has registered on the HROS platform requesting the <strong>ADMIN</strong> role. As the Master Administrator, your authorization is required before this user can sign in.</p>
    
    <div class="meta-box">
      <div class="meta-row">
        <span class="meta-label">Full Name:</span>
        <span class="meta-val">${params.applicantName}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">Email Address:</span>
        <span class="meta-val">${params.applicantEmail}</span>
      </div>
      ${params.phone ? `<div class="meta-row"><span class="meta-label">Phone Number:</span><span class="meta-val">${params.phone}</span></div>` : ''}
      <div class="meta-row">
        <span class="meta-label">Requested Role:</span>
        <span class="meta-val" style="color:#34D399;">ADMIN (Full Control)</span>
      </div>
      ${params.department ? `<div class="meta-row"><span class="meta-label">Department:</span><span class="meta-val">${params.department}</span></div>` : ''}
      ${params.jobTitle ? `<div class="meta-row"><span class="meta-label">Job Title:</span><span class="meta-val">${params.jobTitle}</span></div>` : ''}
      <div class="meta-row">
        <span class="meta-label">Request Time:</span>
        <span class="meta-val">${new Date().toUTCString()}</span>
      </div>
    </div>

    <div style="text-align: center; margin: 28px 0;">
      <a href="${approveUrl}" class="btn-approve" target="_blank">✓ Give Permission & Approve Admin</a>
      <a href="${rejectUrl}" class="btn-reject" target="_blank">✕ Reject Request</a>
    </div>

    <div class="notice">
      <strong>Security Lock:</strong> This applicant is currently marked INACTIVE and CANNOT log in until you click the approval button above.
    </div>

    <div class="footer">
      This is an automated security message sent to <strong>netutechno@gmail.com</strong> for HROS Workspace Governance.
    </div>
  </div>
</body>
</html>
    `;

    const text = `
HROS Administrator Access Request

A user has requested to register as an ADMIN on the HROS platform:
- Full Name: ${params.applicantName}
- Email: ${params.applicantEmail}
${params.phone ? `- Phone: ${params.phone}\n` : ''}- Role: ADMIN
- Time: ${new Date().toUTCString()}

To give permission and approve this admin login, click:
${approveUrl}

Or open the Master Admin Panel:
${config.frontendUrl}/master-admin?tab=approvals

To reject this request, click:
${rejectUrl}

Note: The user cannot log in until you grant permission.
    `.trim();

    const masterAdmin = await prisma.user.findFirst({
      where: { isSuperAdmin: true },
      select: { email: true },
    });
    const recipient = masterAdmin?.email || 'admin@hros.workspace';

    return this.sendEmail({
      to: recipient,
      subject,
      templateType: 'ADMIN_APPROVAL_REQUEST',
      html,
      text,
    });
  }

  static async sendAdminApprovalGranted(params: {
    to: string;
    userName: string;
  }): Promise<{ accepted: boolean; messageId?: string; error?: string }> {
    const loginUrl = `${config.frontendUrl}/login`;
    const subject = 'Your HROS Administrator Account Has Been Approved!';

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #082D34; margin: 0; padding: 32px 16px; color: #F1F8DD; }
    .card { max-width: 560px; margin: 0 auto; background-color: #0c3840; border-radius: 16px; border: 1px solid #144e59; padding: 40px 32px; box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45); }
    .logo-badge { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; background: #F1F8DD; color: #082D34; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; }
    h1 { font-size: 24px; font-weight: 800; color: #F1F8DD; margin: 0 0 16px 0; }
    p { font-size: 15px; line-height: 1.6; color: #cadab1; margin: 0 0 16px 0; }
    .btn { display: inline-block; background-color: #F1F8DD; color: #082D34 !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 10px; margin: 24px 0; text-align: center; }
    .footer { text-align: center; font-size: 12px; color: #82a88e; margin-top: 32px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo-badge">H</div>
    <h1>Admin Account Approved!</h1>
    <p>Hello <strong>${params.userName}</strong>,</p>
    <p>Great news! Your request for <strong>Administrator</strong> access to the HROS platform has been verified and approved by the master administrator (0107hros@gmail.com).</p>
    <p>You can now sign in using your credentials to access your executive administration dashboard.</p>
    
    <div style="text-align: center;">
      <a href="${loginUrl}" class="btn" target="_blank">Sign In to HROS</a>
    </div>

    <div class="footer">
      HROS Workspace & Task Operations
    </div>
  </div>
</body>
</html>
    `;

    const text = `
Hello ${params.userName},

Your request for Administrator access to HROS has been approved by the master administrator (0107hros@gmail.com).

You can now log in at:
${loginUrl}

HROS Workspace & Task Operations
    `.trim();

    return this.sendEmail({
      to: params.to,
      subject,
      templateType: 'ADMIN_APPROVAL_GRANTED',
      html,
      text,
    });
  }
}

