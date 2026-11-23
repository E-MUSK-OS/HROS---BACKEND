"use strict";
/**
 * HROS - VAPID Key Setup & Validation Utility
 *
 * Verifies or generates VAPID keys for Web Push Notifications.
 * Safe for production: never overwrites existing valid keys unless --force is provided.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const web_push_1 = __importDefault(require("web-push"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const dotenv_1 = __importDefault(require("dotenv"));
// Resolve paths
const backendEnvPath = path_1.default.resolve(__dirname, '../../.env');
const frontendEnvPath = path_1.default.resolve(__dirname, '../../../frontend/.env');
const frontendEnvLocalPath = path_1.default.resolve(__dirname, '../../../frontend/.env.local');
// Load backend .env
if (fs_1.default.existsSync(backendEnvPath)) {
    dotenv_1.default.config({ path: backendEnvPath });
}
function updateEnvFile(filePath, updates) {
    if (!fs_1.default.existsSync(filePath)) {
        // Create new .env
        const lines = Object.entries(updates).map(([k, v]) => `${k}="${v}"`);
        fs_1.default.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
        return;
    }
    let content = fs_1.default.readFileSync(filePath, 'utf8');
    for (const [key, val] of Object.entries(updates)) {
        const regex = new RegExp(`^${key}=.*$`, 'm');
        if (regex.test(content)) {
            content = content.replace(regex, `${key}="${val}"`);
        }
        else {
            content += `\n${key}="${val}"`;
        }
    }
    fs_1.default.writeFileSync(filePath, content.trim() + '\n', 'utf8');
}
function validateKeys(subject, publicKey, privateKey) {
    try {
        web_push_1.default.setVapidDetails(subject, publicKey, privateKey);
        return true;
    }
    catch (err) {
        return false;
    }
}
async function main() {
    const args = process.argv.slice(2);
    const force = args.includes('--force');
    console.log('\n======================================================');
    console.log('   HROS - Web Push & VAPID Key Setup Utility');
    console.log('======================================================\n');
    let publicKey = process.env.VAPID_PUBLIC_KEY || '';
    let privateKey = process.env.VAPID_PRIVATE_KEY || '';
    let subject = process.env.VAPID_SUBJECT || 'mailto:0107hros@gmail.com';
    const hasExisting = Boolean(publicKey && privateKey);
    const isValid = hasExisting && validateKeys(subject, publicKey, privateKey);
    if (isValid && !force) {
        console.log('✅ Valid VAPID keys are already configured in HROS!');
        console.log(`   VAPID Subject:    ${subject}`);
        console.log(`   Public Key:       ${publicKey}`);
        console.log('   Private Key:      [PROTECTED]');
        console.log('\n(To force regeneration of new keys, run with --force)');
    }
    else {
        if (force) {
            console.log('🔄 --force flag detected. Generating brand new VAPID keypair...');
        }
        else {
            console.log('⚠️  No valid VAPID keys detected. Generating new keypair for HROS...');
        }
        const newKeys = web_push_1.default.generateVAPIDKeys();
        publicKey = newKeys.publicKey;
        privateKey = newKeys.privateKey;
        // Save to backend .env
        updateEnvFile(backendEnvPath, {
            VAPID_PUBLIC_KEY: publicKey,
            VAPID_PRIVATE_KEY: privateKey,
            VAPID_SUBJECT: subject,
        });
        console.log(`\n💾 Saved VAPID keys to backend environment: ${backendEnvPath}`);
        // Save to frontend .env and .env.local
        updateEnvFile(frontendEnvPath, {
            NEXT_PUBLIC_VAPID_PUBLIC_KEY: publicKey,
        });
        console.log(`💾 Saved Public Key to frontend environment: ${frontendEnvPath}`);
        if (fs_1.default.existsSync(frontendEnvLocalPath)) {
            updateEnvFile(frontendEnvLocalPath, {
                NEXT_PUBLIC_VAPID_PUBLIC_KEY: publicKey,
            });
            console.log(`💾 Saved Public Key to frontend local: ${frontendEnvLocalPath}`);
        }
        console.log('\n✨ New VAPID Keypair generated and configured successfully!');
    }
    console.log('\n------------------------------------------------------');
    console.log('📋 Production Deployment Environment Variables:');
    console.log('------------------------------------------------------\n');
    console.log('🔧 Render (Backend Environment Variables):');
    console.log(`   VAPID_PUBLIC_KEY="${publicKey}"`);
    console.log(`   VAPID_PRIVATE_KEY="${privateKey}"`);
    console.log(`   VAPID_SUBJECT="${subject}"\n`);
    console.log('🌐 Vercel (Frontend Environment Variables):');
    console.log(`   NEXT_PUBLIC_VAPID_PUBLIC_KEY="${publicKey}"\n`);
    console.log('------------------------------------------------------\n');
}
main().catch((err) => {
    console.error('[Error]: VAPID setup failed:', err);
    process.exit(1);
});
