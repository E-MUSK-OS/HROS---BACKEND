"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuthController = void 0;
const prisma_1 = require("../database/prisma");
const auth_service_1 = require("../services/auth.service");
const email_service_1 = require("../services/email.service");
const ensureSupervisorSchema_1 = require("../database/ensureSupervisorSchema");
const audit_service_1 = require("../services/audit.service");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const config_1 = require("../config");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const client_1 = require("@prisma/client");
// In-memory caches to minimize Neon DB round-trips
let cachedSetupStatus = null;
let cachedSettings = null;
let lastSettingsFetch = 0;
class AuthController {
    // Check if initial admin setup is required
    static async checkSetupStatus(req, res, next) {
        try {
            if (cachedSetupStatus && cachedSetupStatus.adminExists) {
                res.json({
                    success: true,
                    data: cachedSetupStatus,
                });
                return;
            }
            const adminCount = await prisma_1.prisma.user.count({
                where: { role: client_1.Role.ADMIN },
            });
            const exists = adminCount > 0;
            cachedSetupStatus = {
                adminExists: exists,
                workspaceName: 'HROS',
            };
            res.json({
                success: true,
                data: cachedSetupStatus,
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Securely setup the first and only Admin account
    static async setupFirstAdmin(req, res, next) {
        try {
            const { fullName, email, password } = req.body;
            // Verify that no Admin exists
            const existingAdmin = await prisma_1.prisma.user.findFirst({
                where: { role: client_1.Role.ADMIN },
            });
            if (existingAdmin) {
                res.status(400).json({
                    success: false,
                    error: { message: 'An Admin account is already configured. HROS allows strictly one active Admin.' },
                });
                return;
            }
            // Check if email already used by another user (case-insensitive)
            const normalizedEmail = email.toLowerCase().trim();
            const existingUser = await prisma_1.prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
            });
            if (existingUser) {
                res.status(400).json({
                    success: false,
                    error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
                });
                return;
            }
            const passwordHash = await auth_service_1.AuthService.hashPassword(password);
            const admin = await prisma_1.prisma.user.create({
                data: {
                    fullName: fullName.trim(),
                    email: normalizedEmail,
                    passwordHash,
                    role: client_1.Role.ADMIN,
                    status: client_1.AccountStatus.ACTIVE,
                    userCode: null,
                    userCodePrefix: 'ADMIN',
                    department: 'Executive Administration',
                    jobTitle: 'Workspace Administrator',
                },
            });
            // Ensure default workspace settings exist
            await prisma_1.prisma.workspaceSettings.upsert({
                where: { id: 'default' },
                create: {
                    id: 'default',
                    workspaceName: 'HROS',
                },
                update: {},
            });
            cachedSetupStatus = { adminExists: true, workspaceName: 'HROS' };
            const token = auth_service_1.AuthService.generateToken({
                userId: admin.id,
                email: admin.email,
                role: admin.role,
                fullName: admin.fullName,
            });
            res.cookie('token', token, {
                httpOnly: true,
                secure: config_1.config.env === 'production',
                sameSite: 'lax',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });
            await audit_service_1.AuditService.log({
                actorId: admin.id,
                action: 'ADMIN_INITIALIZED',
                entityType: 'USER',
                entityId: admin.id,
                metadata: { email: admin.email },
                req,
            });
            res.status(201).json({
                success: true,
                data: {
                    user: {
                        id: admin.id,
                        email: admin.email,
                        fullName: admin.fullName,
                        role: admin.role,
                        department: admin.department,
                        jobTitle: admin.jobTitle,
                    },
                    token,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Register new account (Admin or User)
    static async register(req, res, next) {
        try {
            const { fullName, email, password, role = 'USER', phone, department, jobTitle } = req.body;
            const normalizedEmail = email.toLowerCase().trim();
            const existingUser = await prisma_1.prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
            });
            const passwordHash = await auth_service_1.AuthService.hashPassword(password);
            // ==========================================
            // SECURITY ENFORCEMENT: Master Admin CANNOT be created via public registration
            // ==========================================
            if (role === 'MASTER_ADMIN') {
                res.status(403).json({
                    success: false,
                    error: {
                        code: 'FORBIDDEN_ACTION',
                        message: 'This role cannot be registered via public signup.',
                    },
                });
                return;
            }
            // Check existing user - enforce strictly one account per email
            if (existingUser) {
                if (!existingUser.isApproved) {
                    res.status(400).json({
                        success: false,
                        error: {
                            code: 'ACCOUNT_PENDING_APPROVAL',
                            message: 'A registration request for this email is currently pending administrative review.',
                        },
                    });
                    return;
                }
                res.status(400).json({
                    success: false,
                    error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
                });
                return;
            }
            // All user registrations require Master Admin authorization before they can log in
            const requestedRole = role === 'ADMIN' ? client_1.Role.ADMIN : client_1.Role.USER;
            const rawToken = auth_service_1.AuthService.generateSecureRandomToken();
            let cleanPhone = null;
            if (phone && phone.toString().trim()) {
                const digits = phone.toString().trim().replace(/\D/g, '');
                if (digits.length !== 10) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Phone number must be exactly 10 digits.' },
                    });
                    return;
                }
                cleanPhone = digits;
            }
            const user = await prisma_1.prisma.user.create({
                data: {
                    fullName: fullName.trim(),
                    email: normalizedEmail,
                    passwordHash,
                    role: requestedRole,
                    status: client_1.AccountStatus.INACTIVE,
                    isApproved: false,
                    isSuperAdmin: false,
                    userCode: null,
                    userCodePrefix: null,
                    approvalToken: rawToken,
                    phone: cleanPhone,
                    department: department?.trim() || 'General Operations',
                    jobTitle: jobTitle?.trim() || (requestedRole === client_1.Role.ADMIN ? 'Administrator' : 'Team Member'),
                },
            });
            // Send approval request notification email to Master Admin
            await email_service_1.EmailService.sendAdminApprovalRequest({
                applicantName: user.fullName,
                applicantEmail: user.email,
                token: rawToken,
                phone: user.phone,
                department: user.department,
                jobTitle: user.jobTitle,
            });
            // Notify Master Admins with real-time alert and persistent registration notification
            const masterAdmins = await prisma_1.prisma.user.findMany({
                where: { isSuperAdmin: true, status: 'ACTIVE' },
                select: { id: true },
            });
            if (masterAdmins.length > 0) {
                socket_service_1.SocketService.notifyMasterAdmins('admin_approval_requested', {
                    applicantId: user.id,
                    fullName: user.fullName,
                    email: user.email,
                    department: user.department,
                    jobTitle: user.jobTitle,
                    requestedRole: user.role,
                    requestedAt: user.createdAt,
                });
                const masterAdminIds = masterAdmins.map((m) => m.id);
                await notification_service_1.NotificationService.notifyMany(masterAdminIds, {
                    type: client_1.NotificationType.USER_REGISTRATION,
                    title: '👤 New Registration Request',
                    message: `${user.fullName} (${user.email}) submitted a registration request. Master Admin review and approval required.`,
                    link: '/master-admin',
                    priority: 'URGENT',
                }).catch((err) => {
                    console.warn('[Registration Request Notification Error]:', err.message);
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.id,
                action: 'REGISTRATION_REQUESTED',
                entityType: 'USER',
                entityId: user.id,
                metadata: { email: user.email, requestedRole: user.role },
                req,
            });
            res.status(201).json({
                success: true,
                data: {
                    requiresApproval: true,
                    message: 'Registration submitted successfully! Your account request has been forwarded for review. You will be able to log in once your account has been approved.',
                    user: {
                        id: user.id,
                        email: user.email,
                        fullName: user.fullName,
                        role: user.role,
                        isSuperAdmin: false,
                    },
                },
            });
            return;
        }
        catch (error) {
            next(error);
        }
    }
    // Handle direct approval link from email (GET /api/auth/approve-admin)
    static async handleAdminApprovalByLink(req, res, next) {
        try {
            const token = req.query.token;
            const action = req.query.action || 'approve';
            if (!token) {
                res.redirect(`${config_1.config.frontendUrl}/admin-approval?status=missing_token`);
                return;
            }
            const user = await prisma_1.prisma.user.findFirst({
                where: { approvalToken: token },
            });
            if (!user) {
                res.redirect(`${config_1.config.frontendUrl}/admin-approval?status=invalid_or_expired`);
                return;
            }
            if (action === 'approve') {
                await prisma_1.prisma.user.update({
                    where: { id: user.id },
                    data: {
                        isApproved: true,
                        status: client_1.AccountStatus.ACTIVE,
                        approvalToken: null,
                        approvedAt: new Date(),
                    },
                });
                // Send confirmation to applicant
                await email_service_1.EmailService.sendAdminApprovalGranted({
                    to: user.email,
                    userName: user.fullName,
                });
                await audit_service_1.AuditService.log({
                    actorId: user.id,
                    action: 'ADMIN_REQUEST_APPROVED',
                    entityType: 'USER',
                    entityId: user.id,
                    metadata: { email: user.email, approvedBy: '0107hros@gmail.com' },
                    req,
                });
                res.redirect(`${config_1.config.frontendUrl}/admin-approval?status=approved&email=${encodeURIComponent(user.email)}&name=${encodeURIComponent(user.fullName)}`);
                return;
            }
            if (action === 'reject') {
                await prisma_1.prisma.user.update({
                    where: { id: user.id },
                    data: {
                        isApproved: false,
                        status: client_1.AccountStatus.SUSPENDED,
                        approvalToken: null,
                    },
                });
                await audit_service_1.AuditService.log({
                    actorId: user.id,
                    action: 'ADMIN_REQUEST_REJECTED',
                    entityType: 'USER',
                    entityId: user.id,
                    metadata: { email: user.email, rejectedBy: '0107hros@gmail.com' },
                    req,
                });
                res.redirect(`${config_1.config.frontendUrl}/admin-approval?status=rejected&email=${encodeURIComponent(user.email)}`);
                return;
            }
            res.redirect(`${config_1.config.frontendUrl}/admin-approval?status=unknown_action`);
        }
        catch (error) {
            next(error);
        }
    }
    // Login
    static async login(req, res, next) {
        try {
            await (0, ensureSupervisorSchema_1.ensureSupervisorSchema)();
            const { email, password, otp } = req.body;
            const normalizedEmail = email.toLowerCase().trim();
            const MAX_FAILED_ATTEMPTS = 10;
            const LOCKOUT_DURATION_MS = 20 * 60 * 1000; // 20 minutes
            const user = await prisma_1.prisma.user.findUnique({
                where: { email: normalizedEmail },
            });
            if (!user || user.isDeleted) {
                res.status(401).json({
                    success: false,
                    error: { message: 'Invalid email or password.' },
                });
                return;
            }
            // Check if account is currently locked out (cannot be bypassed even with correct password)
            if (user.lockoutUntil && user.lockoutUntil > new Date()) {
                const remainingMinutes = Math.max(1, Math.ceil((user.lockoutUntil.getTime() - Date.now()) / 60000));
                res.status(429).json({
                    success: false,
                    error: {
                        code: 'ACCOUNT_LOCKED',
                        message: `Too many incorrect password attempts. Your account is locked for ${remainingMinutes} more minute${remainingMinutes === 1 ? '' : 's'}.`,
                    },
                });
                return;
            }
            const isValidPassword = await auth_service_1.AuthService.comparePassword(password, user.passwordHash);
            if (!isValidPassword) {
                // Reset counter if a previous lockout has already expired
                const baseAttempts = user.lockoutUntil && user.lockoutUntil <= new Date() ? 0 : user.failedLoginAttempts || 0;
                const nextAttempts = baseAttempts + 1;
                if (nextAttempts > MAX_FAILED_ATTEMPTS) {
                    const lockoutUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
                    await prisma_1.prisma.user.update({
                        where: { id: user.id },
                        data: {
                            failedLoginAttempts: nextAttempts,
                            lockoutUntil,
                            requiresLoginOtp: true,
                            loginOtpHash: null,
                            loginOtpExpiresAt: null,
                        },
                    });
                    (0, auth_middleware_1.invalidateUserAuthCache)(user.id);
                    await audit_service_1.AuditService.log({
                        actorId: user.id,
                        action: 'USER_LOGIN_LOCKED',
                        entityType: 'USER',
                        entityId: user.id,
                        metadata: { failedAttempts: nextAttempts, lockoutMinutes: 20 },
                        req,
                    });
                    res.status(429).json({
                        success: false,
                        error: {
                            code: 'ACCOUNT_LOCKED',
                            message: 'Too many incorrect password attempts. Your account has been locked for 20 minutes.',
                        },
                    });
                    return;
                }
                await prisma_1.prisma.user.update({
                    where: { id: user.id },
                    data: {
                        failedLoginAttempts: nextAttempts,
                        lockoutUntil: null,
                    },
                });
                res.status(401).json({
                    success: false,
                    error: { message: 'Invalid email or password.' },
                });
                return;
            }
            // Check if user requires authorization from Master Admin
            const isSuperAdmin = !!user.isSuperAdmin;
            if (!user.isApproved && !isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: {
                        code: 'ACCOUNT_PENDING_APPROVAL',
                        message: 'Your registration request is pending approval. You will be able to log in once approval has been granted.',
                    },
                });
                return;
            }
            if (user.status !== client_1.AccountStatus.ACTIVE) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Your account is currently inactive. Please contact your workspace administrator.' },
                });
                return;
            }
            // If account previously triggered the >10 failed-password lockout, require email OTP after password succeeds
            if (user.requiresLoginOtp) {
                const cleanOtp = typeof otp === 'string' ? otp.replace(/\D/g, '').trim() : '';
                if (!cleanOtp) {
                    const generatedOtp = auth_service_1.AuthService.generateOtp();
                    const loginOtpHash = auth_service_1.AuthService.hashToken(generatedOtp);
                    const loginOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
                    await prisma_1.prisma.user.update({
                        where: { id: user.id },
                        data: {
                            loginOtpHash,
                            loginOtpExpiresAt,
                        },
                    });
                    await email_service_1.EmailService.sendLoginVerificationOtp({
                        to: user.email,
                        userName: user.fullName,
                        otp: generatedOtp,
                        expiresMinutes: 10,
                    });
                    res.json({
                        success: true,
                        data: {
                            requiresOtp: true,
                            email: user.email,
                            message: 'Security verification required after multiple failed login attempts. A 6-digit OTP has been sent to your registered email.',
                        },
                    });
                    return;
                }
                if (cleanOtp.length !== 6 ||
                    !user.loginOtpHash ||
                    !user.loginOtpExpiresAt ||
                    user.loginOtpExpiresAt <= new Date() ||
                    auth_service_1.AuthService.hashToken(cleanOtp) !== user.loginOtpHash) {
                    res.status(401).json({
                        success: false,
                        error: {
                            code: 'INVALID_LOGIN_OTP',
                            message: 'Invalid or expired verification OTP. Please check your email and try again.',
                        },
                    });
                    return;
                }
            }
            // Reset failed login counter & OTP state on successful authentication
            if (user.failedLoginAttempts > 0 ||
                user.lockoutUntil !== null ||
                user.requiresLoginOtp ||
                user.loginOtpHash !== null ||
                user.loginOtpExpiresAt !== null) {
                await prisma_1.prisma.user.update({
                    where: { id: user.id },
                    data: {
                        failedLoginAttempts: 0,
                        lockoutUntil: null,
                        requiresLoginOtp: false,
                        loginOtpHash: null,
                        loginOtpExpiresAt: null,
                    },
                });
            }
            const loginSupervisorMap = await (0, ensureSupervisorSchema_1.getUserSupervisorMap)([user.id]);
            const isUserSupervisor = loginSupervisorMap.get(user.id) ?? false;
            const token = auth_service_1.AuthService.generateToken({
                userId: user.id,
                email: user.email,
                role: user.role,
                fullName: user.fullName,
                isSuperAdmin,
                isSupervisor: isUserSupervisor,
                department: user.department,
                adminId: user.adminId,
            });
            res.cookie('token', token, {
                httpOnly: true,
                secure: config_1.config.env === 'production',
                sameSite: 'lax',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });
            await audit_service_1.AuditService.log({
                actorId: user.id,
                action: 'USER_LOGIN',
                entityType: 'USER',
                entityId: user.id,
                req,
            });
            res.json({
                success: true,
                data: {
                    user: {
                        id: user.id,
                        email: user.email,
                        fullName: user.fullName,
                        userCode: user.userCode,
                        userCodePrefix: user.userCodePrefix,
                        role: user.role,
                        isSuperAdmin,
                        isSupervisor: isUserSupervisor,
                        department: user.department,
                        jobTitle: user.jobTitle,
                        avatarUrl: user.avatarUrl,
                        dateOfBirth: user.dateOfBirth,
                        showBirthdayToTeam: user.showBirthdayToTeam,
                    },
                    token,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Logout
    static async logout(req, res) {
        res.clearCookie('token');
        res.json({
            success: true,
            data: { message: 'Logged out successfully.' },
        });
    }
    // Current authenticated user session
    static async me(req, res, next) {
        try {
            if (!req.user) {
                res.status(401).json({
                    success: false,
                    error: { message: 'Not authenticated' },
                });
                return;
            }
            await (0, ensureSupervisorSchema_1.ensureSupervisorSchema)();
            const user = await prisma_1.prisma.user.findUnique({
                where: { id: req.user.userId },
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    userCode: true,
                    userCodePrefix: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    phone: true,
                    avatarUrl: true,
                    timezone: true,
                    notificationPreferences: true,
                    isSuperAdmin: true,
                    adminId: true,
                    dateOfBirth: true,
                    showBirthdayToTeam: true,
                    createdAt: true,
                },
            });
            if (!user) {
                res.status(404).json({
                    success: false,
                    error: { message: 'User not found' },
                });
                return;
            }
            let settings = cachedSettings;
            if (!settings || Date.now() - lastSettingsFetch > 300000) {
                settings = await prisma_1.prisma.workspaceSettings.findFirst({
                    where: { id: 'default' },
                });
                cachedSettings = settings;
                lastSettingsFetch = Date.now();
            }
            const [passwordChangeCount, lastPasswordChange] = await Promise.all([
                prisma_1.prisma.auditLog.count({
                    where: {
                        actorId: user.id,
                        action: { in: ['PASSWORD_CHANGED', 'PASSWORD_RESET_COMPLETED'] },
                    },
                }),
                prisma_1.prisma.auditLog.findFirst({
                    where: {
                        actorId: user.id,
                        action: { in: ['PASSWORD_CHANGED', 'PASSWORD_RESET_COMPLETED'] },
                    },
                    orderBy: { createdAt: 'desc' },
                    select: { createdAt: true },
                }),
            ]);
            const meSupervisorMap = await (0, ensureSupervisorSchema_1.getUserSupervisorMap)([user.id]);
            const isUserSupervisor = meSupervisorMap.get(user.id) ?? false;
            let departmentSupervisor = null;
            if (user.department && (user.adminId || user.role === client_1.Role.ADMIN)) {
                const companyAdminId = user.role === client_1.Role.ADMIN ? user.id : user.adminId;
                departmentSupervisor = await (0, ensureSupervisorSchema_1.getDepartmentSupervisor)(companyAdminId, user.department);
            }
            const token = auth_service_1.AuthService.generateToken({
                userId: user.id,
                email: user.email,
                role: user.role,
                fullName: user.fullName,
                isSuperAdmin: !!user.isSuperAdmin,
                isSupervisor: isUserSupervisor,
                department: user.department,
                adminId: user.adminId,
            });
            res.json({
                success: true,
                data: {
                    user: {
                        ...user,
                        isSupervisor: isUserSupervisor,
                        departmentSupervisor,
                        passwordChangeCount,
                        lastPasswordChangedAt: lastPasswordChange?.createdAt || null,
                    },
                    workspace: settings || { workspaceName: 'HROS' },
                    token,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Change password
    static async changePassword(req, res, next) {
        try {
            if (!req.user) {
                res.status(401).json({ success: false, error: { message: 'Not authenticated' } });
                return;
            }
            const { currentPassword, newPassword } = req.body;
            const user = await prisma_1.prisma.user.findUnique({
                where: { id: req.user.userId },
            });
            if (!user) {
                res.status(404).json({ success: false, error: { message: 'User not found' } });
                return;
            }
            const isMatch = await auth_service_1.AuthService.comparePassword(currentPassword, user.passwordHash);
            if (!isMatch) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Current password is incorrect.' },
                });
                return;
            }
            const newHash = await auth_service_1.AuthService.hashPassword(newPassword);
            await prisma_1.prisma.user.update({
                where: { id: user.id },
                data: { passwordHash: newHash },
            });
            await audit_service_1.AuditService.log({
                actorId: user.id,
                action: 'PASSWORD_CHANGED',
                entityType: 'USER',
                entityId: user.id,
                req,
            });
            res.json({
                success: true,
                data: { message: 'Password updated successfully.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Request password reset OTP email
    static async forgotPassword(req, res, next) {
        try {
            const { email } = req.body;
            if (!email) {
                res.status(400).json({ success: false, error: { message: 'Email address is required.' } });
                return;
            }
            const normalizedEmail = email.toLowerCase().trim();
            const user = await prisma_1.prisma.user.findUnique({
                where: { email: normalizedEmail },
            });
            // Avoid account enumeration: always return success message if user doesn't exist
            if (!user || user.status !== client_1.AccountStatus.ACTIVE) {
                if (user && !user.isApproved) {
                    res.status(403).json({
                        success: false,
                        error: {
                            code: 'ADMIN_PENDING_APPROVAL',
                            message: 'Your account is currently pending administrator authorization from 0107hros@gmail.com.',
                        },
                    });
                    return;
                }
                res.json({
                    success: true,
                    data: { message: 'If an active account exists with that email, a 6-digit OTP has been sent.' },
                });
                return;
            }
            // Invalidate any previous reset tokens for this user
            await prisma_1.prisma.passwordResetToken.deleteMany({
                where: { userId: user.id },
            });
            // Generate 6-digit numeric OTP and hash with email for uniqueness
            const otp = auth_service_1.AuthService.generateOtp();
            const tokenHash = auth_service_1.AuthService.hashToken(`${normalizedEmail}:${otp}`);
            const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
            await prisma_1.prisma.passwordResetToken.create({
                data: {
                    userId: user.id,
                    tokenHash,
                    expiresAt,
                },
            });
            // Send OTP to user's or admin's registered email
            const emailResult = await email_service_1.EmailService.sendPasswordResetOtp({
                to: user.email,
                userName: user.fullName,
                otp,
                expiresMinutes: 10,
                role: user.role,
            });
            if (!emailResult.accepted) {
                res.status(502).json({
                    success: false,
                    error: {
                        message: 'Unable to deliver the OTP email right now. Please verify SMTP connectivity and try again.',
                    },
                });
                return;
            }
            await audit_service_1.AuditService.log({
                actorId: user.id,
                action: 'PASSWORD_RESET_OTP_REQUESTED',
                entityType: 'USER',
                entityId: user.id,
                metadata: { email: user.email },
                req,
            });
            res.json({
                success: true,
                data: {
                    message: `A 6-digit verification code has been dispatched to ${user.email}.`,
                    email: user.email,
                    expiresInSeconds: 600,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Verify 6-digit OTP code before proceeding
    static async verifyOtp(req, res, next) {
        try {
            const { email, otp } = req.body;
            if (!email || !otp) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Registered email and 6-digit OTP are required.' },
                });
                return;
            }
            const normalizedEmail = email.toLowerCase().trim();
            const cleanOtp = otp.toString().trim();
            const tokenHash = auth_service_1.AuthService.hashToken(`${normalizedEmail}:${cleanOtp}`);
            const resetRecord = await prisma_1.prisma.passwordResetToken.findUnique({
                where: { tokenHash },
                include: { user: true },
            });
            if (!resetRecord || resetRecord.usedAt || resetRecord.expiresAt < new Date()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'The OTP code is invalid or has expired. Please request a new code.' },
                });
                return;
            }
            res.json({
                success: true,
                data: {
                    valid: true,
                    message: 'OTP verified successfully. You may proceed with setting your new password.',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Reset password using OTP or Token
    static async resetPassword(req, res, next) {
        try {
            const { email, otp, token, newPassword } = req.body;
            if (!newPassword || newPassword.length < 6) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Password must be at least 6 characters long.' },
                });
                return;
            }
            let tokenHash = null;
            if (otp && email) {
                const normalizedEmail = email.toLowerCase().trim();
                const cleanOtp = otp.toString().trim();
                tokenHash = auth_service_1.AuthService.hashToken(`${normalizedEmail}:${cleanOtp}`);
            }
            else if (token) {
                tokenHash = auth_service_1.AuthService.hashToken(token);
            }
            else {
                res.status(400).json({
                    success: false,
                    error: { message: 'Please provide your email and the 6-digit OTP code.' },
                });
                return;
            }
            const resetRecord = await prisma_1.prisma.passwordResetToken.findUnique({
                where: { tokenHash },
                include: { user: true },
            });
            if (!resetRecord || resetRecord.usedAt || resetRecord.expiresAt < new Date()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'The verification code is invalid, expired, or has already been used.' },
                });
                return;
            }
            const newHash = await auth_service_1.AuthService.hashPassword(newPassword);
            // Invalidate token and update password in transaction
            await prisma_1.prisma.$transaction([
                prisma_1.prisma.user.update({
                    where: { id: resetRecord.userId },
                    data: { passwordHash: newHash },
                }),
                prisma_1.prisma.passwordResetToken.update({
                    where: { id: resetRecord.id },
                    data: { usedAt: new Date() },
                }),
            ]);
            await audit_service_1.AuditService.log({
                actorId: resetRecord.userId,
                action: 'PASSWORD_RESET_COMPLETED',
                entityType: 'USER',
                entityId: resetRecord.userId,
                req,
            });
            res.json({
                success: true,
                data: { message: 'Your password has been successfully reset. You can now log in.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.AuthController = AuthController;
