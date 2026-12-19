const db = require("../models");
const config = process.env;
const TblStaff = db.user;
const axios = require('axios'); // For PHP API
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { logActivity, getClientIp, getUserAgent, getClientDevice } = require("../utils/activity.logger");
const apkController = require("./apk.controller");
const emailService = require("../utils/email.service");
const deviceSecurity = require("../services/device_security.service");
const { normalizeWorkMode } = require("../utils/workmode.util");

const PHP_AUTH_BASE_URL = process.env.PHP_AUTH_BASE_URL || 'http://dev-abis.roonaa.in:8553';
const USE_EXTERNAL_AUTH = process.env.USE_EXTERNAL_AUTH === 'true'; // Feature Flag for External Auth

// Session token lifetime in seconds. Configurable via JWT_EXPIRES_IN or database settings.
// Default: 7 days. Set JWT_EXPIRES_IN to e.g. 2592000 for 30 days.
const JWT_EXPIRES_IN = parseInt(process.env.JWT_EXPIRES_IN, 10) || 7 * 24 * 60 * 60;

const getSessionTimeoutInSeconds = async () => {
    try {
        const Setting = db.settings;
        const timeoutSetting = await Setting.findOne({ where: { key: 'session_timeout' } });
        if (timeoutSetting && timeoutSetting.value) {
            const hours = parseInt(timeoutSetting.value, 10);
            if (!isNaN(hours) && hours > 0) {
                return hours * 60 * 60;
            }
        }
    } catch (err) {
        console.error('[AUTH] Failed to fetch session timeout setting, falling back to default:', err.message);
    }
    return JWT_EXPIRES_IN;
};

