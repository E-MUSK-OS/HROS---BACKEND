"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.EmailService = void 0;
const nodemailer_1 = __importDefault(require("nodemailer"));
const config_1 = require("../config");
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
class EmailService {
    static transporter = null;
    static getTransporter() {
        if (this.transporter)
            return this.transporter;
        if (config_1.config.emailProvider === 'smtp' && config_1.config.smtp.user) {
            this.transporter = nodemailer_1.default.createTransport({
                host: config_1.config.smtp.host,
                port: config_1.config.smtp.port,
                secure: config_1.config.smtp.secure,
                auth: {
                    user: config_1.config.smtp.user,
                    pass: config_1.config.smtp.password,
                },
                family: 4,
                connectionTimeout: 15000,
                greetingTimeout: 10000,
                socketTimeout: 20000,
            });
            return this.transporter;
        }
        return null;
    }
    static createFallbackStartTlsTransporter() {
        if (config_1.config.emailProvider !== 'smtp' || !config_1.config.smtp.user)
            return null;
        const fallbackPort = config_1.config.smtp.port === 587 ? 465 : 587;
        const fallbackSecure = fallbackPort === 465;
        return nodemailer_1.default.createTransport({
            host: config_1.config.smtp.host,
            port: fallbackPort,
            secure: fallbackSecure,
            requireTLS: !fallbackSecure,
            auth: {
                user: config_1.config.smtp.user,
                pass: config_1.config.smtp.password,
            },
            family: 4,
            connectionTimeout: 15000,
            greetingTimeout: 10000,
            socketTimeout: 20000,
        });
    }
    static async verifyConnection() {
        if (config_1.config.emailProvider !== 'smtp') {
            console.log(`ℹ Email Service: Running in "${config_1.config.emailProvider}" simulation mode`);
            return true;
        }
        const transporter = this.getTransporter();
        if (!transporter) {
            console.warn('⚠ Email Service: SMTP credentials not fully configured in .env');
            return false;
        }
        try {
            await transporter.verify();
            console.log(`✔ Live Email Service (Gmail SMTP): CONNECTED (${config_1.config.smtp.user})`);
            return true;
        }
        catch (err) {
            console.warn(`⚠ Email Service (SMTP): Connection test failed -> ${err.message}`);
            return false;
        }
    }
    static async sendEmail(options) {
        const { to, subject, templateType, html, text } = options;
        // Create tracking record
        const delivery = await prisma_1.prisma.emailDelivery.create({
            data: {
                recipientEmail: to,
                subject,
                templateType,
                status: client_1.EmailStatus.QUEUED,
                attempts: 1,
                lastAttemptAt: new Date(),
            },
        });
        // 1. In production on Render, use Vercel HTTPS Email Relay (Port 443 -> Vercel -> Port 465 Gmail SMTP)
        // This completely bypasses Render Free Tier's port 465/587 outbound firewall block!
        if (config_1.config.env === 'production' || process.env.RENDER || config_1.config.frontendUrl.includes('vercel.app')) {
            try {
                const relayUrl = `${config_1.config.frontendUrl}/api/send-email`;
                const relaySecret = process.env.INTERNAL_EMAIL_SECRET ||
                    config_1.config.jwtSecret ||
                    'hros-secure-internal-relay-secret-2026';
                const response = await fetch(relayUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        secret: relaySecret,
                        to,
                        subject,
                        html,
                        text,
                    }),
                });
                const data = await response.json().catch(() => ({}));
                if (response.ok && data?.success) {
                    await prisma_1.prisma.emailDelivery.update({
                        where: { id: delivery.id },
                        data: {
                            status: client_1.EmailStatus.ACCEPTED,
                            providerMessageId: data.messageId,
                        },
                    });
                    console.log(`[Live Email Dispatched via Vercel Gmail Relay]: Sent to ${to} (MessageId: ${data.messageId})`);
                    return { accepted: true, messageId: data.messageId };
                }
                else {
                    console.warn('[Vercel Relay Notice]: Relay error:', data?.error || response.statusText);
                }
            }
            catch (relayErr) {
                console.warn('[Vercel Relay Notice]: Relay unreachable, falling back to direct SMTP...', relayErr.message);
            }
        }
        const transporter = this.getTransporter();
        if (!transporter) {
            // In log mode or when SMTP credentials not provided
            const pseudoId = `msg-log-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
            console.log(`\n======================================================`);
            console.log(`[HROS EMAIL DISPATCHER] (Mode: ${config_1.config.emailProvider})`);
            console.log(`To: ${to}`);
            console.log(`Subject: ${subject}`);
            console.log(`Template: ${templateType}`);
            console.log(`------------------------------------------------------`);
            console.log(text);
            console.log(`======================================================\n`);
            await prisma_1.prisma.emailDelivery.update({
                where: { id: delivery.id },
                data: {
                    status: client_1.EmailStatus.ACCEPTED,
                    providerMessageId: pseudoId,
                },
            });
            return { accepted: true, messageId: pseudoId };
        }
        try {
            const info = await transporter.sendMail({
                from: config_1.config.emailFrom,
                to,
                subject,
                text,
                html,
            });
            await prisma_1.prisma.emailDelivery.update({
                where: { id: delivery.id },
                data: {
                    status: client_1.EmailStatus.ACCEPTED,
                    providerMessageId: info.messageId,
                },
            });
            console.log(`[Live Email Dispatched via Gmail SMTP]: Sent to ${to} (MessageId: ${info.messageId})`);
            return { accepted: true, messageId: info.messageId };
        }
        catch (err) {
            this.transporter = null;
            const firstError = err?.message || 'SMTP delivery failed';
            console.warn('[EmailService Primary SMTP Failed, retrying fallback port]:', firstError);
            // Retry once via alternate SMTP port (587 STARTTLS <-> 465 SSL)
            const fallbackTransporter = this.createFallbackStartTlsTransporter();
            if (fallbackTransporter) {
                try {
                    const retryInfo = await fallbackTransporter.sendMail({
                        from: config_1.config.emailFrom,
                        to,
                        subject,
                        text,
                        html,
                    });
                    await prisma_1.prisma.emailDelivery.update({
                        where: { id: delivery.id },
                        data: {
                            status: client_1.EmailStatus.ACCEPTED,
                            providerMessageId: retryInfo.messageId,
                            attempts: 2,
                        },
                    });
                    console.log(`[Live Email Dispatched via Fallback SMTP]: Sent to ${to} (MessageId: ${retryInfo.messageId})`);
                    return { accepted: true, messageId: retryInfo.messageId };
                }
                catch (retryErr) {
                    const retryMsg = retryErr?.message || firstError;
                    console.error('[EmailService Fallback Error]:', retryMsg);
                    await prisma_1.prisma.emailDelivery.update({
                        where: { id: delivery.id },
                        data: {
                            status: client_1.EmailStatus.FAILED,
                            errorMessage: retryMsg,
                            attempts: 2,
                        },
                    });
                    return { accepted: false, error: retryMsg };
                }
            }
            console.error('[EmailService Error]:', firstError);
            await prisma_1.prisma.emailDelivery.update({
                where: { id: delivery.id },
                data: {
                    status: client_1.EmailStatus.FAILED,
                    errorMessage: firstError,
                },
            });
            return { accepted: false, error: firstError };
        }
    }
    // --- Templates ---
    static async sendWorkspaceInvitation(params) {
        const inviteUrl = `${config_1.config.frontendUrl}/join-workspace?token=${params.token}`;
        const formattedExpiry = params.expiresAt.toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        }) + ' IST';
        const subject = "You're invited to join HROS Workspace";
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    .logo-badge { display: inline-block; width: 44px; height: 44px; line-height: 44px; text-align: center; vertical-align: middle; background-color: #052659; color: #FFFFFF; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; mso-line-height-rule: exactly; }
    h1 { font-size: 24px; font-weight: 800; color: #021024; margin: 0 0 16px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .btn { display: inline-block; background-color: #052659; color: #FFFFFF !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 10px; margin: 24px 0; text-align: center; box-shadow: 0 4px 14px rgba(5, 38, 89, 0.25); }
    .meta-box { background-color: #F0F8FF; border-radius: 12px; border: 1px solid #C1E8FF; padding: 18px; margin: 20px 0; }
    .meta-item { font-size: 13px; color: #1E4D7B; margin-bottom: 6px; }
    .meta-item:last-child { margin-bottom: 0; }
    .meta-item strong { color: #052659; }
    .footer { text-align: center; font-size: 12px; color: #5483B3; margin-top: 32px; }
    .footer a { color: #052659; text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px 0; border-collapse: separate;">
      <tr>
        <td width="44" height="44" align="center" valign="middle" style="width: 44px; height: 44px; background-color: #052659; border-radius: 12px; text-align: center; vertical-align: middle; color: #FFFFFF; font-weight: 900; font-size: 22px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 44px; mso-line-height-rule: exactly; padding: 0;">
          H
        </td>
        <td style="padding-left: 12px; vertical-align: middle;">
          <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 22px; font-weight: 900; color: #021024; letter-spacing: -0.5px; line-height: 44px; vertical-align: middle;">HROS</span>
        </td>
      </tr>
    </table>
    <h1>Join HROS Workspace</h1>
    <p>Hello,</p>
    <p><strong>${params.inviterName}</strong> has invited you to collaborate on the <strong>HROS</strong> team workspace as an active member.</p>
    
    <div class="meta-box">
      ${params.userCode ? `<div class="meta-item">Assigned User Code: <strong style="font-family: monospace; letter-spacing: 1px; color: #052659;">${params.userCode}</strong></div>` : ''}
      ${params.department ? `<div class="meta-item">Department: <strong>${params.department}</strong></div>` : ''}
      ${params.jobTitle ? `<div class="meta-item">Role / Title: <strong>${params.jobTitle}</strong></div>` : ''}
      <div class="meta-item">Invitation expires on: <strong>${formattedExpiry}</strong></div>
    </div>

    <div style="text-align: center;">
      <a href="${inviteUrl}" class="btn" target="_blank">Accept Invitation & Join Workspace</a>
    </div>

    <p style="font-size: 13px; color: #5483B3;">
      Or open this link directly in your browser:<br>
      <a href="${inviteUrl}" style="color: #052659; word-break: break-all;">${inviteUrl}</a>
    </p>

    <p style="font-size: 12px; color: #7DA0CA; margin-top: 24px;">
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
    static async sendPasswordReset(params) {
        const resetUrl = `${config_1.config.frontendUrl}/reset-password?token=${params.token}`;
        const subject = 'Reset your HROS password';
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    .logo-badge { display: inline-block; width: 44px; height: 44px; line-height: 44px; text-align: center; vertical-align: middle; background-color: #052659; color: #FFFFFF; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; mso-line-height-rule: exactly; }
    h1 { font-size: 22px; font-weight: 800; color: #021024; margin: 0 0 16px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .btn { display: inline-block; background-color: #052659; color: #FFFFFF !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 10px; margin: 24px 0; text-align: center; box-shadow: 0 4px 14px rgba(5, 38, 89, 0.25); }
    .footer { text-align: center; font-size: 12px; color: #5483B3; margin-top: 24px; }
  </style>
</head>
<body>
  <div class="card">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px 0; border-collapse: separate;">
      <tr>
        <td width="44" height="44" align="center" valign="middle" style="width: 44px; height: 44px; background-color: #052659; border-radius: 12px; text-align: center; vertical-align: middle; color: #FFFFFF; font-weight: 900; font-size: 22px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 44px; mso-line-height-rule: exactly; padding: 0;">
          H
        </td>
        <td style="padding-left: 12px; vertical-align: middle;">
          <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 22px; font-weight: 900; color: #021024; letter-spacing: -0.5px; line-height: 44px; vertical-align: middle;">HROS</span>
        </td>
      </tr>
    </table>
    <h1>Reset Your HROS Password</h1>
    <p>Hi ${params.userName},</p>
    <p>We received a request to reset your password for your HROS account. Click the button below to set a new password:</p>
    <div style="text-align: center;">
      <a href="${resetUrl}" class="btn">Reset Password</a>
    </div>
    <p style="font-size:12px; color:#7DA0CA;">This link will expire in 1 hour. If you didn't request a password reset, you can safely ignore this message.</p>
  </div>
  <p class="footer">Sent by HROS Security & Workspace Governance</p>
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
    static async sendPasswordResetOtp(params) {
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
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    .logo-badge { display: inline-block; width: 44px; height: 44px; line-height: 44px; text-align: center; vertical-align: middle; background-color: #052659; color: #FFFFFF; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; mso-line-height-rule: exactly; }
    h1 { font-size: 24px; font-weight: 800; color: #021024; margin: 0 0 14px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .otp-container { text-align: center; margin: 28px 0; padding: 24px; background-color: #F0F8FF; border: 1px solid #C1E8FF; border-radius: 14px; }
    .otp-code { display: inline-block; background-color: #052659; color: #FFFFFF; font-size: 38px; font-weight: 900; letter-spacing: 12px; padding: 14px 28px 14px 40px; border-radius: 12px; font-family: 'Courier New', Courier, monospace; box-shadow: 0 6px 18px rgba(5, 38, 89, 0.25); }
    .otp-label { font-size: 11px; text-transform: uppercase; font-weight: 800; color: #5483B3; letter-spacing: 2px; margin-bottom: 12px; }
    .expiry { font-size: 13px; color: #1E4D7B; margin-top: 14px; font-weight: 600; }
    .notice { background: #F0F8FF; border: 1px solid #C1E8FF; border-radius: 10px; padding: 14px; font-size: 13px; color: #1E4D7B; margin-top: 24px; line-height: 1.5; }
    .footer { text-align: center; font-size: 12px; color: #5483B3; margin-top: 32px; }
  </style>
</head>
<body>
  <div class="card">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px 0; border-collapse: separate;">
      <tr>
        <td width="44" height="44" align="center" valign="middle" style="width: 44px; height: 44px; background-color: #052659; border-radius: 12px; text-align: center; vertical-align: middle; color: #FFFFFF; font-weight: 900; font-size: 22px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 44px; mso-line-height-rule: exactly; padding: 0;">
          H
        </td>
        <td style="padding-left: 12px; vertical-align: middle;">
          <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 22px; font-weight: 900; color: #021024; letter-spacing: -0.5px; line-height: 44px; vertical-align: middle;">HROS</span>
        </td>
      </tr>
    </table>
    <h1>Password Reset Verification</h1>
    <p>Hello <strong>${params.userName}</strong>,</p>
    <p>We received a request to reset the password for your HROS <strong>${roleText}</strong> account (<span style="color:#052659; font-weight:600;">${params.to}</span>).</p>
    
    <div class="otp-container">
      <div class="otp-label">Your One-Time Password (OTP)</div>
      <div class="otp-code">${params.otp}</div>
      <div class="expiry">⏱ Valid for <strong>${expiresMinutes} minutes</strong></div>
    </div>

    <p style="font-size: 14px; color: #1E4D7B;">
      Enter this 6-digit code on the HROS password reset page to verify your identity and set a new password.
    </p>

    <div class="notice">
      <strong style="color:#052659;">Security Notice:</strong> If you did not initiate this password reset request, you can safely ignore this email. Your current password remains unchanged and secure.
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
    static async sendLoginVerificationOtp(params) {
        const expiresMinutes = params.expiresMinutes || 10;
        const subject = `[HROS Security] Login Verification OTP: ${params.otp}`;
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    h1 { font-size: 24px; font-weight: 800; color: #021024; margin: 0 0 14px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .otp-container { text-align: center; margin: 28px 0; padding: 24px; background-color: #F0F8FF; border: 1px solid #C1E8FF; border-radius: 14px; }
    .otp-code { display: inline-block; background-color: #052659; color: #FFFFFF; font-size: 38px; font-weight: 900; letter-spacing: 12px; padding: 14px 28px 14px 40px; border-radius: 12px; font-family: 'Courier New', Courier, monospace; box-shadow: 0 6px 18px rgba(5, 38, 89, 0.25); }
    .otp-label { font-size: 11px; text-transform: uppercase; font-weight: 800; color: #5483B3; letter-spacing: 2px; margin-bottom: 12px; }
    .expiry { font-size: 13px; color: #1E4D7B; margin-top: 14px; font-weight: 600; }
    .notice { background: #F0F8FF; border: 1px solid #C1E8FF; border-radius: 10px; padding: 14px; font-size: 13px; color: #1E4D7B; margin-top: 24px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Login Security Verification</h1>
    <p>Hello <strong>${params.userName}</strong>,</p>
    <p>Because your account (<span style="color:#052659; font-weight:600;">${params.to}</span>) recently experienced multiple failed login attempts, please enter this one-time verification code to complete your sign-in:</p>
    <div class="otp-container">
      <div class="otp-label">Your 6-Digit Login OTP</div>
      <div class="otp-code">${params.otp}</div>
      <div class="expiry">Valid for ${expiresMinutes} minutes</div>
    </div>
    <div class="notice">
      <strong>Security Notice:</strong> If you did not attempt to sign in, please reset your password immediately or contact your workspace administrator.
    </div>
  </div>
</body>
</html>
    `.trim();
        const text = `HROS Login Security Verification\n\nHello ${params.userName},\n\nUse this 6-digit OTP to complete your login: ${params.otp}\nValid for ${expiresMinutes} minutes.`.trim();
        return this.sendEmail({
            to: params.to,
            subject,
            templateType: 'LOGIN_VERIFICATION_OTP',
            html,
            text,
        });
    }
    static async sendAdminApprovalRequest(params) {
        const approveUrl = `${config_1.config.backendUrl}/api/auth/approve-admin?token=${params.token}&action=approve`;
        const rejectUrl = `${config_1.config.backendUrl}/api/auth/approve-admin?token=${params.token}&action=reject`;
        const subject = `[HROS Security Alert] New Admin Registration Pending Approval: ${params.applicantName}`;
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 600px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    .logo-badge { display: inline-block; width: 44px; height: 44px; line-height: 44px; text-align: center; vertical-align: middle; background-color: #052659; color: #FFFFFF; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; mso-line-height-rule: exactly; }
    h1 { font-size: 24px; font-weight: 800; color: #021024; margin: 0 0 12px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .meta-box { background-color: #F0F8FF; border-radius: 12px; border: 1px solid #C1E8FF; padding: 20px; margin: 24px 0; }
    .meta-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #C1E8FF; font-size: 14px; }
    .meta-row:last-child { border-bottom: none; }
    .meta-label { color: #5483B3; font-weight: 600; }
    .meta-val { color: #052659; font-weight: 700; }
    .btn-approve { display: inline-block; background-color: #059669; color: #ffffff !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 28px; border-radius: 10px; margin: 8px; text-align: center; box-shadow: 0 4px 14px rgba(5, 150, 105, 0.25); }
    .btn-reject { display: inline-block; background-color: #E11D48; color: #ffffff !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 28px; border-radius: 10px; margin: 8px; text-align: center; box-shadow: 0 4px 14px rgba(225, 29, 72, 0.25); }
    .footer { text-align: center; font-size: 12px; color: #5483B3; margin-top: 32px; }
    .notice { background: rgba(225, 29, 72, 0.08); border: 1px solid rgba(225, 29, 72, 0.25); border-radius: 8px; padding: 12px; font-size: 13px; color: #BE123C; margin-top: 20px; }
  </style>
</head>
<body>
  <div class="card">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px 0; border-collapse: separate;">
      <tr>
        <td width="44" height="44" align="center" valign="middle" style="width: 44px; height: 44px; background-color: #052659; border-radius: 12px; text-align: center; vertical-align: middle; color: #FFFFFF; font-weight: 900; font-size: 22px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 44px; mso-line-height-rule: exactly; padding: 0;">
          H
        </td>
        <td style="padding-left: 12px; vertical-align: middle;">
          <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 22px; font-weight: 900; color: #021024; letter-spacing: -0.5px; line-height: 44px; vertical-align: middle;">HROS</span>
        </td>
      </tr>
    </table>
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
        <span class="meta-val" style="color:#059669;">ADMIN (Full Control)</span>
      </div>
      ${params.department ? `<div class="meta-row"><span class="meta-label">Department:</span><span class="meta-val">${params.department}</span></div>` : ''}
      ${params.jobTitle ? `<div class="meta-row"><span class="meta-label">Job Title:</span><span class="meta-val">${params.jobTitle}</span></div>` : ''}
      <div class="meta-row">
        <span class="meta-label">Request Time:</span>
        <span class="meta-val">${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })} IST</span>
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
- Time: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })} IST

To give permission and approve this admin login, click:
${approveUrl}

Or open the Master Admin Panel:
${config_1.config.frontendUrl}/master-admin?tab=approvals

To reject this request, click:
${rejectUrl}

Note: The user cannot log in until you grant permission.
    `.trim();
        const masterAdmin = await prisma_1.prisma.user.findFirst({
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
    static async sendAdminApprovalGranted(params) {
        const loginUrl = `${config_1.config.frontendUrl}/login`;
        const subject = 'Your HROS Administrator Account Has Been Approved!';
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #EAF4FC; margin: 0; padding: 32px 16px; color: #021024; }
    .card { max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 16px; border: 1px solid #C1E8FF; padding: 40px 32px; box-shadow: 0 10px 30px rgba(5, 38, 89, 0.08); }
    .logo-badge { display: inline-block; width: 44px; height: 44px; line-height: 44px; text-align: center; vertical-align: middle; background-color: #052659; color: #FFFFFF; font-weight: 900; font-size: 22px; border-radius: 12px; margin-bottom: 24px; text-decoration: none; mso-line-height-rule: exactly; }
    h1 { font-size: 24px; font-weight: 800; color: #021024; margin: 0 0 16px 0; }
    p { font-size: 15px; line-height: 1.6; color: #1E4D7B; margin: 0 0 16px 0; }
    .btn { display: inline-block; background-color: #052659; color: #FFFFFF !important; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 10px; margin: 24px 0; text-align: center; box-shadow: 0 4px 14px rgba(5, 38, 89, 0.25); }
    .footer { text-align: center; font-size: 12px; color: #5483B3; margin-top: 32px; }
  </style>
</head>
<body>
  <div class="card">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 24px 0; border-collapse: separate;">
      <tr>
        <td width="44" height="44" align="center" valign="middle" style="width: 44px; height: 44px; background-color: #052659; border-radius: 12px; text-align: center; vertical-align: middle; color: #FFFFFF; font-weight: 900; font-size: 22px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 44px; mso-line-height-rule: exactly; padding: 0;">
          H
        </td>
        <td style="padding-left: 12px; vertical-align: middle;">
          <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 22px; font-weight: 900; color: #021024; letter-spacing: -0.5px; line-height: 44px; vertical-align: middle;">HROS</span>
        </td>
      </tr>
    </table>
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
exports.EmailService = EmailService;
