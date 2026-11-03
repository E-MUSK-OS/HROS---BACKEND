"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const prisma_1 = require("../database/prisma");
const auth_service_1 = require("../services/auth.service");
const client_1 = require("@prisma/client");
const readline_1 = __importDefault(require("readline"));
function prompt(question) {
    const rl = readline_1.default.createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}
async function main() {
    console.log('\n======================================================');
    console.log('   HROS - Initial Administrator Setup Utility');
    console.log('======================================================\n');
    // Verify that an Admin doesn't already exist
    const existingAdmin = await prisma_1.prisma.user.findFirst({
        where: { role: client_1.Role.ADMIN },
    });
    if (existingAdmin) {
        console.error(`[Error]: An Admin already exists in HROS (${existingAdmin.email}).`);
        console.error('HROS strictly enforces the One-Admin rule for workspace integrity.');
        process.exit(1);
    }
    // Parse CLI flags if provided (e.g., --name "John" --email "..." --password "...")
    const args = process.argv.slice(2);
    let fullName = '';
    let email = '';
    let password = '';
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--name' && args[i + 1])
            fullName = args[i + 1];
        if (args[i] === '--email' && args[i + 1])
            email = args[i + 1];
        if (args[i] === '--password' && args[i + 1])
            password = args[i + 1];
    }
    if (!fullName)
        fullName = await prompt('Enter Admin Full Name: ');
    if (!email)
        email = await prompt('Enter Admin Email: ');
    if (!password)
        password = await prompt('Enter Admin Password (min 8 chars): ');
    if (!fullName || !email || password.length < 8) {
        console.error('[Error]: Invalid inputs. Full name, valid email, and password (>= 8 chars) are required.');
        process.exit(1);
    }
    const normalizedEmail = email.toLowerCase().trim();
    const passwordHash = await auth_service_1.AuthService.hashPassword(password);
    const admin = await prisma_1.prisma.user.create({
        data: {
            fullName,
            email: normalizedEmail,
            passwordHash,
            role: client_1.Role.ADMIN,
            status: client_1.AccountStatus.ACTIVE,
            userCode: null,
            department: 'Executive Leadership',
            jobTitle: 'Workspace Administrator',
        },
    });
    // Ensure default workspace settings exist
    await prisma_1.prisma.workspaceSettings.upsert({
        where: { id: 'default' },
        create: { id: 'default', workspaceName: 'HROS' },
        update: {},
    });
    console.log('\n------------------------------------------------------');
    console.log('✔ SUCCESS: Workspace Administrator Created Successfully!');
    console.log(`Name:  ${admin.fullName}`);
    console.log(`Email: ${admin.email}`);
    console.log(`Role:  ${admin.role}`);
    console.log('You can now log in at your HROS frontend URL.');
    console.log('======================================================\n');
    process.exit(0);
}
main().catch((err) => {
    console.error('[Setup Fatal Error]:', err);
    process.exit(1);
});