exports.signup = async (req, res) => {
    try {
        // Save User to Database
        const user = await TblStaff.create({
            firstname: req.body.firstname,
            lastname: req.body.lastname,
            email: req.body.email,
            password: bcrypt.hashSync(req.body.password, 8),
            datecreated: new Date(),
            role: req.body.role ? req.body.role : 1, // Default role 1 (employee)
            active: 1
        });

        // Log user creation activity
        await logActivity({
            admin_id: user.staffid,
            action: 'CREATE',
            entity: 'User',
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `New user self-registered: ${user.firstname} ${user.lastname} (${user.email})`,
            new_values: {
                staffid: user.staffid,
                firstname: user.firstname,
                lastname: user.lastname,
                email: user.email,
                role: user.role
            },
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.send({ message: "User was registered successfully!" });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

exports.signin = async (req, res) => {
    const { email, password, forceLocal, is_mobile_app, app_version } = req.body;
    console.log("Signin request received for:", email, forceLocal ? "(Force Local)" : "", is_mobile_app ? `(Mobile App v${app_version})` : "");

    // --- APP VERSION CHECK FOR MOBILE APP ---
    if (is_mobile_app && app_version) {
        try {
            const versionCheck = await apkController.isVersionOutdated(app_version);
            if (versionCheck.outdated) {
                console.log(`⚠️ Mobile app version ${app_version} is outdated. Latest: ${versionCheck.latestVersion}`);
                return res.status(426).send({
                    updateRequired: true,
                    currentVersion: versionCheck.currentVersion,
                    latestVersion: versionCheck.latestVersion,
                    releaseNotes: versionCheck.releaseNotes,
                    downloadUrl: versionCheck.downloadUrl,
                    message: `Your app version (${app_version}) is outdated. Please update to version ${versionCheck.latestVersion} to continue.`
                });
            }
        } catch (versionErr) {
            console.log("⚠️ Version check failed:", versionErr.message);
            // Continue with login if version check fails (don't block users)
        }
    }

    // --- PHP AUTHENTICATION & SYNC ---
    let phpAuthSuccess = false;
    let phpUserData = null;

    if (USE_EXTERNAL_AUTH && !forceLocal) {
        try {
            console.log("Attempting PHP Auth Step 1 (CSRF) at:", `${PHP_AUTH_BASE_URL}/ext-auth/get_csrf_hash`);

            // 1. Get CSRF Token
            const csrfResponse = await axios.get(`${PHP_AUTH_BASE_URL}/ext-auth/get_csrf_hash`, { timeout: 5000 });
            const { csrfName, csrfHash } = csrfResponse.data;
            const cookies = csrfResponse.headers['set-cookie'];

            if (csrfName && csrfHash) {
                // 2. Login with Token
                console.log("Attempting PHP Auth Step 2 (Login)...");

                // Format payload as x-www-form-urlencoded (Required for CodeIgniter/PHP defaults)
                const params = new URLSearchParams();
                params.append('email', email);
                params.append('password', password);
                params.append(csrfName, csrfHash);

                // Format Headers and Cookies
                const loginHeaders = {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': "WorkPulse-Backend/1.0" // Sometimes required by firewalls
                };

                if (cookies) {
                    // Extract key=value from set-cookie array (removing path, httponly, etc)
                    loginHeaders['Cookie'] = cookies.map(c => c.split(';')[0]).join('; ');
                }

                console.log("Debug - Headers:", JSON.stringify(loginHeaders));

                const phpResponse = await axios.post(`${PHP_AUTH_BASE_URL}/ext-auth/login`, params, {
                    headers: loginHeaders,
                    timeout: 5000
                });

                if (phpResponse.data && phpResponse.data.success) {
                    console.log("✅ PHP Auth Successful");
                    phpAuthSuccess = true;
                    phpUserData = phpResponse.data.data;
                } else {
                    console.log("⚠️ PHP Login Failed (Invalid Credentials or API Error)");
                }
            } else {
                console.log("⚠️ CSRF Token retrieval failed (Format mismatch)");
            }
        } catch (err) {
            console.log("⚠️ PHP Auth failed:", err.message);
            // If PHP auth fails (e.g. timeout, connection refused), ask user for confirmation
            // unless forceLocal is already true
            return res.status(200).send({
                requiresConfirmation: true,
                message: "External authentication system is unreachable. Do you want to continue with local authentication?"
            });
        }
    } else {
        if (forceLocal) {
            console.log("ℹ️ Force Local Auth requested.");
        } else {
            console.log("ℹ️ External Auth Disabled. Using local WorkPulse DB.");
        }
    }
    // ----------------------------------

    try {
        let user = null;

        // 1. If PHP Auth succeeded, try to find user by External ID (userid)
        if (phpAuthSuccess && phpUserData) {
            user = await TblStaff.findOne({
                where: {
                    userid: phpUserData.staffid
                }
            });

            // If we found the user by userid, we are Good. We will update them below.
            if (user) {
                console.log("Found user by External ID (userid):", user.staffid);
            }
        }

        // 2. If user not found yet (Local Auth, or First-time Sync where userid is null), find by Official/Primary Email
        let isServiceAccount = false;
        if (!user) {
            const rawEmail = (req.body.email || '').trim();
            const Op = db.Sequelize.Op;
            user = await TblStaff.findOne({
                where: {
                    [Op.or]: [
                        { email: rawEmail },
                        db.Sequelize.where(db.Sequelize.fn('LOWER', db.Sequelize.col('email')), rawEmail.toLowerCase())
                    ]
                }
            });

            if (!user) {
                // Try to find in Service Accounts
                user = await db.service_accounts.findOne({
                    where: {
                        [Op.or]: [
                            { email: rawEmail },
                            db.Sequelize.where(db.Sequelize.fn('LOWER', db.Sequelize.col('email')), rawEmail.toLowerCase())
                        ]
                    }
                });
                if (user) {
                    isServiceAccount = true;
                }
            }

            // If not found by primary email, check if the employee is attempting to log in with their personal/secondary email
            // when an official email has already been assigned by HR.
            if (!user) {
                const userWithSecondary = await TblStaff.findOne({
                    where: {
                        [Op.or]: [
                            { secondary_email: rawEmail },
                            db.Sequelize.where(db.Sequelize.fn('LOWER', db.Sequelize.col('secondary_email')), rawEmail.toLowerCase())
                        ]
                    }
                });

                if (userWithSecondary && userWithSecondary.email && userWithSecondary.email.toLowerCase() !== rawEmail.toLowerCase()) {
                    return res.status(401).send({
                        message: "Official email has been assigned to your account. Please log in using your official email address."
                    });
                }
            }
        } else {
            // If user was resolved (e.g. via External Auth), ensure they didn't log in with their personal/secondary email
            const rawEmail = (req.body.email || '').trim();
            if (!isServiceAccount && user.secondary_email && user.secondary_email.toLowerCase() === rawEmail.toLowerCase() && user.email.toLowerCase() !== rawEmail.toLowerCase()) {
                return res.status(401).send({
                    message: "Official email has been assigned to your account. Please log in using your official email address."
                });
            }
        }

        let isNewUser = false; // Flag to track first-time login via sync

        // If PHP Auth succeeded, SYNC the user to local DB
        if (phpAuthSuccess && phpUserData && !isServiceAccount) {
            const hashedPassword = bcrypt.hashSync(req.body.password, 8);

            // Prepare basic user data to sync (excluding role/admin as they are managed locally)
            const userDataToSync = {
                userid: phpUserData.staffid, // Map external staffid to local userid
                firstname: phpUserData.firstname,
                lastname: phpUserData.lastname,
                // gender: phpUserData.gender,      <-- Excluded from sync as per requirement
                active: phpUserData.active !== undefined ? parseInt(phpUserData.active) : 1, // Ensure integer
                password: hashedPassword, // Sync password for future fallback
            };

            if (user) {
                console.log("Syncing existing user from PHP data...");
                await user.update(userDataToSync);
            } else {
                console.log("Creating new user from PHP data...");
                // For new users, keep role and admin empty (null/0)
                user = await TblStaff.create({
                    email: req.body.email,
                    ...userDataToSync,
                    gender: null, // Initialize as empty/null so Admin can set it later
                    role: null,
                    admin: 0,
                    datecreated: new Date()
                });
                isNewUser = true; // Mark as first-time login
            }
        }

        if (!user) {
            return res.status(401).send({ message: "Invalid email address or password." });
        }

        // Ensure robust check for inactive status (handle 0, "0", false)
        if (user.active == 0 || user.active === false || user.active === '0') {
            return res.status(403).send({ message: "Your account is inactive. Please contact your administrator." });
        }

        // Check for Web App Access Permission
        // Only if it is NOT a mobile app login
        const userRoleId = isServiceAccount ? user.role_id : user.role;
        const Role = db.roles;
        let userRole = null;
        if (userRoleId) {
            userRole = await Role.findByPk(userRoleId);
            if (userRole && req.body.is_mobile_app !== true && userRole.can_access_webapp != true) {
                // Bypass web app check ONLY if they need first-time setup (password reset or declaration)
                const isTempPwd = user.is_temporary_password === true || user.is_temporary_password === 1 || user.is_temporary_password === '1';
                let mustChangePassword = false;
                let mustCompleteDeclaration = false;
                if (!isServiceAccount) {
                    const EmployeeProfile = db.employee_profiles;
                    const profile = await EmployeeProfile.findOne({ where: { staff_id: user.staffid } });
                    if (profile) {
                        mustCompleteDeclaration = profile.onboarding_status === 'Pending_Candidate' || (!profile.consent_given && profile.onboarding_status !== 'Completed' && profile.onboarding_status !== 'Pending_HR_Approval');
                    } else {
                        mustCompleteDeclaration = !user.role || isTempPwd;
                    }
                    mustChangePassword = isTempPwd || (!user.last_login && (!profile || profile.onboarding_status === 'Pending_Candidate'));
                }

                if (!mustChangePassword && !mustCompleteDeclaration) {
                    return res.status(403).send({ message: "Access denied. You do not have permission to access the web application." });
                }
            }
        }

        // Verify Password ONLY if PHP auth didn't already verify it
        if (!phpAuthSuccess) {
            var passwordIsValid = bcrypt.compareSync(
                req.body.password,
                user.password
            );

            if (!passwordIsValid) {
                return res.status(401).send({
                    accessToken: null,
                    message: "Invalid Password!"
                });
            }
        }

        // Compute first-time login flags BEFORE updating last_login
        const isTemporaryPassword = user.is_temporary_password === true || user.is_temporary_password === 1 || user.is_temporary_password === '1';
        let mustChangePassword = false;
        let mustCompleteDeclaration = false;

        if (!isServiceAccount) {
            const EmployeeProfile = db.employee_profiles;
            const profile = await EmployeeProfile.findOne({ where: { staff_id: user.staffid } });

            // Check declaration requirement:
            // An employee must complete declaration ONLY if they haven't submitted it yet:
            // - If onboarding_status is 'Pending_Candidate', candidate declaration is pending.
            // - If onboarding_status is 'Completed' or 'Pending_HR_Approval', or consent_given is true, declaration is ALREADY done.
            // - If no profile exists and user has no role / is temporary, declaration is required.
            if (profile) {
                if (profile.onboarding_status === 'Pending_Candidate') {
                    mustCompleteDeclaration = true;
                } else if (profile.onboarding_status === 'Completed' || profile.onboarding_status === 'Pending_HR_Approval' || profile.consent_given) {
                    mustCompleteDeclaration = false;
                } else {
                    mustCompleteDeclaration = true;
                }
            } else {
                mustCompleteDeclaration = !user.role || isTemporaryPassword;
            }

            // Check password change requirement:
            // Mandatory if temporary password flag is set, or if candidate is still Pending_Candidate without prior login
            mustChangePassword = isTemporaryPassword || (!user.last_login && (!profile || profile.onboarding_status === 'Pending_Candidate'));
        }

        // Block mobile app login if password setup or declaration is not completed
        // (Users logging in with a temporary password are allowed in so they can update their password in-app)
        // (Users/service accounts whose role has can_access_attendance_portal are allowed in directly for face attendance portal)
        const isAttendancePortalUser = userRole && (userRole.can_access_attendance_portal == true || userRole.can_access_attendance_portal === true);
        if (req.body.is_mobile_app === true) {
            if (isServiceAccount && !isAttendancePortalUser) {
                return res.status(403).send({ message: "Service accounts are not allowed to log in via the mobile app." });
            }
            if (!isAttendancePortalUser) {
                if (mustChangePassword && !isTemporaryPassword) {
                    return res.status(403).send({
                        code: "PASSWORD_SETUP_REQUIRED",
                        message: "Password setup is incomplete. Please log in using a web browser to set up your password before logging into the mobile app."
                    });
                }
                if (mustCompleteDeclaration && !isTemporaryPassword) {
                    return res.status(403).send({
                        code: "DECLARATION_REQUIRED",
                        message: "Security declaration has not been completed. Please log in using a web browser to sign the declaration before logging into the mobile app."
                    });
                }
            }
        }

        // --- SINGLE-DEVICE SECURITY & PROXY LOGIN ENFORCEMENT ---
        // For mobile devices (mobile app & mobile web browser): Only 1 employee can be bound/logged in per physical mobile device.
        // Shared office laptops and desktop PCs are 100% exempt.
        const isMobileHeader = req.headers['x-is-mobile'];
        const isMobileAppHeader = req.headers['x-is-mobile-app'];
        const userAgent = getUserAgent(req);
        const deviceId = req.headers['x-device-id'] || req.body.deviceId || req.body.device_id;
        const deviceName = req.headers['x-device-name'] || req.body.deviceName || req.body.device_name;
        const deviceModel = req.headers['x-device-model'] || req.body.deviceModel || req.body.device_model;

        const isMobileDevice = deviceSecurity.isMobileClient({
            userAgent,
            isMobile: isMobileHeader || req.body.is_mobile || (req.body.client_type === 'mobile_browser'),
            isMobileApp: isMobileAppHeader || req.body.is_mobile_app || (req.body.client_type === 'mobile_app'),
            deviceId
        });

        if (isMobileDevice && !isServiceAccount && !isAttendancePortalUser) {
            const clientIp = getClientIp(req);
            const isMobileApp = (
                isMobileAppHeader === 'true' ||
                isMobileAppHeader === true ||
                req.body.is_mobile_app === true ||
                req.body.client_type === 'mobile_app' ||
                (deviceId && typeof deviceId === 'string' && deviceId.startsWith('wp-dev-app-'))
            );

            let effectiveDeviceId = (deviceId && typeof deviceId === 'string' && deviceId.trim()) ? deviceId.trim() : null;
            if (!effectiveDeviceId) {
                const model = deviceSecurity.extractDeviceModel({ userAgent, deviceName, deviceModel }) || 'phone';
                effectiveDeviceId = isMobileApp
                    ? `wp-dev-app-${model}-${user.staffid}`
                    : `wp-dev-browser-${model}-${user.staffid}`;
            }

            const deviceCheck = await deviceSecurity.verifyAndBindDevice({
                staffId: user.staffid,
                deviceId: effectiveDeviceId,
                deviceName,
                deviceModel,
                userAgent,
                ipAddress: clientIp,
                isMobile: true,
                isMobileApp: isMobileApp,
                action: 'MOBILE_LOGIN'
            });

            if (!deviceCheck.allowed) {
                return res.status(403).send({
                    success: false,
                    deviceViolation: true,
                    message: deviceCheck.error || "Security Alert: This mobile device is registered to another employee. Multiple employee logins from the same mobile phone are restricted."
                });
            }
        }

        // Update last_login timestamp (keep null for temporary password until new password is set)
        if (!isTemporaryPassword) {
            await user.update({ last_login: new Date() });
        }

        // Service accounts never time out (100-year token lifetime); standard users use configured session timeout
        const tokenPayload = { id: isServiceAccount ? user.id : user.staffid, isServiceAccount };
        const tokenOptions = isServiceAccount ? { expiresIn: '36500d' } : { expiresIn: await getSessionTimeoutInSeconds() };
        var token = jwt.sign(tokenPayload, config.JWT_SECRET, tokenOptions);

        // Detect login device type ("Web", "Mob App", or "Mob Browser")
        const loginDevice = getClientDevice(req);

        // If user was newly created from auth sync, log User CREATE activity
        if (isNewUser) {
            await logActivity({
                admin_id: user.staffid,
                action: 'CREATE',
                entity: 'User',
                entity_id: user.staffid,
                affected_user_id: user.staffid,
                description: `New user account initialized via authentication sync: ${user.firstname} ${user.lastname} (${user.email})`,
                new_values: {
                    staffid: user.staffid,
                    firstname: user.firstname,
                    lastname: user.lastname,
                    email: user.email
                },
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });
        }

        // Log activity
        await logActivity({
            admin_id: isServiceAccount ? null : user.staffid,
            action: 'LOGIN',
            entity: isServiceAccount ? 'ServiceAccount' : 'User',
            entity_id: isServiceAccount ? user.id : user.staffid,
            affected_user_id: isServiceAccount ? null : user.staffid,
            new_values: { login_device: loginDevice },
            description: isServiceAccount
                ? `Service account ${user.name} (${user.email}) logged in (${loginDevice})`
                : `${user.firstname} ${user.lastname} logged in (${loginDevice})${phpAuthSuccess ? ' (via PHP Auth)' : ''}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            id: isServiceAccount ? user.id : user.staffid,
            staffid: isServiceAccount ? null : user.staffid,
            userid: isServiceAccount ? null : user.userid,
            firstname: isServiceAccount ? user.name : user.firstname,
            lastname: isServiceAccount ? '' : user.lastname,
            email: user.email,
            role: userRoleId,
            hierarchy_level: userRole ? userRole.hierarchy_level : null,
            can_approve_leave: userRole ? (userRole.can_approve_leave || 'none') : 'none',
            can_approve_onduty: userRole ? (userRole.can_approve_onduty || 'none') : 'none',
            can_approve_timeoff: userRole ? (userRole.can_approve_timeoff || 'none') : 'none',
            can_manage_schedule: userRole ? (userRole.can_manage_schedule || 'none') : 'none',
            can_access_attendance_portal: userRole ? (userRole.can_access_attendance_portal == true) : false,
            gender: isServiceAccount ? null : user.gender,
            work_mode: isServiceAccount ? 'Office' : normalizeWorkMode(user.work_mode),
            hybrid_office_days: isServiceAccount ? null : (user.hybrid_office_days || []),
            employment_type: isServiceAccount ? 'Full-time' : (user.employment_type || 'Full-time'),
            isFirstLogin: isNewUser,
            mustChangePassword,
            isTemporaryPassword,
            mustCompleteDeclaration,
            isServiceAccount,
            context_path: isServiceAccount ? (user.context_path || null) : null,
            accessToken: token
        });
    } catch (err) {
        console.error("Sign in error:", err);
        res.status(500).send({ message: err.message });
    }
};

exports.logout = async (req, res) => {
    try {
        const userId = req.userId; // From authJwt middleware
        const isServiceAccount = req.isServiceAccount === true;

        if (isServiceAccount) {
            const account = await db.service_accounts.findByPk(userId);
            if (!account) {
                return res.status(404).send({ message: "Service account not found." });
            }

            await logActivity({
                admin_id: null,
                action: 'LOGOUT',
                entity: 'ServiceAccount',
                entity_id: userId,
                affected_user_id: null,
                description: `Service account ${account.name} (${account.email}) logged out`,
                ip_address: getClientIp(req),
                user_agent: getUserAgent(req)
            });

            return res.status(200).send({
                success: true,
                message: "Service account logged out successfully"
            });
        }

        const user = await TblStaff.findOne({
            where: {
                staffid: userId
            }
        });

        if (!user) {
            return res.status(404).send({ message: "User Not found." });
        }

        // Log activity
        const logoutDevice = getClientDevice(req);
        await logActivity({
            admin_id: userId,
            action: 'LOGOUT',
            entity: 'User',
            entity_id: userId,
            affected_user_id: userId,
            new_values: { device: logoutDevice },
            description: `${user.firstname} ${user.lastname} logged out (${logoutDevice})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            success: true,
            message: "User logged out successfully"
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

exports.changePassword = async (req, res) => {
    try {
        const userId = req.userId; // From authJwt middleware
        const { oldPassword, newPassword } = req.body;

        // Validate input
        if (!oldPassword || !newPassword) {
            return res.status(400).send({ message: "Old password and new password are required." });
        }

        if (newPassword.length < 6) {
            return res.status(400).send({ message: "New password must be at least 6 characters long." });
        }

        // Find user
        const user = await TblStaff.findOne({
            where: {
                staffid: userId
            }
        });

        if (!user) {
            return res.status(404).send({ message: "User not found." });
        }



        // Verify old password
        const passwordIsValid = bcrypt.compareSync(oldPassword, user.password);
        if (!passwordIsValid) {
            return res.status(401).send({ message: "Current password is incorrect." });
        }

        // Check if new password is same as old password
        const isSamePassword = bcrypt.compareSync(newPassword, user.password);
        if (isSamePassword) {
            return res.status(400).send({ message: "New password must be different from current password." });
        }

        // Hash and update new password, clearing temporary flag
        const hashedPassword = bcrypt.hashSync(newPassword, 8);
        await user.update({
            password: hashedPassword,
            is_temporary_password: false,
            last_login: new Date()
        });

        // Log activity
        await logActivity({
            admin_id: userId,
            action: 'PASSWORD_CHANGE',
            entity: 'User',
            entity_id: userId,
            affected_user_id: userId,
            description: `${user.firstname} ${user.lastname} changed their password`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            success: true,
            message: "Password changed successfully!"
        });
    } catch (err) {
        res.status(500).send({ message: err.message });
    }
};

/**
 * Generate a temporary password and send it to user's email
 */
exports.forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;
        if (!email || !email.trim()) {
            return res.status(400).send({ message: "Email address is required." });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const user = await TblStaff.findOne({
            where: {
                email: normalizedEmail
            }
        });

        if (!user) {
            const secondaryUser = await TblStaff.findOne({
                where: db.Sequelize.where(db.Sequelize.fn('LOWER', db.Sequelize.col('secondary_email')), normalizedEmail)
            });

            if (secondaryUser && secondaryUser.email && secondaryUser.email.toLowerCase() !== normalizedEmail) {
                return res.status(400).send({
                    message: "Official email has been assigned to your account. Please use your official email address."
                });
            }

            return res.status(404).send({
                message: "No user account found with this email address."
            });
        }

        if (user.active !== 1) {
            return res.status(403).send({
                message: "This account is inactive. Please contact your administrator."
            });
        }

        // Generate an 8-character random temporary password: 'WP' + 6 alphanumeric chars
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
        let randomPart = '';
        for (let i = 0; i < 6; i++) {
            randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        const tempPassword = `WP${randomPart}`;

        // Hash and save temporary password to database with is_temporary_password = true
        const hashedPassword = bcrypt.hashSync(tempPassword, 8);
        await user.update({
            password: hashedPassword,
            is_temporary_password: true,
            last_login: null
        });

        // Send email with temporary password
        const htmlBody = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; margin: 0; padding: 24px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border-radius: 16px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.05); border: 1px solid #e2e8f0; }
            .logo { font-size: 24px; font-weight: 800; color: #3b82f6; margin-bottom: 20px; }
            .title { font-size: 20px; font-weight: 700; color: #0f172a; margin-bottom: 12px; }
            .badge { display: inline-block; background-color: #eff6ff; color: #2563eb; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 9999px; margin-bottom: 20px; }
            .temp-box { background-color: #f1f5f9; border: 2px dashed #cbd5e1; border-radius: 12px; padding: 18px; text-align: center; margin: 24px 0; }
            .temp-password { font-family: monospace; font-size: 26px; font-weight: 700; color: #1e293b; letter-spacing: 3px; }
            .note { font-size: 13px; color: #64748b; line-height: 1.6; margin-top: 16px; }
            .footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="logo">WorkPulse</div>
            <div class="badge">Password Reset Request</div>
            <div class="title">Hello ${user.firstname},</div>
            <p>You recently requested a temporary password to sign in to your WorkPulse mobile account.</p>
            <div class="temp-box">
              <div style="font-size: 12px; color: #64748b; margin-bottom: 6px; text-transform: uppercase; font-weight: 600;">Your Temporary Password</div>
              <div class="temp-password">${tempPassword}</div>
            </div>
            <p class="note">
              <strong>Next Steps:</strong><br>
              1. Open the WorkPulse mobile app.<br>
              2. Sign in using your email (<code>${user.email}</code>) and this temporary password.<br>
              3. You will be prompted to create your new permanent password before proceeding to the dashboard.
            </p>
            <p class="note" style="color: #ef4444;">
              If you did not request this password reset, please contact your system administrator immediately.
            </p>
            <div class="footer">
              &copy; ${new Date().getFullYear()} WorkPulse Management. All rights reserved.
            </div>
          </div>
        </body>
        </html>
        `;

        const emailResult = await emailService.sendEmail(
            user.email,
            "WorkPulse - Your Temporary Password",
            htmlBody
        );

        if (!emailResult.success) {
            console.error("Failed to send temporary password email:", emailResult.error || emailResult.message);
            return res.status(500).send({
                message: "Failed to send email. Please check system email settings or contact administrator."
            });
        }

        // Log activity
        await logActivity({
            admin_id: user.staffid,
            action: 'PASSWORD_RESET_REQUESTED',
            entity: 'User',
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            description: `Temporary password generated and emailed to ${user.email}`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        return res.status(200).send({
            success: true,
            message: "A temporary password has been sent to your email address."
        });
    } catch (err) {
        console.error("Forgot password error:", err);
        return res.status(500).send({ message: err.message });
    }
};

/**
 * Generate a short-lived token for QR code sharing.
 * This token expires in 5 minutes, making QR code screenshots useless.
 * The user must be authenticated to generate a QR token.
 */
exports.generateQRToken = async (req, res) => {
    try {
        const userId = req.userId; // Set by verifyToken middleware

        // Find the user to include their info in the response
        const user = await TblStaff.findOne({
            where: { staffid: userId },
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'role', 'active']
        });

        if (!user) {
            return res.status(404).send({ message: "User not found." });
        }

        if (!user.active) {
            return res.status(403).send({ message: "User account is inactive." });
        }

        // Generate a short-lived token (1 minute = 60 seconds)
        const qrToken = jwt.sign(
            { id: user.staffid, purpose: 'qr' },
            config.JWT_SECRET,
            { expiresIn: 60 }
        );

        res.status(200).send({
            success: true,
            qrToken: qrToken,
            expiresIn: 60, // seconds
            user: {
                staffid: user.staffid,
                firstname: user.firstname,
                lastname: user.lastname,
                email: user.email,
                role: user.role
            }
        });
    } catch (err) {
        console.error('Error generating QR token:', err);
        res.status(500).send({ message: err.message });
    }
};

/**
 * Exchange a short-lived QR token for a full 24h session token.
 * Called by the webapp after scanning a QR code, so the user can
 * stay logged in for a full session instead of expiring in 60 seconds.
 */
exports.exchangeQRToken = async (req, res) => {
    try {
        const userId = req.userId;
        const user = await TblStaff.findOne({
            where: { staffid: userId },
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'role', 'active', 'last_login']
        });

        if (!user) {
            return res.status(404).send({ message: "User not found." });
        }

        if (!user.active) {
            return res.status(403).send({ message: "User account is inactive." });
        }

        const EmployeeProfile = db.employee_profiles;
        const profile = await EmployeeProfile.findOne({ where: { staff_id: user.staffid } });
        const mustCompleteDeclaration = profile
            ? (profile.onboarding_status === 'Pending_Candidate' || (!profile.consent_given && profile.onboarding_status !== 'Completed' && profile.onboarding_status !== 'Pending_HR_Approval'))
            : (!user.role);

        let mustChangePassword = !user.last_login && (!profile || profile.onboarding_status === 'Pending_Candidate');

        // Issue a full session token (lifetime configurable via JWT_EXPIRES_IN)
        const expiresIn = await getSessionTimeoutInSeconds();
        const sessionToken = jwt.sign({ id: user.staffid }, config.JWT_SECRET, {
            expiresIn
        });

        const userRole = user.role ? await db.roles.findByPk(user.role) : null;

        // Log QR Login Activity
        const qrLoginDevice = getClientDevice(req);
        await logActivity({
            admin_id: user.staffid,
            action: 'LOGIN',
            entity: 'User',
            entity_id: user.staffid,
            affected_user_id: user.staffid,
            new_values: { login_device: qrLoginDevice, method: 'QR' },
            description: `${user.firstname} ${user.lastname} logged in via QR (${qrLoginDevice})`,
            ip_address: getClientIp(req),
            user_agent: getUserAgent(req)
        });

        res.status(200).send({
            accessToken: sessionToken,
            id: user.staffid,
            firstname: user.firstname,
            lastname: user.lastname,
            email: user.email,
            role: user.role,
            can_access_attendance_portal: userRole ? (userRole.can_access_attendance_portal === true) : false,
            work_mode: normalizeWorkMode(user.work_mode),
            hybrid_office_days: user.hybrid_office_days || [],
            employment_type: user.employment_type || 'Full-time',
            mustChangePassword,
            mustCompleteDeclaration
        });
    } catch (err) {
        console.error('Error exchanging QR token:', err);
        res.status(500).send({ message: err.message });
    }
};

/**
 * Expose credential verification endpoint for external applications (ABIS PHP app).
 * Secured with a shared API key passed in the headers.
 * POST /api/auth/validate-credentials
 */
exports.validateCredentials = async (req, res) => {
    const { email, password } = req.body;
    const apiKey = req.headers['x-api-key'];

    const expectedApiKey = process.env.EXTERNAL_API_KEY || "abis_auth_secret_key_2026";
    if (!apiKey || apiKey !== expectedApiKey) {
        return res.status(403).send({ success: false, message: "Forbidden: Invalid or missing API key." });
    }

    if (!email || !password) {
        return res.status(400).send({ success: false, message: "Email and password are required." });
    }

    try {
        const user = await TblStaff.findOne({
            where: { email: email }
        });

        if (!user) {
            return res.status(404).send({ success: false, message: "User not found." });
        }

        if (user.active == 0 || user.active === false || user.active === '0') {
            return res.status(403).send({ success: false, message: "User account is inactive." });
        }

        if (!user.abis_access) {
            return res.status(403).send({ success: false, message: "Access denied: You do not have permission to access the ABIS application." });
        }

        const passwordIsValid = bcrypt.compareSync(password, user.password);
        if (!passwordIsValid) {
            return res.status(401).send({ success: false, message: "Invalid Password!" });
        }

        res.status(200).send({
            success: true,
            user: {
                staffid: user.staffid,
                userid: user.userid,
                firstname: user.firstname,
                lastname: user.lastname,
                email: user.email,
                role: user.role,
                gender: user.gender,
                active: user.active
            }
        });

    } catch (err) {
        console.error("Error validating credentials for external system:", err);
        res.status(500).send({ success: false, message: err.message });
    }
};

/**
 * Verify the currently authenticated user's own password.
 * Used to authorize sensitive in-session actions such as entering/exiting
 * the front-desk attendance kiosk (full-screen lock).
 * POST /api/auth/verify-password  (requires a valid token)
 */
exports.verifyPassword = async (req, res) => {
    const { password } = req.body;

    if (!password) {
        return res.status(400).send({ success: false, message: "Password is required." });
    }

    try {
        const user = await TblStaff.findByPk(req.userId);
        if (!user) {
            return res.status(404).send({ success: false, message: "User not found." });
        }

        const passwordIsValid = bcrypt.compareSync(password, user.password);
        // Return 200 with success:false (not 401) so a wrong password isn't treated as a
        // session/token failure by the client's global auth interceptor.
        if (!passwordIsValid) {
            return res.status(200).send({ success: false, message: "Incorrect password." });
        }

        return res.status(200).send({ success: true });
    } catch (err) {
        console.error("Error verifying password:", err);
        return res.status(500).send({ success: false, message: err.message });
    }
};

/**
 * Return the currently authenticated user's live role and permissions from Settings.
 * GET /api/auth/me
 */
exports.getMe = async (req, res) => {
    try {
        if (req.isServiceAccount) {
            const account = await db.service_accounts.findByPk(req.userId);
            if (!account || !account.active) {
                return res.status(404).send({ message: "Service account not found or inactive." });
            }
            const roleObj = account.role_id ? await Role.findByPk(account.role_id) : null;
            const roleActive = roleObj && roleObj.active !== false;
            return res.status(200).send({
                id: account.id,
                isServiceAccount: true,
                role: account.role_id || null,
                role_name: roleActive ? (roleObj.display_name || roleObj.name) : null,
                hierarchy_level: roleActive ? roleObj.hierarchy_level : null,
                can_approve_leave: roleActive ? (roleObj.can_approve_leave || 'none') : 'none',
                can_approve_onduty: roleActive ? (roleObj.can_approve_onduty || 'none') : 'none',
                can_approve_timeoff: roleActive ? (roleObj.can_approve_timeoff || 'none') : 'none',
                can_manage_schedule: roleActive ? (roleObj.can_manage_schedule || 'none') : 'none',
                can_access_attendance_portal: roleActive ? (roleObj.can_access_attendance_portal == true) : false
            });
        }

        const user = await TblStaff.findByPk(req.userId, {
            attributes: ['staffid', 'firstname', 'lastname', 'email', 'role', 'active', 'work_mode', 'hybrid_office_days']
        });
        if (!user || user.active == 0 || user.active === false || user.active === '0') {
            return res.status(404).send({ message: "User not found or inactive." });
        }

        const roleObj = user.role ? await Role.findByPk(user.role) : null;
        const roleActive = roleObj && roleObj.active !== false;

        return res.status(200).send({
            id: user.staffid,
            staffid: user.staffid,
            firstname: user.firstname,
            lastname: user.lastname,
            email: user.email,
            isServiceAccount: false,
            role: user.role || null,
            role_name: roleActive ? (roleObj.display_name || roleObj.name) : null,
            hierarchy_level: roleActive ? roleObj.hierarchy_level : null,
            can_approve_leave: roleActive ? (roleObj.can_approve_leave || 'none') : 'none',
            can_approve_onduty: roleActive ? (roleObj.can_approve_onduty || 'none') : 'none',
            can_approve_timeoff: roleActive ? (roleObj.can_approve_timeoff || 'none') : 'none',
            can_manage_schedule: roleActive ? (roleObj.can_manage_schedule || 'none') : 'none',
            can_access_attendance_portal: roleActive ? (roleObj.can_access_attendance_portal == true) : false
        });
    } catch (err) {
        console.error("Error in getMe:", err);
        return res.status(500).send({ message: err.message });
    }
};
